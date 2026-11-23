import { Inject, Injectable } from '@nestjs/common';
import {
  AppException,
  formatErrorMessage,
  UI_MESSAGES,
  type DeviceItem,
  type DevicePlacementReference,
  type PlacementImpact,
  type PlacementImpactGroup,
  type SaveDevicePlacementDto,
} from '@reflex/shared';
import type { User } from '../../../../generated/prisma/client';
import { ADVISORY_LOCKS, takeAdvisoryLock } from '../../../common/database/advisory-locks';
import { DomainEventsService } from '../../../common/events/domain-events.service';
import { OUTBOX_POKER, type OutboxPoker } from '../../../common/events/outbox-poker';
import { withDomainEvents } from '../../../common/events/with-domain-events';
import { PrismaService } from '../../../database/prisma.service';
import { AuditWriter } from '../../audit/audit.writer';
import { PersonasRepository } from '../../personas/personas.repository';
import { DevicesRepository, type DevicePlacementZone } from '../devices.repository';
import { DevicesService } from '../devices.service';

/**
 * Размещение двери (шаг 131, ADR-0025, п. 4): зона, вторая сторона и
 * направления терминала и кнопки выхода. Только БД, без истории: новое
 * размещение действует с момента сохранения. Терминал не вызывается — сверку
 * запускает `audit.committed` (SYNC_RULES, AGENTS.md, «Устройства», п. 3).
 */
@Injectable()
export class DevicePlacementService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: DevicesRepository,
    private readonly devices: DevicesService,
    private readonly personas: PersonasRepository,
    private readonly audit: AuditWriter,
    private readonly domainEvents: DomainEventsService,
    @Inject(OUTBOX_POKER) private readonly outbox: OutboxPoker,
  ) {}

  /** Нескрытые зоны для окна размещения в карточке устройства (шаг 133). */
  async reference(): Promise<DevicePlacementReference> {
    return { territories: await this.repository.findActiveZones(this.prisma) };
  }

  /**
   * Кого дверь начнёт и перестанет пускать, если сохранить это размещение (шаг 138,
   * ADR-0026, п. 9). Только чтение, вне транзакции: предпросмотр ничего не пишет.
   * «Станет» — только группы со строкой «все двери» новой зоны: выбранные двери
   * старой зоны при переносе удаляются (ADR-0026, п. 5), а в новой эта дверь ещё
   * нигде не выбрана.
   */
  async preview(id: string, dto: SaveDevicePlacementDto): Promise<PlacementImpact> {
    const device = await this.repository.findById(this.prisma, id);
    if (!device) throw new AppException('common.notFound');

    // Зона та же — меняются вторая сторона и направления, доступ от них не зависит.
    if (device.territoryId === dto.territoryId) return { gains: [], losses: [] };

    if (dto.territoryId !== null) {
      const zones = await this.repository.findPlacementZones(this.prisma, [dto.territoryId]);
      activeZone(new Map(zones.map((zone) => [zone.id, zone])), dto.territoryId, 'territoryId');
    }

    const now = await this.repository.findAccessGroupsUsing(this.prisma, id);
    const next = dto.territoryId === null ? [] : await this.repository.findAllDoorsGroups(this.prisma, dto.territoryId);

    const nowIds = new Set(now.map((group) => group.id));
    const nextIds = new Set(next.map((group) => group.id));
    const gained = next.filter((group) => !nowIds.has(group.id));
    const lost = now.filter((group) => !nextIds.has(group.id));

    const counts = await this.personas.countByAccessGroups(this.prisma, [...gained, ...lost].map((group) => group.id));
    const toImpact = (groups: Array<{ id: string; name: string }>): PlacementImpactGroup[] =>
      groups.map((group) => ({ accessGroupId: group.id, name: group.name, personaCount: counts.get(group.id) ?? 0 }));

    // Оба списка уже по имени группы: так их отдают репозитории.
    return { gains: toImpact(gained), losses: toImpact(lost) };
  }

  async save(id: string, dto: SaveDevicePlacementDto, actor: User): Promise<DeviceItem> {
    await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
      // Та же блокировка, что у скрытия зоны (ADR-0026, п. 6): иначе дверь
      // встала бы в зону, которую скрывают в этот момент.
      await takeAdvisoryLock(tx, ADVISORY_LOCKS.accessLayout);

      const device = await this.repository.findById(tx, id);
      if (!device) throw new AppException('common.notFound');

      const zoneIds = [dto.territoryId, dto.outerTerritoryId].filter((zoneId) => zoneId !== null);
      const zones = new Map((await this.repository.findPlacementZones(tx, zoneIds)).map((zone) => [zone.id, zone]));
      const territory = activeZone(zones, dto.territoryId, 'territoryId');
      const outer = activeZone(zones, dto.outerTerritoryId, 'outerTerritoryId');

      const unchanged =
        device.territoryId === dto.territoryId &&
        device.outerTerritoryId === dto.outerTerritoryId &&
        device.terminalDirection === dto.terminalDirection &&
        device.buttonDirection === dto.buttonDirection;
      // Без изменений — без записи в БД и без события.
      if (unchanged) return { result: undefined };

      await this.repository.updatePlacement(tx, id, dto);

      await this.audit.write(tx, {
        type: 'device.placementChanged',
        actor,
        target: { device: { id: device.id, name: device.name } },
        params: {
          name: device.name,
          placement: UI_MESSAGES.territories.placementSummary({
            zone: territory?.name ?? null,
            outer: outer?.name ?? null,
            terminal: dto.terminalDirection,
            button: dto.buttonDirection,
          }),
        },
      });

      // Дверь ушла из зоны — её строки «выбранные двери» старой зоны удаляются
      // (ADR-0026, п. 5): иначе при возврате двери доступ воскреснет без действия оператора.
      if (device.territoryId !== null && device.territoryId !== dto.territoryId) {
        for (const group of await this.repository.removeSelectedDoor(tx, id, device.territoryId)) {
          await this.audit.write(tx, {
            type: 'accessGroup.updated',
            actor,
            target: { accessGroup: group },
            params: { name: group.name },
          });
        }
      }

      return { result: undefined };
    });

    return this.devices.get(id);
  }
}

/** Зона из тела: `null` — не выбрана; нет в таблице или скрыта — `device.placementZoneMissing` на своё поле. */
function activeZone(
  zones: Map<number, DevicePlacementZone>,
  id: number | null,
  field: 'territoryId' | 'outerTerritoryId',
): DevicePlacementZone | null {
  if (id === null) return null;
  const zone = zones.get(id);
  if (zone && zone.deletedAt === null) return zone;
  throw new AppException('device.placementZoneMissing', { territoryId: id }, {
    fieldErrors: { [field]: formatErrorMessage('device.placementZoneMissing') },
  });
}
