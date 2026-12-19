import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { driverLimits } from '../driver/driver-limits';
import { zktecoDefaultCapabilities } from './zkteco-default-capabilities';
import type { PrismaService } from '../../../database/prisma.service';
import { createIsolatedPrisma, type IsolatedPrisma } from '../../../testing/e2e-database';
import { expectRejects } from '../../../testing/expect-rejects';
import { DevicesRepository } from '../devices.repository';
import { ZktecoDriver } from '../driver/zkteco-driver';
import { DeviceEventsRepository } from '../events/device-events.repository';
import { buildCardInfo } from '../payload/card-face';
import { buildTerminalUser } from '../payload/user-info';
import { buildPlanTemplate, buildWeekPlan } from '../payload/week-plan';
import { ZktecoEvents } from './zkteco-events';
import { ZktecoPushHub } from './zkteco-push-hub';
import { ZktecoPushController } from './zkteco-push.controller';

describe('ZKTeco Push — обмен в памяти, без сетевого терминала', () => {
  const query = { SN: 'TEST-PUSH' };
  let db: IsolatedPrisma;
  let id: string;
  let hub: ZktecoPushHub;
  let api: ZktecoPushController;
  let driver: ZktecoDriver;

  beforeAll(async () => {
    db = await createIsolatedPrisma('push-flow');
    const prisma = db.prisma as unknown as PrismaService;
    const device = await db.prisma.device.create({
      data: { catalogModel: 'zkteco.speedface-v5l', serialNumber: query.SN, name: 'Симулятор' },
    });
    id = device.id;
    hub = new ZktecoPushHub(prisma, new DevicesRepository());
    hub.configure({ offlineAfterMs: 90_000, commandTimeoutMs: 2_000 });
    api = new ZktecoPushController(hub, new ZktecoEvents(hub, prisma, new DeviceEventsRepository()));
    driver = new ZktecoDriver(id, hub, driverLimits(zktecoDefaultCapabilities()).limits);
    hub.bindSerial(id, query.SN);
  });
  afterAll(async () => { await db.close(); });

  // Симулятор читает только локальную очередь и отвечает по фактическому номеру команды.
  async function reply(expected: string, code = 0) {
    const line = await api.getrequest(query);
    expect(line).toContain(expected);
    const command = /^C:(\d+):/.exec(line);
    if (!command) throw new Error('Expected a pending command');
    expect(await api.deviceCmd(query, { body: `ID=${command[1]}&return=${code}&CMD=DATA` })).toBe('OK');
  }

  it('регистрация, параметры, отметка связи и подтверждение числа строк', async () => {
    expect(await api.registry(query)).toStartWith('RegistryCode=');
    expect(await api.cdataGet({ ...query, options: 'all' })).toContain('registry=ok');
    expect(await api.cdataGet(query)).toBe('OK');
    expect(await api.pushGet(query)).toContain('SessionID=');
    expect(await api.pushPost(query)).toBe(await api.pushGet(query));
    expect(await api.ping({ sn: query.SN })).toBe('OK');
    expect(hub.isFresh(id)).toBe(true);
    expect(hub.isFresh(id, Date.now() + 120_000)).toBe(false);
    expect(await api.cdataPost({ ...query, table: 'rtstate' }, {})).toBe('OK');
    expect(await api.cdataPost({ ...query, table: 'tabledata', tablename: 'User' },
      { body: Buffer.from('index=1\r\nindex=2') })).toBe('user=2');
    expect(await api.cdataPost(query, {})).toBe('OK');
  });

  it('неизвестный и выключенный терминалы не получают сессию', async () => {
    expect(await hub.resolveDevice(' ')).toBeNull();
    expect(await api.registry({})).toBe('OK');
    expect(await api.pushGet({ SN: 'unknown' })).toBe('OK');
    expect(await api.getrequest({})).toBe('OK');
    const disabled = await db.prisma.device.create({
      data: { name: 'Выключен', catalogModel: 'zkteco.speedface-v5l', serialNumber: 'OFF', enabled: false },
    });
    expect(await api.ping({ SN: 'OFF' })).toBe('OK');
    expect(hub.lastSeenAt(disabled.id)).toBeNull();
    expect(await api.deviceCmd({}, {})).toBe('OK');
    expect(await api.cdataGet({ options: 'all' })).toBe('OK');
  });

  it('повтор rtlog не дублирует событие, вид и время попадают в журнал', async () => {
    const at = new Date();
    at.setMilliseconds(0);
    const time = at.toISOString();
    const body = `time=${time}\tevent=0\tverifytype=15\tindex=21\tpin=0\tcardno=0\nevent=bad`;
    const rtlog = { ...query, table: 'rtlog' };
    for (let i = 0; i < 2; i++) expect(await api.cdataPost(rtlog, { body })).toBe('OK');
    const rows = await db.prisma.event.findMany({ where: { deviceId: id, serialNo: 21n } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'passage.face', occurredAt: at, employeeNo: null, cardNo: null });
  });

  it('недельный план передаёт минуты, пустые интервалы и окончание суток', async () => {
    const pending = driver.writeWeekPlan(3, buildWeekPlan([{ weekday: 1, startMinute: 510, endMinute: 1440 }]));
    await reply(`MonTime1=${(830 << 16) + 2359}\tMonTime2=0`);
    await pending;
    await driver.writePlanTemplate(3, buildPlanTemplate(3));
    await driver.disableTemplate(3);
    await driver.clearPlans();
    expect(await api.getrequest(query)).toBe('OK');
  });

  it('за записью пользователя следуют права, карта сохраняет ведущие нули', async () => {
    const user = buildTerminalUser({
      terminalNo: 42, lastName: 'Тест', firstName: 'Тест', middleName: null,
      validFrom: null, validUntil: null, templateNo: 3, hasPin: false,
    }, { employeeNoMaxLength: 9, nameMaxBytes: 64, validMin: '2000-01-01', validMax: '2037-12-31' });
    const pending = driver.setUpUser(user, null);
    await reply('DATA UPDATE user Pin=42');
    await reply('AuthorizeTimezoneId=3');
    await pending;
    const card = driver.setUpCard(buildCardInfo('42', '0020'));
    await reply('CardNo=0020', 1);
    await card;
    const clear = driver.deleteCards('42');
    await reply('DATA DELETE mulcarduser', -1004);
    await clear;
  });

  it('обмен тестовыми байтами и удаление записей с прогрессом', async () => {
    const upload = driver.setUpFace('42', new Uint8Array([0, 1, 2]));
    await reply('Size=4');
    await upload;
    const remove = driver.deleteFace('42');
    await reply('DATA DELETE biophoto');
    await remove;
    const counts: number[] = [];
    const deletion = driver.deleteUsers(['42', '43'], { onProgress: ({ done }) => { counts.push(done); } });
    await reply('Pin=42');
    await reply('Pin=43');
    await deletion;
    expect(counts).toEqual([1, 2]);
    const clear = driver.clearAll();
    await reply('DATA DELETE user Pin=*', -1);
    await clear;
  });

  it('симулятор подтверждает управляющие команды по очереди', async () => {
    const first = driver.openDoor(5);
    await reply('CONTROL DEVICE 01010105');
    await first;
    const second = driver.reboot();
    await reply('CONTROL DEVICE 03000000');
    await second;
    expect(await api.getrequest(query)).toBe('OK');
  });

  it('отрицательный код, таймаут и отмена различимы для сверки', async () => {
    const rejected = expectRejects(() => driver.deleteFace('42'));
    await reply('biophoto', -1002);
    expect(await rejected).toMatchObject({ kind: 'status', errorClass: 'data' });
    const abort = new AbortController();
    const cancelled = expectRejects(() => driver.deleteCards('42', { signal: abort.signal }));
    abort.abort();
    expect(await cancelled).toMatchObject({ kind: 'network' });
    expect(await expectRejects(() => driver.deleteAllUsers({ signal: abort.signal }))).toMatchObject({ kind: 'network' });
    hub.configure({ commandTimeoutMs: 10 });
    try {
      expect(await expectRejects(() => driver.deleteFace('42'))).toMatchObject({ kind: 'timeout' });
    } finally {
      hub.configure({ commandTimeoutMs: 2_000 });
    }
    expect(await api.getrequest(query)).toBe('OK');
    expect(await expectRejects(() => driver.openTalk())).toMatchObject({ errorClass: 'device' });
    expect(await expectRejects(() => driver.closeTalk(null))).toMatchObject({ errorClass: 'device' });
  });
});
