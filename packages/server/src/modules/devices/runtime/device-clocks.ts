import { Inject, Injectable } from '@nestjs/common';
import {
  formatClockCorrection,
  formatErrorMessage,
  type DeviceClockOutcome,
  type DeviceClockStatus,
  type ErrorCode,
  type ServerClockStatus,
} from '@reflex/shared';
import type { User } from '../../../../generated/prisma/client';
import { DomainEventsService } from '../../../common/events/domain-events.service';
import { OUTBOX_POKER, type OutboxPoker } from '../../../common/events/outbox-poker';
import { withDomainEvents } from '../../../common/events/with-domain-events';
import { PrismaService } from '../../../database/prisma.service';
import { AuditWriter } from '../../audit/audit.writer';
import { TransientEventsPublisher } from '../../sse/transient-events.publisher';
import { addressOf } from '../connection/device-clients';
import { toDeviceException } from '../connection/device-errors';
import type { RuntimeDevice } from '../devices.repository';
import type { IsapiClient } from '../isapi/isapi-client';
import { IsapiError } from '../isapi/isapi-errors';
import { parseIsapiDateTime, wallClockToInstant } from '../isapi/time';
import type { DeviceLane } from './device-lane';
import { ClockTrust } from './clock-trust';
import { buildTimeUpdate, clockNeedsUpdate, median, readDeviceTime, serverUtcOffsetMinutes } from './device-time';
import { DeviceSemaphores } from './semaphore';

/** DI token of the clock thresholds (plan, «Эксплуатация»: constants with DI tokens). */
export const DEVICE_CLOCK_SETTINGS = Symbol('DEVICE_CLOCK_SETTINGS');

export type DeviceClockSettings = {
  /** An online terminal's clock is checked this often (plan: "раз в час"). */
  checkIntervalMs: number;
  /** Off by more — set (plan: "> 3 с"). */
  maxSkewMs: number;
  /** A correction this large goes to the journal (plan: "> 1 мин"); smaller ones — SD wear for nothing. */
  auditSkewMs: number;
  /** Median of the terminals off by more — «похоже, неверно время сервера» (plan: "> 2 мин"). */
  suspectSkewMs: number;
  /**
   * A heartbeat off by more than `maxSkewMs` brings the check forward, but not
   * sooner than this after the previous one: a heartbeat that lies (late,
   * delayed on the line) costs one `GET System/time` a minute, not one per heartbeat.
   */
  heartbeatRecheckMinMs: number;
};

export const DEFAULT_DEVICE_CLOCK_SETTINGS: DeviceClockSettings = {
  checkIntervalMs: 60 * 60_000,
  maxSkewMs: 3_000,
  auditSkewMs: 60_000,
  suspectSkewMs: 2 * 60_000,
  heartbeatRecheckMinMs: 60_000,
};

/** The server's clock. A DI token: tests move the offset without touching process.env.TZ. */
export const SERVER_CLOCK = Symbol('SERVER_CLOCK');

export type ServerClock = {
  now(): number;
  utcOffsetMinutes(at: number): number;
};

export const SYSTEM_SERVER_CLOCK: ServerClock = {
  now: () => Date.now(),
  utcOffsetMinutes: serverUtcOffsetMinutes,
};

const TIME_PATH = '/ISAPI/System/time';

type Entry = {
  outcome: DeviceClockOutcome;
  checkedAt: number;
  deviceTime: number | null;
  skewMs: number | null;
  /**
   * How far the terminal is off NOW: 0 after a correction, the measured skew
   * when nothing was set. Feeds the «похоже, неверно время сервера» median —
   * corrected terminals agree with the server by construction.
   */
  residualMs: number | null;
  timeMode: string | null;
  utcOffsetMinutes: number | null;
  correctedAt: number | null;
  error: { code: ErrorCode; params: Record<string, string> } | null;
  /** The server's offset at the check: another offset now — set again at once. */
  serverOffset: number;
  nextAt: number;
};

/**
 * Device clocks (step 97; stage2 plan, «Время»; ADR-0014). The server is the
 * source of time: on connect and hourly the terminal's clock is compared with
 * the middle of the request; off by more than 3 s, another zone, DST rules —
 * `PUT /ISAPI/System/time` with `manual` mode, the time and the server's fixed
 * current offset. Only when the server's clock is trusted (ClockTrust);
 * otherwise the skew is only recorded.
 *
 * DeviceConnections calls `check` inside its attempts (on connect, and when
 * `due` for an online device), so a device has one attempt in flight at a time
 * and a network failure of the check is a connection failure like any other.
 * A refusal of the terminal (`status`) is not — it is shown in the time block.
 *
 * Between the hourly checks the event stream's heartbeats (every ~10 s) carry
 * the terminal's clock: one off by more than 3 s makes the check due at once
 * (`noteHeartbeat`). An hour is too long for the hardware — the test terminal
 * drifts ~12 s an hour. The heartbeat only brings the check forward: whole
 * seconds and a delivery delay are too rough to set a clock by, the check's
 * round trip is not.
 *
 * State is memory only (plan, principle 3); the database gets the journal
 * entry of a large correction.
 */
@Injectable()
export class DeviceClocks {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditWriter,
    private readonly domainEvents: DomainEventsService,
    @Inject(OUTBOX_POKER) private readonly outbox: OutboxPoker,
    private readonly semaphores: DeviceSemaphores,
    private readonly trust: ClockTrust,
    private readonly transientEvents: TransientEventsPublisher,
    @Inject(DEVICE_CLOCK_SETTINGS) private readonly settings: DeviceClockSettings,
    @Inject(SERVER_CLOCK) private readonly clock: ServerClock,
  ) {}

  /**
   * The check is due for an online device: the hour has passed, the server's
   * offset changed, or the clock became trusted while this terminal was left
   * unset. A device never checked is checked by its connect, not here.
   */
  due(deviceId: string, now: number): boolean {
    const entry = this.entries.get(deviceId);
    if (!entry) return false;
    if (now >= entry.nextAt) return true;
    if (this.clock.utcOffsetMinutes(now) !== entry.serverOffset) return true;
    return entry.outcome === 'untrusted' && this.trust.state().trusted;
  }

  /**
   * The terminal's UTC offset from its last clock check; `null` — not read.
   * Event ingestion (step 100) reads a time written without an offset in it.
   */
  utcOffsetOf(deviceId: string): number | null {
    return this.entries.get(deviceId)?.utcOffsetMinutes ?? null;
  }

  /**
   * The terminal's clock from a heartbeat of its event stream (`dateTime`).
   * Off by more than `maxSkewMs` — the check is due on the next tick, at most
   * once per `heartbeatRecheckMinMs`; the check itself decides whether to set.
   * Nothing before the first check (the connect does it) and nothing while
   * the server's clock is untrusted: the check would only record the skew.
   */
  noteHeartbeat(deviceId: string, time: string): void {
    const entry = this.entries.get(deviceId);
    if (!entry || !this.trust.state().trusted) return;
    const parsed = parseIsapiDateTime(time);
    let instant: number | null = null;
    if (parsed?.kind === 'absolute') instant = parsed.instant.getTime();
    else if (parsed?.kind === 'local' && entry.utcOffsetMinutes !== null) {
      instant = wallClockToInstant(parsed.wall, entry.utcOffsetMinutes).getTime();
    }
    if (instant === null) return;
    const now = this.clock.now();
    // Whole seconds, as in `check`: the clock was within [shown, shown + 1 s).
    const skewMs = instant + (instant % 1000 === 0 ? 500 : 0) - now;
    if (Math.abs(skewMs) <= this.settings.maxSkewMs) return;
    entry.nextAt = Math.min(entry.nextAt, Math.max(now, entry.checkedAt + this.settings.heartbeatRecheckMinMs));
  }

  retainOnly(deviceIds: ReadonlySet<string>): void {
    for (const id of this.entries.keys()) if (!deviceIds.has(id)) this.entries.delete(id);
  }

  /** Every terminal is checked on the next tick — after the operator confirmed the server time. */
  recheckAll(): void {
    for (const entry of this.entries.values()) entry.nextAt = 0;
  }

  /**
   * Reads the terminal's clock and sets it if needed. Throws IsapiError only
   * for connection failures (network, timeout, auth); a refusal or an
   * unreadable answer ends as `failed` in the device's time block.
   */
  async check(device: RuntimeDevice, client: IsapiClient, lane: DeviceLane): Promise<void> {
    const started = this.clock.now();
    const previous = this.entries.get(device.id);
    let entry: Entry;
    try {
      const response = await lane.run('settings', ({ signal }) => client.request({ method: 'GET', path: TIME_PATH, signal }));
      const finished = this.clock.now();
      // The terminal read its clock somewhere during the request: the middle
      // is the best guess, off by at most half the round trip.
      const middle = (started + finished) / 2;
      const serverOffset = this.clock.utcOffsetMinutes(finished);
      const root = response.xml();
      const reading = readDeviceTime(root);
      // The terminal writes whole seconds, dropping the fraction: its clock was
      // somewhere in [shown, shown + 1 s). Without the half second every skew
      // would read up to a second "behind".
      const deviceMs = reading.instant === null ? null : reading.instant.getTime() + (reading.instant.getTime() % 1000 === 0 ? 500 : 0);
      entry = {
        outcome: 'inSync',
        checkedAt: finished,
        deviceTime: reading.instant?.getTime() ?? null,
        skewMs: deviceMs === null ? null : Math.round(deviceMs - middle),
        residualMs: null,
        timeMode: reading.timeMode,
        utcOffsetMinutes: reading.zone?.offsetMinutes ?? null,
        correctedAt: previous?.correctedAt ?? null,
        error: null,
        serverOffset,
        nextAt: finished + this.settings.checkIntervalMs,
      };

      if (entry.skewMs === null) {
        // Nothing to compare: do not write a clock we cannot read back (AGENTS.md,
        // «Устройства», п. 10 — odd behaviour is not guessed at).
        entry.outcome = 'failed';
        entry.error = { code: 'device.badResponse', params: { name: device.name, deviceId: device.id } };
      } else if (!this.trust.state().trusted) {
        entry.outcome = 'untrusted';
        entry.residualMs = entry.skewMs;
      } else if (!clockNeedsUpdate(reading, entry.skewMs, serverOffset, this.settings.maxSkewMs)) {
        entry.residualMs = entry.skewMs;
      } else {
        await lane.run('settings', ({ signal }) =>
          // +500 ms: the body carries whole seconds (truncated) — this rounds instead.
          client.request({ method: 'PUT', path: TIME_PATH, body: buildTimeUpdate(root, new Date(this.clock.now() + 500), serverOffset), signal }),
        );
        entry.outcome = 'corrected';
        entry.residualMs = 0;
        entry.correctedAt = this.clock.now();
        if (Math.abs(entry.skewMs) > this.settings.auditSkewMs) await this.writeCorrection(device, entry.skewMs);
      }
    } catch (error) {
      if (!(error instanceof IsapiError) || (error.kind !== 'status' && error.kind !== 'badResponse')) throw error;
      const reason = toDeviceException(error, { id: device.id, name: device.name, address: addressOf(device) });
      const now = this.clock.now();
      entry = {
        outcome: 'failed',
        checkedAt: now,
        deviceTime: null,
        skewMs: null,
        residualMs: null,
        timeMode: null,
        utcOffsetMinutes: null,
        correctedAt: previous?.correctedAt ?? null,
        error: { code: reason.code, params: stringParams(reason.params) },
        serverOffset: this.clock.utcOffsetMinutes(now),
        nextAt: now + this.settings.checkIntervalMs,
      };
    }

    this.entries.set(device.id, entry);
    const changed =
      previous === undefined ||
      previous.outcome !== entry.outcome ||
      previous.error?.code !== entry.error?.code ||
      entry.outcome === 'corrected';
    // The page and the banner re-read on the signal; an hourly «still in sync» is not worth a frame.
    if (changed) this.transientEvents.publish({ type: 'device.statusChanged', deviceId: device.id });
  }

  statusOf(deviceId: string): DeviceClockStatus | null {
    const entry = this.entries.get(deviceId);
    if (!entry) return null;
    return {
      outcome: entry.outcome,
      checkedAt: iso(entry.checkedAt),
      deviceTime: entry.deviceTime === null ? null : iso(entry.deviceTime),
      skewMs: entry.skewMs,
      timeMode: entry.timeMode,
      utcOffsetMinutes: entry.utcOffsetMinutes,
      correctedAt: entry.correctedAt === null ? null : iso(entry.correctedAt),
      error: entry.error === null ? null : { code: entry.error.code, message: formatErrorMessage(entry.error.code, entry.error.params) },
    };
  }

  serverStatus(): ServerClockStatus {
    const now = this.clock.now();
    const trust = this.trust.state();
    const residuals: number[] = [];
    for (const entry of this.entries.values()) if (entry.residualMs !== null) residuals.push(entry.residualMs);
    const devicesMedianSkewMs = median(residuals);
    return {
      trusted: trust.trusted,
      source: trust.source,
      serverTime: iso(now),
      utcOffsetMinutes: this.clock.utcOffsetMinutes(now),
      canConfirm: trust.canConfirm,
      devicesMedianSkewMs,
      suspect: devicesMedianSkewMs !== null && Math.abs(devicesMedianSkewMs) > this.settings.suspectSkewMs,
    };
  }

  /** «Время верное» (devices.manage): trust the clock and set every terminal on the next tick. */
  async confirm(actor: User): Promise<ServerClockStatus> {
    const now = this.clock.now();
    await this.trust.confirm(actor, now, this.clock.utcOffsetMinutes(now));
    this.recheckAll();
    return this.serverStatus();
  }

  private async writeCorrection(device: RuntimeDevice, skewMs: number): Promise<void> {
    await this.semaphores.database.use(() =>
      withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
        await this.audit.write(tx, {
          type: 'device.clockCorrected',
          actor: null,
          target: { device },
          params: { name: device.name, drift: formatClockCorrection(skewMs) },
        });
        return { result: undefined };
      }),
    );
  }
}

function stringParams(params: Readonly<Record<string, unknown>> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(params ?? {})) out[key] = String(value);
  return out;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}
