import { Inject, Injectable, Logger } from '@nestjs/common';
import { ThrottledLog } from '../../../common/logging/throttled-log';
import { formatErrorMessage, type ErrorCode } from '@reflex/shared';
import { BackgroundWork } from '../../../common/lifecycle/background-work';
import { addressOf, DeviceClients } from '../connection/device-clients';
import { DeviceConnections } from '../connection/device-connections';
import { toDeviceException } from '../connection/device-errors';
import type { RuntimeDevice } from '../devices.repository';
import type { IsapiClient } from '../isapi/isapi-client';
import { IsapiError } from '../isapi/isapi-errors';
import { DeviceClocks } from '../runtime/device-clocks';
import { DeviceLanes } from '../runtime/device-lanes';
import { TransientEventsPublisher } from '../../sse/transient-events.publisher';
import { fetchable } from './device-events';
import { deviceTimeOf } from './normalize-acs-event';
import {
  PASSAGE_PHOTO_SETTINGS,
  PassagePhotoStorage,
  type PassagePhotoSaveOutcome,
  type PassagePhotoSettings,
} from './passage-photo-storage';

export const ACS_CFG_PATH = '/ISAPI/AccessControl/AcsCfg?format=json';

/**
 * The terminal's `AcsCfg` brought to the switch (recon `stream-pictures.log.md`):
 * - `uploadVerificationPic` («Выгрузить снятое изображение при аутентификации»)
 *   makes the terminal send the picture in the event stream — the only way it
 *   gives pictures out: the log search has no `pictureURL` (recon В17);
 * - `saveVerificationPic` («Сохранить снятое изображение…») keeps it on the
 *   terminal. Both were on when the terminal re-sent the pictures of events
 *   missed while the stream was closed; which of the two that needs was not
 *   separated, so they go together.
 * Off turns both off: the photo is taken nowhere. Other picture fields
 * (`saveCapPic`, `uploadCapPic` — the «linkage» snapshot) are not ours.
 *
 * - `same`        — nothing to write;
 * - `update`      — the whole object back with the two fields changed (plan,
 *                   «Настройки»: read, compare, write the full object);
 * - `unsupported` — no `uploadVerificationPic` in the answer: this firmware
 *                   cannot send pictures in the stream.
 */
export function acsCfgUpdate(
  body: unknown,
  wanted: boolean,
): { kind: 'same' } | { kind: 'update'; body: string } | { kind: 'unsupported' } {
  const cfg = isRecord(body) && isRecord(body.AcsCfg) ? body.AcsCfg : null;
  if (cfg === null || typeof cfg.uploadVerificationPic !== 'boolean') return { kind: 'unsupported' };
  const hasSave = typeof cfg.saveVerificationPic === 'boolean';
  if (cfg.uploadVerificationPic === wanted && (!hasSave || cfg.saveVerificationPic === wanted)) return { kind: 'same' };
  const next = { ...cfg, uploadVerificationPic: wanted, ...(hasSave && { saveVerificationPic: wanted }) };
  return { kind: 'update', body: JSON.stringify({ AcsCfg: next }) };
}

/** An event of the stream, as the picture after it needs it. */
export type StreamEvent = { serialNo: bigint | null; major: number | null; minor: number | null; time: string | null };

/** Why a picture was not written, besides the storage's own reasons. */
export type PassagePhotoOutcome = PassagePhotoSaveOutcome | 'notKept' | 'noEvent' | 'noTime' | 'failed';

type StatusError = { code: ErrorCode; params: Record<string, string> };

type Entry = {
  /** The device's switch as of the last tick: the stream asks it per picture. `null` — not managed. */
  enabled: boolean | null;
  /** `onlineSince:enabled` the terminal's setting was last brought to (or tried). */
  target: string | null;
  nextAt: number;
  running: Promise<void> | null;
  error: StatusError | null;
  /** A failure streak is logged once. */
  failing: boolean;
};

/** What the passage photos know about a device, in memory — for health (step 125). */
export type DevicePassagePhotosStatus = {
  enabled: boolean | null;
  error: { code: ErrorCode; message: string } | null;
};

/**
 * Passage photos (step 102; stage2 plan, «Кадры проходов»; ADR-0017).
 *
 * - The terminal's picture upload follows the device's switch: on each
 *   connection, when it changes, and hourly — read `AcsCfg`, write the whole
 *   object only when it differs. Only adopted devices, as for events: the
 *   photos are of passages we read. Not chosen (`null`, the default) — the
 *   terminal is not touched and no photo is kept: its settings change only
 *   by the operator's choice in our UI (the customer's decision, step 102).
 * - The pictures come in the event stream, each right after its event
 *   (DeviceEventStreams → `accept`); with the switch on, every one goes to
 *   PassagePhotoStorage, filed by the event's number and device time. No
 *   "refusals only": the customer asked for photos on or off.
 * - Old days are swept by PassagePhotoStorage itself, hourly and when the
 *   retention changes (step 232), not by this tick.
 *
 * Every exchange goes through the device's lane at the `settings` priority
 * and outside a transaction (AGENTS.md, «Устройства», п. 2, 4). No database:
 * the switch comes with the runtime devices of the tick.
 */
@Injectable()
export class DevicePassagePhotos {
  private readonly logger = new Logger(DevicePassagePhotos.name);
  /** Lines that repeat per round or tick (step 125). */
  private readonly throttled = new ThrottledLog(this.logger);
  private readonly entries = new Map<string, Entry>();
  private readonly work = new BackgroundWork();
  private saveFailing = false;

  constructor(
    private readonly storage: PassagePhotoStorage,
    private readonly clocks: DeviceClocks,
    private readonly connections: DeviceConnections,
    private readonly clients: DeviceClients,
    private readonly lanes: DeviceLanes,
    private readonly transientEvents: TransientEventsPublisher,
    @Inject(PASSAGE_PHOTO_SETTINGS) private readonly settings: PassagePhotoSettings,
  ) {}

  /** Largest picture part the stream buffers. */
  get maxPhotoBytes(): number {
    return this.settings.maxPhotoBytes;
  }

  /**
   * One supervisor tick: notes each device's switch, brings the terminals'
   * setting to it where due. Returns at once.
   */
  maintain(devices: readonly RuntimeDevice[], now: number = Date.now()): void {
    const ids = new Set(devices.map((device) => device.id));
    for (const id of this.entries.keys()) if (!ids.has(id)) this.entries.delete(id);

    for (const device of devices) {
      const entry = this.entryOf(device);
      const enabled = device.passagePhotos;
      entry.enabled = enabled;
      const onlineSince = fetchable(device) ? this.connections.onlineSince(device.id) : null;
      if (onlineSince === null || enabled === null) {
        // Brought to the switch again on the next connection or choice.
        entry.target = null;
        continue;
      }
      const target = `${onlineSince}:${enabled}`;
      if (entry.target !== target) {
        entry.target = target;
        entry.nextAt = 0;
      }
      if (entry.running || now < entry.nextAt) continue;
      this.start(entry, () => this.bringTerminal(device, entry, enabled));
    }
  }

  /** Is a picture of this device buffered from its stream at all (photos switched on)? */
  keepsPictures(deviceId: string): boolean {
    return this.entries.get(deviceId)?.enabled === true;
  }

  /**
   * A picture from the stream, with the event it followed. Kept while the
   * device's photos are on — whatever the event: the terminal takes a picture
   * only when it recognised a face (recon), the server does not choose.
   * Filed by the device's own time of the event, read the way the log search
   * reads it (`deviceTimeOf`). Disk errors are logged, not thrown: the stream
   * must go on.
   */
  async accept(deviceId: string, event: StreamEvent, jpeg: Uint8Array): Promise<PassagePhotoOutcome> {
    if (event.serialNo === null) return 'noEvent';
    // Off or not managed keeps nothing, even if someone turned the upload on at the terminal.
    if (!this.keepsPictures(deviceId)) return 'notKept';
    const deviceTime = deviceTimeOf(event.time, undefined, this.clocks.utcOffsetOf(deviceId));
    if (deviceTime === null) return 'noTime';
    try {
      const outcome = await this.storage.save({ deviceId, serialNo: event.serialNo, deviceTime }, jpeg);
      if (this.saveFailing) this.logger.log('Passage photos are written again');
      this.saveFailing = false;
      // The row may already be in the journal (re-sent events come before their
      // pictures): photo control rereads the window to show the frame.
      if (outcome === 'saved') this.transientEvents.publish({ type: 'photoControl.passage', deviceId });
      return outcome;
    } catch (error) {
      if (!this.saveFailing) this.logger.error('Passage photo not written', error instanceof Error ? error.stack : String(error));
      this.saveFailing = true;
      return 'failed';
    }
  }

  statusOf(deviceId: string): DevicePassagePhotosStatus | null {
    const entry = this.entries.get(deviceId);
    if (!entry) return null;
    return {
      enabled: entry.enabled,
      error: entry.error === null ? null : { code: entry.error.code, message: formatErrorMessage(entry.error.code, entry.error.params) },
    };
  }

  /** Terminal settings in flight (tests). */
  async whenIdle(): Promise<void> {
    for (;;) {
      const waits = [...this.entries.values()].flatMap((entry) => (entry.running ? [entry.running] : []));
      if (waits.length === 0) return;
      await Promise.allSettled(waits);
    }
  }

  /** Waits for the work in flight, at most `deadlineMs` (DeviceSupervisor shutdown). */
  shutdown(deadlineMs: number): Promise<boolean> {
    return this.work.stop({ deadlineMs });
  }

  private start(entry: Entry, job: () => Promise<void>): void {
    const started = this.work.run(async () => {
      try {
        await job();
      } catch (error) {
        // Not the device (handled in bringTerminal): the database, recording a refused password.
        this.throttled.error('job', 'Passage photos: terminal setting failed', error instanceof Error ? error.stack : String(error));
        entry.nextAt = Date.now() + this.settings.terminalRetryMs;
      }
    });
    if (!started) return;
    const running = started.finally(() => {
      if (entry.running === running) entry.running = null;
    });
    entry.running = running;
  }

  private async bringTerminal(device: RuntimeDevice, entry: Entry, enabled: boolean): Promise<void> {
    let client: IsapiClient;
    try {
      client = this.clients.clientOf(device);
    } catch {
      // Password under another PIN_MASTER_KEY: DeviceConnections reports it.
      return;
    }
    const lane = this.lanes.laneOf(device.id);
    try {
      // Read and write in ONE lane task: the terminal settings (step 121) write
      // `AcsCfg` too, and a write of either between the other's read and write
      // would be overwritten with a stale copy.
      const update = await lane.run('settings', async ({ signal }) => {
        const current = await client.request({ method: 'GET', path: ACS_CFG_PATH, signal });
        const planned = acsCfgUpdate(current.json(), enabled);
        if (planned.kind === 'update') {
          await client.request({ method: 'PUT', path: ACS_CFG_PATH, body: planned.body, contentType: 'application/json', signal });
        }
        return planned;
      });
      if (update.kind === 'unsupported') {
        // Asked again only on the next connection or change of the switch.
        entry.nextAt = Number.POSITIVE_INFINITY;
        this.fail(device, entry, { code: 'device.notSupported', params: { name: device.name, deviceId: device.id } });
        return;
      }
      if (update.kind === 'update') this.logger.log(`Device ${device.id}: terminal picture upload ${enabled ? 'on' : 'off'}`);
      entry.nextAt = Date.now() + this.settings.terminalRecheckMs;
      if (entry.failing) this.logger.log(`Device ${device.id}: terminal picture setting recovered`);
      entry.failing = false;
      entry.error = null;
    } catch (error) {
      if (!(error instanceof IsapiError)) throw error;
      // Shutdown cut the request: nothing is known.
      if (error.kind === 'aborted' && this.work.isStopped) return;
      if (error.kind === 'authFailed') {
        // One refusal stops every client of the device; whoever got it records it (ADR-0012).
        await this.connections.recordAuthFailure(device);
        return;
      }
      entry.nextAt = Date.now() + this.settings.terminalRetryMs;
      const reason = toDeviceException(error, { id: device.id, name: device.name, address: addressOf(device) });
      this.fail(device, entry, { code: reason.code, params: stringParams(reason.params) });
    }
  }

  private fail(device: RuntimeDevice, entry: Entry, error: StatusError): void {
    entry.error = error;
    if (!entry.failing) this.logger.warn(`Device ${device.id}: terminal picture setting not applied (${error.code})`);
    entry.failing = true;
  }

  private entryOf(device: RuntimeDevice): Entry {
    let entry = this.entries.get(device.id);
    if (!entry) {
      entry = {
        enabled: device.passagePhotos,
        target: null,
        nextAt: 0,
        running: null,
        error: null,
        failing: false,
      };
      this.entries.set(device.id, entry);
    }
    return entry;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringParams(params: Readonly<Record<string, unknown>> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(params ?? {})) out[key] = String(value);
  return out;
}
