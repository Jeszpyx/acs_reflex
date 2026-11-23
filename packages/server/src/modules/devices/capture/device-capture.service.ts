import { Inject, Injectable } from '@nestjs/common';
import { AppException, type DeviceCaptureSource, type UnknownCard } from '@reflex/shared';
import { PrismaService } from '../../../database/prisma.service';
import { PersonaCardsRepository } from '../../personas/cards/persona-cards.repository';
import { addressOf, connectionGap, DeviceClients } from '../connection/device-clients';
import { DeviceConnections } from '../connection/device-connections';
import { toDeviceException } from '../connection/device-errors';
import { DevicesRepository, type RuntimeDevice } from '../devices.repository';
import { DeviceEventsRepository } from '../events/device-events.repository';
import type { IsapiClient } from '../isapi/isapi-client';
import { IsapiError } from '../isapi/isapi-errors';
import { DeviceLanes } from '../runtime/device-lanes';
import { assertReachable } from '../settings/device-reachable';
import { DEVICE_CAPTURE_SETTINGS, DeviceCaptures, type CaptureKind, type DeviceCaptureSettings } from './device-captures';
import {
  CAPTURE_CARD_PATH,
  CAPTURE_FACE_PATH,
  captureFaceBody,
  capturedCardOf,
  capturedFaceOf,
} from './terminal-capture';

/**
 * «Recent» unknown cards: a day back. The operator asks right after someone
 * presented the card at a terminal; a day covers "they tried it this morning"
 * and keeps the scan within one or two partitions' recent index range.
 */
const UNKNOWN_CARDS_WINDOW_MS = 24 * 60 * 60_000;
/** Cards shown — a short list to pick from, not a report. */
const UNKNOWN_CARDS_SHOWN = 10;
/**
 * Rows read to find them: one card presented again and again is many rows.
 * Past this many refusals a day the oldest cards fall off the list — fine
 * for a "recent" list.
 */
const UNKNOWN_CARDS_SCANNED = 200;

/**
 * Face and card capture by a terminal (step 124; stage2 plan, «Снятие фото и
 * карты терминалом»).
 *
 * Nothing is stored here: the face goes back to the browser, which saves it
 * with the existing `PUT /personas/:id/photo` (all the photo checks of stage 1
 * apply), and the card number goes into the existing «Выдать карту» form.
 * So no journal entry either — the photo upload and the card assignment
 * write theirs, and a capture nobody saved changed nothing.
 *
 * `personas.update`, not a device right: the one who edits the employee
 * captures (plan, «Права»). The terminal must be reachable now, as for the
 * door (assertReachable) — not necessarily adopted: a capture sends nobody's
 * data to it.
 *
 * The capture holds the device's main lane slot for up to its timeout (the
 * terminal holds the request until a face or a card shows up — ADR-0011,
 * п. 21). The door keeps its reserved slot (step 120); revocations and the
 * rest wait. The sync does not start rounds meanwhile (DeviceCaptures).
 *
 * Step 219 (ADR-0043): the terminal cannot be told to stop (recon В22). The
 * operator's cancel ends our wait at once and frees the lane; the terminal
 * runs its window out, and DeviceCaptures keeps it busy until then. The
 * turn in the lane is waited for at most `queueWaitMs`; silence past the
 * terminal's own window is the line, not "nobody came".
 */
@Injectable()
export class DeviceCaptureService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: DevicesRepository,
    private readonly events: DeviceEventsRepository,
    private readonly cards: PersonaCardsRepository,
    private readonly lanes: DeviceLanes,
    private readonly clients: DeviceClients,
    private readonly connections: DeviceConnections,
    private readonly captures: DeviceCaptures,
    @Inject(DEVICE_CAPTURE_SETTINGS) private readonly settings: DeviceCaptureSettings,
  ) {}

  /** Terminals that can capture now, by name (the card's device picker). */
  async sources(): Promise<DeviceCaptureSource[]> {
    const devices = await this.repository.findRuntimeDevices(this.prisma);
    return devices
      .filter((device) => this.available(device))
      .map((device) => ({
        id: device.id,
        name: device.name,
        face: device.capabilities?.supportsCaptureFace === true,
        card: device.capabilities?.supportsCaptureCard === true,
        windowSeconds: {
          face: Math.round(this.settings.windowMs.face / 1000),
          card: Math.round(this.settings.windowMs.card / 1000),
        },
      }))
      .filter((source) => source.face || source.card)
      .sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  }

  /** The JPEG of the face in front of the terminal's camera. `cancel` — the operator left. */
  face(deviceId: string, cancel: AbortSignal = NEVER): Promise<Uint8Array> {
    return this.capture(
      deviceId,
      'face',
      async (client, signal) =>
        capturedFaceOf(
          await client.request({
            method: 'POST',
            path: CAPTURE_FACE_PATH,
            body: captureFaceBody(),
            contentType: 'application/xml',
            timeout: 'captureFace',
            signal,
          }),
        ),
      cancel,
    );
  }

  /** The number of the card presented to the terminal, as the terminal gives it. `cancel` — the operator left. */
  card(deviceId: string, cancel: AbortSignal = NEVER): Promise<string> {
    return this.capture(
      deviceId,
      'card',
      async (client, signal) =>
        capturedCardOf(await client.request({ method: 'GET', path: CAPTURE_CARD_PATH, timeout: 'captureCard', signal })),
      cancel,
    );
  }

  /**
   * Cards refused as unknown lately, newest first, one row per card; cards
   * already assigned to someone are left out — they are not "unknown" any
   * more, and assigning one would only get `persona.cardTaken`.
   */
  async unknownCards(now: Date = new Date()): Promise<UnknownCard[]> {
    const rows = await this.events.findRecentUnknownCards(this.prisma, {
      occurredSince: new Date(now.getTime() - UNKNOWN_CARDS_WINDOW_MS),
      limit: UNKNOWN_CARDS_SCANNED,
    });
    const newest = new Map<string, UnknownCard>();
    for (const row of rows) {
      if (newest.has(row.cardNo)) continue;
      newest.set(row.cardNo, {
        cardNo: row.cardNo,
        deviceId: row.deviceId,
        deviceName: row.deviceNameSnapshot,
        occurredAt: row.occurredAt.toISOString(),
      });
    }
    const taken = await this.cards.findTakenNumbers(this.prisma, [...newest.keys()]);
    return [...newest.values()].filter((card) => !taken.has(card.cardNo)).slice(0, UNKNOWN_CARDS_SHOWN);
  }

  /**
   * One capture (ADR-0043). `cancel` — the operator left (the browser closed
   * the request): the terminal has no cancel (recon В22), so the server stops
   * waiting at once, frees the lane and remembers how long the terminal still
   * runs the capture out.
   */
  private async capture<T>(
    deviceId: string,
    kind: CaptureKind,
    call: (client: IsapiClient, signal: AbortSignal) => Promise<T>,
    cancel: AbortSignal,
  ): Promise<T> {
    const device = await this.repository.findRuntimeDevice(this.prisma, deviceId);
    assertReachable(device, this.connections);
    const params = { name: device.name, deviceId: device.id };
    if (!supports(device, kind)) throw new AppException('device.notSupported', params);

    // Before the lane: from here on no round starts on the device, also while
    // the capture waits for its turn behind the request in flight.
    const end = await this.begin(device.id, params, cancel);
    // `sentAt` — the terminal got the request (the task started): from then on
    // it is in the capture. An object: TypeScript does not see assignments in the task.
    const progress: { sentAt: number | null; queueExpired: boolean } = { sentAt: null, queueExpired: false };
    let terminalFreeAt = Date.now();
    // Off the queue when the operator leaves, or when the turn does not come
    // within queueWaitMs — but once sent, only the operator stops it.
    const own = new AbortController();
    const stop = (): void => own.abort();
    cancel.addEventListener('abort', stop, { once: true });
    if (cancel.aborted) own.abort();
    const queueTimer = setTimeout(() => {
      if (progress.sentAt !== null) return;
      progress.queueExpired = true;
      own.abort();
    }, this.settings.queueWaitMs);
    try {
      // Built before the task: a password under another key fails here, not in the lane.
      const client = this.clients.clientOf(device);
      // `settings`: the operator waits, as for the probe and the identity read
      // of the adoption. Not `door` — that would take the door's reserved slot
      // for the whole capture.
      const result = await this.lanes.laneOf(device.id).run(
        'settings',
        ({ signal }) => {
          progress.sentAt = Date.now();
          clearTimeout(queueTimer);
          return call(client, signal);
        },
        { signal: own.signal },
      );
      terminalFreeAt = Date.now() + this.settings.afterAnswerMs[kind];
      return result;
    } catch (error) {
      if (!(error instanceof IsapiError)) throw error;
      const answered = error.httpStatus !== undefined;
      if (answered) terminalFreeAt = Date.now() + this.settings.afterAnswerMs[kind];
      else if (progress.sentAt !== null) terminalFreeAt = progress.sentAt + this.settings.holdMs[kind];
      throw await this.failure(device, kind, error, { cancel, ...progress, answered });
    } finally {
      clearTimeout(queueTimer);
      cancel.removeEventListener('abort', stop);
      end(terminalFreeAt);
    }
  }

  /**
   * Marks the device as capturing. The terminal still runs out a capture we
   * left: a few seconds — waited for (the operator pressed «Снять» again
   * right after «не дождался»), longer — `device.captureBusy` with the wait.
   */
  private async begin(
    deviceId: string,
    params: { name: string; deviceId: string },
    cancel: AbortSignal,
  ): Promise<(terminalFreeAt: number) => void> {
    for (;;) {
      const begun = this.captures.begin(deviceId);
      if (begun.kind === 'started') return begun.end;
      if (begun.kind === 'inProgress') throw new AppException('device.captureInProgress', params);
      if (begun.remainingMs > this.settings.waitBusyMs) {
        throw new AppException('device.captureBusy', { ...params, seconds: Math.ceil(begun.remainingMs / 1000) });
      }
      if (!(await pause(begun.remainingMs, cancel))) throw new AppException('device.captureCancelled', params);
    }
  }

  /** What the operator is told about a failed capture (ADR-0043, recon В22). */
  private async failure(
    device: RuntimeDevice,
    kind: CaptureKind,
    error: IsapiError,
    how: { cancel: AbortSignal; queueExpired: boolean; sentAt: number | null; answered: boolean },
  ): Promise<AppException> {
    const params = { name: device.name, deviceId: device.id };
    const asDevice = () => toDeviceException(error, { id: device.id, name: device.name, address: addressOf(device) });
    if (how.cancel.aborted) return new AppException('device.captureCancelled', params, { cause: error });
    if (how.sentAt === null) {
      // Never reached the terminal: its turn did not come, or the lane closed.
      return how.queueExpired ? new AppException('device.busy', params, { cause: error }) : asDevice();
    }
    if (error.kind === 'authFailed') {
      await this.connections.recordAuthFailure(device);
      return asDevice();
    }
    if (how.answered) {
      if (error.subStatusCode === 'deviceBusy') {
        // Someone else's capture (the terminal's own web page): its start is unknown — the longest wait.
        const seconds = Math.ceil(this.settings.holdMs[kind] / 1000);
        return new AppException('device.captureBusy', { ...params, seconds }, { cause: error });
      }
      if (isWindowEnd(error, kind, Date.now() - how.sentAt, this.settings.cardWindowEndMinMs)) {
        return new AppException('device.captureTimeout', params, { cause: error });
      }
      return asDevice();
    }
    if (error.kind === 'timeout' || error.kind === 'network') {
      // The terminal answers by itself before our timeout (recon В22): no
      // answer is the line. The connection checks it now, not in minutes.
      this.connections.noteTrouble(device.id);
      return new AppException('device.captureConnectionLost', params, { cause: error });
    }
    return asDevice();
  }

  /** What assertReachable checks, as a filter: the picker offers only what a capture would accept. */
  private available(device: RuntimeDevice): boolean {
    return (
      device.enabled &&
      connectionGap(device) === null &&
      device.authFailedAt === null &&
      device.adoptionState !== 'replaced' &&
      this.connections.onlineSince(device.id) !== null
    );
  }
}

/**
 * From capabilities only (AGENTS.md, «Устройства», п. 5); unknown is "no" —
 * the terminal is not tried on a guess (п. 10).
 */
function supports(device: RuntimeDevice, kind: CaptureKind): boolean {
  return kind === 'face' ? device.capabilities?.supportsCaptureFace === true : device.capabilities?.supportsCaptureCard === true;
}

/**
 * Nobody came — the terminal's window ran out and it said so: a face ends in
 * 400 `captureTimeout` (recon В16), a card in 404 `deviceError` after ~16.8 s
 * (recon В22). A `deviceError` sooner than `cardWindowEndMinMs` is a real
 * device error. Our own timeout is never this: the terminal answers first,
 * so silence is the line (`device.captureConnectionLost`).
 */
function isWindowEnd(error: IsapiError, kind: CaptureKind, elapsedMs: number, cardWindowEndMinMs: number): boolean {
  if (error.kind !== 'status') return false;
  if (error.subStatusCode === 'captureTimeout') return true;
  return kind === 'card' && error.httpStatus === 404 && error.subStatusCode === 'deviceError' && elapsedMs >= cardWindowEndMinMs;
}

/** No cancel: the background callers of the capture (none yet) and tests. */
const NEVER = new AbortController().signal;

/** Waits `ms`; `false` — cancelled first. */
function pause(ms: number, cancel: AbortSignal): Promise<boolean> {
  if (cancel.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const done = (value: boolean): void => {
      clearTimeout(timer);
      cancel.removeEventListener('abort', aborted);
      resolve(value);
    };
    const aborted = (): void => done(false);
    const timer = setTimeout(() => done(true), ms);
    cancel.addEventListener('abort', aborted, { once: true });
  });
}

