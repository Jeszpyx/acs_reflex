import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  AppException,
  formatDowntime,
  formatErrorMessage,
  type DeviceConnectionState,
  type DeviceIdentity,
  type DeviceRecordCounts,
  type DeviceStatus,
  type ErrorCode,
} from '@reflex/shared';
import type { Device } from '../../../../generated/prisma/client';
import { BackgroundWork } from '../../../common/lifecycle/background-work';
import { ThrottledLog } from '../../../common/logging/throttled-log';
import { DomainEventsService } from '../../../common/events/domain-events.service';
import { OUTBOX_POKER, type OutboxPoker } from '../../../common/events/outbox-poker';
import { withDomainEvents } from '../../../common/events/with-domain-events';
import { PrismaService } from '../../../database/prisma.service';
import type { TransactionClient } from '../../../database/transaction.types';
import { AuditWriter, type AuditWriteInput } from '../../audit/audit.writer';
import { TransientEventsPublisher } from '../../sse/transient-events.publisher';
import { DevicesRepository, type RuntimeDevice } from '../devices.repository';
import { DeviceEventsRepository } from '../events/device-events.repository';
import type { IsapiClient, IsapiExchange } from '../isapi/isapi-client';
import { ISAPI_TRANSPORT_SETTINGS, type IsapiTransportSettings } from '../isapi/isapi-client';
import { IsapiError } from '../isapi/isapi-errors';
import { certificateFingerprint, fetchPeerCertificate } from '../isapi/peer-certificate';
import { DeviceExchangeLog } from '../diagnostics/device-exchange-log';
import { DeviceClocks } from '../runtime/device-clocks';
import { DeviceLanes } from '../runtime/device-lanes';
import { DeviceSemaphores } from '../runtime/semaphore';
import { DeviceNetworkChanges } from '../settings/device-network-changes';
import { DEVICE_ADDRESS_POLICY, type DeviceAddressPolicy } from './device-address-policy';
import {
  CAPABILITIES_READ_VERSION,
  missingMandatoryFeatures,
  readDeviceCapabilities,
  readRecordCounts,
} from './device-capabilities';
import { modelCheckRefusal } from './device-model-check';
import { driverOf } from '../catalog/device-driver';
import { zktecoDefaultCapabilities } from '../zkteco/zkteco-default-capabilities';
import { ZktecoPushHub } from '../zkteco/zkteco-push-hub';
import { addressOf, connectionGap, connectionKey, DeviceClients, DEFAULT_DEVICE_PORT } from './device-clients';
import { backoffDelayMs, DEVICE_CONNECTION_SETTINGS, type DeviceConnectionSettings } from './device-connection.constants';
import { toDeviceException } from './device-errors';
import { parseDeviceIdentity } from './device-profile';

type StatusError = { code: ErrorCode; params: Record<string, string> };

/** What the runtime remembers about one device between ticks. Memory only (plan, principle 3). */
type Entry = {
  deviceId: string;
  state: DeviceConnectionState;
  /** When `state` began; `null` — before the first result since start. */
  since: number | null;
  error: StatusError | null;
  /** Failed attempts in a row — the backoff exponent. */
  failures: number;
  /** When the next attempt (or liveness check, when online) is due. */
  nextAt: number;
  /** An attempt of this device is in flight: the tick does not start another. */
  busy: boolean;
  /** connectionKey of the row the entry was last worked with. */
  key: string;
  lastSeenAt: number | null;
  /** Start of the current downtime; `null` — on the line. */
  offlineSince: number | null;
  /** «связь потеряна» for this downtime is in the journal (devices.connection_lost_at). */
  lostAudited: boolean;
  /** «связь потеряна» is not journaled before this moment: the downtime is ours (expectDowntime). */
  quietUntil: number;
  /**
   * Online, but the last check failed: the first miss of the streak. The
   * device stays online and is rechecked on the backoff for
   * `offlineGraceMs`; `null` — it answers.
   */
  suspectSince: number | null;
  counts: DeviceRecordCounts | null;
  countsChanged: boolean;
  /** What `device.connectionChanged` last said (step 168); `null` — nothing since start. */
  announcedOnline: boolean | null;
};

/**
 * Why the runtime does not talk to a device at all. The same answer serves
 * the tick (nothing is sent) and the status of a device outside the runtime.
 */
type Blocked = { state: DeviceConnectionState; error: StatusError | null };

/**
 * The connection state machine (step 94; stage2 plan, «Архитектура»,
 * «Состояния связи»): `connecting` → `online` / `offline` (backoff with
 * jitter up to 60 s) / `authFailed` / `identityMismatch` / `unsupported`,
 * plus `unconfigured` and `disabled` from the device row.
 *
 * On every connect: `deviceInfo` (identity), the full capabilities when the
 * firmware changed or the row is missing, the record counters. An online
 * device is checked every `livenessIntervalMs` with one `deviceInfo`, unless
 * its event stream (step 101) or any other exchange brought an answer meanwhile
 * (`noteAlive`); a lost line on any channel brings the check forward
 * (`noteTrouble`). A failed check of an online device is not offline yet: it
 * is rechecked on the backoff for `offlineGraceMs` and stays online (and the
 * same connection) if it answers within it. The later steps hang their
 * own "on connect" work (events, sync) on the same transition. The clock
 * (step 97, DeviceClocks) is checked on connect and hourly within the attempts.
 *
 * The state lives in memory; the database gets only transitions that must
 * survive a restart: the password refusal, the quarantine, the downtime
 * already written to the journal. Every exchange with the device goes through
 * its lane (AGENTS.md, «Устройства», п. 2) and happens outside a transaction
 * (п. 4).
 */
@Injectable()
export class DeviceConnections {
  private readonly logger = new Logger(DeviceConnections.name);
  /** A missed check that did not (yet) make the device offline: per device, rate-limited. */
  private readonly throttled = new ThrottledLog(this.logger);
  private readonly entries = new Map<string, Entry>();
  private readonly work = new BackgroundWork();
  private readonly inFlight = new Set<Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: DevicesRepository,
    private readonly audit: AuditWriter,
    private readonly domainEvents: DomainEventsService,
    @Inject(OUTBOX_POKER) private readonly outbox: OutboxPoker,
    private readonly lanes: DeviceLanes,
    private readonly clients: DeviceClients,
    private readonly semaphores: DeviceSemaphores,
    @Inject(DEVICE_ADDRESS_POLICY) private readonly addressPolicy: DeviceAddressPolicy,
    @Inject(ISAPI_TRANSPORT_SETTINGS) private readonly transport: IsapiTransportSettings,
    @Inject(DEVICE_CONNECTION_SETTINGS) private readonly settings: DeviceConnectionSettings,
    private readonly transientEvents: TransientEventsPublisher,
    private readonly clocks: DeviceClocks,
    private readonly eventCursors: DeviceEventsRepository,
    private readonly networkChanges: DeviceNetworkChanges,
    private readonly zktecoPush: ZktecoPushHub,
    exchanges: DeviceExchangeLog,
  ) {
    exchanges.listen((deviceId, exchange, at) => this.observe(deviceId, exchange, at));
  }

  /**
   * One supervisor tick over the runtime devices: starts what is due and
   * returns at once — a slow terminal must not hold up the tick of the others.
   * Tests wait for the started work with `whenIdle()`.
   */
  maintain(devices: readonly RuntimeDevice[], now: number = Date.now()): void {
    const ids = new Set(devices.map((device) => device.id));
    for (const id of this.entries.keys()) if (!ids.has(id)) this.entries.delete(id);
    this.clients.retainOnly(ids);
    this.zktecoPush.retainOnly(new Set(devices.filter((device) => driverOf(device) === 'zkteco').map((device) => device.id)));
    this.clocks.retainOnly(ids);

    for (const device of devices) this.maintainOne(device, now);
  }

  /** Resolves when no attempt is in flight — for tests and callers after `maintain`. */
  async whenIdle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  /** Waits for the attempts in flight, at most `deadlineMs` (DeviceSupervisor shutdown). */
  shutdown(deadlineMs: number): Promise<boolean> {
    return this.work.stop({ deadlineMs });
  }

  /**
   * When the device came online; `null` — it is not. A new value is a new
   * connection: event ingestion (step 100) probes the terminal's log for a
   * reset on each one.
   */
  onlineSince(deviceId: string): number | null {
    const entry = this.entries.get(deviceId);
    return entry?.state === 'online' ? entry.since : null;
  }

  /**
   * The terminal's record counters as read on the device's last connect;
   * `null` — not connected since start. The deep reconcile (step 117) compares
   * them with what the system wrote.
   */
  recordCountsOf(deviceId: string): DeviceRecordCounts | null {
    return this.entries.get(deviceId)?.counts ?? null;
  }

  /**
   * The device's event stream brought data (step 101): the device is on the
   * line, and the `deviceInfo` liveness check is put off by a whole interval.
   * While heartbeats flow (every 10 s), that check never comes due; when the
   * stream dies, it is back within `livenessIntervalMs`.
   */
  noteAlive(deviceId: string, at: number = Date.now()): void {
    const entry = this.entries.get(deviceId);
    if (entry?.state !== 'online') return;
    entry.lastSeenAt = at;
    if (entry.suspectSince !== null) this.recovered(entry);
    entry.nextAt = Math.max(entry.nextAt, at + this.settings.livenessIntervalMs);
  }

  /**
   * Another channel of an online device lost the line — a request timed out
   * or the connection dropped, the event stream broke or went silent. Not a
   * verdict (a capture may time out waiting for a face): the liveness check
   * is brought forward to the next tick instead of waiting out its interval,
   * so a terminal unplugged while nothing happens at it is found in seconds,
   * not after the next heartbeat-less half-minute. A device already being
   * rechecked keeps its backoff.
   */
  noteTrouble(deviceId: string, at: number = Date.now()): void {
    const entry = this.entries.get(deviceId);
    if (entry?.state !== 'online' || entry.suspectSince !== null) return;
    entry.nextAt = Math.min(entry.nextAt, at);
  }

  /**
   * Every exchange of the device's clients (DeviceExchangeLog): an answer is
   * a sign of life, a lost line — a reason to check now. An answer that is a
   * refusal (busy, a bad status) proves nothing either way: the check decides.
   */
  private observe(deviceId: string, exchange: IsapiExchange, at: number): void {
    const kind = exchange.error?.kind;
    if (kind === undefined) this.noteAlive(deviceId, at);
    else if (kind === 'network' || kind === 'timeout') this.noteTrouble(deviceId, at);
  }

  /**
   * Our own command takes the terminal off the line (reboot, step 120):
   * «связь потеряна» is not journaled before `until` — an expected downtime
   * is not an accident (plan, «Настройки, сеть, управление дверью»). One
   * that outlasts the window is journaled as usual, from its real start.
   * The state itself is not touched: the status shows the device offline
   * while it is.
   */
  expectDowntime(deviceId: string, until: number): void {
    const entry = this.entries.get(deviceId);
    if (entry) entry.quietUntil = Math.max(entry.quietUntil, until);
  }

  /**
   * The expected downtime is over before its time: the change that caused it
   * has finished (the IP change follow-up gave up). A device that is gone now
   * is an accident, journaled on the next tick — not when a timer computed at
   * the start happens to run out (it ran out a few ms after the follow-up, and
   * the «связь потеряна» record depended on which came first).
   */
  endExpectedDowntime(deviceId: string): void {
    const entry = this.entries.get(deviceId);
    if (entry) entry.quietUntil = 0;
  }

  /** The next tick attempts the device at once — after the operator changed or checked it. */
  poke(deviceId: string): void {
    const entry = this.entries.get(deviceId);
    if (!entry) return;
    entry.failures = 0;
    entry.nextAt = 0;
  }

  /**
   * The terminal refused the password (runtime or probe). Kept in the
   * database so that a restart does not spend a new attempt (ADR-0012);
   * journaled once, by whoever flipped the flag.
   */
  async recordAuthFailure(device: Pick<Device, 'id' | 'name'>): Promise<void> {
    await this.writeIf(
      (tx) => this.repository.markAuthFailed(tx, device.id, new Date()),
      { type: 'device.authFailed', actor: null, target: { device }, params: { name: device.name } },
    );
    const entry = this.entries.get(device.id);
    if (entry) this.setState(entry, 'authFailed', { code: 'device.authStopped', params: paramsOf(device) });
  }

  /** The operator's retry got through: the runtime may talk to the device again. */
  async clearAuthFailure(deviceId: string): Promise<void> {
    await this.semaphores.database.use(() => this.repository.clearAuthFailed(this.prisma, deviceId));
    this.poke(deviceId);
  }

  async status(deviceId: string): Promise<DeviceStatus> {
    const device = await this.repository.findRuntimeDevice(this.prisma, deviceId);
    if (!device) throw new AppException('common.notFound');
    return this.statusOf(device);
  }

  /**
   * Every device at once — the status column of the list (step 96): one
   * query for 1–40 rows instead of a request per row.
   */
  async statuses(): Promise<DeviceStatus[]> {
    const devices = await this.repository.findAll(this.prisma);
    return devices.map((device) => this.statusOf(device));
  }

  private statusOf(device: Device): DeviceStatus {
    const deviceId = device.id;
    const blocked = this.blockedState(device);
    const entry = this.entries.get(deviceId);
    if (blocked || !entry) {
      // Outside the runtime (disabled, unconfigured, stopped) or not reached
      // yet by a tick — nothing in memory to add.
      const state = blocked ?? { state: 'connecting' as const, error: null };
      return {
        deviceId,
        state: state.state,
        since: entry && entry.state === state.state && entry.since !== null ? iso(entry.since) : null,
        error: renderError(state.error),
        nextAttemptAt: null,
        lastSeenAt: entry?.lastSeenAt ? iso(entry.lastSeenAt) : null,
        counts: entry?.counts ?? null,
        countsChanged: entry?.countsChanged ?? false,
        clock: this.clocks.statusOf(deviceId),
        network: this.networkChanges.statusOf(deviceId),
      };
    }
    return {
      deviceId,
      state: entry.state,
      since: entry.since === null ? null : iso(entry.since),
      error: renderError(entry.error),
      nextAttemptAt: entry.state === 'online' ? null : iso(entry.nextAt),
      lastSeenAt: entry.lastSeenAt === null ? null : iso(entry.lastSeenAt),
      counts: entry.counts,
      countsChanged: entry.countsChanged,
      clock: this.clocks.statusOf(deviceId),
      network: this.networkChanges.statusOf(deviceId),
    };
  }

  private maintainOne(device: RuntimeDevice, now: number): void {
    const entry = this.entryOf(device.id, device);
    if (entry.busy) return;

    const blocked = this.blockedState(device);
    if (blocked) {
      this.setState(entry, blocked.state, blocked.error, now);
      return;
    }

    const key = connectionKey(device);
    if (entry.key !== key) {
      // New address, password or certificate: whatever was learned about the
      // old parameters says nothing about the new ones — try at once, in full.
      entry.key = key;
      entry.failures = 0;
      entry.nextAt = 0;
      if (entry.state === 'online') this.setState(entry, 'connecting', null, now);
    }

    const lostDue =
      entry.state === 'offline' &&
      !entry.lostAudited &&
      entry.offlineSince !== null &&
      now - entry.offlineSince >= this.settings.lostAuditDelayMs &&
      now >= entry.quietUntil;
    if (lostDue) {
      this.start(entry, () => this.writeConnectionLost(device, entry));
      return;
    }

    // Hourly, on a change of the server's offset, once the clock is trusted
    // (step 97). The connect checks the clock itself; this is for a device
    // that stays online. ZKTeco Push — исходящего deviceInfo/времени нет.
    if (entry.state === 'online' && driverOf(device) !== 'zkteco' && this.clocks.due(device.id, now)) {
      this.start(entry, () => this.checkClock(device, entry));
      return;
    }

    // ZKTeco Push: не ждать backoff, если терминал уже стучался на /iclock.
    if (
      driverOf(device) === 'zkteco' &&
      entry.state !== 'online' &&
      this.zktecoPush.isFresh(device.id, now)
    ) {
      entry.nextAt = 0;
    }

    if (now < entry.nextAt) return;
    this.start(entry, () => this.attempt(device, entry));
  }

  private start(entry: Entry, job: () => Promise<void>): void {
    const started = this.work.run(async () => {
      try {
        await job();
      } catch (error) {
        // Not a device failure (those are handled in attempt): the database.
        // Retried on the backoff like an offline device; logged per failure
        // streak, not per tick.
        if (entry.failures === 0) {
          this.logger.error('Device connection job failed', error instanceof Error ? error.stack : String(error));
        }
        entry.failures += 1;
        entry.nextAt = Date.now() + backoffDelayMs(entry.failures, this.settings);
      }
    });
    if (!started) return;
    entry.busy = true;
    const tracked = started.finally(() => {
      entry.busy = false;
      this.inFlight.delete(tracked);
    });
    this.inFlight.add(tracked);
  }

  /**
   * ZKTeco Push (ADR-0053): исходящего probe нет — online, если терминал
   * недавно стучался на /iclock/*. SN должен быть уже в строке устройства.
   */
  private async attemptZkteco(device: RuntimeDevice, entry: Entry): Promise<void> {
    const sn = device.serialNumber?.trim() ?? '';
    if (sn !== '') this.zktecoPush.bindSerial(device.id, sn);
    const now = Date.now();
    const fresh = this.zktecoPush.isFresh(device.id, now);
    const lastSeen = this.zktecoPush.lastSeenAt(device.id);
    if (lastSeen !== null) entry.lastSeenAt = lastSeen;

    if (fresh) {
      if (entry.lostAudited) await this.writeConnectionRestored(device, entry);
      entry.offlineSince = null;
      entry.failures = 0;
      entry.suspectSince = null;
      if (device.capabilities === null) {
        await this.semaphores.database.use(() =>
          this.prisma.$transaction((tx) =>
            this.repository.saveCapabilities(tx, device.id, zktecoDefaultCapabilities(device.firmwareVersion ?? '')),
          ),
        );
      }
      this.setState(entry, 'online', null, now);
      entry.nextAt = now + this.settings.livenessIntervalMs;
      return;
    }

    if (entry.state === 'online') {
      // Grace как у ISAPI: один промах не роняет online сразу.
      if (entry.suspectSince === null) {
        entry.suspectSince = now;
        entry.nextAt = now + this.settings.backoffInitialMs;
        return;
      }
      if (now - entry.suspectSince < this.settings.offlineGraceMs) {
        entry.nextAt = now + backoffDelayMs(entry.failures || 1, this.settings);
        return;
      }
    }

    entry.failures += 1;
    if (entry.offlineSince === null) entry.offlineSince = now;
    // Ещё ни одного Push — ждём (connecting); после потери — offline.
    this.setState(entry, lastSeen === null ? 'connecting' : 'offline', null, now);
    entry.nextAt = now + backoffDelayMs(entry.failures, this.settings);
  }

  /** A connect (not online yet) or a liveness check (online). */
  private async attempt(device: RuntimeDevice, entry: Entry): Promise<void> {
    if (driverOf(device) === 'zkteco') {
      await this.attemptZkteco(device, entry);
      return;
    }
    const connecting = entry.state !== 'online';
    let client: IsapiClient;
    try {
      client = this.clients.clientOf(device);
    } catch {
      // The password was encrypted with another PIN_MASTER_KEY: nothing to send
      // until the operator enters it again (DeviceSecretKeyCheckService warns at start).
      this.setState(entry, 'unconfigured', { code: 'device.credentialsKeyMismatch', params: paramsOf(device) });
      entry.nextAt = Date.now() + this.settings.backoffMaxMs;
      return;
    }
    const lane = this.lanes.laneOf(device.id);

    try {
      const identity = await lane.run('settings', async ({ signal }) =>
        parseDeviceIdentity(
          (await client.request({ method: 'GET', path: '/ISAPI/System/deviceInfo', timeout: 'probe', signal })).xml(),
        ),
      );
      entry.lastSeenAt = Date.now();
      // The terminal answers — whatever its identity, the line is back.
      if (entry.lostAudited) await this.writeConnectionRestored(device, entry);
      entry.offlineSince = null;

      if (!(await this.acceptIdentity(device, entry, identity))) return;

      const firmware = identity.firmwareVersion ?? '';
      let capabilities = device.capabilities;
      if (
        capabilities === null ||
        capabilities.firmwareVersion !== firmware ||
        capabilities.readVersion < CAPABILITIES_READ_VERSION
      ) {
        const row = await lane.run('settings', ({ signal }) => readDeviceCapabilities(client, firmware, signal));
        // No audit inside: a plain transaction, so the row never stands without its options.
        capabilities = await this.semaphores.database.use(() =>
          this.prisma.$transaction((tx) => this.repository.saveCapabilities(tx, device.id, row)),
        );
      }
      const missing = missingMandatoryFeatures(capabilities);
      if (missing.length > 0) {
        this.setState(entry, 'unsupported', {
          code: 'device.unsupported',
          params: { ...paramsOf(device), features: missing.join(', ') },
        });
        // A firmware update may fix it; re-checked rarely.
        entry.failures = 0;
        entry.nextAt = Date.now() + this.settings.backoffMaxMs;
        return;
      }

      if (connecting) {
        const counts = await lane.run('settings', ({ signal }) => readRecordCounts(client, signal));
        // Compared with the previous connection of this process: a change
        // while the line was down is someone working on the terminal past the
        // system. Against what we applied — the deep reconcile (step 117,
        // recordCountsOf).
        if (entry.counts !== null && !sameCounts(entry.counts, counts)) entry.countsChanged = true;
        entry.counts = counts;
        // Before the device counts as online: its clock decides what its
        // schedules and passage times mean (step 97).
        await this.clocks.check(device, client, lane);
      }

      this.recovered(entry);
      entry.nextAt = Date.now() + this.settings.livenessIntervalMs;
      this.setState(entry, 'online', null);
    } catch (error) {
      if (!(error instanceof IsapiError)) throw error;
      await this.failed(device, entry, error);
    }
  }

  /** The hourly clock check of an online device; failing to reach it is a connection failure. */
  private async checkClock(device: RuntimeDevice, entry: Entry): Promise<void> {
    let client: IsapiClient;
    try {
      client = this.clients.clientOf(device);
    } catch {
      // Password under another key: the next attempt reports it (attempt above).
      return;
    }
    try {
      await this.clocks.check(device, client, this.lanes.laneOf(device.id));
      entry.lastSeenAt = Date.now();
    } catch (error) {
      if (!(error instanceof IsapiError)) throw error;
      await this.failed(device, entry, error);
    }
  }

  private async failed(device: RuntimeDevice, entry: Entry, error: IsapiError): Promise<void> {
    // Shutdown cut the request: nothing is known about the device.
    if (error.kind === 'aborted' && this.work.isStopped) return;

    if (error.kind === 'authFailed') {
      await this.recordAuthFailure(device);
      return;
    }
    if (error.kind === 'authStopped') {
      // Another client of the device got the refusal and records it.
      this.setState(entry, 'authFailed', { code: 'device.authStopped', params: paramsOf(device) });
      entry.nextAt = Date.now() + this.settings.backoffMaxMs;
      return;
    }
    if (error.kind === 'tls' && (await this.certificateReplaced(device, entry))) return;

    // Anything else is "no connection": network, timeout, busy, odd answers.
    // A terminal that cannot answer deviceInfo is not usable either way.
    const now = Date.now();
    entry.failures += 1;
    entry.nextAt = now + backoffDelayMs(entry.failures, this.settings);
    const reason = toDeviceException(error, { id: device.id, name: device.name, address: addressOf(device) });

    if (entry.state === 'online') {
      // A miss of an online device: rechecked on the backoff for the grace,
      // still online — no status blink, no new connection (offlineGraceMs).
      entry.suspectSince ??= now;
      const offlineAt = entry.suspectSince + this.settings.offlineGraceMs;
      if (now < offlineAt) {
        // The last recheck lands on the end of the grace, not past it.
        entry.nextAt = Math.min(entry.nextAt, offlineAt);
        this.throttled.warn(`miss:${device.id}`, `Device ${device.id} missed a check (${reason.code}); rechecking before declaring it offline`);
        return;
      }
    }
    // The downtime began with the first miss, not with the verdict: the status,
    // «связь потеряна» and the downtime of «восстановлена» count from there.
    const downSince = entry.suspectSince ?? now;
    entry.offlineSince ??= downSince;
    this.setState(entry, 'offline', { code: reason.code, params: stringParams(reason.params) }, downSince);
  }

  /** The suspected device answered within the grace: nothing happened, as far as anyone can tell. */
  private recovered(entry: Entry): void {
    entry.suspectSince = null;
    entry.failures = 0;
  }

  /**
   * `false` — the attempt stops here (quarantine, another device's terminal or,
   * before adoption, not the chosen model).
   *
   * An adopted device must answer as the same terminal (serial number and
   * MAC): its people, pins and photos would otherwise go to another one.
   * A device not adopted yet takes whatever terminal of its model answers, as
   * the probe does — nothing is sent to it before adoption (step 116).
   */
  private async acceptIdentity(device: RuntimeDevice, entry: Entry, identity: DeviceIdentity): Promise<boolean> {
    // Only before adoption: an adopted device keeps working, the mismatch shows in `modelCheck`.
    const refusal = device.adoptionState === 'adopted' ? null : modelCheckRefusal(device, identity);
    if (device.adoptionState === 'adopted') {
      const changed = (stored: string | null, reported: string | null) => stored !== null && stored !== reported;
      if (changed(device.serialNumber, identity.serialNumber) || changed(device.macAddress, identity.macAddress)) {
        await this.quarantine(device, entry, {
          type: 'device.identityMismatch',
          actor: null,
          target: { device },
          // '—': a terminal that does not report its serial number at all.
          params: { name: device.name, serialNumber: identity.serialNumber ?? '—' },
        });
        return false;
      }
    } else if (refusal !== null) {
      // Not the chosen model: the probe refuses it, so the line is not held
      // and its identity is not taken either (ADR-0046, п. 7).
      this.setState(entry, 'unsupported', { code: refusal.code, params: stringParams(refusal.params) });
      entry.failures = 0;
      entry.nextAt = Date.now() + this.settings.backoffMaxMs;
      return false;
    } else if (identity.serialNumber !== null && identity.serialNumber !== device.serialNumber) {
      const holder = await this.repository.findBySerialNumber(this.prisma, identity.serialNumber);
      if (holder && holder.id !== device.id) {
        // One terminal under two devices: the second one waits until the
        // operator sorts it out; re-checked rarely.
        this.setState(entry, 'identityMismatch', {
          code: 'device.serialNumberTaken',
          params: { name: holder.name, deviceId: holder.id },
        });
        entry.nextAt = Date.now() + this.settings.backoffMaxMs;
        return false;
      }
    }

    const identityChanged =
      device.model !== identity.model ||
      device.serialNumber !== identity.serialNumber ||
      device.macAddress !== identity.macAddress ||
      device.firmwareVersion !== identity.firmwareVersion;
    if (identityChanged) {
      // What the terminal reports, not an operator's change — no journal entry
      // (as the probe). For an adopted device only model and firmware can differ here.
      await this.semaphores.database.use(() => this.repository.saveIdentity(this.prisma, device.id, identity));
    }
    return true;
  }

  /**
   * A TLS failure on a pinned certificate: is it another certificate, or just
   * a broken handshake? Only a bare handshake answers that — no HTTP, no
   * digest goes to a certificate nobody confirmed (ADR-0012, п. 11).
   */
  private async certificateReplaced(device: RuntimeDevice, entry: Entry): Promise<boolean> {
    const pinned = device.tlsCertificatePem;
    if (pinned === null || device.host === null) return false;
    const port = device.port ?? DEFAULT_DEVICE_PORT.https;
    let fingerprint: string;
    try {
      const peer = await this.lanes
        .laneOf(device.id)
        .run('settings', () => fetchPeerCertificate(device.host!, port, this.transport.timeoutsMs.probe));
      fingerprint = peer.fingerprint;
    } catch {
      return false;
    }
    if (fingerprint === certificateFingerprint(pinned)) return false;

    if (device.adoptionState === 'adopted') {
      await this.quarantine(device, entry, {
        type: 'device.certificateMismatch',
        actor: null,
        target: { device },
        params: { name: device.name },
      });
    } else {
      // Not adopted: the operator confirms the new certificate by a probe.
      this.setState(entry, 'identityMismatch', { code: 'device.certificateMismatch', params: paramsOf(device) });
      entry.nextAt = Date.now() + this.settings.backoffMaxMs;
    }
    return true;
  }

  /**
   * Stored, so the runtime stays away after a restart too, until the operator
   * confirms the replacement (step 96). The event cursor starts a new epoch in
   * the same transaction, resuming by time from now (step 100): the other
   * terminal's numbers mean nothing to the old cursor, and its passages from
   * this moment on are read once it is adopted.
   */
  private async quarantine(device: RuntimeDevice, entry: Entry, audit: AuditWriteInput): Promise<void> {
    const detectedAt = new Date();
    await this.writeIf(async (tx) => {
      if (!(await this.repository.markReplaced(tx, device.id))) return false;
      await this.eventCursors.beginReplacementEpoch(tx, device.id, detectedAt);
      return true;
    }, audit);
    this.setState(entry, 'identityMismatch', { code: 'device.identityMismatch', params: paramsOf(device) });
  }

  private async writeConnectionLost(device: RuntimeDevice, entry: Entry): Promise<void> {
    const since = entry.offlineSince!;
    await this.writeIf((tx) => this.repository.markConnectionLost(tx, device.id, new Date(since)), {
      type: 'device.connectionLost',
      actor: null,
      target: { device },
      params: { name: device.name },
    });
    entry.lostAudited = true;
  }

  private async writeConnectionRestored(device: RuntimeDevice, entry: Entry): Promise<void> {
    const since = entry.offlineSince ?? entry.lastSeenAt!;
    await this.writeIf((tx) => this.repository.clearConnectionLost(tx, device.id), {
      type: 'device.connectionRestored',
      actor: null,
      target: { device },
      params: { name: device.name, downtime: formatDowntime(Date.now() - since) },
    });
    entry.lostAudited = false;
  }

  /** A state flip and its journal entry in one transaction; the entry only if the flip happened. */
  private async writeIf(
    flip: (tx: TransactionClient) => Promise<boolean>,
    audit: AuditWriteInput,
  ): Promise<void> {
    await this.semaphores.database.use(() =>
      withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
        if (await flip(tx)) await this.audit.write(tx, audit);
        return { result: undefined };
      }),
    );
  }

  private blockedState(device: Device): Blocked | null {
    const params = paramsOf(device);
    if (!device.enabled) return { state: 'disabled', error: null };
    const gap = connectionGap(device);
    if (gap === 'modelUnknown') return { state: 'unconfigured', error: { code: 'device.modelUnknown', params } };
    if (gap === 'notConfigured') return { state: 'unconfigured', error: { code: 'device.notConfigured', params } };
    if (gap === 'certificateNotConfirmed') {
      return { state: 'unconfigured', error: { code: 'device.certificateNotConfirmed', params } };
    }
    // ZKTeco Push не ходит на host терминала (ADR-0053).
    if (driverOf(device) !== 'zkteco') {
      try {
        // The allowed networks may have changed since the address was saved.
        this.addressPolicy.assertAllowed(device.host!);
      } catch (error) {
        if (!(error instanceof AppException)) throw error;
        return { state: 'unconfigured', error: { code: error.code, params: stringParams(error.params) } };
      }
    }
    if (device.authFailedAt !== null) return { state: 'authFailed', error: { code: 'device.authStopped', params } };
    if (device.adoptionState === 'replaced') {
      return { state: 'identityMismatch', error: { code: 'device.identityMismatch', params } };
    }
    return null;
  }

  private entryOf(deviceId: string, device: Device): Entry {
    let entry = this.entries.get(deviceId);
    if (!entry) {
      const lostAt = device.connectionLostAt;
      entry = {
        deviceId,
        state: 'connecting',
        since: null,
        error: null,
        failures: 0,
        nextAt: 0,
        busy: false,
        key: connectionKey(device),
        lastSeenAt: null,
        // A downtime journaled before a restart continues: no second «потеряна»,
        // and «восстановлена» counts from its real start.
        offlineSince: lostAt?.getTime() ?? null,
        lostAudited: lostAt !== null,
        quietUntil: 0,
        suspectSince: null,
        counts: null,
        countsChanged: false,
        announcedOnline: null,
      };
      this.entries.set(deviceId, entry);
    }
    return entry;
  }

  private setState(entry: Entry, state: DeviceConnectionState, error: StatusError | null, now = Date.now()): void {
    const changed = entry.state !== state || entry.error?.code !== error?.code;
    if (entry.state !== state) entry.since = now;
    // Suspicion is about an online device only; whatever replaced it says more.
    if (state !== 'online') entry.suspectSince = null;
    entry.state = state;
    entry.error = error;
    // Step 168: online or not — the notification rules «не на связи». An
    // attempt in progress says nothing; the first verdict since start is told
    // as well, so a terminal dead at boot is reported too.
    const online = state === 'online';
    if (state !== 'connecting' && entry.announcedOnline !== online) {
      entry.announcedOnline = online;
      this.domainEvents.emit('device.connectionChanged', { deviceId: entry.deviceId, online, at: new Date(now) });
    }
    if (!changed) return;
    // Transitions only (plan, «Логи»): a device offline for a day writes one line, not 1440.
    this.logger.log(`Device ${entry.deviceId} ${state}${error ? ` (${error.code})` : ''}`);
    // A transient frame, not an audit entry (step 95): the state lives in
    // memory, the client re-reads GET /devices/:id/status on the signal.
    this.transientEvents.publish({ type: 'device.statusChanged', deviceId: entry.deviceId });
  }
}

function paramsOf(device: Pick<Device, 'id' | 'name'>): Record<string, string> {
  return { name: device.name, deviceId: device.id };
}

function stringParams(params: Readonly<Record<string, unknown>> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(params ?? {})) out[key] = String(value);
  return out;
}

function renderError(error: StatusError | null): DeviceStatus['error'] {
  return error === null ? null : { code: error.code, message: formatErrorMessage(error.code, error.params) };
}

function sameCounts(a: DeviceRecordCounts, b: DeviceRecordCounts): boolean {
  return a.persons === b.persons && a.cards === b.cards && a.faces === b.faces;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}
