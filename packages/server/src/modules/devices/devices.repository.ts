import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { DeviceIdentity, DeviceScheme, PassageConfirmationMode, PassageKind, PlacementDirection } from '@reflex/shared';
import type {
  Device,
  DeviceCapabilities,
  DeviceDoorSettings,
  DeviceRetirement,
  DeviceSettings,
} from '../../../generated/prisma/client';
import { toDbDate } from '../../common/time/date-only';
import type { PrismaLike } from '../../database/transaction.types';
import { effectiveGrantsSql } from '../access-groups/effective-grants.sql';
import { CAPABILITIES_READ_VERSION, type DeviceCapabilitiesRow } from './connection/device-capabilities';
import { connectionGap } from './connection/device-clients';
import type { EncryptedDeviceSecret } from './credentials/device-secret-cipher';

/** A device as the connection runtime sees it (step 94). */
export type RuntimeDevice = Device & { capabilities: DeviceCapabilities | null };

/** A device of the supervisor's tick: with its door and terminal settings (step 121). */
export type SupervisedDevice = RuntimeDevice & { settings: DeviceSettings | null; doorSettings: DeviceDoorSettings[] };

/** Зона размещения в строке устройства: скрытая тоже — дверь ссылается на неё (ADR-0025, п. 3). */
export interface DevicePlacementZone {
  id: number;
  name: string;
  deletedAt: Date | null;
}

/** Устройство со счётчиком групп доступа, в которых оно используется, и зонами размещения. */
export interface DeviceWithAccessGroupCount extends Device {
  accessGroupCount: number;
  territory: DevicePlacementZone | null;
  outerTerritory: DevicePlacementZone | null;
}

/** Колонки зоны для размещения — одним запросом с устройством, не N+1 (шаг 131). */
const PLACEMENT_ZONE_SELECT = { select: { id: true, name: true, deletedAt: true } } as const;

const DEVICE_ITEM_INCLUDE = {
  territory: PLACEMENT_ZONE_SELECT,
  outerTerritory: PLACEMENT_ZONE_SELECT,
} as const;

/**
 * Доступ к таблице devices.
 *
 * Методы принимают `PrismaLike` первым параметром, а не берут `this.prisma`:
 * границу транзакции задаёт вызывающий сервис — см. «Транзакции и аудит»
 * в `docs/PATTERNS.md`.
 */
@Injectable()
export class DevicesRepository {
  async findAll(db: PrismaLike): Promise<DeviceWithAccessGroupCount[]> {
    const devices = await db.device.findMany({ orderBy: { name: 'asc' }, include: DEVICE_ITEM_INCLUDE });
    const counts = await countAccessGroups(db);
    return devices.map((device) => toDeviceWithCount(device, counts));
  }

  async findById(db: PrismaLike, id: string): Promise<DeviceWithAccessGroupCount | null> {
    const device = await db.device.findUnique({ where: { id }, include: DEVICE_ITEM_INCLUDE });
    return device ? toDeviceWithCount(device, await countAccessGroups(db, id)) : null;
  }

  /** Зоны размещения по номерам, скрытые тоже — одним запросом (шаг 131). */
  async findPlacementZones(db: PrismaLike, ids: readonly number[]): Promise<DevicePlacementZone[]> {
    if (ids.length === 0) return [];
    return db.territory.findMany({ where: { id: { in: [...new Set(ids)] } }, ...PLACEMENT_ZONE_SELECT });
  }

  /** Нескрытые зоны по имени — справочник окна размещения (шаг 133). */
  async findActiveZones(db: PrismaLike): Promise<Array<{ id: number; name: string }>> {
    return db.territory.findMany({ where: { deletedAt: null }, orderBy: { name: 'asc' }, select: { id: true, name: true } });
  }

  /** Размещение двери (шаг 131). Снятие с зоны — все четыре колонки `null` (CHECK `devices_placement`). */
  async updatePlacement(
    db: PrismaLike,
    id: string,
    placement: {
      territoryId: number | null;
      outerTerritoryId: number | null;
      terminalDirection: PlacementDirection | null;
      buttonDirection: PlacementDirection | null;
    },
  ): Promise<void> {
    await db.device.update({ where: { id }, data: placement });
  }

  /**
   * Размещённые двери, где наружу выпускает только кнопка (шаг 145, ADR-0025):
   * `button_direction = 'out'`, а терминал не `out` (или не учитывается).
   * Вышедший через такую дверь числится внутри — отчёты присутствия об этом пишут.
   */
  async findExitButtonOnlyDoors(db: PrismaLike): Promise<Array<{ id: string; name: string }>> {
    return db.device.findMany({
      where: {
        territoryId: { not: null },
        buttonDirection: 'out',
        // `not: 'out'` в Prisma не пропускает NULL — отсюда OR (IS DISTINCT FROM).
        OR: [{ terminalDirection: null }, { terminalDirection: { not: 'out' } }],
      },
      orderBy: { name: 'asc' },
      select: { id: true, name: true },
    });
  }

  /** Current names by id — the journal of passages (step 103); a deleted device is absent. */
  async findNamesByIds(db: PrismaLike, ids: readonly string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await db.device.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true, name: true } });
    return new Map(rows.map((row) => [row.id, row.name]));
  }

  /**
   * Every device's name and passage confirmation mode — the notification
   * router's index (step 164): a passage at a door-sensor device waits for
   * its outcome (ADR-0024).
   */
  async findNotificationProfiles(db: PrismaLike): Promise<
    Array<{
      id: string;
      name: string;
      passageConfirmation: string;
      passageConfirmationSince: Date | null;
      enabled: boolean;
      /** Address, login and password are set (connectionGap) — «не на связи» is about such a device only (step 168). */
      configured: boolean;
      territoryId: number | null;
      outerTerritoryId: number | null;
    }>
  > {
    const rows = await db.device.findMany({
      select: {
        id: true,
        name: true,
        catalogModel: true,
        passageConfirmation: true,
        passageConfirmationSince: true,
        enabled: true,
        territoryId: true,
        outerTerritoryId: true,
        host: true,
        port: true,
        scheme: true,
        login: true,
        passwordNonce: true,
        passwordCipher: true,
        passwordTag: true,
        passwordKeyId: true,
        tlsCertificatePem: true,
      },
    });
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      passageConfirmation: row.passageConfirmation,
      passageConfirmationSince: row.passageConfirmationSince,
      enabled: row.enabled,
      configured: connectionGap(row) === null,
      territoryId: row.territoryId,
      outerTerritoryId: row.outerTerritoryId,
    }));
  }

  /**
   * `id` — given by a copy: its password is encrypted with the id as AAD
   * before the row exists. `passagePhotos` — a copy takes the source's.
   */
  async create(
    db: PrismaLike,
    data: {
      id?: string;
      name: string;
      catalogModel: string;
      passageConfirmation: PassageConfirmationMode;
      passageKind: PassageKind;
      passagePhotos?: boolean | null;
    },
  ): Promise<Device> {
    const { id, name, catalogModel, passageKind, passagePhotos, passageConfirmation } = data;
    return db.device.create({
      data: {
        ...(id !== undefined && { id }),
        name,
        catalogModel,
        passageKind,
        ...(passagePhotos !== undefined && { passagePhotos }),
        ...passageConfirmationColumns(passageConfirmation),
      },
    });
  }

  /**
   * Name and passage confirmation (ADR-0024). The moment the door sensor mode
   * is switched on is kept only when it changes: a save repeating the mode
   * must not move it, or passages awaiting their door would be dropped.
   */
  async update(
    db: PrismaLike,
    id: string,
    data: { name: string; passageKind: PassageKind; passageConfirmation?: PassageConfirmationMode },
  ): Promise<Device> {
    const { name, passageKind, passageConfirmation } = data;
    return db.device.update({
      where: { id },
      data: { name, passageKind, ...(passageConfirmation !== undefined && passageConfirmationColumns(passageConfirmation)) },
    });
  }

  /**
   * Connection parameters (step 92). `password` absent — keep the stored one;
   * `tlsCertificatePem: null` — drop the pin (switched to HTTP).
   */
  async updateConnection(
    db: PrismaLike,
    id: string,
    data: {
      host: string;
      port: number | null;
      scheme: DeviceScheme;
      login: string;
      password?: EncryptedDeviceSecret;
      tlsCertificatePem?: null;
    },
  ): Promise<void> {
    const { password, ...rest } = data;
    await db.device.update({
      where: { id },
      data: {
        ...rest,
        ...(password && {
          passwordNonce: new Uint8Array(password.nonce),
          passwordCipher: new Uint8Array(password.ciphertext),
          passwordTag: new Uint8Array(password.tag),
          passwordKeyId: password.keyId,
          // A new password is one of the two ways out of "the terminal refused
          // the password" (ADR-0012): the runtime gets one attempt with it.
          authFailedAt: null,
        }),
      },
    });
  }

  /**
   * Another device of the system already at this address (step 123): two
   * devices on one terminal would both push their people to it. The port is
   * not compared — the terminal keeps its port when it moves.
   */
  async findOtherByHost(db: PrismaLike, host: string, exceptId: string): Promise<{ id: string; name: string } | null> {
    return db.device.findFirst({ where: { host, id: { not: exceptId } }, select: { id: true, name: true } });
  }

  /** The terminal answered at its new address (step 123): only the address changes — port, scheme, pin stay. */
  async updateHost(db: PrismaLike, id: string, host: string): Promise<void> {
    await db.device.update({ where: { id }, data: { host } });
  }

  /** Identity read by a successful probe and, when the operator confirmed it, the pinned certificate. */
  async saveProbeResult(
    db: PrismaLike,
    id: string,
    data: DeviceIdentity & { tlsCertificatePem?: string },
  ): Promise<void> {
    await db.device.update({ where: { id }, data });
  }

  /** The device that already has this terminal — one terminal is connected once. */
  async findBySerialNumber(db: PrismaLike, serialNumber: string): Promise<{ id: string; name: string } | null> {
    return db.device.findFirst({ where: { serialNumber }, select: { id: true, name: true } });
  }

  /**
   * Строка `device_retirements` удаляемого устройства (шаг 221, ADR-0044,
   * п. 14) — одним запросом из `devices` и курсора событий, в транзакции
   * удаления до `deleteById`. Курсор с `resume_from` (карантин не дочитан) —
   * `last_serial_no` NULL: продолжить по номеру нечем.
   */
  async insertRetirement(db: PrismaLike, deviceId: string): Promise<void> {
    await db.$executeRaw`
      INSERT INTO device_retirements
        (id, device_id, name, catalog_model, serial_number, mac_address, last_serial_no, last_event_at, deleted_at)
      SELECT ${randomUUID()}::uuid, d.id, d.name, d.catalog_model, d.serial_number, d.mac_address,
        CASE WHEN c.resume_from IS NULL THEN c.last_serial_no END, c.last_event_at, now()
      FROM devices d LEFT JOIN device_event_cursors c ON c.device_id = d.id
      WHERE d.id = ${deviceId}::uuid`;
  }

  /** Последнее удаление устройства с этим серийным номером (шаг 221). */
  async findRetiredBySerial(db: PrismaLike, serialNumber: string): Promise<DeviceRetirement | null> {
    return db.deviceRetirement.findFirst({ where: { serialNumber }, orderBy: [{ deletedAt: 'desc' }, { id: 'asc' }] });
  }

  /** Последнее удаление по каждому из серийных номеров — одним запросом (поиск, шаг 221). */
  async findRetiredBySerials(db: PrismaLike, serialNumbers: readonly string[]): Promise<Map<string, DeviceRetirement>> {
    if (serialNumbers.length === 0) return new Map();
    const rows = await db.deviceRetirement.findMany({
      where: { serialNumber: { in: [...new Set(serialNumbers)] } },
      orderBy: [{ deletedAt: 'desc' }, { id: 'asc' }],
    });
    const latest = new Map<string, DeviceRetirement>();
    for (const row of rows) if (!latest.has(row.serialNumber!)) latest.set(row.serialNumber!, row);
    return latest;
  }

  /**
   * Devices with one of these serial numbers or MAC addresses — the discovery
   * result against the system in one query (step 222). MAC — without regard to
   * case: the terminal writes it differently in SADP and in `deviceInfo`.
   */
  async findByIdentities(
    db: PrismaLike,
    serialNumbers: readonly string[],
    macAddresses: readonly string[],
  ): Promise<Array<{ id: string; name: string; serialNumber: string | null; macAddress: string | null }>> {
    if (serialNumbers.length === 0 && macAddresses.length === 0) return [];
    return db.device.findMany({
      where: {
        OR: [
          { serialNumber: { in: [...serialNumbers] } },
          { macAddress: { in: [...macAddresses], mode: 'insensitive' } },
        ],
      },
      select: { id: true, name: true, serialNumber: true, macAddress: true },
    });
  }

  /**
   * Devices the runtime keeps a connection to: enabled and configured
   * (address and password set). Read every supervisor tick — one query for
   * all devices (1–40 rows), with what the connection state machine needs:
   * parameters, identity, stored flags and the firmware of the capabilities;
   * the settings, so that a saved change reaches the terminal on the next
   * tick without a call from the service (step 121; AGENTS.md, «Устройства», п. 3).
   */
  async findRuntimeDevices(db: PrismaLike): Promise<SupervisedDevice[]> {
    return db.device.findMany({
      where: { enabled: true, host: { not: null }, passwordCipher: { not: null } },
      include: { capabilities: true, settings: true, doorSettings: true },
    });
  }

  /** One device with its capabilities — the status of a device outside the runtime. */
  async findRuntimeDevice(db: PrismaLike, id: string): Promise<RuntimeDevice | null> {
    return db.device.findUnique({ where: { id }, include: { capabilities: true } });
  }

  /**
   * These devices with their capabilities, whatever their state — an
   * employee's devices on the card (step 118), a disabled one included. By name.
   */
  async findRuntimeDevicesByIds(db: PrismaLike, ids: readonly string[]): Promise<RuntimeDevice[]> {
    if (ids.length === 0) return [];
    return db.device.findMany({
      where: { id: { in: [...ids] } },
      include: { capabilities: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
  }

  /** Identity read on a connect (step 94), for a device not yet adopted. */
  async saveIdentity(db: PrismaLike, id: string, identity: DeviceIdentity): Promise<void> {
    await db.device.update({ where: { id }, data: identity });
  }

  /**
   * Whole row with its options and ranges: a new firmware may drop what the
   * old one reported. Five statements — the caller gives a transaction, or a
   * connect could leave the row without its options.
   */
  async saveCapabilities(db: PrismaLike, id: string, row: DeviceCapabilitiesRow): Promise<DeviceCapabilities> {
    const { options, ranges, ...columns } = row;
    const data = {
      ...columns,
      readAt: new Date(),
      readVersion: CAPABILITIES_READ_VERSION,
      validMinDate: toDbDate(row.validMinDate),
      validMaxDate: toDbDate(row.validMaxDate),
    };
    const saved = await db.deviceCapabilities.upsert({ where: { deviceId: id }, create: { deviceId: id, ...data }, update: data });
    await db.deviceCapabilityOption.deleteMany({ where: { deviceId: id } });
    if (options.length > 0) {
      await db.deviceCapabilityOption.createMany({ data: options.map((option) => ({ deviceId: id, ...option })) });
    }
    await db.deviceCapabilityRange.deleteMany({ where: { deviceId: id } });
    if (ranges.length > 0) {
      await db.deviceCapabilityRange.createMany({ data: ranges.map((range) => ({ deviceId: id, ...range })) });
    }
    return saved;
  }

  // The marks below are conditional updates: `true` — this call changed the
  // flag. The probe and the background runtime may hit the same refusal at
  // once; only the one that flipped the flag writes the journal entry.

  /** The terminal refused the password. */
  async markAuthFailed(db: PrismaLike, id: string, at: Date): Promise<boolean> {
    const { count } = await db.device.updateMany({ where: { id, authFailedAt: null }, data: { authFailedAt: at } });
    return count === 1;
  }

  /** The password is accepted again (the operator's retry succeeded). */
  async clearAuthFailed(db: PrismaLike, id: string): Promise<boolean> {
    const { count } = await db.device.updateMany({ where: { id, authFailedAt: { not: null } }, data: { authFailedAt: null } });
    return count === 1;
  }

  /** `since` — start of the downtime being written to the journal. */
  async markConnectionLost(db: PrismaLike, id: string, since: Date): Promise<boolean> {
    const { count } = await db.device.updateMany({
      where: { id, connectionLostAt: null },
      data: { connectionLostAt: since },
    });
    return count === 1;
  }

  async clearConnectionLost(db: PrismaLike, id: string): Promise<boolean> {
    const { count } = await db.device.updateMany({
      where: { id, connectionLostAt: { not: null } },
      data: { connectionLostAt: null },
    });
    return count === 1;
  }

  /** Quarantine: another terminal answers for an adopted device (confirmed by the operator, step 96). */
  async markReplaced(db: PrismaLike, id: string): Promise<boolean> {
    const { count } = await db.device.updateMany({
      where: { id, adoptionState: 'adopted' },
      data: { adoptionState: 'replaced' },
    });
    return count === 1;
  }

  /** `true` — flag changed; a repeated click writes nothing. */
  async setEnabled(db: PrismaLike, id: string, enabled: boolean): Promise<boolean> {
    const { count } = await db.device.updateMany({ where: { id, enabled: !enabled }, data: { enabled } });
    return count === 1;
  }

  /** `true` — the switch changed; the same value again writes nothing. `null` — not managed. */
  async setPassagePhotos(db: PrismaLike, id: string, enabled: boolean | null): Promise<boolean> {
    // `<> true` is not true for NULL in SQL: "not managed yet" is listed apart.
    const differs =
      enabled === null
        ? { passagePhotos: { not: null } }
        : { OR: [{ passagePhotos: null }, { passagePhotos: !enabled }] };
    const { count } = await db.device.updateMany({ where: { id, ...differs }, data: { passagePhotos: enabled } });
    return count === 1;
  }

  /**
   * The operator confirmed the replacement (step 96): the device is new again
   * and the old terminal's certificate is no longer trusted. `false` — it was
   * not in quarantine (someone confirmed already).
   */
  async confirmReplacement(db: PrismaLike, id: string): Promise<boolean> {
    const { count } = await db.device.updateMany({
      where: { id, adoptionState: 'replaced' },
      data: { adoptionState: 'new', tlsCertificatePem: null },
    });
    return count === 1;
  }

  /**
   * Adoption (step 116): the identity read right before the wipe becomes the
   * one the device must keep answering with (quarantine otherwise, step 94).
   * `false` — not `new` any more (adopted meanwhile, or quarantined).
   */
  async markAdopted(db: PrismaLike, id: string, identity: DeviceIdentity): Promise<boolean> {
    const { count } = await db.device.updateMany({
      where: { id, adoptionState: 'new' },
      data: { ...identity, adoptionState: 'adopted' },
    });
    return count === 1;
  }

  async deleteById(db: PrismaLike, id: string): Promise<void> {
    await db.device.delete({ where: { id } });
  }

  /** Устройства с паролем, зашифрованным не текущим ключом, — проверка ключа при старте. */
  async countWithOtherPasswordKey(db: PrismaLike, keyId: string): Promise<number> {
    return db.device.count({ where: { passwordKeyId: { not: keyId } } });
  }

  /**
   * Группы доступа, которые пускают через устройство (`effectiveGrantsSql`) — для
   * распределителя номеров шаблонов и сообщения об отказе в удалении.
   */
  async findAccessGroupsUsing(db: PrismaLike, deviceId: string): Promise<Array<{ id: string; name: string }>> {
    return db.$queryRaw<Array<{ id: string; name: string }>>`
      SELECT ag.id, ag.name
      FROM (${effectiveGrantsSql({ deviceId })}) g
      JOIN access_groups ag ON ag.id = g.access_group_id
      ORDER BY ag.name`;
  }

  /**
   * Группы со строкой «все двери» этой зоны — кого дверь станет пускать после
   * переноса в зону (предпросмотр, шаг 138). Выбранные двери не входят: в новой
   * зоне переносимая дверь ещё нигде не выбрана.
   */
  async findAllDoorsGroups(db: PrismaLike, territoryId: number): Promise<Array<{ id: string; name: string }>> {
    const rows = await db.accessGroupZone.findMany({
      where: { territoryId, allDoors: true },
      select: { accessGroup: { select: { id: true, name: true } } },
      orderBy: { accessGroup: { name: 'asc' } },
    });
    return rows.map((row) => row.accessGroup);
  }

  /**
   * Строки групп, где дверь выбрана явно («выбранные двери», ADR-0026) — то, что
   * повторяет копия. Строки «все двери зоны» сюда не входят: копию в той же зоне
   * они пускают и так.
   */
  async findSelectedDoorRows(
    db: PrismaLike,
    deviceId: string,
  ): Promise<Array<{ territoryId: number; accessGroup: { id: string; name: string } }>> {
    const rows = await db.accessGroupZoneDoor.findMany({
      where: { deviceId },
      select: { territoryId: true, zone: { select: { accessGroup: { select: { id: true, name: true } } } } },
      orderBy: { zone: { accessGroup: { name: 'asc' } } },
    });
    return rows.map((row) => ({ territoryId: row.territoryId, accessGroup: row.zone.accessGroup }));
  }

  /** Дверь — в «выбранные двери» этих строк групп (копия рядом с источником). */
  async addSelectedDoor(
    db: PrismaLike,
    deviceId: string,
    rows: ReadonlyArray<{ accessGroupId: string; territoryId: number }>,
  ): Promise<void> {
    if (rows.length === 0) return;
    await db.accessGroupZoneDoor.createMany({ data: rows.map((row) => ({ deviceId, ...row })) });
  }

  /**
   * Убирает дверь из «выбранных дверей» строк групп: всех (удаление устройства с
   * подтверждением) или только строк зоны `territoryId` (дверь ушла из зоны).
   * Возвращает группы, где дверь была выбрана явно, — для записей журнала; группы
   * «все двери зоны» не меняются.
   */
  async removeSelectedDoor(
    db: PrismaLike,
    deviceId: string,
    territoryId?: number,
  ): Promise<Array<{ id: string; name: string }>> {
    const where = { deviceId, ...(territoryId !== undefined && { territoryId }) };
    const rows = await db.accessGroupZoneDoor.findMany({
      where,
      select: { zone: { select: { accessGroup: { select: { id: true, name: true } } } } },
      orderBy: { zone: { accessGroup: { name: 'asc' } } },
    });
    if (rows.length > 0) await db.accessGroupZoneDoor.deleteMany({ where });
    // Строка на (группа, зона), а выбранная дверь — только в строках своей зоны: группа
    // встречается один раз. Map — страховка, чтобы журнал не получил дубль.
    const groups = new Map(rows.map((row) => [row.zone.accessGroup.id, row.zone.accessGroup]));
    return [...groups.values()];
  }

  /** Загрузка ОС, в которую оператор подтвердил время сервера (шаг 97); `null` — не подтверждал. */
  async findClockConfirmationBootId(db: PrismaLike): Promise<string | null> {
    const row = await db.serverClockConfirmation.findUnique({ where: { id: 1 } });
    return row?.bootId ?? null;
  }

  async saveClockConfirmation(db: PrismaLike, bootId: string, at: Date): Promise<void> {
    await db.serverClockConfirmation.upsert({
      where: { id: 1 },
      create: { id: 1, bootId, confirmedAt: at },
      update: { bootId, confirmedAt: at },
    });
  }
}

/**
 * Число групп, пускающих через каждое устройство, — одним запросом на список, а не
 * на каждое устройство. `deviceId` — только для одного. Устройства без групп в карте нет.
 */
async function countAccessGroups(db: PrismaLike, deviceId?: string): Promise<Map<string, number>> {
  const rows = await db.$queryRaw<Array<{ device_id: string; count: number }>>`
    SELECT g.device_id, count(*)::int AS count FROM (${effectiveGrantsSql({ deviceId })}) g GROUP BY g.device_id`;
  return new Map(rows.map((row) => [row.device_id, row.count]));
}

function toDeviceWithCount(
  device: Device & { territory: DevicePlacementZone | null; outerTerritory: DevicePlacementZone | null },
  counts: ReadonlyMap<string, number>,
): DeviceWithAccessGroupCount {
  return { ...device, accessGroupCount: counts.get(device.id) ?? 0 };
}

/** The mode with its start (CHECK devices_passage_confirmation_since): set only when the door sensor mode is on. */
function passageConfirmationColumns(mode: PassageConfirmationMode): { passageConfirmation: string; passageConfirmationSince: Date | null } {
  return { passageConfirmation: mode, passageConfirmationSince: mode === 'doorSensor' ? new Date() : null };
}
