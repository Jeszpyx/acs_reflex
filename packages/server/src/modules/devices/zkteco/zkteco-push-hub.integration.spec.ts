import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { PrismaService } from '../../../database/prisma.service';
import { createIsolatedPrisma, type IsolatedPrisma } from '../../../testing/e2e-database';
import { expectRejects } from '../../../testing/expect-rejects';
import { DevicesRepository } from '../devices.repository';
import { ZktecoPushHub } from './zkteco-push-hub';

describe('Жизненный цикл ZKTeco Push', () => {
  let db: IsolatedPrisma;
  let hub: ZktecoPushHub;

  beforeAll(async () => {
    db = await createIsolatedPrisma('push-lifecycle');
    hub = new ZktecoPushHub(db.prisma as unknown as PrismaService, new DevicesRepository());
  });
  afterAll(async () => { await db.close(); });

  it('повторное добавление терминала не наследует команды и статус старой записи', async () => {
    const data = { catalogModel: 'zkteco.speedface-v5l', serialNumber: 'SN-1', name: 'Тест' };
    const first = await db.prisma.device.create({ data });
    await hub.handlePing(data.serialNumber);
    expect(hub.isFresh(first.id)).toBe(true);
    const sent = expectRejects(() => hub.enqueue(first.id, 'first'));
    expect(await hub.handleGetRequest(data.serialNumber)).toContain('first');
    const queued = expectRejects(() => hub.enqueue(first.id, 'second'));
    await db.prisma.device.delete({ where: { id: first.id } });
    const next = await db.prisma.device.create({ data });
    hub.bindSerial(next.id, data.serialNumber);
    expect(hub.isFresh(next.id)).toBe(false);
    expect(hub.lastSeenAt(first.id)).toBeNull();
    expect(await hub.handleGetRequest(data.serialNumber)).toBe('OK');
    for (const pending of [sent, queued]) expect(await pending).toHaveProperty('message', 'ZKTeco device unbound');
    hub.retainOnly(new Set());
    expect(hub.lastSeenAt(next.id)).toBeNull();
  });

  it('смена номера завершает старую очередь, повторная привязка того же номера её сохраняет', async () => {
    hub.bindSerial('unit', 'SN-A');
    const pending = expectRejects(() => hub.enqueue('unit', 'test'));
    hub.bindSerial('unit', 'SN-A');
    hub.bindSerial('unit', 'SN-B');
    expect(await pending).toHaveProperty('message', 'ZKTeco device unbound');
    expect(hub.lastSeenAt('unit')).toBe(0);
  });
});
