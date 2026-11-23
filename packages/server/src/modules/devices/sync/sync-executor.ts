import { Inject, Injectable } from '@nestjs/common';
import { AppException, assertNever } from '@reflex/shared';
import { PrismaService } from '../../../database/prisma.service';
import { PersonasRepository } from '../../personas/personas.repository';
import { TransientEventsPublisher } from '../../sse/transient-events.publisher';
import { driverOf } from '../catalog/device-driver';
import { addressOf, DeviceClients } from '../connection/device-clients';
import { DeviceConnections } from '../connection/device-connections';
import type { DeviceLabel } from '../connection/device-errors';
import type { RuntimeDevice } from '../devices.repository';
import type { AccessDeviceDriver } from '../driver/access-device-driver';
import { driverLimits, type DriverLimits } from '../driver/driver-limits';
import { IsapiDriver } from '../driver/isapi-driver';
import { PhotoVerdicts, type RejectedFace } from '../faces/photo-verdicts';
import { TerminalFaces } from '../faces/terminal-faces';
import { buildCardInfo, terminalFaceKey } from '../payload/card-face';
import { FACE_PROFILE_VERSION } from '../payload/payload-versions';
import type { TerminalPayloadProfile } from '../payload/payload-profile';
import { buildTerminalUser } from '../payload/user-info';
import { buildPlanTemplate, buildWeekPlan } from '../payload/week-plan';
import type { LanePriority } from '../runtime/device-lane';
import { DeviceLanes } from '../runtime/device-lanes';
import { DeviceSemaphores } from '../runtime/semaphore';
import { DeviceSyncRepository, type AppliedChange, type DesiredPersona } from './device-sync.repository';
import type { RoundPlan, WritableParts } from './round-planner';
import {
  DEVICE_SYNC_EXECUTOR_SETTINGS,
  faceRefusalCode,
  faceRejectedException,
  faceRetryingException,
  failureAction,
  nextFaceRetryMs,
  personFailureException,
  pinNotSentException,
  syncBackoffMs,
  syncInputHash,
  type SyncExecutorSettings,
} from './sync-failures';
import { SyncRoundPreparer, type PreparedRound } from './sync-round-preparer';
import type { DeviceSyncRunner, SyncOutcome, SyncRequest } from './sync-runner';
import { TerminalPins } from './terminal-pins';

/**
 * The applied user hash of a person written without the pin the key did not
 * open (step 115). Not the desired hash: the person stays divergent — the
 * error is not cleared as settled, and the pin goes once the key opens it.
 * Not NULL either: the person IS on the terminal, a `change` and not an `add`
 * (its cards are taken off before they are written again).
 */
export function userHashWithoutPin(userHash: string): string {
  return `${userHash}:without-pin`;
}

/**
 * The parts of a person this executor writes: cards since step 113, faces
 * since step 114. Faces only to a terminal that has a face library
 * (`writablePartsOf`).
 */
export const SYNC_WRITABLE_PARTS: WritableParts = { cards: true, faces: true };

/**
 * A terminal that reported no face library (`max_faces` NULL — no
 * `FDLib/capabilities`) gets no faces: the planner leaves them out, instead of
 * every person with a photo failing on it round after round. The face stays
 * divergent in the reconcile and goes when a firmware with faces is read.
 */
export function writablePartsOf(device: RuntimeDevice): WritableParts {
  return { cards: SYNC_WRITABLE_PARTS.cards, faces: SYNC_WRITABLE_PARTS.faces && device.capabilities?.maxFaces != null };
}

/** DI token: the driver of a device for one round. Tests put an `InMemoryDriver` here. */
export const SYNC_DRIVER_FACTORY = Symbol('SYNC_DRIVER_FACTORY');

export type SyncDriverFactory = (device: RuntimeDevice, limits: DriverLimits) => AccessDeviceDriver;

/**
 * The driver of a running server, by the device's catalog model — a point of
 * the driver choice (ADR-0046, п. 10). ISAPI goes over the device's lane
 * client (one nonce context, DeviceClients). An unknown model never gets
 * here: `connectionGap` keeps it off the line (`modelUnknown`).
 */
export function syncDriverFactory(clients: DeviceClients): SyncDriverFactory {
  return (device, limits) => {
    const driver = driverOf(device);
    switch (driver) {
      case 'isapi':
        return new IsapiDriver(clients.clientOf(device), limits);
      case null:
        throw new AppException('device.modelUnknown', { name: device.name, deviceId: device.id });
      default:
        return assertNever(driver);
    }
  };
}

/**
 * Kinds of work a device-level refusal (class c) pauses — each on its own: a
 * full terminal refuses additions, and must still take deletions and changes
 * (principle 6 of the plan: access goes before it is given).
 */
export type SyncWorkKind = 'deletes' | 'templates' | 'changes' | 'additions' | 'retire';

/** The sync of one device as the executor last saw it — memory only (plan, principle 3); step 118 shows it. */
export type DeviceSyncStatus = {
  readonly running: boolean;
  /** Operations of the round in flight (people for deletions): done of total. */
  readonly progress: { readonly done: number; readonly total: number } | null;
  /** Divergent people the last round left, those waiting after a refusal included. */
  readonly deferred: number;
  /** Device-level errors: of the preparation (numbers ran out, limits unknown) and of the paused kinds of work. */
  readonly errors: readonly AppException[];
  readonly lastRoundAt: number | null;
};

type Pause = { readonly until: number; readonly onlineSince: number | null; readonly error: AppException };

type DeviceState = {
  /** Transient failures in a row — the backoff exponent. */
  failures: number;
  readonly paused: Map<SyncWorkKind, Pause>;
  status: DeviceSyncStatus;
};

/** Why a round ends before its last phase. */
type Interruption = 'retry' | 'stop';

/** One round in flight: what it recorded and how far it got. */
class RoundRun {
  readonly changes: AppliedChange[] = [];
  /** Changes already written to the database. */
  flushed = 0;
  interruption: Interruption | null = null;
  done = 0;
  /** People a write of this round was refused for: a later part of theirs does not clear the error. */
  readonly failedPersons = new Set<string>();
  /** Photos the terminal refused this round — marked «не подходит» after it (`PhotoVerdicts.reject`). */
  readonly rejectedFaces: RejectedFace[] = [];

  constructor(
    readonly device: RuntimeDevice,
    readonly label: DeviceLabel,
    readonly driver: AccessDeviceDriver,
    readonly profile: TerminalPayloadProfile,
    readonly plan: RoundPlan,
    readonly total: number,
    /** Прошлые паузы повтора лица (`PreparedRound.faceRetries`). */
    readonly faceRetries: ReadonlyMap<string, number>,
  ) {}
}

/**
 * The sync executor (step 112; stage2 plan, «Раунды»; ADR-0019, «Исполнитель»):
 * one round of one device — prepare it in the database, send its phases to the
 * terminal through the device's lane, record what was applied.
 *
 * - Every request is its own lane task: a door command goes in between, and a
 *   revocation-class task (deletions, templates, changes) goes before the
 *   device's event pages and settings.
 * - Data are read when sent, not when planned — the plan holds only ids and
 *   hashes. Data newer than the plan's hash are recorded under the older hash
 *   and simply written once more by the next round.
 * - Nothing of the terminal inside a transaction (AGENTS.md, «Устройства»,
 *   п. 4): the preparation commits before the first request; what was applied
 *   is recorded after the requests, in batches of `appliedBatchSize` rows.
 *   A crash in between loses records, not correctness: the next round writes
 *   the same again, every write being idempotent.
 * - A person whose template did not get through this round is not written:
 *   `RightPlan` to a template the terminal does not hold (ADR-0019, п. 17).
 * - The pin is opened (`TerminalPins`) inside the lane task of `UserInfo/SetUp`
 *   and lives only in that call (step 115). One the key does not open: the
 *   person is written with `""` and a class-a error at the pair.
 */
@Injectable()
export class DeviceSyncExecutor implements DeviceSyncRunner {
  private readonly states = new Map<string, DeviceState>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly preparer: SyncRoundPreparer,
    private readonly sync: DeviceSyncRepository,
    private readonly personas: PersonasRepository,
    private readonly lanes: DeviceLanes,
    private readonly semaphores: DeviceSemaphores,
    private readonly connections: DeviceConnections,
    private readonly transient: TransientEventsPublisher,
    private readonly faces: TerminalFaces,
    private readonly pins: TerminalPins,
    private readonly verdicts: PhotoVerdicts,
    @Inject(SYNC_DRIVER_FACTORY) private readonly driverOf: SyncDriverFactory,
    @Inject(DEVICE_SYNC_EXECUTOR_SETTINGS) private readonly settings: SyncExecutorSettings,
  ) {}

  /** `null` — no round of the device since start. */
  statusOf(deviceId: string): DeviceSyncStatus | null {
    return this.states.get(deviceId)?.status ?? null;
  }

  /**
   * The operator asks to sync now (step 118): the kinds of work a device-level
   * refusal paused (class c — the terminal was full, a week plan refused) are
   * tried again by the next round instead of after 5 min or a reconnect. The
   * pause exists because retrying every round is pointless; the operator's
   * button says something changed («освободил место»). The error stays in the
   * status until that round ends. The transient backoff (class d/e) is not
   * the executor's to cut short — see SyncTrigger.
   */
  resume(deviceId: string): void {
    this.states.get(deviceId)?.paused.clear();
  }

  async run(device: RuntimeDevice, request: SyncRequest): Promise<SyncOutcome> {
    const state = this.stateOf(device.id);
    const label: DeviceLabel = { id: device.id, name: device.name, address: addressOf(device) };
    this.expirePauses(device.id, state);

    const limits = device.capabilities
      ? driverLimits(device.capabilities)
      : { limits: null, missing: ['UserInfo', 'UserRightPlanTemplate'] };
    if (limits.limits === null) {
      // No guessing (AGENTS.md, «Устройства», п. 10): a guessed delete list
      // or template range is refused by the terminal, or worse, accepted.
      const error = new AppException('device.unsupported', { name: device.name, deviceId: device.id, features: limits.missing.join(', ') });
      this.finish(state, device.id, { errors: [error], deferred: state.status.deferred });
      return { kind: 'done' };
    }
    const driver = this.driverOf(device, limits.limits);

    this.setStatus(state, device.id, { running: true, progress: null });
    let prepared: PreparedRound;
    try {
      prepared = await this.semaphores.reconcile.use(() =>
        this.semaphores.database.use(() => this.preparer.prepare(device.id, request, { writable: writablePartsOf(device) })),
      );
    } catch (error) {
      // The database: the trigger logs it and keeps the request (ADR-0020, п. 11).
      this.setStatus(state, device.id, { running: false });
      throw error;
    }
    if (prepared.plan === null || prepared.profile === null) {
      this.finish(state, device.id, { errors: prepared.errors, deferred: 0 });
      return { kind: 'done' };
    }

    const { plan } = prepared;
    const total =
      plan.deletes.length +
      plan.trims.reduce((sum, trim) => sum + Number(trim.cards) + Number(trim.face), 0) +
      plan.templates.length +
      plan.users.length +
      plan.cards.length +
      plan.faces.length +
      plan.retire.filter((item) => item.disable).length;
    const round = new RoundRun(device, label, driver, prepared.profile, plan, total, prepared.faceRetries);
    try {
      await this.execute(round, state);
    } finally {
      // Whatever got through is recorded — also on the way out of a failure
      // and on shutdown (plan, «Эксплуатация»: «сбросить пачки применённого»).
      await this.flush(round);
      // After the pair's errors: the mark and the journal entry say the same
      // as the error the device page shows.
      if (round.rejectedFaces.length > 0) {
        await this.semaphores.database.use(() => this.verdicts.reject(round.device, round.rejectedFaces));
      }
    }

    this.finish(state, device.id, { errors: prepared.errors, deferred: plan.deferred });
    if (round.interruption === 'retry') {
      state.failures += 1;
      return { kind: 'retry', afterMs: syncBackoffMs(state.failures, this.settings) };
    }
    state.failures = 0;
    // A round that changed something may have made room for more — the
    // budget's remainder, a template nobody refers to any longer: the next
    // round looks. One that changed nothing would plan the same again.
    if (round.interruption === null && round.changes.length > 0) return { kind: 'more' };
    return { kind: 'done' };
  }

  private async execute(round: RoundRun, state: DeviceState): Promise<void> {
    const { plan } = round;
    this.progress(round, state);

    // 1. Deletions — revocations, never deferred by the planner.
    if (plan.deletes.length > 0 && this.allowed(state, 'deletes')) {
      const employeeNos = plan.deletes.map((item) => String(item.terminalNo));
      // Уходят все записанные — одним mode: all (0,3 с), иначе пачками UserInfo/Delete (разведка В22).
      const deleted = await this.attempt(round, state, 'deletes', 'revoke', (signal) =>
        plan.deleteAll
          ? round.driver.deleteAllUsers({ signal })
          : round.driver.deleteUsers(employeeNos, {
              signal,
              onProgress: ({ done }) => this.progress(round, state, done),
            }),
      );
      if (deleted) {
        for (const item of plan.deletes) round.changes.push({ kind: 'erased', personaId: item.personaId });
      }
      round.done += plan.deletes.length;
      this.progress(round, state);
    }

    // Whose data a person-level failure is pinned to (`error_input_hash`).
    const desiredOf = new Map([...plan.users, ...plan.cards, ...plan.faces].map((part) => [part.personaId, part.desired]));

    // 2. Trims: the cards and faces of everybody whose cards or face changed
    // come off before anybody's go on (phases 5–6) — a card or a face moving
    // from A to B gets through in one round, whichever of the two is first
    // (one face cannot be on two people, ADR-0011, п. 16). Taking access
    // away — the revocation class.
    const trimFailed = new Set<string>();
    for (const trim of plan.trims) {
      if (round.interruption !== null) break;
      if (!trim.cards && !trim.face) continue;
      round.done += Number(trim.cards) + Number(trim.face);
      if (!this.allowed(state, 'changes')) {
        trimFailed.add(trim.personaId);
        continue;
      }
      const employeeNo = String(trim.terminalNo);
      try {
        if (trim.cards) {
          await this.send(round, 'revoke', (signal) => round.driver.deleteCards(employeeNo, { signal }));
          round.changes.push({ kind: 'cards', personaId: trim.personaId, cardsHash: null, clearsError: false });
        }
        // Recorded as taken off, as the cards (ADR-0019, п. 27): a photo that
        // came back to the old one after a failure must still be sent.
        if (trim.face) {
          await this.send(round, 'revoke', (signal) => round.driver.deleteFace(employeeNo, { signal }));
          round.changes.push({ kind: 'face', personaId: trim.personaId, faceKey: null, photoSha256: null, clearsError: false });
        }
      } catch (error) {
        trimFailed.add(trim.personaId);
        const desired = desiredOf.get(trim.personaId);
        this.failed(round, state, 'changes', error, trim.personaId, desired === undefined ? null : this.inputHash(desired));
      }
      this.progress(round, state);
    }

    // 3. Week plans, then templates. A narrowed schedule takes access away from
    // the whole group — the revocation class.
    const notWritten = new Set<number>();
    if (plan.templates.length > 0 && round.interruption === null) {
      const intervals = await this.semaphores.database.use(() =>
        this.sync.findScheduleIntervals(this.prisma, plan.templates.map((template) => template.scheduleId)),
      );
      for (const template of plan.templates) {
        const written =
          round.interruption === null &&
          this.allowed(state, 'templates') &&
          (await this.attempt(round, state, 'templates', 'revoke', async (signal) => {
            await round.driver.writeWeekPlan(template.templateNo, buildWeekPlan(intervals.get(template.scheduleId) ?? []), { signal });
            await round.driver.writePlanTemplate(template.templateNo, buildPlanTemplate(template.templateNo), { signal });
          }));
        if (written) round.changes.push({ kind: 'template', templateNo: template.templateNo, hash: template.desiredHash });
        else notWritten.add(template.templateNo);
        round.done += 1;
        this.progress(round, state);
      }
    }

    // 4. UserInfo — changes, then additions (the planner's order).
    const usersWritten = new Set<string>();
    if (plan.users.length > 0 && round.interruption === null) {
      const personaIds = plan.users.map((user) => user.personaId);
      const [fields, sealedPins] = await this.semaphores.database.use(() =>
        Promise.all([this.personas.findTerminalUsersByIds(this.prisma, personaIds), this.pins.findSealed(this.prisma, personaIds)]),
      );
      for (const user of plan.users) {
        if (round.interruption !== null) break;
        round.done += 1;
        const kind: SyncWorkKind = user.kind === 'change' ? 'changes' : 'additions';
        const person = fields.get(user.personaId);
        // Deleted since the plan — the next reconcile erases them; the template
        // did not get through — RightPlan would point at nothing (ADR-0019, п. 17).
        if (person === undefined || notWritten.has(user.desired.templateNo) || !this.allowed(state, kind)) continue;
        // By `hasPin` of the same person read: a pin set between the two reads
        // is not sent under the plan's hash of «no pin» — its new `set_at`
        // makes the person divergent again, the next round sends it. A pin
        // removed in between — nothing sealed, `""` goes.
        const sealed = person.hasPin ? sealedPins.get(user.personaId) : undefined;
        try {
          const terminalUser = buildTerminalUser({ ...person, templateNo: user.desired.templateNo }, round.profile);
          // A change may take access away (a shorter term, a narrower group) — the revocation class.
          const pinOpened = await this.send(round, user.kind === 'change' ? 'revoke' : 'apply', async (signal) => {
            // Opened inside the lane task, right before the body is made: the
            // plain pin lives in this call only (ADR-0018, п. 5). One the key
            // does not open goes as `""` — the person is written all the same:
            // a stale pin must not stay on the terminal, and a change that
            // takes access away must not wait for the key.
            const pin = sealed === undefined ? null : this.pins.open(user.personaId, sealed);
            await round.driver.setUpUser(terminalUser, pin, { signal });
            return sealed === undefined || pin !== null;
          });
          // Without its pin the person is on the terminal but not as desired:
          // the applied hash says so (`userHashWithoutPin`), the error says why.
          const userHash = pinOpened ? user.desired.userHash : userHashWithoutPin(user.desired.userHash);
          round.changes.push({ kind: 'user', personaId: user.personaId, userHash, templateNo: user.desired.templateNo });
          usersWritten.add(user.personaId);
          if (!pinOpened) this.pinNotSent(round, user.personaId, this.inputHash(user.desired));
        } catch (error) {
          this.failed(round, state, kind, error, user.personaId, this.inputHash(user.desired));
        }
        this.progress(round, state);
        await this.flushFull(round);
      }
    }

    // 5. Cards — each a `SetUp` of its own, as stored (recon В9: no
    // normalization). Only to a person on the terminal: an addition whose
    // UserInfo did not get through this round has nobody to hold them. A
    // change whose UserInfo failed is still there with its old data — its new
    // cards go on, the error of its UserInfo stays.
    if (plan.cards.length > 0 && round.interruption === null) {
      const kinds = new Map(plan.users.map((user) => [user.personaId, user.kind]));
      const numbers = await this.semaphores.database.use(() =>
        this.personas.findTerminalCardsByIds(this.prisma, plan.cards.map((part) => part.personaId)),
      );
      for (const part of plan.cards) {
        if (round.interruption !== null) break;
        round.done += 1;
        const userKind = kinds.get(part.personaId);
        const kind: SyncWorkKind = userKind === 'add' ? 'additions' : 'changes';
        const cards = numbers.get(part.personaId);
        if (
          cards === undefined ||
          (userKind === 'add' && !usersWritten.has(part.personaId)) ||
          trimFailed.has(part.personaId) ||
          !this.allowed(state, kind)
        ) {
          continue;
        }
        const employeeNo = String(part.desired.terminalNo);
        let written = true;
        for (const cardNo of cards) {
          try {
            const card = buildCardInfo(employeeNo, cardNo);
            // Giving access — the apply class, as additions.
            await this.send(round, 'apply', (signal) => round.driver.setUpCard(card, { signal }));
          } catch (error) {
            // The cards got through in part: the hash stays unwritten, the next
            // attempt takes them all off first (phase 2) and writes them again.
            this.failed(round, state, kind, error, part.personaId, this.inputHash(part.desired));
            written = false;
            break;
          }
        }
        if (written) {
          const clearsError = !round.failedPersons.has(part.personaId);
          round.changes.push({ kind: 'cards', personaId: part.personaId, cardsHash: part.desired.cardsHash, clearsError });
        }
        this.progress(round, state);
        await this.flushFull(round);
      }
    }

    // 6. Faces — as the cards: only to a person on the terminal, and not after
    // a failed trim (the old face may still be there). The JPEG is made out of
    // the lane — deriving it holds the image semaphore, not the device — and
    // sent within the Pi's photo-upload limit. A face refused (no face found,
    // a photo that cannot be prepared) is class a at the person: the user
    // and the cards above are already on the terminal, they stay (plan,
    // «Фото для терминала»).
    if (plan.faces.length > 0 && round.interruption === null) {
      const kinds = new Map(plan.users.map((user) => [user.personaId, user.kind]));
      const photos = await this.semaphores.database.use(() =>
        this.personas.findTerminalPhotosByIds(this.prisma, plan.faces.map((part) => part.personaId)),
      );
      const deviceMaxBytes = round.device.capabilities?.faceMaxBytes ?? null;
      for (const part of plan.faces) {
        if (round.interruption !== null) break;
        round.done += 1;
        const userKind = kinds.get(part.personaId);
        const kind: SyncWorkKind = userKind === 'add' ? 'additions' : 'changes';
        const photo = photos.get(part.personaId);
        // Deleted, or the photo removed since the plan — the next reconcile sees it.
        if (
          photo === undefined ||
          photo === null ||
          (userKind === 'add' && !usersWritten.has(part.personaId)) ||
          trimFailed.has(part.personaId) ||
          !this.allowed(state, kind)
        ) {
          continue;
        }
        try {
          const jpeg = await this.faces.jpegOf(photo, deviceMaxBytes);
          await this.semaphores.photoUploads.use(() =>
            // Giving access — the apply class, as additions.
            this.send(round, 'apply', (signal) => round.driver.setUpFace(String(part.desired.terminalNo), jpeg, { signal })),
          );
          // The key of the photo actually sent — it may be newer than the plan's.
          const faceKey = terminalFaceKey(photo.sha256, FACE_PROFILE_VERSION);
          round.changes.push({
            kind: 'face',
            personaId: part.personaId,
            faceKey,
            photoSha256: photo.sha256,
            clearsError: !round.failedPersons.has(part.personaId),
          });
        } catch (error) {
          const refusal = faceRefusalCode(error);
          if (refusal !== null && photo.accepted) {
            // Тот же файл терминалы уже принимали — это сбой терминала (разовый
            // SubpicAnalysisModelingError сразу после удаления и возврата
            // сотрудника), а не приговор фото: его не удаляем и не помечаем,
            // лицо уходит снова с растущей паузой.
            this.faceRetry(round, part.personaId, this.inputHash(part.desired), refusal.code);
          } else {
            // The terminal refused this photo (no face, poor quality): the photo
            // is marked unfit after the round, and the pair's error says why in
            // words, not as a bare code of the terminal.
            if (refusal !== null) round.rejectedFaces.push({ personaId: part.personaId, sha256: photo.sha256, code: refusal.code });
            const describe = refusal === null ? personFailureException : () => faceRejectedException(refusal.code, round.label);
            this.failed(round, state, kind, error, part.personaId, this.inputHash(part.desired), describe);
          }
        }
        this.progress(round, state);
        await this.flushFull(round);
      }
    }

    // 7. Retirement. After the people are recorded: the number is released
    // only when nobody applied points at it (the foreign key of step 106).
    if (plan.retire.length > 0 && round.interruption === null) {
      await this.flush(round);
      for (const retire of plan.retire) {
        if (round.interruption !== null) break;
        if (retire.disable) {
          round.done += 1;
          const disabled =
            this.allowed(state, 'retire') &&
            (await this.attempt(round, state, 'retire', 'apply', (signal) => round.driver.disableTemplate(retire.templateNo, { signal })));
          this.progress(round, state);
          if (!disabled) continue;
        }
        round.changes.push({ kind: 'retired', templateNo: retire.templateNo });
      }
    }
  }

  /**
   * One device-level operation through the lane. `false` — it failed and the
   * failure is handled: the kind paused, the round interrupted, or — for a
   * refusal of our own data (a template the terminal would not take) — an
   * error in the device status.
   */
  private async attempt(
    round: RoundRun,
    state: DeviceState,
    kind: SyncWorkKind,
    priority: LanePriority,
    call: (signal: AbortSignal) => Promise<void>,
  ): Promise<boolean> {
    try {
      await this.send(round, priority, call);
      return true;
    } catch (error) {
      this.failed(round, state, kind, error, null, null);
      return false;
    }
  }

  private send<T>(round: RoundRun, priority: LanePriority, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return this.lanes.laneOf(round.device.id).run(priority, ({ signal }) => call(signal));
  }

  /** @param personaId the person the operation wrote — `null` for device-level operations. */
  private failed(
    round: RoundRun,
    state: DeviceState,
    kind: SyncWorkKind,
    error: unknown,
    personaId: string | null,
    inputHash: string | null,
    describe: (error: unknown, device: DeviceLabel) => AppException = personFailureException,
  ): void {
    const action = failureAction(error);
    switch (action.kind) {
      case 'retry':
      case 'stop':
        round.interruption = action.kind;
        return;
      case 'pause':
        state.paused.set(kind, {
          until: Date.now() + this.settings.devicePauseMs,
          onlineSince: this.connections.onlineSince(round.device.id),
          error: personFailureException(error, round.label),
        });
        return;
      case 'person': {
        const exception = describe(error, round.label);
        if (personaId === null || inputHash === null) {
          // Our own device-level data refused (a week plan the terminal would
          // not take) — nobody to pin it on: the kind waits, the status says why.
          state.paused.set(kind, {
            until: Date.now() + this.settings.devicePauseMs,
            onlineSince: this.connections.onlineSince(round.device.id),
            error: exception,
          });
          return;
        }
        round.failedPersons.add(personaId);
        round.changes.push({
          kind: 'failed',
          personaId,
          errorClass: action.errorClass,
          errorCode: exception.code,
          errorText: exception.message,
          errorInputHash: inputHash,
          // Class a waits for its input to change (the preparer compares the
          // hash); class b — for the holder to be served by the next rounds.
          retryAt: action.errorClass === 'conflict' ? new Date(Date.now() + this.settings.conflictRetryMs) : null,
        });
      }
    }
  }

  /** What a person's write was made of, the key pins are opened with included (`syncInputHash`). */
  private inputHash(desired: DesiredPersona): string {
    return syncInputHash(desired, this.pins.keyId);
  }

  /**
   * The person went on the terminal without the pin (step 115): class a —
   * the same key would not open it the next round either. Recorded after its
   * `user` change, which clears errors; the cards and the face that follow do
   * not clear it (`failedPersons`).
   */
  private pinNotSent(round: RoundRun, personaId: string, inputHash: string): void {
    const exception = pinNotSentException(round.label);
    round.failedPersons.add(personaId);
    round.changes.push({
      kind: 'failed',
      personaId,
      errorClass: 'data',
      errorCode: exception.code,
      errorText: exception.message,
      errorInputHash: inputHash,
      retryAt: null,
    });
  }

  /**
   * Терминал отверг уже принятое фото: класс b — пара ждёт `retry_at`, затем
   * лицо уходит снова; пауза удваивается с каждым таким отказом подряд
   * (`nextFaceRetryMs`). Раунды идут только у терминала на связи, так что
   * отказ — всегда ответ живого терминала, а не потеря связи.
   */
  private faceRetry(round: RoundRun, personaId: string, inputHash: string, code: string | null): void {
    const exception = faceRetryingException(code, round.label);
    round.failedPersons.add(personaId);
    round.changes.push({
      kind: 'failed',
      personaId,
      errorClass: 'conflict',
      errorCode: exception.code,
      errorText: exception.message,
      errorInputHash: inputHash,
      retryAt: new Date(Date.now() + nextFaceRetryMs(round.faceRetries.get(personaId), this.settings)),
    });
  }

  /** Writes a batch as soon as one is full: a long round does not keep hundreds of rows in memory. */
  private async flushFull(round: RoundRun): Promise<void> {
    if (round.changes.length - round.flushed >= this.settings.appliedBatchSize) await this.flush(round);
  }

  /** Writes what is not written yet, `appliedBatchSize` rows per transaction. */
  private async flush(round: RoundRun): Promise<void> {
    while (round.flushed < round.changes.length) {
      const batch = round.changes.slice(round.flushed, round.flushed + this.settings.appliedBatchSize);
      // No AuditWriter inside: the applied state is not a journal event, so a
      // plain transaction (docs/PATTERNS.md, «Транзакции и аудит»). The photos of
      // the faces written are accepted by the terminal — in the same
      // transaction as the faces themselves (`PhotoVerdicts.accept`, no entry).
      const accepted = batch.flatMap((change) =>
        change.kind === 'face' && change.photoSha256 !== null ? [{ personaId: change.personaId, sha256: change.photoSha256 }] : [],
      );
      await this.semaphores.database.use(() =>
        this.prisma.$transaction(async (tx) => {
          await this.sync.applyChanges(tx, round.device.id, batch);
          await this.verdicts.accept(tx, accepted);
        }),
      );
      round.flushed += batch.length;
    }
  }

  private allowed(state: DeviceState, kind: SyncWorkKind): boolean {
    const pause = state.paused.get(kind);
    return pause === undefined || pause.until <= Date.now();
  }

  /** A pause ends with its time, or with a new connection — the operator freed the terminal and reconnected it. */
  private expirePauses(deviceId: string, state: DeviceState): void {
    const onlineSince = this.connections.onlineSince(deviceId);
    for (const [kind, pause] of state.paused) {
      if (pause.until <= Date.now() || pause.onlineSince !== onlineSince) state.paused.delete(kind);
    }
  }

  private progress(round: RoundRun, state: DeviceState, deleting = 0): void {
    this.setStatus(state, round.device.id, { progress: { done: round.done + deleting, total: round.total } });
  }

  private finish(state: DeviceState, deviceId: string, result: { errors: readonly AppException[]; deferred: number }): void {
    const paused = [...state.paused.values()].map((pause) => pause.error);
    this.setStatus(state, deviceId, {
      running: false,
      progress: null,
      deferred: result.deferred,
      errors: [...result.errors, ...paused],
      lastRoundAt: Date.now(),
    });
  }

  /** Throttled by the publisher (1 s per device, ADR-0013); the frame carries the id only — the page re-reads. */
  private setStatus(state: DeviceState, deviceId: string, patch: Partial<DeviceSyncStatus>): void {
    state.status = { ...state.status, ...patch };
    this.transient.publish({ type: 'device.syncProgress', deviceId });
  }

  private stateOf(deviceId: string): DeviceState {
    let state = this.states.get(deviceId);
    if (!state) {
      state = {
        failures: 0,
        paused: new Map(),
        status: { running: false, progress: null, deferred: 0, errors: [], lastRoundAt: null },
      };
      this.states.set(deviceId, state);
    }
    return state;
  }
}
