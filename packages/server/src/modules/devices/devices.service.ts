import { Inject, Injectable } from '@nestjs/common';
import {
  AppException,
  formatErrorMessage,
  type CreateDeviceDto,
  type DeviceAdoptionState,
  type DeviceItem,
  type DevicePlacement,
  type DeviceScheme,
  type PassageConfirmationMode,
  type PassageKind,
  type PlacementDirection,
  type SaveDeviceDto,
  type SetPassagePhotosDto,
  type TerritoryRef,
} from '@reflex/shared';
import type { User } from '../../../generated/prisma/client';
import { ADVISORY_LOCKS, takeAdvisoryLock } from '../../common/database/advisory-locks';
import { isUniqueViolation } from '../../common/database/prisma-errors';
import { DomainEventsService } from '../../common/events/domain-events.service';
import { OUTBOX_POKER, type OutboxPoker } from '../../common/events/outbox-poker';
import { withDomainEvents } from '../../common/events/with-domain-events';
import { PrismaService } from '../../database/prisma.service';
import { AuditWriter } from '../audit/audit.writer';
import { modelCheckState } from './connection/device-model-check';
import { DevicesRepository, type DevicePlacementZone, type DeviceWithAccessGroupCount } from './devices.repository';
import { certificateFingerprint } from './isapi/peer-certificate';
import { DeviceSyncRepository } from './sync/device-sync.repository';

@Injectable()
export class DevicesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: DevicesRepository,
    private readonly sync: DeviceSyncRepository,
    private readonly audit: AuditWriter,
    private readonly domainEvents: DomainEventsService,
    @Inject(OUTBOX_POKER) private readonly outbox: OutboxPoker,
  ) {}

  async list(): Promise<DeviceItem[]> {
    const devices = await this.repository.findAll(this.prisma);
    return devices.map(toDeviceItem);
  }

  async get(id: string): Promise<DeviceItem> {
    const device = await this.repository.findById(this.prisma, id);
    if (!device) throw new AppException('common.notFound');
    return toDeviceItem(device);
  }

  async create(dto: CreateDeviceDto, actor: User): Promise<DeviceItem> {
    const created = await this.wrapUniqueViolation(dto.name, () =>
      withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
        const device = await this.repository.create(tx, dto);

        await this.audit.write(tx, {
          type: 'device.created',
          actor,
          target: { device: { id: device.id, name: device.name } },
          params: { name: device.name, catalogModel: device.catalogModel },
        });

        return { result: device };
      }),
    );

    return this.get(created.id);
  }

  async update(id: string, dto: SaveDeviceDto, actor: User): Promise<DeviceItem> {
    const existing = await this.repository.findById(this.prisma, id);
    if (!existing) throw new AppException('common.notFound');

    const renamed = existing.name !== dto.name;
    const modeChanged = existing.passageConfirmation !== dto.passageConfirmation;
    const kindChanged = existing.passageKind !== dto.passageKind;
    if (!renamed && !modeChanged && !kindChanged) {
      // Без изменений — без записи в БД и без события: лишняя запись
      // на SD-карту и мусор в журнале ради операции, которая ничего не меняет.
      return toDeviceItem(existing);
    }

    await this.wrapUniqueViolation(dto.name, () =>
      withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
        const updated = await this.repository.update(tx, id, {
          name: dto.name,
          passageKind: dto.passageKind,
          // The same mode is not written again: it would move the moment it was switched on.
          ...(modeChanged && { passageConfirmation: dto.passageConfirmation }),
        });
        const target = { device: { id: updated.id, name: updated.name } };

        // The name — `device.updated` (it reconciles the device); the passage
        // confirmation is a server setting that no terminal carries (ADR-0024).
        if (renamed) await this.audit.write(tx, { type: 'device.updated', actor, target, params: { name: updated.name } });
        if (modeChanged || kindChanged) {
          await this.audit.write(tx, { type: 'device.settingsChanged', actor, target, params: { name: updated.name } });
        }

        return { result: updated };
      }),
    );

    return this.get(id);
  }

  /**
   * Passage photos on / off / not managed (step 102, ADR-0017). Only the
   * database: the runtime (DevicePassagePhotos) sees it on its next tick and
   * turns the terminal's picture upload on or off — no device call from here
   * (AGENTS.md, «Устройства», п. 3). `device.settingsChanged`: it is one of the
   * device's settings (plan, «Настройки»; step 121 adds the rest).
   */
  async setPassagePhotos(id: string, dto: SetPassagePhotosDto, actor: User): Promise<DeviceItem> {
    const existing = await this.repository.findById(this.prisma, id);
    if (!existing) throw new AppException('common.notFound');

    await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
      // A repeated save changes nothing: no SD write beyond the check, no journal entry.
      if (await this.repository.setPassagePhotos(tx, id, dto.enabled)) {
        await this.audit.write(tx, {
          type: 'device.settingsChanged',
          actor,
          target: { device: { id: existing.id, name: existing.name } },
          params: { name: existing.name },
        });
      }
      return { result: undefined };
    });

    return this.get(id);
  }

  /**
   * Deleting a device revokes nothing on the terminal (stage2 plan, «Удаление
   * устройства»): whoever the system wrote there keeps getting through. So the
   * device goes only when the system believes the terminal empty — out of
   * every group, the sync took everybody off — or when the operator confirmed
   * deleting it anyway (`notCleared`: the terminal is offline, broken, gone).
   * «Believes»: `device_personas`, not a request — the terminal may not answer.
   *
   * A device still in access groups goes only with `detachAccessGroups`: the
   * operator confirmed it, and it leaves every group in the delete's transaction.
   * «In groups» — `effectiveGrantsSql` (ADR-0026): a group of «all doors of the
   * zone» lets in through it too. The journal gets only the groups where the door
   * was selected explicitly: the rows of «all doors» do not change.
   */
  async remove(
    id: string,
    actor: User,
    options: { notCleared?: boolean; detachAccessGroups?: boolean } = {},
  ): Promise<void> {
    const existing = await this.repository.findById(this.prisma, id);
    if (!existing) throw new AppException('common.notFound');

    if (!options.detachAccessGroups) await this.assertNotInUse(existing);

    if (!options.notCleared) {
      const count = await this.sync.countAppliedPersonas(this.prisma, id);
      if (count > 0) throw new AppException('device.notCleared', { name: existing.name, deviceId: existing.id, count });
    }

    await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
      // Состав групп меняется — та же блокировка, что у размещения (ADR-0026, п. 6).
      await takeAdvisoryLock(tx, ADVISORY_LOCKS.accessLayout);

      // Событие пишется до удаления: после delete строки device уже
      // нет, и вставка события с deviceId упала бы на FK. До удаления
      // SetNull ещё не применился — deviceId ссылается на существующую
      // строку, а снапшот имени сохранится и после того, как её не станет.
      await this.audit.write(tx, {
        type: 'device.deleted',
        actor,
        target: { device: { id: existing.id, name: existing.name } },
        params: { name: existing.name },
      });

      if (options.detachAccessGroups) {
        // Groups read inside the transaction: one added a moment ago is detached too.
        for (const group of await this.repository.removeSelectedDoor(tx, id)) {
          await this.audit.write(tx, {
            type: 'accessGroup.updated',
            actor,
            target: { accessGroup: group },
            params: { name: group.name },
          });
        }
      }

      // «Был в системе» и курсор событий — до удаления строки (шаг 221, ADR-0044, п. 14).
      await this.repository.insertRetirement(tx, id);

      // Выбранные двери уходят каскадом; защиту терминала держит countAppliedPersonas выше.
      await this.repository.deleteById(tx, id);

      return { result: undefined };
    });
  }

  private async assertNotInUse(device: DeviceWithAccessGroupCount): Promise<void> {
    const accessGroups = await this.repository.findAccessGroupsUsing(this.prisma, device.id);
    if (accessGroups.length === 0) return;

    const accessGroupNames = accessGroups.map((group) => group.name).join(', ');
    throw new AppException('device.inUse', {
      name: device.name,
      deviceId: device.id,
      accessGroups: accessGroupNames,
      accessGroupId: accessGroups[0]!.id,
    });
  }

  /**
   * Переводит нарушение уникального индекса имени в доменную ошибку.
   * fieldErrors.name дублирует текст сообщения: форма подсвечивает
   * поле сама, без отдельной обработки этого кода на клиенте.
   */
  private async wrapUniqueViolation<T>(name: string, operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AppException(
          'device.nameTaken',
          { name },
          { fieldErrors: { name: formatErrorMessage('device.nameTaken', { name }) }, cause: error },
        );
      }
      throw error;
    }
  }
}

/**
 * The only way a device leaves the server: the password ciphertext and the
 * PEM stay inside, the item carries "password set" and the fingerprint.
 */
export function toDeviceItem(device: DeviceWithAccessGroupCount): DeviceItem {
  const hasPassword = device.passwordCipher !== null;
  return {
    id: device.id,
    name: device.name,
    accessGroupCount: device.accessGroupCount,
    configured: device.host !== null && device.login !== null && hasPassword,
    host: device.host,
    port: device.port,
    // CHECK devices_scheme keeps the column to these two values.
    scheme: device.scheme as DeviceScheme,
    login: device.login,
    hasPassword,
    passagePhotos: device.passagePhotos,
    // CHECK devices_passage_confirmation keeps the column to the two modes.
    passageConfirmation: device.passageConfirmation as PassageConfirmationMode,
    // CHECK devices_passage_kind: door / turnstile.
    passageKind: device.passageKind as PassageKind,
    enabled: device.enabled,
    // Written only by the runtime and confirmation: new / adopted / replaced.
    adoptionState: device.adoptionState as DeviceAdoptionState,
    certificateFingerprint: device.tlsCertificatePem === null ? null : certificateFingerprint(device.tlsCertificatePem),
    placement: toDevicePlacement(device),
    catalogModel: device.catalogModel,
    modelCheck: modelCheckState(device),
    model: device.model,
    serialNumber: device.serialNumber,
    macAddress: device.macAddress,
    firmwareVersion: device.firmwareVersion,
    createdAt: device.createdAt.toISOString(),
    updatedAt: device.updatedAt.toISOString(),
  };
}

/** Размещение двери (шаг 131); `null` — не размещено. */
function toDevicePlacement(device: DeviceWithAccessGroupCount): DevicePlacement | null {
  if (device.territory === null) return null;
  return {
    territory: toTerritoryRef(device.territory),
    outer: device.outerTerritory === null ? null : toTerritoryRef(device.outerTerritory),
    // CHECK devices_placement: in / out / NULL.
    terminalDirection: device.terminalDirection as PlacementDirection | null,
    buttonDirection: device.buttonDirection as PlacementDirection | null,
  };
}

function toTerritoryRef(zone: DevicePlacementZone): TerritoryRef {
  return { id: zone.id, name: zone.name, deleted: zone.deletedAt !== null };
}
