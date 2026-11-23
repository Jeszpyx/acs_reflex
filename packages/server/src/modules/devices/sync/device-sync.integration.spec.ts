import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import type { PrismaClient } from '../../../../generated/prisma/client';
import type { PrismaService } from '../../../database/prisma.service';
import { createIsolatedPrisma, type IsolatedPrisma } from '../../../testing/e2e-database';
import { expectRejects } from '../../../testing/expect-rejects';
import { PersonasRepository } from '../../personas/personas.repository';
import { DevicesRepository } from '../devices.repository';
import { DeviceSyncRepository } from './device-sync.repository';
import { DeviceTemplateAllocator } from './device-template-allocator';
import { grantDeviceAccess } from '../../../testing/access-grants';

/**
 * Step 106: sync state tables and the template number allocator on a real
 * database. Each integrity rule is a separate named test (AGENTS.md, «Тесты»).
 */
describe('Состояние синхронизации и шаблоны', () => {
  let database: IsolatedPrisma;
  let prisma: PrismaClient;
  let db: PrismaService;
  const sync = new DeviceSyncRepository(new PersonasRepository());
  const allocator = new DeviceTemplateAllocator(new DevicesRepository(), new PersonasRepository(), sync);

  let departmentId: string;
  let scheduleId: string;
  let slot = 0;

  beforeAll(async () => {
    database = await createIsolatedPrisma('device-sync');
    prisma = database.prisma;
    db = prisma as unknown as PrismaService;
    departmentId = (await prisma.department.create({ data: { name: 'Производство', parentId: null, depth: 0 } })).id;
    scheduleId = (await prisma.schedule.create({ data: { name: 'Круглосуточно' } })).id;
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    await prisma.devicePersona.deleteMany();
    await prisma.deviceTemplate.deleteMany();
    await prisma.persona.deleteMany();
    await prisma.accessGroupZone.deleteMany();
    await prisma.accessGroup.deleteMany();
    await prisma.deviceCapabilities.deleteMany();
    await prisma.device.deleteMany();
  });

  async function createDevice(name: string, range: { first: number; last: number } | null = { first: 3, last: 128 }) {
    const device = await prisma.device.create({ data: { catalogModel: 'iflow.f-kd-3323pmc', name } });
    await prisma.deviceCapabilities.create({
      data: {
        deviceId: device.id,
        firmwareVersion: 'V4.48.40',
        templateNoFirst: range?.first ?? null,
        templateNoLast: range?.last ?? null,
      },
    });
    return device;
  }

  /** A group on the device; `people` — how many non-deleted employees are in it. */
  async function createGroup(name: string, deviceIds: readonly string[], people = 1) {
    const group = await prisma.accessGroup.create({ data: { name, slot: ++slot } });
    for (const deviceId of deviceIds) {
      await grantDeviceAccess(prisma, { accessGroupId: group.id, deviceId, scheduleId });
    }
    for (let i = 0; i < people; i++) await createPersona(group.id);
    return group;
  }

  async function createPersona(accessGroupId: string, deletedAt: Date | null = null) {
    return prisma.persona.create({
      data: { lastName: 'Иванов', firstName: 'Иван', searchName: 'иванов иван', departmentId, accessGroupId, deletedAt },
    });
  }

  async function allocate(deviceId: string) {
    return prisma.$transaction((tx) => allocator.allocate(tx as never, deviceId));
  }

  async function templates(deviceId: string) {
    return prisma.deviceTemplate.findMany({
      where: { deviceId },
      orderBy: { templateNo: 'asc' },
      select: { templateNo: true, accessGroupId: true, state: true },
    });
  }

  describe('правила целостности', () => {
    it('номер шаблона на устройстве занят одной строкой', async () => {
      const device = await createDevice('Проходная');
      await prisma.deviceTemplate.create({ data: { deviceId: device.id, templateNo: 3 } });

      await expectRejects(() => prisma.deviceTemplate.create({ data: { deviceId: device.id, templateNo: 3 } }));
    });

    it('у группы на устройстве один номер', async () => {
      const device = await createDevice('Проходная');
      const group = await createGroup('Офис', [device.id]);
      await prisma.deviceTemplate.create({ data: { deviceId: device.id, templateNo: 3, accessGroupId: group.id } });

      await expectRejects(() =>
        prisma.deviceTemplate.create({ data: { deviceId: device.id, templateNo: 4, accessGroupId: group.id } }),
      );
    });

    it('на разных устройствах у группы свои номера, один номер — на каждом', async () => {
      const a = await createDevice('Проходная');
      const b = await createDevice('Склад');
      const group = await createGroup('Офис', [a.id, b.id]);

      await prisma.deviceTemplate.create({ data: { deviceId: a.id, templateNo: 3, accessGroupId: group.id } });
      await prisma.deviceTemplate.create({ data: { deviceId: b.id, templateNo: 3, accessGroupId: group.id } });
    });

    it('состояние шаблона — только active или retiring', async () => {
      const device = await createDevice('Проходная');

      await expectRejects(() => prisma.deviceTemplate.create({ data: { deviceId: device.id, templateNo: 3, state: 'free' } }));
    });

    it('номер шаблона — положительный', async () => {
      const device = await createDevice('Проходная');

      await expectRejects(() => prisma.deviceTemplate.create({ data: { deviceId: device.id, templateNo: 0 } }));
    });

    it('номер, на который ссылается применённый человек, удалить нельзя', async () => {
      const device = await createDevice('Проходная');
      const group = await createGroup('Офис', [device.id], 0);
      const persona = await createPersona(group.id);
      await prisma.deviceTemplate.create({ data: { deviceId: device.id, templateNo: 3, state: 'retiring' } });
      await prisma.devicePersona.create({ data: { deviceId: device.id, personaId: persona.id, appliedTemplateNo: 3 } });

      await expectRejects(() =>
        prisma.deviceTemplate.delete({ where: { deviceId_templateNo: { deviceId: device.id, templateNo: 3 } } }),
      );
      expect(await sync.releaseRetiredTemplate(db, device.id, 3)).toBe(false);
    });

    it('применённый номер — только существующий шаблон этого же устройства', async () => {
      const a = await createDevice('Проходная');
      const b = await createDevice('Склад');
      const group = await createGroup('Офис', [a.id], 0);
      const persona = await createPersona(group.id);
      await prisma.deviceTemplate.create({ data: { deviceId: b.id, templateNo: 3 } });

      await expectRejects(() =>
        prisma.devicePersona.create({ data: { deviceId: a.id, personaId: persona.id, appliedTemplateNo: 3 } }),
      );
    });

    it('сотрудник на устройстве — одной строкой', async () => {
      const device = await createDevice('Проходная');
      const group = await createGroup('Офис', [device.id], 0);
      const persona = await createPersona(group.id);
      await prisma.devicePersona.create({ data: { deviceId: device.id, personaId: persona.id } });

      await expectRejects(() => prisma.devicePersona.create({ data: { deviceId: device.id, personaId: persona.id } }));
    });

    it('подробности ошибки без класса ошибки не записываются', async () => {
      const device = await createDevice('Проходная');
      const group = await createGroup('Офис', [device.id], 0);
      const persona = await createPersona(group.id);

      await expectRejects(() =>
        prisma.devicePersona.create({ data: { deviceId: device.id, personaId: persona.id, errorCode: 'badJsonContent' } }),
      );
      await prisma.devicePersona.create({
        data: { deviceId: device.id, personaId: persona.id, errorClass: 'data', errorCode: 'badJsonContent' },
      });
    });

    it('удаление устройства стирает его шаблоны и применённых людей разом', async () => {
      const device = await createDevice('Проходная');
      const group = await createGroup('Офис', [device.id], 0);
      const persona = await createPersona(group.id);
      await prisma.deviceTemplate.create({ data: { deviceId: device.id, templateNo: 3, accessGroupId: group.id } });
      await prisma.devicePersona.create({ data: { deviceId: device.id, personaId: persona.id, appliedTemplateNo: 3 } });
      await prisma.accessGroupZone.deleteMany();

      await prisma.device.delete({ where: { id: device.id } });

      expect(await prisma.deviceTemplate.count()).toBe(0);
      expect(await prisma.devicePersona.count()).toBe(0);
    });

    it('удаление группы не блокируется её номером — ссылка обнуляется', async () => {
      const device = await createDevice('Проходная');
      const group = await prisma.accessGroup.create({ data: { name: 'Пустая', slot: ++slot } });
      await prisma.deviceTemplate.create({ data: { deviceId: device.id, templateNo: 3, accessGroupId: group.id } });

      await prisma.accessGroup.delete({ where: { id: group.id } });

      expect(await templates(device.id)).toEqual([{ templateNo: 3, accessGroupId: null, state: 'active' }]);
    });
  });

  describe('аллокатор номеров', () => {
    it('номера получают группы устройства, в которых есть сотрудники; с заводских 1 и 2 не начинает', async () => {
      const device = await createDevice('Проходная');
      const office = await createGroup('Офис', [device.id]);
      const guests = await createGroup('Гости', [device.id]);
      await createGroup('Пустая', [device.id], 0);
      const fired = await createGroup('Уволенные', [device.id], 0);
      await createPersona(fired.id, new Date());
      await createGroup('Другое устройство', [(await createDevice('Склад')).id]);

      const result = await allocate(device.id);

      expect(result.error).toBeNull();
      // Name order: «Гости» before «Офис».
      expect(await templates(device.id)).toEqual([
        { templateNo: 3, accessGroupId: guests.id, state: 'active' },
        { templateNo: 4, accessGroupId: office.id, state: 'active' },
      ]);
      expect(result.assigned).toEqual(
        new Map([
          [guests.id, 3],
          [office.id, 4],
        ]),
      );
    });

    it('повторный запуск ничего не меняет', async () => {
      const device = await createDevice('Проходная');
      await createGroup('Офис', [device.id]);
      await allocate(device.id);
      const before = await templates(device.id);

      await allocate(device.id);

      expect(await templates(device.id)).toEqual(before);
    });

    it('группа ушла с устройства — номер выводится; вернулась — получает тот же номер', async () => {
      const device = await createDevice('Проходная');
      const first = await createGroup('Бухгалтерия', [device.id]);
      const office = await createGroup('Офис', [device.id]);
      await allocate(device.id);
      await prisma.deviceTemplate.updateMany({ where: { deviceId: device.id }, data: { appliedHash: 'written' } });

      await prisma.accessGroupZone.deleteMany({ where: { accessGroupId: first.id } });
      await allocate(device.id);
      expect(await templates(device.id)).toEqual([
        { templateNo: 3, accessGroupId: first.id, state: 'retiring' },
        { templateNo: 4, accessGroupId: office.id, state: 'active' },
      ]);

      await grantDeviceAccess(prisma, { accessGroupId: first.id, deviceId: device.id, scheduleId });
      const result = await allocate(device.id);

      expect(result.assigned.get(first.id)).toBe(3);
      const reactivated = await prisma.deviceTemplate.findUniqueOrThrow({
        where: { deviceId_templateNo: { deviceId: device.id, templateNo: 3 } },
      });
      expect(reactivated.state).toBe('active');
      expect(reactivated.appliedHash).toBeNull();
    });

    it('смена зоны двери перераспределяет шаблоны на устройстве', async () => {
      const office = await prisma.territory.create({ data: { name: `Офис ${slot}` } });
      const warehouse = await prisma.territory.create({ data: { name: `Склад ${slot}` } });
      const device = await createDevice('Перевешиваемая');
      await prisma.device.update({ where: { id: device.id }, data: { territoryId: office.id } });
      const officeGroup = await createGroup('Офис', []);
      const warehouseGroup = await createGroup('Склад', []);
      await prisma.accessGroupZone.createMany({
        data: [
          { accessGroupId: officeGroup.id, territoryId: office.id, scheduleId, allDoors: true },
          { accessGroupId: warehouseGroup.id, territoryId: warehouse.id, scheduleId, allDoors: true },
        ],
      });
      await allocate(device.id);
      expect(await templates(device.id)).toEqual([{ templateNo: 3, accessGroupId: officeGroup.id, state: 'active' }]);
      // Записанный на терминал — иначе номер не выводится, а сразу отдаётся новой группе.
      await prisma.deviceTemplate.updateMany({ where: { deviceId: device.id }, data: { appliedHash: 'written' } });

      // Дверь перевесили — группы зоны пришли и ушли без правки групп.
      await prisma.device.update({ where: { id: device.id }, data: { territoryId: warehouse.id } });
      await allocate(device.id);

      expect(await templates(device.id)).toEqual([
        { templateNo: 3, accessGroupId: officeGroup.id, state: 'retiring' },
        { templateNo: 4, accessGroupId: warehouseGroup.id, state: 'active' },
      ]);
    });

    it('выводимый номер не переиспользуется, пока на него ссылается применённый человек', async () => {
      const device = await createDevice('Проходная', { first: 3, last: 3 });
      const old = await createGroup('Старая', [device.id], 0);
      const persona = await createPersona(old.id);
      await allocate(device.id);
      await prisma.devicePersona.create({ data: { deviceId: device.id, personaId: persona.id, appliedTemplateNo: 3 } });

      await prisma.accessGroupZone.deleteMany({ where: { accessGroupId: old.id } });
      const fresh = await createGroup('Новая', [device.id]);
      const blocked = await allocate(device.id);

      expect(blocked.error?.code).toBe('device.templateNumbersExhausted');
      expect(await sync.releaseRetiredTemplate(db, device.id, 3)).toBe(false);

      // The person is rewritten without the template; the executor switched it off on the terminal.
      await prisma.devicePersona.update({
        where: { deviceId_personaId: { deviceId: device.id, personaId: persona.id } },
        data: { appliedTemplateNo: null },
      });
      expect(await sync.releaseRetiredTemplate(db, device.id, 3)).toBe(true);
      const freed = await allocate(device.id);

      expect(freed.error).toBeNull();
      expect(freed.assigned.get(fresh.id)).toBe(3);
    });

    it('действующий шаблон не освобождается как выведенный', async () => {
      const device = await createDevice('Проходная');
      await createGroup('Офис', [device.id]);
      await allocate(device.id);

      expect(await sync.releaseRetiredTemplate(db, device.id, 3)).toBe(false);
    });

    it('кончились номера — ошибка устройства со списком групп, остальные группы номера получили', async () => {
      const device = await createDevice('Проходная', { first: 3, last: 4 });
      const a = await createGroup('А-группа', [device.id]);
      const b = await createGroup('Б-группа', [device.id]);
      const c = await createGroup('В-группа', [device.id]);
      await createGroup('Г-группа', [device.id]);

      const result = await allocate(device.id);

      expect(result.assigned).toEqual(
        new Map([
          [a.id, 3],
          [b.id, 4],
        ]),
      );
      expect(result.error?.code).toBe('device.templateNumbersExhausted');
      expect(result.error?.params).toMatchObject({
        name: 'Проходная',
        deviceId: device.id,
        accessGroups: 'В-группа, Г-группа',
        accessGroupId: c.id,
      });
    });

    it('нет диапазона номеров в capabilities — ошибка, строки не меняются', async () => {
      const device = await createDevice('Проходная', null);
      await createGroup('Офис', [device.id]);

      const result = await allocate(device.id);

      expect(result.error?.code).toBe('device.unsupported');
      expect(await templates(device.id)).toEqual([]);
    });

    it('шаблон удалённой группы выводится при следующем запуске', async () => {
      const device = await createDevice('Проходная');
      const group = await createGroup('Временная', [device.id], 0);
      const persona = await createPersona(group.id);
      await allocate(device.id);
      await prisma.deviceTemplate.updateMany({ where: { deviceId: device.id }, data: { appliedHash: 'written' } });
      await prisma.persona.delete({ where: { id: persona.id } });
      await prisma.accessGroup.delete({ where: { id: group.id } });

      await allocate(device.id);

      expect(await templates(device.id)).toEqual([{ templateNo: 3, accessGroupId: null, state: 'retiring' }]);
    });
  });
});
