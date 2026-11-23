import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  AppException,
  formatErrorMessage,
  type AdoptDeviceDto,
  type DeviceAdoptionInspection,
  type DeviceIdentity,
  type DeviceItem,
} from '@reflex/shared';
import type { DeviceRetirement, User } from '../../../../generated/prisma/client';
import { isUniqueViolation } from '../../../common/database/prisma-errors';
import { DomainEventsService } from '../../../common/events/domain-events.service';
import { OUTBOX_POKER, type OutboxPoker } from '../../../common/events/outbox-poker';
import { withDomainEvents } from '../../../common/events/with-domain-events';
import { PrismaService } from '../../../database/prisma.service';
import type { PrismaLike } from '../../../database/transaction.types';
import { AuditWriter } from '../../audit/audit.writer';
import { PersonasRepository } from '../../personas/personas.repository';
import { addressOf, connectionGap, DeviceClients } from '../connection/device-clients';
import { DeviceConnections } from '../connection/device-connections';
import { toDeviceException, type DeviceLabel } from '../connection/device-errors';
import { modelCheckRefusal } from '../connection/device-model-check';
import { parseDeviceIdentity } from '../connection/device-profile';
import { DevicesRepository, type RuntimeDevice } from '../devices.repository';
import { DevicesService } from '../devices.service';
import type { AccessDeviceDriver } from '../driver/access-device-driver';
import { driverLimits } from '../driver/driver-limits';
import { DeviceEvents } from '../events/device-events';
import { DeviceEventsRepository } from '../events/device-events.repository';
import { IsapiError } from '../isapi/isapi-errors';
import type { TerminalPayloadProfile } from '../payload/payload-profile';
import type { DeviceLane } from '../runtime/device-lane';
import { DeviceLanes } from '../runtime/device-lanes';
import { DeviceSyncRepository } from '../sync/device-sync.repository';
import { SYNC_DRIVER_FACTORY, type SyncDriverFactory } from '../sync/sync-executor';
import { deviceProfileOf } from '../sync/sync-round-preparer';
import { classifyTerminalPeople, terminalNoOf, type KeptPerson } from './classify';

/** A device that may be adopted now, with what talking to it takes. */
type Adoptable = {
  readonly device: RuntimeDevice;
  readonly label: DeviceLabel;
  readonly lane: DeviceLane;
  readonly driver: AccessDeviceDriver;
  readonly profile: TerminalPayloadProfile;
};

/** What is on the terminal, sorted out (`classifyTerminalPeople` over all pages). */
type TerminalPeople = {
  readonly persons: number;
  readonly own: readonly KeptPerson[];
  readonly leaving: readonly string[];
  readonly ownElsewhere: number;
  readonly strangers: number;
};

/**
 * Adoption of a device (steps 116, 221; stage2 plan, «Принятие устройства,
 * чужие люди, замена»; ADR-0044, п. 11–15).
 *
 * Until adopted, the system writes nothing to a terminal and reads none of its
 * passages (sync and event ingestion take adopted devices only): the people
 * on it are numbered by whoever ran it before (ADR-0016). Adoption hands it
 * to the sync in one of two ways the operator picks:
 *
 * - `clear` — everybody off, plans and templates cleared (`clearAll`); the
 *   sync writes the terminal from scratch, events from the latest one on;
 * - `keepOwn` — our own people stay with their cards and faces (a terminal
 *   deleted by mistake and added again: faces upload for hours). The rest are
 *   deleted, plans and templates cleared (`clearPlans`: nobody gets another
 *   group's schedule — a kept person is refused until its group's template is
 *   written, recon В32 (г)), the kept people recorded as «on the terminal,
 *   rewrite» (`recordKeptPersons`) — the round writes no template until their
 *   `UserInfo` and cards are the system's. A terminal the system knew
 *   continues its event cursor from the deletion (`device_retirements`):
 *   passages of the time it was away are loaded, each one the employee's only
 *   when the name in the event is the system's (`catchUpUntil`, DeviceEvents);
 *   a log reset meanwhile loads nothing of that time.
 *
 * 1. `inspect` — the people on the terminal in three classes (own, ours not
 *    for this door, strangers). A replaced terminal is the second half of a
 *    replacement (step 96): the new event epoch the quarantine opened stays.
 * 2. `adopt` — the operator confirmed exactly what they saw. The terminal is
 *    read and sorted out again; other numbers, or another terminal
 *    answering, is a refusal — nothing the operator did not see is deleted.
 *    Then the terminal work, and one transaction: `adopted`, the identity
 *    pinned (a change of it is a quarantine from now on, step 94), what the
 *    sync believed written forgotten, the kept people, the cursor, the
 *    journal. `audit.committed` of `device.adopted` / `device.adoptedKeepingOwn`
 *    starts the full sync (sync-scope).
 *
 * Every exchange goes through the device's lane and outside the transaction
 * (AGENTS.md, «Устройства», п. 2, 4). The terminal work is idempotent: a
 * failure half way leaves the device `new`, the operator inspects and adopts
 * again.
 */
@Injectable()
export class DeviceAdoptionService {
  /**
   * Adoptions in flight. Without it, a second click could wipe the terminal
   * after the first adoption committed and the sync started writing to it.
   * In memory: one server drives the terminals.
   */
  private readonly adopting = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: DevicesRepository,
    private readonly sync: DeviceSyncRepository,
    private readonly personas: PersonasRepository,
    private readonly events: DeviceEventsRepository,
    private readonly ingestion: DeviceEvents,
    private readonly devices: DevicesService,
    private readonly audit: AuditWriter,
    private readonly domainEvents: DomainEventsService,
    @Inject(OUTBOX_POKER) private readonly outbox: OutboxPoker,
    private readonly lanes: DeviceLanes,
    private readonly clients: DeviceClients,
    private readonly connections: DeviceConnections,
    @Inject(SYNC_DRIVER_FACTORY) private readonly driverOf: SyncDriverFactory,
  ) {}

  async inspect(id: string): Promise<DeviceAdoptionInspection> {
    const target = await this.adoptable(id);
    const identity = await this.readIdentity(target);
    const people = await this.readPeople(target);
    const own = people.own.length;
    const retired = own > 0 ? await this.historyToLoad(this.prisma, target.device, identity) : null;
    return {
      persons: people.persons,
      own,
      ownElsewhere: people.ownElsewhere,
      strangers: people.strangers,
      serialNumber: identity.serialNumber,
      retired: retired && { name: retired.name, deletedAt: retired.deletedAt.toISOString() },
    };
  }

  async adopt(id: string, dto: AdoptDeviceDto, actor: User): Promise<DeviceItem> {
    if (this.adopting.has(id)) {
      const device = await this.repository.findById(this.prisma, id);
      throw new AppException('device.adoptionInProgress', { name: device?.name ?? '', deviceId: id });
    }
    this.adopting.add(id);
    try {
      await this.adoptOnce(id, dto, actor);
    } finally {
      this.adopting.delete(id);
    }
    return this.devices.get(id);
  }

  private async adoptOnce(id: string, dto: AdoptDeviceDto, actor: User): Promise<void> {
    const target = await this.adoptable(id);
    const { device } = target;
    const params = { name: device.name, deviceId: device.id };

    const identity = await this.readIdentity(target);
    const people = await this.readPeople(target);
    const { expected } = dto;
    const same =
      people.persons === expected.persons &&
      people.own.length === expected.own &&
      people.ownElsewhere === expected.ownElsewhere &&
      people.strangers === expected.strangers;
    if (!same || identity.serialNumber !== dto.serialNumber) {
      throw new AppException('device.adoptionStale', { ...params, persons: people.persons });
    }
    if (dto.mode === 'keepOwn' && people.own.length === 0) {
      throw new AppException('device.adoptionNothingToKeep', params, {
        fieldErrors: { mode: formatErrorMessage('device.adoptionNothingToKeep', params) },
      });
    }
    await this.assertSerialFree(device, identity);

    // `revoke`: taking people off is a revocation — it goes before event
    // pages, settings and uploads, only a door command overtakes it. The plans
    // go after the people: until then the kept ones pass as before adoption.
    await this.deviceCall(target.label, () =>
      target.lane.run('revoke', async ({ signal }) => {
        if (dto.mode === 'clear') {
          await target.driver.clearAll({ signal });
          return;
        }
        await target.driver.deleteUsers(people.leaving, { signal });
        await target.driver.clearPlans({ signal });
      }),
    );
    // The border of the catch-up: the terminal's latest event once only our
    // own are on it. Passages up to it are checked by name (DeviceEvents.toRows).
    const retired = dto.mode === 'keepOwn' ? await this.historyToLoad(this.prisma, device, identity) : null;
    const catchUpUntil = retired ? await this.deviceCall(target.label, () => this.ingestion.newestSerialNoOf(device)) : null;

    let adopted: boolean;
    try {
      adopted = await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
        // Conditional: quarantined or adopted meanwhile — nothing is recorded.
        if (!(await this.repository.markAdopted(tx, id, identity))) return { result: false };
        await this.sync.forgetTerminal(tx, id);

        const auditTarget = { device: { id: device.id, name: device.name } };
        if (dto.mode === 'clear') {
          await this.audit.write(tx, { type: 'device.cleared', actor, target: auditTarget, params: { name: device.name } });
        }
        // At «keep own» — strangers only: our people who leave are not «people the system does not have».
        const removed = dto.mode === 'clear' ? people.persons : people.strangers;
        if (removed > 0) {
          await this.audit.write(tx, {
            type: 'device.foreignPersonsRemoved',
            actor,
            target: auditTarget,
            params: { name: device.name, count: removed },
          });
        }
        if (dto.mode === 'clear') {
          await this.audit.write(tx, { type: 'device.adopted', actor, target: auditTarget, params: { name: device.name } });
          return { result: true };
        }

        await this.sync.recordKeptPersons(tx, id, people.own.map((person) => person.personaId));
        if (retired && catchUpUntil !== null) {
          await this.events.continueCursor(tx, id, {
            lastSerialNo: retired.lastSerialNo!,
            lastEventAt: retired.lastEventAt,
            catchUpUntil,
          });
        }
        await this.audit.write(tx, {
          type: 'device.adoptedKeepingOwn',
          actor,
          target: auditTarget,
          params: { name: device.name, count: people.own.length },
        });
        return { result: true };
      });
    } catch (error) {
      // Another device got this terminal between the check and the commit.
      if (isUniqueViolation(error)) await this.assertSerialFree(device, identity);
      throw error;
    }
    if (!adopted) throw await this.notNew(id);
  }

  /**
   * `new`, enabled, configured, the password accepted, and on the line: the
   * lane talks to it right now. A quarantined device is confirmed first (step 96).
   */
  private async adoptable(id: string): Promise<Adoptable> {
    const device = await this.repository.findRuntimeDevice(this.prisma, id);
    if (!device) throw new AppException('common.notFound');
    const params = { name: device.name, deviceId: device.id };

    if (device.adoptionState !== 'new') throw await this.notNew(id);
    if (!device.enabled) throw new AppException('device.disabled', params);
    const gap = connectionGap(device);
    if (gap === 'modelUnknown') throw new AppException('device.modelUnknown', params);
    if (gap !== null) throw new AppException('device.notConfigured', params);
    // The model the terminal reported when it was connected (ADR-0046, п. 7),
    // before any exchange: a terminal of another model is not adopted — and not wiped.
    const refusal = modelCheckRefusal(device, device);
    if (refusal) throw refusal;
    if (device.authFailedAt !== null) throw new AppException('device.authStopped', params);
    if (this.connections.onlineSince(id) === null || device.capabilities === null) {
      throw new AppException('device.notOnline', params);
    }

    // No guessing (AGENTS.md, «Устройства», п. 10): the sync would refuse such
    // a terminal too — adopting it would wipe it for nothing. The name limit
    // is also what tells our own people from strangers.
    const limits = driverLimits(device.capabilities);
    const profile = deviceProfileOf(device);
    if (limits.limits === null || profile.profile === null) {
      const missing = [...(limits.missing ?? []), ...(profile.missing ?? [])];
      throw new AppException('device.unsupported', { ...params, features: missing.join(', ') });
    }

    return {
      device,
      label: { id: device.id, name: device.name, address: addressOf(device) },
      lane: this.lanes.laneOf(device.id),
      driver: this.driverOf(device, limits.limits),
      profile: profile.profile,
    };
  }

  private async readIdentity({ device, label, lane }: Adoptable): Promise<DeviceIdentity> {
    const client = this.clients.clientOf(device);
    return this.deviceCall(label, () =>
      lane.run('settings', async ({ signal }) =>
        parseDeviceIdentity(
          (await client.request({ method: 'GET', path: '/ISAPI/System/deviceInfo', timeout: 'probe', signal })).xml(),
        ),
      ),
    );
  }

  /**
   * Everybody on the terminal, page by page (a `settings` task each — work of
   * the lane is not held behind 5000 people), the employees of each page in
   * one query: the whole staff is never loaded. Only numbers and names leave
   * the driver: the search answer holds every pin (ADR-0011, п. 13).
   *
   * A listing that does not add up (`totalMatches`, an empty page with `MORE`)
   * is the terminal's answer gone wrong, not a count to show the operator.
   */
  private async readPeople(target: Adoptable): Promise<TerminalPeople> {
    const { label, lane, driver, device, profile } = target;
    const searchId = randomUUID();
    const own: KeptPerson[] = [];
    const leaving: string[] = [];
    let ownElsewhere = 0;
    let strangers = 0;
    let position = 0;
    for (;;) {
      const page = await this.deviceCall(label, () =>
        lane.run('settings', ({ signal }) => driver.listUsers(searchId, position, { signal })),
      );
      const terminalNos = page.users.flatMap((user) => terminalNoOf(user.employeeNo) ?? []);
      const people = await this.personas.findTerminalPeopleIncludingDeleted(this.prisma, device.id, terminalNos);
      const classes = classifyTerminalPeople(page.users, people, profile);
      own.push(...classes.own);
      leaving.push(...classes.leaving);
      ownElsewhere += classes.ownElsewhere;
      strangers += classes.strangers;
      position += page.users.length;
      if (!page.more) {
        if (position !== page.totalMatches) throw this.incompleteListing(label);
        return { persons: position, own, leaving, ownElsewhere, strangers };
      }
      if (page.users.length === 0 || position > page.totalMatches) throw this.incompleteListing(label);
    }
  }

  private incompleteListing(label: DeviceLabel): AppException {
    const error = new IsapiError({
      kind: 'badResponse',
      errorClass: 'device',
      method: 'POST',
      path: '/ISAPI/AccessControl/UserInfo/Search',
    });
    return toDeviceException(error, label);
  }

  /**
   * The deletion whose event cursor the adoption continues (ADR-0044, п. 14):
   * the latest one of this serial number, of the same catalog model (another
   * model may number its log otherwise), with a cursor to continue from.
   */
  private async historyToLoad(db: PrismaLike, device: RuntimeDevice, identity: DeviceIdentity): Promise<DeviceRetirement | null> {
    if (identity.serialNumber === null) return null;
    const retired = await this.repository.findRetiredBySerial(db, identity.serialNumber);
    if (retired === null || retired.catalogModel !== device.catalogModel || retired.lastSerialNo === null) return null;
    return retired;
  }

  private async assertSerialFree(device: RuntimeDevice, identity: DeviceIdentity): Promise<void> {
    if (identity.serialNumber === null) return;
    const holder = await this.repository.findBySerialNumber(this.prisma, identity.serialNumber);
    if (holder && holder.id !== device.id) {
      throw new AppException('device.serialNumberTaken', { name: holder.name, deviceId: holder.id });
    }
  }

  private async notNew(id: string): Promise<AppException> {
    const device = await this.repository.findById(this.prisma, id);
    if (!device) return new AppException('common.notFound');
    const params = { name: device.name, deviceId: device.id };
    return device.adoptionState === 'replaced'
      ? new AppException('device.quarantined', params)
      : new AppException('device.alreadyAdopted', params);
  }

  private async deviceCall<T>(label: DeviceLabel, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (error instanceof IsapiError) throw toDeviceException(error, label);
      throw error;
    }
  }
}
