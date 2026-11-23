import { Inject, Injectable } from '@nestjs/common';
import {
  AppException,
  findCatalogModel,
  formatErrorMessage,
  UI_MESSAGES,
  type IntercomDeviceCenterInput,
  type IntercomNumberInput,
  type IntercomNumberOption,
  type IntercomNumberView,
  type IntercomSettingsInput,
  type IntercomSettingsView,
  type UserIntercomNumber,
} from '@reflex/shared';
import { isForeignKeyViolation, isUniqueViolation } from '../../../common/database/prisma-errors';
import { DomainEventsService } from '../../../common/events/domain-events.service';
import { OUTBOX_POKER, type OutboxPoker } from '../../../common/events/outbox-poker';
import { withDomainEvents } from '../../../common/events/with-domain-events';
import { PrismaService } from '../../../database/prisma.service';
import type { PrismaLike } from '../../../database/transaction.types';
import { AuditWriter, type AuditActor } from '../../audit/audit.writer';
import {
  IntercomNumbersRepository,
  type IntercomNumberBrief,
  type StoredIntercomNumber,
} from './intercom-numbers.repository';

@Injectable()
export class IntercomNumbersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: IntercomNumbersRepository,
    private readonly audit: AuditWriter,
    private readonly domainEvents: DomainEventsService,
    @Inject(OUTBOX_POKER) private readonly outbox: OutboxPoker,
  ) {}

  async list(): Promise<IntercomNumberView[]> {
    const numbers = await this.repository.findAll(this.prisma);
    return numbers.map(toView).sort(byNumber);
  }

  async options(): Promise<IntercomNumberOption[]> {
    return (await this.repository.findOptions(this.prisma)).sort(byNumber);
  }

  async get(id: string): Promise<IntercomNumberView> {
    const number = await this.repository.findById(this.prisma, id);
    if (!number) throw new AppException('intercom.numberNotFound');
    return toView(number);
  }

  async create(input: IntercomNumberInput, actor: AuditActor): Promise<IntercomNumberView> {
    const id = await this.wrapNumberTaken(input.number, null, () =>
      withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
        await this.assertReferences(tx, input);
        const created = await this.repository.create(tx, input);
        await this.repository.replaceComposition(tx, created.id, input);
        await this.audit.write(tx, {
          type: 'intercom.numberCreated',
          actor,
          target: { intercomNumber: created },
          params: { number: created.number, name: created.name },
        });
        return { result: created.id };
      }),
    );
    return this.get(id);
  }

  async update(id: string, input: IntercomNumberInput, actor: AuditActor): Promise<IntercomNumberView> {
    await this.wrapNumberTaken(input.number, id, () =>
      withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
        const existing = await this.repository.findById(tx, id);
        if (!existing) throw new AppException('intercom.numberNotFound');
        await this.assertReferences(tx, input);
        const changes = diff(existing, input);
        if (!changes) return { result: undefined };
        await this.repository.update(tx, id, input);
        await this.repository.replaceComposition(tx, id, input);
        await this.audit.write(tx, {
          type: 'intercom.numberUpdated',
          actor,
          target: { intercomNumber: { id, number: input.number, name: input.name } },
          params: { number: input.number, name: input.name, changes: UI_MESSAGES.intercom.numberChangeSummary(changes) },
        });
        return { result: undefined };
      }),
    );
    return this.get(id);
  }

  async remove(id: string, actor: AuditActor): Promise<void> {
    await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
      const existing = await this.repository.findBrief(tx, id);
      if (!existing) throw new AppException('intercom.numberNotFound');
      // До удаления: SetNull обнулит ссылки, и посчитать их будет уже нельзя.
      const count = await this.repository.countCenterBindings(tx, id);
      await this.audit.write(tx, {
        type: 'intercom.numberDeleted',
        actor,
        target: { intercomNumber: existing },
        params: { number: existing.number, name: existing.name, count },
        affectedCount: count,
      });
      await this.repository.delete(tx, id);
      return { result: undefined };
    });
  }

  async settings(): Promise<IntercomSettingsView> {
    return this.repository.findSettings(this.prisma);
  }

  async setCenter(input: IntercomSettingsInput, actor: AuditActor): Promise<IntercomSettingsView> {
    await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
      const current = await this.repository.findSettings(tx);
      if (current.centerNumberId === input.centerNumberId) return { result: undefined };
      const number = await this.requireNumber(tx, input.centerNumberId);
      await this.repository.setCenter(tx, input.centerNumberId);
      await this.audit.write(tx, {
        type: 'intercom.centerChanged',
        actor,
        target: number ? { intercomNumber: number } : undefined,
        params: {
          where: UI_MESSAGES.intercom.centerWhere(null),
          call: UI_MESSAGES.intercom.centerCall({ inherit: false, number }),
        },
      });
      return { result: undefined };
    });
    return this.settings();
  }

  async setDeviceCenter(deviceId: string, input: IntercomDeviceCenterInput, actor: AuditActor): Promise<void> {
    await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
      const device = await this.repository.findDevice(tx, deviceId);
      if (!device) throw new AppException('common.notFound');
      if (!isTerminal(device.catalogModel)) throw new AppException('intercom.deviceNotTerminal', { deviceId });

      const current = await this.repository.findDeviceCenter(tx, deviceId);
      if (input.inherit) {
        if (current === undefined) return { result: undefined };
        await this.repository.deleteDeviceCenter(tx, deviceId);
        await this.audit.write(tx, {
          type: 'intercom.centerChanged',
          actor,
          target: { device },
          params: {
            where: UI_MESSAGES.intercom.centerWhere(device.name),
            call: UI_MESSAGES.intercom.centerCall({ inherit: true, number: null }),
          },
        });
        return { result: undefined };
      }

      if (current === input.centerNumberId) return { result: undefined };
      const number = await this.requireNumber(tx, input.centerNumberId);
      await this.repository.setDeviceCenter(tx, deviceId, input.centerNumberId);
      await this.audit.write(tx, {
        type: 'intercom.centerChanged',
        actor,
        target: { device, ...(number ? { intercomNumber: number } : {}) },
        params: {
          where: UI_MESSAGES.intercom.centerWhere(device.name),
          call: UI_MESSAGES.intercom.centerCall({ inherit: false, number }),
        },
      });
      return { result: undefined };
    });
  }

  async numbersOfUser(userId: string): Promise<UserIntercomNumber[]> {
    const exists = await this.repository.userExists(this.prisma, userId);
    if (!exists) throw new AppException('common.notFound');
    const numbers = await this.repository.findByRecipient(this.prisma, userId);
    return numbers
      .map((number) => ({ id: number.id, number: number.number, name: number.name, canOpenDoor: number.canOpenDoor }))
      .sort(byNumber);
  }

  /** Адресаты, терминалы и зоны — до записи, чтобы ошибка назвала, кого нет. */
  private async assertReferences(tx: PrismaLike, input: IntercomNumberInput): Promise<void> {
    const users = await this.repository.findUsers(tx, input.recipientIds);
    const missingUser = input.recipientIds.find((id) => !users.has(id));
    if (missingUser) throw new AppException('intercom.recipientNotFound', { userId: missingUser });

    const devices = await this.repository.findDevices(tx, input.deviceIds);
    for (const deviceId of input.deviceIds) {
      const catalogModel = devices.get(deviceId);
      if (catalogModel === undefined) throw new AppException('common.notFound');
      if (!isTerminal(catalogModel)) throw new AppException('intercom.deviceNotTerminal', { deviceId });
    }

    const territories = await this.repository.findActiveTerritories(tx, input.territoryIds);
    if (input.territoryIds.some((id) => !territories.has(id))) throw new AppException('common.notFound');
  }

  private async requireNumber(tx: PrismaLike, id: string | null): Promise<IntercomNumberBrief | null> {
    if (id === null) return null;
    const number = await this.repository.findBrief(tx, id);
    if (!number) throw new AppException('intercom.numberNotFound');
    return number;
  }

  /**
   * P2002 по номеру — вокруг всей транзакции (AGENTS.md): внутри неё откат
   * уже забрал и номер, и аудит. Имя и id в ошибке — у того, кто номер занял.
   */
  private async wrapNumberTaken<T>(number: string, currentId: string | null, operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (isUniqueViolation(error)) {
        const taken = await this.repository.findByNumber(this.prisma, number);
        if (taken && taken.id !== currentId) {
          const params = { number: taken.number, name: taken.name, numberId: taken.id };
          throw new AppException('intercom.numberTaken', params, {
            fieldErrors: { number: formatErrorMessage('intercom.numberTaken', params) },
            cause: error,
          });
        }
      }
      if (isForeignKeyViolation(error)) {
        // Адресата или терминал удалили между проверкой и вставкой.
        throw new AppException('common.notFound', {}, { cause: error });
      }
      throw error;
    }
  }
}

function isTerminal(catalogModel: string): boolean {
  return findCatalogModel(catalogModel)?.kind === 'faceTerminal';
}

function toView(number: StoredIntercomNumber): IntercomNumberView {
  return {
    id: number.id,
    number: number.number,
    name: number.name,
    canOpenDoor: number.canOpenDoor,
    allTerminals: number.allTerminals,
    recipients: number.recipients,
    devices: number.devices,
    territories: number.territories,
    terminalCount: number.terminalCount,
    createdAt: number.createdAt.toISOString(),
    updatedAt: number.updatedAt.toISOString(),
  };
}

function byNumber(a: { number: string }, b: { number: string }): number {
  return Number(a.number) - Number(b.number) || a.number.localeCompare(b.number);
}

/** Что изменилось. `null` — сохранять нечего: лишняя запись на SD и в журнале. */
function diff(
  stored: StoredIntercomNumber,
  input: IntercomNumberInput,
): { renamed: boolean; recipients: boolean; door: boolean; scope: boolean } | null {
  const renamed = stored.number !== input.number || stored.name !== input.name;
  const recipients = stored.recipients.map((recipient) => recipient.userId).join('\0') !== input.recipientIds.join('\0');
  const door = stored.canOpenDoor !== input.canOpenDoor;
  const scope =
    stored.allTerminals !== input.allTerminals ||
    !sameSet(
      stored.devices.map((device) => device.deviceId),
      input.deviceIds,
    ) ||
    !sameSet(
      stored.territories.map((territory) => territory.territoryId),
      input.territoryIds,
    );
  if (!renamed && !recipients && !door && !scope) return null;
  return { renamed, recipients, door, scope };
}

function sameSet<T extends string | number>(left: readonly T[], right: readonly T[]): boolean {
  if (left.length !== right.length) return false;
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.every((value, index) => value === sortedRight[index]);
}
