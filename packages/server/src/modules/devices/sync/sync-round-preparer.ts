import { Inject, Injectable } from '@nestjs/common';
import { AppException } from '@reflex/shared';
import { fromDbDate } from '../../../common/time/date-only';
import { PrismaService } from '../../../database/prisma.service';
import { DevicesRepository, type RuntimeDevice } from '../devices.repository';
import { terminalPayloadProfile, type PayloadProfileResult, type TerminalPayloadProfile } from '../payload/payload-profile';
import { DeviceSyncRepository, type PersonaDivergence, type PersonaFailure } from './device-sync.repository';
import { DeviceTemplateAllocator } from './device-template-allocator';
import { planRound, SYNC_ROUND_BUDGET, type RoundBudget, type RoundPlan, type WritableParts } from './round-planner';
import { previousFaceRetries, syncInputHash } from './sync-failures';
import type { SyncRequest } from './sync-runner';
import { TerminalPins } from './terminal-pins';

export type PreparedRound = {
  /** `null` — nothing can be planned: the device is gone, or its limits are unknown (`errors`). */
  readonly plan: RoundPlan | null;
  /** What `UserInfo` is built with on this device; `null` exactly when `plan` is. */
  readonly profile: TerminalPayloadProfile | null;
  /**
   * Device-level errors for the device status (step 112): numbers ran out for
   * some groups (the rest are planned), the terminal did not report a limit
   * the `UserInfo` builder needs (nobody is planned).
   */
  readonly errors: readonly AppException[];
  /**
   * Прошлая пауза повтора лица по сотрудникам, чьё уже принятое фото терминал
   * отверг (`previousFaceRetries`): следующий такой отказ ждёт вдвое дольше.
   */
  readonly faceRetries: ReadonlyMap<string, number>;
};

export type PrepareOptions = {
  /** What «the retry time has come» is measured against. */
  readonly now?: Date;
  /** The parts the executor can write (step 112: no cards and faces before steps 113–114). */
  readonly writable?: WritableParts;
};

/**
 * The database part of a round (step 111; stage2 plan, «Раунды»: «подготовка
 * в БД — выделение номеров шаблонов, сверка»).
 *
 * One transaction for the allocation and both reconciliations: the people are
 * reconciled against the template numbers this very allocation gave out. Apart,
 * a group getting its number between the two would make its people «not
 * desired» in one read and «desired» in the next — a deletion and a re-upload
 * for nothing. No `AuditWriter` inside, so a plain `$transaction`: there is no
 * «after commit» to reach (docs/PATTERNS.md, «Транзакции и аудит»).
 *
 * Nothing of the terminal here: the plan goes to the executor, which sends it
 * outside the transaction (AGENTS.md, «Устройства», п. 4).
 */
@Injectable()
export class SyncRoundPreparer {
  constructor(
    private readonly prisma: PrismaService,
    private readonly devices: DevicesRepository,
    private readonly allocator: DeviceTemplateAllocator,
    private readonly sync: DeviceSyncRepository,
    @Inject(SYNC_ROUND_BUDGET) private readonly budget: RoundBudget,
    private readonly pins: TerminalPins,
  ) {}

  async prepare(deviceId: string, request: SyncRequest, options: PrepareOptions = {}): Promise<PreparedRound> {
    const now = options.now ?? new Date();
    return this.prisma.$transaction(async (tx) => {
      const device = await this.devices.findRuntimeDevice(tx, deviceId);
      if (device === null) return { plan: null, profile: null, errors: [], faceRetries: new Map() };

      const profile = deviceProfileOf(device);
      if (profile.profile === null) {
        // Guessing a limit would either cut names needlessly or get a bare
        // `badJsonContent` for everybody (ADR-0018, п. 14): nobody is planned.
        const features = profile.missing.join(', ');
        return {
          plan: null,
          profile: null,
          errors: [new AppException('device.unsupported', { name: device.name, deviceId, features })],
          faceRetries: new Map(),
        };
      }

      const allocation = await this.allocator.allocate(tx, deviceId);
      const templates = await this.sync.reconcileTemplates(tx, deviceId);
      const personaIds = request.scope.kind === 'personas' ? request.scope.personaIds : undefined;
      const personas = await this.sync.reconcilePersonas(tx, deviceId, profile.profile, personaIds);
      const failures = await this.sync.findPersonaFailures(tx, deviceId);
      const settled = settledFailures(personas, failures, personaIds);
      if (settled.length > 0) await this.sync.clearPersonaErrors(tx, deviceId, settled);
      const backoff = waitingPersonas(personas, failures, now, this.pins.keyId);

      // Step 221: while people kept at adoption are not rewritten, no template is written (`holdTemplates`).
      const holdTemplates = (await this.sync.countKeptPending(tx, deviceId)) > 0;
      const refused = new Set(failures.filter((failure) => failure.errorClass === 'data').map((failure) => failure.personaId));
      const planned = planRound(
        { personas, templates, hot: request.hot, backoff, refused, writable: options.writable, holdTemplates },
        this.budget,
      );
      // Уходят все записанные — mode: all (разведка В22). Считается по всем строкам устройства, а не по
      // области запроса: «все» — только если на терминале не остаётся никого из записанных.
      const leaving = planned.deletes.map((item) => item.personaId);
      const deleteAll = leaving.length > 0 && (await this.sync.countWrittenStaying(tx, deviceId, leaving)) === 0;
      const plan = deleteAll ? { ...planned, deleteAll } : planned;
      return {
        plan,
        profile: profile.profile,
        errors: allocation.error ? [allocation.error] : [],
        faceRetries: previousFaceRetries(failures),
      };
    });
  }
}

/**
 * What `UserInfo` is built with on the device, or which limits it did not
 * report. Also the sync status (step 118): it reconciles the same way.
 */
export function deviceProfileOf(device: RuntimeDevice): PayloadProfileResult {
  const capabilities = device.capabilities;
  return capabilities
    ? terminalPayloadProfile({
        employeeNoMaxLength: capabilities.employeeNoMaxLength,
        nameMaxBytes: capabilities.nameMaxBytes,
        validMinDate: fromDbDate(capabilities.validMinDate),
        validMaxDate: fromDbDate(capabilities.validMaxDate),
      })
    : { profile: null, missing: ['UserInfo'] };
}

/**
 * People with an error who no longer differ from the terminal at all — the
 * error is about a write nobody needs any more (step 114; ADR-0019, п. 36).
 * The common case: the terminal found no face in the photo, and the operator
 * removed the photo — no face is desired, none is applied, nothing is left
 * to write, and nothing would ever clear the error the operator sees.
 *
 * Only people the reconcile looked at: a pointed round (`personaIds`) knows
 * nothing about the others.
 */
function settledFailures(
  personas: readonly PersonaDivergence[],
  failures: readonly PersonaFailure[],
  personaIds: readonly string[] | undefined,
): string[] {
  const divergent = new Set(personas.map((item) => item.personaId));
  const scope = personaIds === undefined ? null : new Set(personaIds);
  return failures
    .filter((failure) => (scope === null || scope.has(failure.personaId)) && !divergent.has(failure.personaId))
    .map((failure) => failure.personaId);
}

/**
 * Who the round leaves alone (ADR-0019, п. 16): a person whose retry time
 * has not come (class b), and a person the terminal refused for its data
 * (class a) while the data are the same — the same write would be refused
 * the same way. Deletions are never held (the planner does not look).
 */
export function waitingPersonas(
  personas: readonly PersonaDivergence[],
  failures: readonly PersonaFailure[],
  now: Date,
  pinKeyId: string,
): Set<string> {
  const desired = new Map(personas.flatMap((item) => (item.kind === 'delete' ? [] : [[item.personaId, item.desired] as const])));
  const waiting = new Set<string>();
  for (const failure of failures) {
    const target = desired.get(failure.personaId);
    if (target === undefined) continue;
    const pausing = failure.retryAt !== null && failure.retryAt > now;
    const sticky = failure.errorClass === 'data' && failure.errorInputHash === syncInputHash(target, pinKeyId);
    if (pausing || sticky) waiting.add(failure.personaId);
  }
  return waiting;
}
