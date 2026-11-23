import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { describeAccessEvent, eventMovement, formatErrorMessage, isDoorAlarm, type ErrorCode } from '@reflex/shared';
import { BackgroundWork } from '../../../common/lifecycle/background-work';
import type { CommittedTerminalRow } from '../../../common/events/domain-events.map';
import { DomainEventsService } from '../../../common/events/domain-events.service';
import { OUTBOX_POKER, type OutboxPoker } from '../../../common/events/outbox-poker';
import { withDomainEvents } from '../../../common/events/with-domain-events';
import { PrismaService } from '../../../database/prisma.service';
import type { TransactionClient } from '../../../database/transaction.types';
import { AuditWriter, type AuditWriteInput } from '../../audit/audit.writer';
import { isMissingJournalPartition } from '../../../common/database/prisma-errors';
import { EventsArchiveState } from '../../events/events-archive-state';
import { EventsPartitionService } from '../../events/events-partition.service';
import { PersonasRepository, type TerminalNoPersona } from '../../personas/personas.repository';
import { TransientEventsPublisher } from '../../sse/transient-events.publisher';
import { addressOf, connectionGap, DeviceClients } from '../connection/device-clients';
import { DeviceConnections } from '../connection/device-connections';
import { toDeviceException } from '../connection/device-errors';
import { DevicesRepository, type RuntimeDevice } from '../devices.repository';
import type { IsapiClient } from '../isapi/isapi-client';
import { IsapiError, stripQuery } from '../isapi/isapi-errors';
import { formatTerminalName } from '../payload/persona-fields';
import { ClockTrust } from '../runtime/clock-trust';
import { DeviceClocks } from '../runtime/device-clocks';
import type { DeviceLane } from '../runtime/device-lane';
import { DeviceLanes } from '../runtime/device-lanes';
import { DeviceSemaphores } from '../runtime/semaphore';
import {
  ACS_EVENT_PATH,
  existsFromCond,
  newestCond,
  parseAcsEventPage,
  rawSerialNo,
  searchBody,
  serialRangeCond,
  sinceCond,
  type AcsEventCond,
  type AcsEventPage,
} from './acs-event-search';
import { PassageConfirmations } from '../passages/passage-confirmations';
import { ContiguousWindow } from './contiguous-window';
import { DeviceEventsRepository, type CursorPosition, type TerminalEventRow } from './device-events.repository';
import { normalizeAcsEvent, type AcsEventContext, type NormalizedAcsEvent } from './normalize-acs-event';
import { passagePhotoKeyOfRow } from './passage-photo-storage';

/** DI token of the ingestion's intervals and limits (plan, «Эксплуатация»: constants with DI tokens). */
export const DEVICE_EVENT_SETTINGS = Symbol('DEVICE_EVENT_SETTINGS');

export type DeviceEventSettings = {
  /**
   * The log of an online device WITHOUT a live event stream is searched this
   * often — the plan's "только опрос" (no subscription slot, subscription
   * refused, stream reconnecting). Our requests do not add events to the
   * terminal's log (recon В3).
   */
  pollIntervalMs: number;
  /**
   * The safety poll while the stream is live (plan: "страховочный опрос раз в
   * 5 мин"): a signal lost with a dropped connection is found here at the latest.
   */
  safetyPollIntervalMs: number;
  /**
   * A stream signal starts a search this much later. Counted from the FIRST
   * signal, not the last: on connect the terminal re-sends up to ~170
   * undelivered events at ~4 a second (ADR-0011, п. 9) — a debounce reset by
   * each of them would hold the search for the whole burst.
   */
  signalDebounceMs: number;
  /**
   * The stream announced a number the search did not find: the terminal
   * writes its log a moment after it sends the event. Searched again after
   * each of these pauses; after the last the safety poll takes over.
   */
  lateLogRetryMs: readonly number[];
  /**
   * A hole is judged a loss by a second search at least this long after the
   * first one saw it (ADR-0016, п. 4). Searches driven by the stream come
   * 0.3–0.5 s apart; "the same hole in the next search" would then declare
   * lost an event the terminal writes a second late. 10 s is the spacing the
   * rule was made with (the poll of step 100).
   */
  holeConfirmMs: number;
  /**
   * Events waiting above a hole in one search, at most. A hole followed by
   * this many events is not an out-of-order second: the search stops and the
   * hole is judged as at the end of a search (ADR-0016) — memory on a Pi
   * stays bounded when a long-offline terminal's ring overwrote the cursor.
   */
  holeBufferLimit: number;
};

export const DEFAULT_DEVICE_EVENT_SETTINGS: DeviceEventSettings = {
  pollIntervalMs: 10_000,
  safetyPollIntervalMs: 5 * 60_000,
  signalDebounceMs: 300,
  lateLogRetryMs: [500, 1_000, 2_000],
  holeConfirmMs: 10_000,
  holeBufferLimit: 3_000,
};

/**
 * `maxResults` when the capabilities did not say. 30 is what the terminal
 * gives at most whatever is asked (recon В4); asking more is harmless —
 * paging goes by what came back.
 */
const FALLBACK_PAGE_SIZE = 30;

/** 0x1/0x40b, 0x1/0x442 — the terminal had no memory for offline events: some are lost ON the device. */
const STORAGE_ALARM_MAJOR = 0x1;
const STORAGE_ALARM_MINORS: ReadonlySet<number> = new Set([0x40b, 0x442]);

/** `employeeNo` as we write it: `String(terminal_no)` — no sign, no leading zeros, an int4. */
const TERMINAL_NO = /^[1-9]\d{0,9}$/;
const TERMINAL_NO_MAX = 2_147_483_647;

type StatusError = { code: ErrorCode; params: Record<string, string> };

/**
 * A hole seen at the end of a search: the cursor stopped at `cursor`, events
 * up to `maxSeen` were above it. Seen again at the same place by the next
 * search, the missing numbers below `maxSeen` are declared lost.
 */
type HoleObservation = { epoch: number; cursor: bigint; maxSeen: bigint; at: number };

/** An event taken by the window; `event: null` — a number without a usable code: passed, not stored. */
type Received = { event: NormalizedAcsEvent | null };

type Entry = {
  /** The device as of the last tick, while it is readable and online; `null` — signals are dropped. */
  device: RuntimeDevice | null;
  running: Promise<void> | null;
  nextAt: number;
  /** The event stream is open: polling is the safety poll (step 101). */
  streamLive: boolean;
  /** The greatest number the stream announced that no search has found yet. */
  signaled: bigint | null;
  /** A signal came during a search: one more search after it. */
  again: boolean;
  /** Late-log retries spent on `signaled`. */
  lateRetries: number;
  /** A search due later (debounce, retry, hole check); one at a time. */
  timer: { handle: ReturnType<typeof setTimeout>; dueAt: number; fired: Promise<void>; fire: () => void } | null;
  /** `onlineSince` of the connection the reset probe was made for (`undefined` — none yet). */
  probedFor: number | null | undefined;
  hole: HoleObservation | null;
  /** A failure streak is logged once. */
  failing: boolean;
  lastFetchAt: number | null;
  error: StatusError | null;
  /** Time of the latest «no memory for offline events» the terminal reported. */
  storageAlarmAt: Date | null;
  /**
   * The log is read completely up to this instant: the start of the last
   * search that left no hole (ADR-0024 — only then may a passage be judged
   * abandoned). `null` — no such search since the server started.
   */
  completeUntil: Date | null;
  /** A passage waits for its door until then: a search is due by that time (ADR-0024). */
  confirmDueAt: Date | null;
};

/** What ingestion knows about a device, in memory — for health (step 125). */
export type DeviceEventIngestStatus = {
  lastFetchAt: string | null;
  error: { code: ErrorCode; message: string } | null;
  storageAlarmAt: string | null;
};

type Search = { device: RuntimeDevice; client: IsapiClient; lane: DeviceLane; pageSize: number };

/**
 * Mutable position of one run: the cursor as committed, and the latest event time.
 * `catchUpUntil` — the border of a known terminal's catch-up (step 221, `continueCursor`); `null` — none.
 */
type Position = CursorPosition & { lastEventAt: Date | null; catchUpUntil: bigint | null };

/** The cursor moved under us (a replacement began a new epoch): the page is rolled back, the next poll re-reads. */
class CursorMovedError extends Error {
  constructor() {
    super('Event cursor moved during ingestion');
  }
}

/**
 * Event ingestion by cursor (step 100; stage2 plan, «События устройств»;
 * ADR-0016). The ONLY writer of terminal events into the journal `events`
 * (ADR-0023): the terminal's log is
 * searched with `beginSerialNo = cursor + 1`, a page is one lane task and one
 * transaction (rows + cursor), so a stop at any point loses nothing and a
 * page read twice adds nothing.
 *
 * - The cursor is the contiguous prefix of the numbers received
 *   (ContiguousWindow): the log comes sorted by time, not by number.
 * - A hole that is still there at the end of a second search is a loss on
 *   the terminal (ring overwritten): `device.eventsGap`, the cursor goes
 *   through it.
 * - On each connection: the log still reaches the cursor, or it was reset —
 *   a new epoch from 0, `device.eventLogReset`.
 * - Adoption: the first cursor is the terminal's latest event, history is not
 *   loaded. Replacement: a new epoch resuming by time from its detection
 *   (DeviceConnections writes it with the quarantine).
 * - «No memory for offline events» codes are kept in memory for health.
 *
 * Only adopted devices are read: a terminal not adopted may carry people of
 * another numbering, and their passages would be put on our employees.
 *
 * When to search (step 101): on each connection, on a signal of the event
 * stream (DeviceEventStreams → `signal`), and by the poll — every 10 s without
 * a stream, every 5 min (the safety poll) while it is live.
 *
 * Every exchange goes through the device's lane at the `events` priority and
 * outside a transaction (AGENTS.md, «Устройства», п. 2, 4); database work is
 * under the devices' semaphore.
 */
@Injectable()
export class DeviceEvents {
  private readonly logger = new Logger(DeviceEvents.name);
  private readonly entries = new Map<string, Entry>();
  private readonly work = new BackgroundWork();

  constructor(
    private readonly prisma: PrismaService,
    private readonly devices: DevicesRepository,
    private readonly repository: DeviceEventsRepository,
    private readonly personas: PersonasRepository,
    private readonly partitions: EventsPartitionService,
    private readonly archive: EventsArchiveState,
    private readonly audit: AuditWriter,
    private readonly domainEvents: DomainEventsService,
    @Inject(OUTBOX_POKER) private readonly outbox: OutboxPoker,
    private readonly lanes: DeviceLanes,
    private readonly clients: DeviceClients,
    private readonly connections: DeviceConnections,
    private readonly clocks: DeviceClocks,
    private readonly trust: ClockTrust,
    private readonly semaphores: DeviceSemaphores,
    private readonly transientEvents: TransientEventsPublisher,
    private readonly confirmations: PassageConfirmations,
    @Inject(DEVICE_EVENT_SETTINGS) private readonly settings: DeviceEventSettings,
  ) {}

  /**
   * One supervisor tick: starts the fetch of every online adopted device that
   * is due — a new connection (the reset probe) or the poll interval — and
   * returns at once. Tests wait with `whenIdle()`.
   */
  maintain(devices: readonly RuntimeDevice[], now: number = Date.now()): void {
    const ids = new Set(devices.map((device) => device.id));
    for (const [id, entry] of this.entries) {
      if (ids.has(id)) continue;
      this.cancelTimer(entry);
      this.entries.delete(id);
    }

    for (const device of devices) {
      const onlineSince = fetchable(device) ? this.connections.onlineSince(device.id) : null;
      if (onlineSince === null) {
        // Signals still in flight for it are dropped (trigger); the entry
        // itself stays — its hole sighting and alarms survive a short drop.
        const known = this.entries.get(device.id);
        if (known) {
          known.device = null;
          this.cancelTimer(known);
        }
        continue;
      }
      const entry = this.entryOf(device.id);
      entry.device = device;
      if (entry.running) continue;
      if (entry.probedFor === onlineSince && now < entry.nextAt) continue;
      this.start(entry, () => this.fetch(device, entry));
    }
  }

  /**
   * Reads the device's log up to its end now (tests; later steps' "read now").
   * Waits for a fetch already running, then runs its own. Errors other than
   * the device's are thrown.
   */
  async fetchOnce(deviceId: string): Promise<void> {
    const device = await this.semaphores.database.use(() => this.devices.findRuntimeDevice(this.prisma, deviceId));
    if (!device || !fetchable(device)) return;
    const entry = this.entryOf(deviceId);
    while (entry.running) await entry.running.catch(() => undefined);
    const started = this.work.run(() => this.fetch(device, entry));
    if (!started) return;
    await this.track(entry, started);
  }

  /**
   * The terminal's latest event number now — the border of a known terminal's
   * catch-up, read by the adoption after its work on the terminal (step 221).
   * Through the lane, outside a transaction; the device need not be adopted.
   */
  async newestSerialNoOf(device: RuntimeDevice): Promise<bigint> {
    return this.newestSerialNo({
      device,
      client: this.clients.clientOf(device),
      lane: this.lanes.laneOf(device.id),
      pageSize: device.capabilities?.eventPageSize ?? FALLBACK_PAGE_SIZE,
    });
  }

  /** No search running and none due by a signal, retry or hole check (tests). */
  async whenIdle(): Promise<void> {
    for (;;) {
      const waits = [...this.entries.values()].flatMap((entry) => [
        ...(entry.running ? [entry.running] : []),
        ...(entry.timer ? [entry.timer.fired] : []),
      ]);
      if (waits.length === 0) return;
      await Promise.allSettled(waits);
    }
  }

  /** Drops the searches due later and waits for those in flight, at most `deadlineMs` (DeviceSupervisor shutdown). */
  shutdown(deadlineMs: number): Promise<boolean> {
    const stopped = this.work.stop({ deadlineMs });
    for (const entry of this.entries.values()) this.cancelTimer(entry);
    return stopped;
  }

  /**
   * The event stream announced an event (step 101; plan, «События
   * устройств»): a search after `signalDebounceMs`, one in flight per device —
   * a signal during a search asks for one more after it. The stream is only
   * the signal: what is written is what the search finds (ADR-0016, п. 1).
   * `serialNo` — the number the event got in the log, when the stream gave it:
   * a search that does not find it is repeated (the log is written late).
   */
  signal(deviceId: string, serialNo: bigint | null): void {
    const entry = this.entries.get(deviceId);
    // Not readable or not online as of the last tick: nothing to search.
    if (!entry?.device || this.work.isStopped) return;
    if (serialNo !== null && (entry.signaled === null || serialNo > entry.signaled)) entry.signaled = serialNo;
    entry.lateRetries = 0;
    if (entry.running) {
      entry.again = true;
      return;
    }
    this.schedule(entry, this.settings.signalDebounceMs);
  }

  /**
   * The event stream of the device opened or closed (DeviceEventStreams).
   * Open — the poll becomes the safety poll, counted from now: what happened
   * before the stream opened, the terminal re-sends in it (ADR-0011, п. 9),
   * and the opening itself is an event in its log. Closed — back to the
   * poll, no later than a poll interval from now: events of the moment the
   * stream broke reached no one.
   */
  streamChanged(deviceId: string, live: boolean): void {
    const entry = this.entryOf(deviceId);
    entry.streamLive = live;
    const now = Date.now();
    entry.nextAt = live
      ? Math.max(entry.nextAt, now + this.settings.safetyPollIntervalMs)
      : Math.min(entry.nextAt, now + this.settings.pollIntervalMs);
  }

  statusOf(deviceId: string): DeviceEventIngestStatus | null {
    const entry = this.entries.get(deviceId);
    if (!entry) return null;
    return {
      lastFetchAt: entry.lastFetchAt === null ? null : new Date(entry.lastFetchAt).toISOString(),
      error: entry.error === null ? null : { code: entry.error.code, message: formatErrorMessage(entry.error.code, entry.error.params) },
      storageAlarmAt: entry.storageAlarmAt?.toISOString() ?? null,
    };
  }

  private start(entry: Entry, job: () => Promise<void>): void {
    const started = this.work.run(async () => {
      try {
        await job();
        if (entry.failing) this.logger.log('Device event ingestion recovered');
        entry.failing = false;
      } catch (error) {
        // Not the device (handled in fetch): the database. Retried on the
        // next poll; one line per failure streak, not per poll.
        if (!entry.failing) {
          this.logger.error('Device event ingestion failed', error instanceof Error ? error.stack : String(error));
        }
        entry.failing = true;
      }
    });
    if (started) void this.track(entry, started);
  }

  private async track(entry: Entry, started: Promise<void>): Promise<void> {
    const tracked = started.finally(() => {
      if (entry.running === tracked) entry.running = null;
      // After `running` is cleared: a search it schedules must be free to start.
      this.afterSearch(entry);
    });
    entry.running = tracked;
    await tracked;
  }

  /**
   * What the search just finished leaves due: another one for a signal that
   * came during it; a retry while the announced number is not in the log yet
   * (0.5 / 1 / 2 s — then the safety poll takes over); a check of a hole
   * once it is old enough to be judged. Only while the stream is live: the
   * poll alone searches every 10 s anyway.
   */
  private afterSearch(entry: Entry): void {
    if (this.work.isStopped || entry.device === null) return;
    if (entry.again) {
      entry.again = false;
      this.schedule(entry, this.settings.signalDebounceMs);
      return;
    }
    if (entry.signaled !== null) {
      const delay = this.settings.lateLogRetryMs[entry.lateRetries];
      if (delay !== undefined) {
        entry.lateRetries += 1;
        this.schedule(entry, delay);
        return;
      }
      // Not written within the retries: a hole of the log now, judged by the rule of holes.
      entry.signaled = null;
      entry.lateRetries = 0;
    }
    if (entry.hole !== null && entry.streamLive) {
      this.schedule(entry, Math.max(0, entry.hole.at + this.settings.holeConfirmMs - Date.now()));
    }
    // A passage waiting for its door: a search once its window is over, or it
    // would wait for the next event or the 5-minute safety poll (ADR-0024).
    if (entry.confirmDueAt !== null) this.schedule(entry, Math.max(0, entry.confirmDueAt.getTime() - Date.now()));
  }

  /**
   * A search `delayMs` from now. One timer per device: the earlier of the two
   * serves both — a signal must not wait behind a hole check due in 10 s.
   */
  private schedule(entry: Entry, delayMs: number): void {
    const dueAt = Date.now() + delayMs;
    if (entry.timer) {
      if (entry.timer.dueAt <= dueAt) return;
      this.cancelTimer(entry);
    }
    let fire!: () => void;
    const fired = new Promise<void>((resolve) => {
      fire = resolve;
    });
    const handle = setTimeout(() => {
      entry.timer = null;
      this.trigger(entry);
      fire();
    }, delayMs);
    entry.timer = { handle, dueAt, fired, fire };
  }

  private cancelTimer(entry: Entry): void {
    if (!entry.timer) return;
    clearTimeout(entry.timer.handle);
    entry.timer.fire();
    entry.timer = null;
  }

  private trigger(entry: Entry): void {
    const device = entry.device;
    if (device === null || this.work.isStopped) {
      entry.signaled = null;
      entry.again = false;
      return;
    }
    if (entry.running) {
      entry.again = true;
      return;
    }
    this.start(entry, () => this.fetch(device, entry));
  }

  private async fetch(device: RuntimeDevice, entry: Entry): Promise<void> {
    entry.nextAt = Date.now() + (entry.streamLive ? this.settings.safetyPollIntervalMs : this.settings.pollIntervalMs);
    let client: IsapiClient;
    try {
      client = this.clients.clientOf(device);
    } catch {
      // Password under another PIN_MASTER_KEY: DeviceConnections reports it.
      return;
    }
    const search: Search = {
      device,
      client,
      lane: this.lanes.laneOf(device.id),
      pageSize: device.capabilities?.eventPageSize ?? FALLBACK_PAGE_SIZE,
    };
    try {
      await this.ingest(search, entry);
      entry.lastFetchAt = Date.now();
      entry.error = null;
    } catch (error) {
      await this.handleFetchError(device, entry, error);
      return;
    }
    // After the search: what it wrote may confirm a passage or close its window (ADR-0024).
    entry.confirmDueAt = await this.confirmations.evaluate(device, entry.completeUntil);
  }

  private async handleFetchError(device: RuntimeDevice, entry: Entry, error: unknown): Promise<void> {
    if (error instanceof CursorMovedError) return;
    if (!(error instanceof IsapiError)) throw error;
    // Shutdown cut the request: nothing is known.
    if (error.kind === 'aborted' && this.work.isStopped) return;
    if (error.kind === 'authFailed') {
      // One refusal stops every client of the device; whoever got it records it (ADR-0012).
      await this.connections.recordAuthFailure(device);
      return;
    }
    // Anything else: the connection state machine judges the line; the
    // fetch is repeated on the next poll from the committed cursor.
    const reason = toDeviceException(error, { id: device.id, name: device.name, address: addressOf(device) });
    entry.error = { code: reason.code, params: stringParams(reason.params) };
  }

  private async ingest(search: Search, entry: Entry): Promise<void> {
    const { device } = search;
    const row = await this.db(() => this.repository.findCursor(this.prisma, device.id));
    const onlineSince = this.connections.onlineSince(device.id);

    if (row === null) {
      // Adoption: from the terminal's latest event on, no history (its
      // numbers belong to whoever ran the terminal before).
      const head = await this.newestSerialNo(search);
      await this.db(() => this.repository.createCursor(this.prisma, device.id, head));
      entry.probedFor = onlineSince;
      // Announced before adoption: history, not ours to read.
      if (entry.signaled !== null && entry.signaled <= head) entry.signaled = null;
      return;
    }

    const position: Position = {
      epoch: row.epoch,
      lastSerialNo: row.lastSerialNo,
      lastEventAt: row.lastEventAt,
      catchUpUntil: row.catchUpUntilSerialNo,
    };

    if (row.resumeFrom !== null) {
      // A replaced terminal: its first event since the replacement was detected.
      const first = await this.firstSerialNoSince(search, row.resumeFrom);
      // Nothing yet: asked again next poll — setting the cursor to the head
      // now could skip an event written between the two questions.
      if (first === null) return;
      const moved = await this.db(() =>
        this.repository.moveCursor(this.prisma, device.id, position, { lastSerialNo: first - 1n }),
      );
      if (!moved) throw new CursorMovedError();
      position.lastSerialNo = first - 1n;
      entry.hole = null;
    }

    if (entry.probedFor !== onlineSince) {
      // Once per connection (stage2 plan, «При каждом подключении»). Not the
      // newest event by time — after a clock jump the newest by time is not
      // the greatest number — but "is anything numbered at or above the
      // cursor still there": a reset log restarts below it.
      if (position.lastSerialNo > 0n && !(await this.existsFrom(search, position.lastSerialNo))) {
        await this.resetEpoch(device, position);
        entry.hole = null;
      }
      entry.probedFor = onlineSince;
    }

    await this.readLog(search, entry, position);
  }

  /** The search from the cursor to the end of the log, page by page. */
  private async readLog(search: Search, entry: Entry, position: Position): Promise<void> {
    const startedAt = Date.now();
    const window = new ContiguousWindow<Received>(position.lastSerialNo);
    const cond = serialRangeCond(position.lastSerialNo + 1n, search.pageSize);
    const searchId = randomUUID();
    let offset = 0;
    // Asked once per search: a partition added by the catch-up is newer, not older.
    const oldestPartitionStart = (await this.partitions.oldestPartitionStart()) ?? new Date(0);

    for (;;) {
      const page = await this.searchPage(search, searchId, offset, cond);
      const context: AcsEventContext = {
        receivedAt: new Date(),
        deviceOffsetMinutes: this.clocks.utcOffsetOf(search.device.id),
        oldestPartitionStart,
        serverClockTrusted: this.trust.state().trusted,
      };
      for (const item of page.items) {
        const result = normalizeAcsEvent(item, context);
        if (result.ok) window.add(result.event.serialNo, { event: result.event });
        else if (result.reason === 'code') window.add(result.serialNo, { event: null });
        // Without a readable number the event cannot be placed: its number,
        // if the terminal had one, shows up as a hole.
      }
      const drained = window.drain();
      if (drained.length > 0) await this.commit(search.device, entry, position, window.cursor, drained, null);
      if (!page.more || window.pendingCount > this.settings.holeBufferLimit) break;
      offset += page.items.length;
    }

    // Before the holes are settled: a number declared lost is not "found".
    if (entry.signaled !== null && window.holds(entry.signaled)) {
      entry.signaled = null;
      entry.lateRetries = 0;
    }
    await this.settleHoles(search.device, entry, position, window, startedAt);
    // Nothing missing below the cursor: whatever the terminal had logged by the start is read.
    if (entry.hole === null) entry.completeUntil = new Date(startedAt);
  }

  /**
   * Numbers still missing below what was received. The same hole at the same
   * cursor in two searches in a row is a loss on the terminal — not an event
   * written a moment late — and the cursor goes through it (ADR-0011, п. 7).
   * Only numbers up to what the FIRST sighting saw are declared: holes that
   * appeared since get their own second look.
   *
   * "Two searches in a row" also means two searches at least `holeConfirmMs`
   * apart (step 101): the stream makes searches follow each other within a
   * second, faster than the terminal may write its log. A younger sighting
   * is kept as it was — its time and extent — for the search that can judge it.
   */
  private async settleHoles(
    device: RuntimeDevice,
    entry: Entry,
    position: Position,
    window: ContiguousWindow<Received>,
    searchedAt: number,
  ): Promise<void> {
    const seen = entry.hole;
    const samePlace = seen !== null && seen.epoch === position.epoch && seen.cursor === window.cursor;
    if (samePlace && searchedAt - seen.at < this.settings.holeConfirmMs) return;
    if (samePlace) {
      while (window.minPending !== null && window.minPending <= seen.maxSeen) {
        const gap = window.skipHole()!;
        // Drain before reading the cursor: it is the drain that moves it.
        const drained = window.drain();
        await this.commit(device, entry, position, window.cursor, drained, gap);
      }
    }
    entry.hole =
      window.maxPending === null
        ? null
        : { epoch: position.epoch, cursor: window.cursor, maxSeen: window.maxPending, at: searchedAt };
  }

  /**
   * One page: its stored rows and the cursor in one transaction; with the
   * journal entry of a gap when the cursor goes through one. Partitions for
   * the rows' months are made before (ADR-0015, п. 4: DDL locks the parent).
   */
  private async commit(
    device: RuntimeDevice,
    entry: Entry,
    position: Position,
    cursor: bigint,
    received: readonly Received[],
    gap: { from: bigint; to: bigint } | null,
  ): Promise<void> {
    const events = received.flatMap((item) => (item.event ? [item.event] : []));
    // Noise (our stream's arm/disarm, «lock opened» next to the passage) moves
    // the cursor but is not kept — the catalog decides (step 99).
    const stored = events.filter((event) => describeAccessEvent(event.major, event.minor).storedByDefault);
    await this.partitions.ensurePartitionsFor(stored.map((event) => event.occurredAt));

    let lastEventAt = position.lastEventAt;
    for (const event of events) if (lastEventAt === null || event.occurredAt > lastEventAt) lastEventAt = event.occurredAt;

    const audit: AuditWriteInput | null =
      gap === null
        ? null
        : {
            type: 'device.eventsGap',
            actor: null,
            target: { device },
            params: { name: device.name, from: gap.from.toString(), to: gap.to.toString() },
          };
    let committed: readonly TerminalEventRow[] = [];
    let archived = 0;
    const write = () =>
      this.db(() =>
        this.transaction(audit, async (tx) => {
          const rows = await this.toRows(tx, device, stored, position.catchUpUntil);
          // Late events of a month already in the archive go there (step 234,
          // ADR-0047, п. 13): split by the boundary, both parts in this
          // transaction together with the cursor.
          const current: TerminalEventRow[] = [];
          const late: TerminalEventRow[] = [];
          for (const row of rows) {
            (this.archive.tableFor(row.occurredAt as Date) === 'events_archive' ? late : current).push(row);
          }
          await this.repository.insertEvents(tx, current);
          await this.repository.insertArchivedEvents(tx, late);
          const catchUpDone = position.catchUpUntil !== null && cursor >= position.catchUpUntil;
          const next = { lastSerialNo: cursor, ...(lastEventAt && { lastEventAt }), ...(catchUpDone && { catchUpDone }) };
          if (!(await this.repository.moveCursor(tx, device.id, position, next))) throw new CursorMovedError();
          committed = rows;
          archived = late.length;
        }),
      );
    try {
      await write();
    } catch (error) {
      if (!isMissingJournalPartition(error)) throw error;
      // A month moved between the boundary's read and the insert (step 235):
      // the row's table changed. Reread the boundary and try once more — a
      // second refusal is an error as before.
      await this.archive.refresh();
      await this.partitions.ensurePartitionsFor(stored.map((event) => event.occurredAt));
      await write();
    }
    // One line per page, not per event (SD).
    if (archived > 0) this.logger.debug(`${archived} late events stored in archive`);
    position.lastSerialNo = cursor;
    position.lastEventAt = lastEventAt;
    if (position.catchUpUntil !== null && cursor >= position.catchUpUntil) position.catchUpUntil = null;
    this.noteStorageAlarms(device, entry, events);
    // Step 164: the notification rules see what was committed — after the
    // commit, so a rolled-back page sends nothing. A page read twice gives
    // the same rows again: the router drops repeats.
    if (committed.length > 0) {
      this.domainEvents.emit('journal.committed', { deviceId: device.id, rows: committed.map(toCommittedRow) });
    }
    // After the commit, and only for stored rows (step 103, ADR-0013): the
    // journal's live tail rereads; noise and moves of the cursor alone say
    // nothing new to it. Throttled to one frame a second for all devices.
    if (stored.length > 0) this.transientEvents.publish({ type: 'journal.appended' });
    // Photo control rereads this device's window: a passage or a refusal was written.
    const shownCategories: readonly string[] = ['passage', 'denied'];
    if (stored.some((event) => shownCategories.includes(describeAccessEvent(event.major, event.minor).category))) {
      this.transientEvents.publish({ type: 'photoControl.passage', deviceId: device.id });
    }
    // Step 105: operators with the right get a notification — the signal
    // wakes their reread of fresh door alarms (JournalService).
    if (stored.some((event) => isDoorAlarm(event.major, event.minor))) {
      this.transientEvents.publish({ type: 'journal.doorAlarm', deviceId: device.id });
      // Step 198: the photo control frames the door's window in red.
      this.transientEvents.publish({ type: 'photoControl.doorAlarm', deviceId: device.id });
    }
  }

  /**
   * The log was reset. During the catch-up of a known terminal (step 221) the
   * reset happened while it was out of the system: the new log up to the
   * adoption may be another site's, with its own people under our numbers —
   * the cursor starts at the adoption's border, nothing before it is loaded.
   */
  private async resetEpoch(device: RuntimeDevice, position: Position): Promise<void> {
    const startAt = position.catchUpUntil ?? 0n;
    await this.db(() =>
      this.transaction(
        { type: 'device.eventLogReset', actor: null, target: { device }, params: { name: device.name } },
        async (tx) => {
          if (!(await this.repository.beginResetEpoch(tx, device.id, position, startAt))) throw new CursorMovedError();
        },
      ),
    );
    position.epoch += 1;
    position.lastSerialNo = startAt;
    position.catchUpUntil = null;
  }

  /**
   * A transaction with its journal entry goes through withDomainEvents (the
   * one "after commit" point, ADR-0006); a plain page has no journal entry
   * and nothing to wake.
   */
  private async transaction(audit: AuditWriteInput | null, work: (tx: TransactionClient) => Promise<void>): Promise<void> {
    if (audit === null) {
      await this.prisma.$transaction((tx) => work(tx));
      return;
    }
    await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
      await work(tx);
      await this.audit.write(tx, audit);
      return { result: undefined };
    });
  }

  /**
   * `employeeNo` → the persona (deleted ones included: a passage of someone
   * not yet erased from the terminal is theirs) and the department they are
   * in now — the department at the time of the passage (ADR-0015, п. 8). The
   * name from the device is kept only for someone we do not know.
   *
   * The catch-up of a known terminal (step 221, `catchUpUntil`): up to the
   * border the passages happened while the terminal was out of the system —
   * somebody else may have stood under our number then. Such a passage is the
   * employee's only when the name in the event is the one the system writes
   * (`formatTerminalName`, as the adoption's own check): the terminal puts its
   * `UserInfo.name` into the event (recon samples users/search.json and
   * behavior/acsEvent-*.json, deterministic masking). Otherwise — somebody we
   * do not know, with the terminal's name.
   */
  private async toRows(
    tx: TransactionClient,
    device: RuntimeDevice,
    events: readonly NormalizedAcsEvent[],
    catchUpUntil: bigint | null,
  ): Promise<TerminalEventRow[]> {
    const terminalNos = events.flatMap((event) => {
      const no = terminalNoOf(event.employeeNo);
      return no === null ? [] : [no];
    });
    const personas = await this.personas.findIdsByTerminalNosIncludingDeleted(tx, terminalNos);
    // No name limit — nothing to compare with: a catch-up passage is nobody's.
    const nameMaxBytes = device.capabilities?.nameMaxBytes ?? null;
    // Размещение на момент приёма, не события: истории нет (ADR-0025, п. 6).
    const placement = await this.repository.findPlacement(tx, device.id);
    return events.map((event) => {
      const no = terminalNoOf(event.employeeNo);
      const found = no === null ? undefined : personas.get(no);
      const persona =
        found !== undefined && catchUpUntil !== null && event.serialNo <= catchUpUntil && !sameName(found, event, nameMaxBytes)
          ? undefined
          : found;
      const movement = eventMovement(event.major, event.minor, placement);
      return {
        deviceId: device.id,
        serialNo: event.serialNo,
        occurredAt: event.occurredAt,
        deviceNameSnapshot: device.name,
        major: event.major,
        minor: event.minor,
        personaId: persona?.id ?? null,
        departmentId: persona?.departmentId ?? null,
        employeeNo: event.employeeNo,
        deviceUserName: persona ? null : event.deviceUserName,
        cardNo: event.cardNo,
        verifyMode: event.verifyMode,
        attendanceStatus: event.attendanceStatus,
        doorNo: event.doorNo,
        readerNo: event.readerNo,
        receivedAt: event.receivedAt,
        deviceReportedAt: event.deviceReportedAt,
        fromTerritoryId: movement?.from ?? null,
        toTerritoryId: movement?.to ?? null,
      };
    });
  }

  /** Kept for health (step 125); a new alarm is logged once — a state change, not a line per poll. */
  private noteStorageAlarms(device: RuntimeDevice, entry: Entry, events: readonly NormalizedAcsEvent[]): void {
    for (const event of events) {
      if (event.major !== STORAGE_ALARM_MAJOR || !STORAGE_ALARM_MINORS.has(event.minor)) continue;
      if (entry.storageAlarmAt !== null && event.occurredAt <= entry.storageAlarmAt) continue;
      entry.storageAlarmAt = event.occurredAt;
      this.logger.warn(`Device ${device.id}: the terminal reports no memory for offline events (serial ${event.serialNo})`);
    }
  }

  /** The greatest number among the newest events by time; 0 — the log is empty. */
  private async newestSerialNo(search: Search): Promise<bigint> {
    const page = await this.searchPage(search, randomUUID(), 0, newestCond(search.pageSize));
    let head = 0n;
    for (const item of page.items) {
      const serialNo = rawSerialNo(item);
      if (serialNo !== null && serialNo > head) head = serialNo;
    }
    return head;
  }

  /** The lowest number among the first events at or after `since`; `null` — none yet. */
  private async firstSerialNoSince(search: Search, since: Date): Promise<bigint | null> {
    const page = await this.searchPage(search, randomUUID(), 0, sinceCond(since, search.pageSize));
    let first: bigint | null = null;
    for (const item of page.items) {
      const serialNo = rawSerialNo(item);
      if (serialNo !== null && (first === null || serialNo < first)) first = serialNo;
    }
    return first;
  }

  private async existsFrom(search: Search, serialNo: bigint): Promise<boolean> {
    const page = await this.searchPage(search, randomUUID(), 0, existsFromCond(serialNo));
    return page.items.length > 0 || page.totalMatches > 0;
  }

  private async searchPage(search: Search, searchId: string, offset: number, cond: AcsEventCond): Promise<AcsEventPage> {
    const response = await search.lane.run('events', ({ signal }) =>
      search.client.request({
        method: 'POST',
        path: ACS_EVENT_PATH,
        body: searchBody(searchId, offset, cond),
        contentType: 'application/json',
        signal,
      }),
    );
    const page = parseAcsEventPage(response.json());
    if (page === null) {
      throw new IsapiError({ kind: 'badResponse', errorClass: 'device', method: 'POST', path: stripQuery(ACS_EVENT_PATH) });
    }
    return page;
  }

  private db<T>(work: () => Promise<T>): Promise<T> {
    return this.semaphores.database.use(work);
  }

  private entryOf(deviceId: string): Entry {
    let entry = this.entries.get(deviceId);
    if (!entry) {
      entry = {
        device: null,
        running: null,
        nextAt: 0,
        streamLive: false,
        signaled: null,
        again: false,
        lateRetries: 0,
        timer: null,
        probedFor: undefined,
        hole: null,
        failing: false,
        lastFetchAt: null,
        error: null,
        storageAlarmAt: null,
        completeUntil: null,
        confirmDueAt: null,
      };
      this.entries.set(deviceId, entry);
    }
    return entry;
  }
}

/**
 * Read only from an adopted terminal the runtime talks to: enabled,
 * configured, password not refused, not in quarantine.
 */
export function fetchable(device: RuntimeDevice): boolean {
  return (
    device.adoptionState === 'adopted' && device.enabled && connectionGap(device) === null && device.authFailedAt === null
  );
}

/** `toRows` gives dates as `Date` and absent values as `null`; the Prisma input type is wider. */
function toCommittedRow(row: TerminalEventRow): CommittedTerminalRow {
  const occurredAt = new Date(row.occurredAt!);
  const deviceReportedAt = row.deviceReportedAt ? new Date(row.deviceReportedAt) : null;
  return {
    occurredAt,
    serialNo: row.serialNo,
    major: row.major,
    minor: row.minor,
    personaId: row.personaId ?? null,
    departmentId: row.departmentId ?? null,
    fromTerritoryId: row.fromTerritoryId,
    toTerritoryId: row.toTerritoryId,
    cardNo: row.cardNo ?? null,
    deviceUserName: row.deviceUserName ?? null,
    receivedAt: row.receivedAt,
    photoKey: passagePhotoKeyOfRow({ deviceId: row.deviceId, serialNo: row.serialNo, occurredAt, deviceReportedAt }),
  };
}

/** The event's name is the one the system writes for this persona on this terminal (step 221). */
function sameName(persona: TerminalNoPersona, event: NormalizedAcsEvent, nameMaxBytes: number | null): boolean {
  return nameMaxBytes !== null && event.deviceUserName !== null && formatTerminalName(persona, nameMaxBytes) === event.deviceUserName;
}

function terminalNoOf(employeeNo: string | null): number | null {
  if (employeeNo === null || !TERMINAL_NO.test(employeeNo)) return null;
  const number = Number(employeeNo);
  return number <= TERMINAL_NO_MAX ? number : null;
}

function stringParams(params: Readonly<Record<string, unknown>> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(params ?? {})) out[key] = String(value);
  return out;
}
