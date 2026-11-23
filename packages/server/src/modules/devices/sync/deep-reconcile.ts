import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ThrottledLog } from '../../../common/logging/throttled-log';
import { DomainEventsService } from '../../../common/events/domain-events.service';
import { OUTBOX_POKER, type OutboxPoker } from '../../../common/events/outbox-poker';
import { withDomainEvents } from '../../../common/events/with-domain-events';
import { PrismaService } from '../../../database/prisma.service';
import { AuditWriter, type AuditActor } from '../../audit/audit.writer';
import { PersonasRepository } from '../../personas/personas.repository';
import { DeviceConnections } from '../connection/device-connections';
import type { RuntimeDevice } from '../devices.repository';
import type { AccessDeviceDriver } from '../driver/access-device-driver';
import { driverLimits } from '../driver/driver-limits';
import { DeviceLanes } from '../runtime/device-lanes';
import { DeviceSemaphores } from '../runtime/semaphore';
import { DeviceSyncRepository } from './device-sync.repository';
import { SYNC_DRIVER_FACTORY, type SyncDriverFactory } from './sync-executor';
import { DEVICE_SYNC_EXECUTOR_SETTINGS, failureAction, type SyncExecutorSettings } from './sync-failures';

/**
 * Why a deep reconcile was asked for:
 * - `counts` — the device (re)connected: runs only when the terminal holds
 *   another number of people than the system wrote there;
 * - `nightly` — the night run, shifted per device (SyncTrigger);
 * - `operator` — the button (`POST /devices/:id/deep-reconcile`).
 */
export type DeepReconcileReason = 'counts' | 'nightly' | 'operator';

export type DeepReconcileAsk = {
  readonly reason: DeepReconcileReason;
  /** Who pressed the button — the journal entry is theirs; `null` — the system. */
  readonly actor: AuditActor;
};

/**
 * - `done` — ran, or was not needed (the counters agree), or cannot run on this
 *   device (its limits are unknown — the round says so in the status);
 * - `retry` — the terminal failed transiently or the listing did not add up:
 *   the same again after `afterMs`;
 * - `stop` — the password (the connection owns it) or a device-level refusal
 *   (logged): not repeated until asked again.
 */
export type DeepReconcileOutcome =
  | { readonly kind: 'done'; readonly removed: number; readonly forgotten: number }
  | { readonly kind: 'retry'; readonly afterMs: number }
  | { readonly kind: 'stop' };

/**
 * The listing did not add up (pages shifted under another program's writes,
 * a page promised more and brought nothing): what it says is not the
 * terminal, and acting on it could erase people or re-upload thousands.
 */
class IncompleteListing extends Error {}

/**
 * The deep reconcile (step 117; stage2 plan, «Принятие устройства, чужие люди,
 * замена», Т9). The regular round compares the database with what the system
 * itself wrote (`device_personas`) and never reads the terminal (ADR-0019,
 * п. 45). This reads it: the `employeeNo` list page by page, against
 * `device_personas`:
 *
 * - on the terminal, no row — **deleted** from the terminal: added past the
 *   system (by hand, another program), the system cannot block them. Those
 *   whose number is no employee's are journaled — «удалено N людей, которых
 *   нет в системе». A number of an employee without a row is a write whose
 *   record was lost (a crash between the request and the batch): deleted too,
 *   without a journal line — whatever it holds (cards of an older write) goes
 *   with it, and the round writes the person back from scratch if desired;
 * - written, not on the terminal — the row is **forgotten**: the next round
 *   sees an `add` and writes the person again (with the templates, see
 *   `forgetWrittenTemplates`).
 *
 * Contents are not compared (names, cards, faces): the listing carries only
 * numbers — the search answer holds every pin, and nothing else leaves the
 * driver (ADR-0011, п. 13).
 *
 * Runs from SyncTrigger in place of the device's round, before a full one:
 * one round of the device in flight, so no round writes a person to the
 * terminal between the listing and the comparison — such a person would
 * look like a stranger. Listing pages are `bulk` lane tasks (plan: «фото /
 * глубокая сверка» — the lowest class), the deletion is a revocation.
 */
@Injectable()
export class DeviceDeepReconciler {
  private readonly logger = new Logger(DeviceDeepReconciler.name);
  /** Lines that repeat per round or tick (step 125). */
  private readonly throttled = new ThrottledLog(this.logger);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sync: DeviceSyncRepository,
    private readonly personas: PersonasRepository,
    private readonly audit: AuditWriter,
    private readonly domainEvents: DomainEventsService,
    @Inject(OUTBOX_POKER) private readonly outbox: OutboxPoker,
    private readonly lanes: DeviceLanes,
    private readonly semaphores: DeviceSemaphores,
    private readonly connections: DeviceConnections,
    @Inject(SYNC_DRIVER_FACTORY) private readonly driverOf: SyncDriverFactory,
    @Inject(DEVICE_SYNC_EXECUTOR_SETTINGS) private readonly settings: SyncExecutorSettings,
  ) {}

  async run(device: RuntimeDevice, ask: DeepReconcileAsk): Promise<DeepReconcileOutcome> {
    const limits = device.capabilities ? driverLimits(device.capabilities).limits : null;
    // No guessing (AGENTS.md, «Устройства», п. 10): the round puts
    // `device.unsupported` into the status; there is nothing to list with.
    if (limits === null) return { kind: 'done', removed: 0, forgotten: 0 };
    if (ask.reason === 'counts' && !(await this.countsDiffer(device))) return { kind: 'done', removed: 0, forgotten: 0 };

    const driver = this.driverOf(device, limits);
    try {
      const listed = await this.list(device, driver);
      return await this.reconcile(device, driver, listed, ask.actor);
    } catch (error) {
      if (error instanceof IncompleteListing) {
        this.throttled.warn(`listing:${device.id}`, `Deep reconcile of device ${device.id}: the terminal's listing did not add up, retrying later`);
        return { kind: 'retry', afterMs: this.settings.backoffMaxMs };
      }
      const action = failureAction(error);
      if (action.kind === 'retry') return { kind: 'retry', afterMs: this.settings.backoffMaxMs };
      if (action.kind !== 'stop') {
        // A refusal of the search or of the deletion as such (class a/c): the
        // same request would be refused again — waits for the next ask. The
        // message has method, path and codes only (isapi-errors.ts).
        this.throttled.warn(`refused:${device.id}`, `Deep reconcile of device ${device.id} refused: ${(error as Error).message}`);
      }
      return { kind: 'stop' };
    }
  }

  /**
   * On a connection: the terminal's `UserInfo/Count` (read by the connect)
   * against the people the system wrote. Only people: the applied state keeps
   * a hash of a person's cards, not their number, and faces missing under
   * people who are there are not what the listing repairs — a counter the
   * deep reconcile cannot bring back in line would run it on every connection.
   */
  private async countsDiffer(device: RuntimeDevice): Promise<boolean> {
    const persons = this.connections.recordCountsOf(device.id)?.persons ?? null;
    // The terminal did not report its counter: nothing to compare — the night run covers it.
    if (persons === null) return false;
    const written = await this.semaphores.database.use(() => this.sync.countAppliedPersonas(this.prisma, device.id));
    return persons !== written;
  }

  /** Every `employeeNo` on the terminal: one lane task per page, so a revocation goes in between. */
  private async list(device: RuntimeDevice, driver: AccessDeviceDriver): Promise<Set<string>> {
    const lane = this.lanes.laneOf(device.id);
    const searchId = randomUUID();
    const listed = new Set<string>();
    let position = 0;
    for (;;) {
      const page = await lane.run('bulk', ({ signal }) => driver.listUsers(searchId, position, { signal }));
      for (const { employeeNo } of page.users) listed.add(employeeNo);
      position += page.users.length;
      if (!page.more) {
        if (listed.size !== page.totalMatches) throw new IncompleteListing();
        return listed;
      }
      if (page.users.length === 0 || position > page.totalMatches) throw new IncompleteListing();
    }
  }

  private async reconcile(
    device: RuntimeDevice,
    driver: AccessDeviceDriver,
    listed: ReadonlySet<string>,
    actor: AuditActor,
  ): Promise<DeepReconcileOutcome> {
    const applied = await this.semaphores.database.use(() => this.sync.findAppliedPersonas(this.prisma, device.id));
    const known = new Set(applied.map((row) => String(row.terminalNo)));
    const strangers = [...listed].filter((employeeNo) => !known.has(employeeNo));
    const missing = applied.filter((row) => row.written && !listed.has(String(row.terminalNo))).map((row) => row.personaId);
    if (strangers.length === 0 && missing.length === 0) return { kind: 'done', removed: 0, forgotten: 0 };

    // Only numbers `String(terminal_no)` can be ours (ADR-0018): «007», or a
    // number past the column's range, is nobody's — and must not reach the query.
    const ours = await this.semaphores.database.use(() =>
      this.personas.findIdsByTerminalNosIncludingDeleted(
        this.prisma,
        strangers.filter(isTerminalNo).map(Number),
      ),
    );
    const foreign = strangers.filter((employeeNo) => !(isTerminalNo(employeeNo) && ours.has(Number(employeeNo))));

    if (strangers.length > 0) {
      // На терминале только чужие — все разом mode: all (0,3 с), иначе пачками (разведка В22).
      const everyone = strangers.length === listed.size;
      await this.lanes
        .laneOf(device.id)
        .run('revoke', ({ signal }) => (everyone ? driver.deleteAllUsers({ signal }) : driver.deleteUsers(strangers, { signal })));
    }

    const forgotten = await this.semaphores.database.use(() =>
      withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
        const count = await this.sync.forgetMissingPersonas(tx, device.id, missing);
        if (count > 0) await this.sync.forgetWrittenTemplates(tx, device.id);
        if (foreign.length > 0) {
          await this.audit.write(tx, {
            type: 'device.foreignPersonsRemoved',
            actor,
            target: { device: { id: device.id, name: device.name } },
            params: { name: device.name, count: foreign.length },
          });
        }
        return { result: count };
      }),
    );
    // Numbers, never names or bodies (AGENTS.md, «Устройства», п. 1).
    this.logger.log(`Deep reconcile of device ${device.id}: removed ${strangers.length}, to write again ${forgotten}`);
    return { kind: 'done', removed: strangers.length, forgotten };
  }
}

/** `String(terminal_no)` of some `SERIAL` value: digits, no leading zero, within int4. */
function isTerminalNo(employeeNo: string): boolean {
  return /^[1-9]\d{0,9}$/.test(employeeNo) && Number(employeeNo) <= 2_147_483_647;
}
