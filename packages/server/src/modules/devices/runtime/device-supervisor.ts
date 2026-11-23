import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { BackgroundWork } from '../../../common/lifecycle/background-work';
import { AppConfigService } from '../../../config/app-config.service';
import { PrismaService } from '../../../database/prisma.service';
import { ActivationService } from '../../license/activation.service';
import { LicenseService } from '../../license/license.service';
import { DeviceConnections } from '../connection/device-connections';
import { DevicesRepository } from '../devices.repository';
import { DeviceEventStreams } from '../events/device-event-streams';
import { DeviceEvents } from '../events/device-events';
import { DevicePassagePhotos } from '../events/device-passage-photos';
import { DeviceNetworkService } from '../settings/device-network.service';
import { IntercomPhonebookSync } from '../intercom/intercom-phonebook-sync';
import { DeviceTerminalSettings } from '../settings/device-terminal-settings';
import { SyncTrigger } from '../sync/sync-trigger';
import { DeviceLanes } from './device-lanes';
import { DEVICE_SHUTDOWN_DEADLINE_MS, DEVICE_SUPERVISOR_TICK_MS } from './device-runtime.constants';

export type SupervisorTick =
  /** License not active or setup not finished: no device is touched. */
  | { readonly kind: 'notReady' }
  | { readonly kind: 'ran'; readonly deviceIds: readonly string[] };

/**
 * One timer for all devices (stage2 plan, «Архитектура», DeviceSupervisor):
 * every second it walks the devices and decides what is due. Step 93 laid the
 * frame — tick, readiness, lanes, shutdown; step 94 added the first work per
 * device, the connection state machine (DeviceConnections: connect, backoff,
 * liveness), with the clock checks of step 97 inside it (DeviceClocks); step
 * 100 — event ingestion of the online adopted devices (DeviceEvents); step
 * 101 — their event streams (DeviceEventStreams); step 102 — passage photos
 * (DevicePassagePhotos); step 109 — when to sync them (SyncTrigger: the
 * connection and safety rounds; its signals come from `audit.committed`);
 * step 121 — door and terminal parameters (DeviceTerminalSettings).
 * The rounds themselves come with the steps that own them.
 *
 * The timer runs only with DEVICE_WORKERS_ENABLED (off in tests — AGENTS.md,
 * «Устройства», п. 9); tests call `runOnce()`, like `poke()`/`maintain()` of
 * stage 1.
 *
 * The supervisor owns shutdown of the whole runtime, lanes included: they are
 * aborted in the same hook that waits for them, so no other hook can run in
 * between and wait on a request nobody aborted.
 */
@Injectable()
export class DeviceSupervisor implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DeviceSupervisor.name);
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly work = new BackgroundWork();
  /** A tick in flight: the next timer tick is skipped, not queued behind it. */
  private ticking = false;
  /** Setup cannot be undone (the superadmin is never deleted) — once seen, not asked again. */
  private setupDone = false;
  /** Last logged state, so that only transitions reach the log (plan, «Логи»). */
  private lastReady: boolean | undefined;
  private failing = false;

  constructor(
    private readonly config: AppConfigService,
    private readonly prisma: PrismaService,
    private readonly license: LicenseService,
    private readonly activation: ActivationService,
    private readonly repository: DevicesRepository,
    private readonly lanes: DeviceLanes,
    private readonly connections: DeviceConnections,
    private readonly events: DeviceEvents,
    private readonly streams: DeviceEventStreams,
    private readonly photos: DevicePassagePhotos,
    private readonly terminalSettings: DeviceTerminalSettings,
    private readonly phonebook: IntercomPhonebookSync,
    private readonly sync: SyncTrigger,
    private readonly network: DeviceNetworkService,
    @Inject(DEVICE_SUPERVISOR_TICK_MS) private readonly tickMs: number,
    @Inject(DEVICE_SHUTDOWN_DEADLINE_MS) private readonly shutdownDeadlineMs: number,
  ) {}

  onModuleInit(): void {
    if (!this.config.deviceWorkersEnabled) return;
    this.timer = setInterval(() => this.tick(), this.tickMs);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    // Abort first, then wait: the lanes abort their requests and reject the
    // queue; a tick waiting on a lane then ends with that rejection.
    const lanesDrained = this.lanes.shutdown(this.shutdownDeadlineMs);
    const ticksDrained = this.work.stop({ deadlineMs: this.shutdownDeadlineMs });
    // Connection attempts end with the lanes' abort; their database writes
    // (state flips) are short and awaited within the same deadline.
    const connectionsDrained = this.connections.shutdown(this.shutdownDeadlineMs);
    // Event pages end with the lanes' abort too; a page already read commits
    // its short transaction within the deadline.
    const eventsDrained = this.events.shutdown(this.shutdownDeadlineMs);
    // The streams go past the lanes: cut here, or they would never end.
    const streamsDrained = this.streams.shutdown(this.shutdownDeadlineMs);
    // The terminal's picture setting ends with the lanes' abort; a sweep finishes its folder.
    const photosDrained = this.photos.shutdown(this.shutdownDeadlineMs);
    // Door and terminal settings end with the lanes' abort too.
    const settingsDrained = this.terminalSettings.shutdown(this.shutdownDeadlineMs);
    const phonebookDrained = this.phonebook.shutdown(this.shutdownDeadlineMs);
    // A round in flight ends with the lanes' abort; rounds due later are dropped.
    const syncDrained = this.sync.shutdown(this.shutdownDeadlineMs);
    // An IP change being followed: its waits end on the abort, its requests with the lanes'.
    const networkDrained = this.network.shutdown(this.shutdownDeadlineMs);
    const drained = await Promise.all([
      syncDrained,
      lanesDrained,
      ticksDrained,
      connectionsDrained,
      eventsDrained,
      streamsDrained,
      photosDrained,
      settingsDrained,
      phonebookDrained,
      networkDrained,
    ]);
    if (drained.includes(false)) {
      this.logger.warn(`Device work did not stop within ${this.shutdownDeadlineMs} ms; shutting down anyway`);
    }
  }

  /**
   * One pass over the devices. Public for tests and for callers that must not
   * wait for the next tick; safe to call alongside the timer.
   */
  async runOnce(): Promise<SupervisorTick> {
    if (!(await this.isReady())) {
      this.logReadiness(false);
      return { kind: 'notReady' };
    }
    this.logReadiness(true);

    const devices = await this.repository.findRuntimeDevices(this.prisma);
    const deviceIds = devices.map((device) => device.id);
    this.lanes.retainOnly(new Set(deviceIds));
    // Starts what is due and returns: the tick does not wait for terminals.
    this.connections.maintain(devices);
    // After the connections: a device that came online in an earlier tick
    // gets its reset probe and catch-up (step 100).
    this.events.maintain(devices);
    // Before the streams: a picture in a stream is kept by the switch noted
    // here; the terminal's picture upload follows the switch (step 102).
    this.photos.maintain(devices);
    // Door and terminal parameters of the online adopted devices (step 121).
    this.terminalSettings.maintain(devices);
    // Справочник номеров — отдельно от людей: сверка людей от него не просыпается.
    this.phonebook.maintain(devices);
    // After the events: a signal finds the device's ingestion entry (step 101).
    this.streams.maintain(devices);
    // After the connections: a device that came online is synced in full (step 109).
    this.sync.maintain(devices);
    return { kind: 'ran', deviceIds };
  }

  private tick(): void {
    if (this.ticking) return;
    const started = this.work.run(() => this.runOnce());
    if (!started) return;

    this.ticking = true;
    started
      .then(
        () => {
          if (this.failing) this.logger.log('Device supervisor recovered');
          this.failing = false;
        },
        (error: unknown) => {
          // Once per failure streak: a database outage must not write a line a second.
          if (!this.failing) {
            this.logger.error('Device supervisor tick failed', error instanceof Error ? error.stack : String(error));
          }
          this.failing = true;
        },
      )
      .finally(() => {
        this.ticking = false;
      });
  }

  /**
   * Devices are worked only with a recorded license and finished setup (plan,
   * DeviceSupervisor) — the same conditions ActivationGuard puts on requests.
   * An invalid license (restricted mode, ADR-0027) still runs them: otherwise
   * a revocation made in that mode would never reach the terminals, and
   * events would pile up on them unread.
   */
  private async isReady(): Promise<boolean> {
    if (!this.license.getState().licensed) return false;
    if (!this.setupDone) this.setupDone = (await this.activation.stage()) === 'ready';
    return this.setupDone;
  }

  private logReadiness(ready: boolean): void {
    if (this.lastReady === ready) return;
    // The first "not ready" at start is the normal state of an unset system — not worth a line.
    if (ready || this.lastReady !== undefined) {
      this.logger.log(ready ? 'Device runtime running' : 'Device runtime paused: license not active or setup not finished');
    }
    this.lastReady = ready;
  }
}
