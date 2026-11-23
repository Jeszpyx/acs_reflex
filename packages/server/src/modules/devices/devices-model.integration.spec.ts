import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PrismaClient } from '../../../generated/prisma/client';
import type { PrismaService } from '../../database/prisma.service';
import { createIsolatedPrisma, type IsolatedPrisma } from '../../testing/e2e-database';
import { expectRejects } from '../../testing/expect-rejects';
import { TEST_PIN_MASTER_KEY } from '../../testing/test-app-config';
import { DeviceSecretCipher } from './credentials/device-secret-cipher';
import { DeviceSecretKeyCheckService } from './credentials/device-secret-key-check.service';
import { DevicesRepository } from './devices.repository';

/**
 * Step 90: the device model on a real database. Each integrity rule of the
 * migration is a separate named test (AGENTS.md, «Тесты»).
 */
describe('Устройство: подключение и секреты — правила целостности', () => {
  let database: IsolatedPrisma;
  let prisma: PrismaClient;
  const cipher = new DeviceSecretCipher(TEST_PIN_MASTER_KEY);

  beforeAll(async () => {
    database = await createIsolatedPrisma('devices-model');
    prisma = database.prisma;
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    await prisma.device.deleteMany();
  });

  function passwordColumns(deviceId: string) {
    const encrypted = cipher.encrypt(deviceId, 'Test-Pa55word');
    return {
      passwordNonce: Buffer.from(encrypted.nonce),
      passwordCipher: Buffer.from(encrypted.ciphertext),
      passwordTag: Buffer.from(encrypted.tag),
      passwordKeyId: encrypted.keyId,
    };
  }

  it('устройство этапа 1 (только имя) — не настроено: host NULL, https, включено, new', async () => {
    const device = await prisma.device.create({ data: { catalogModel: 'iflow.f-kd-3323pmc', name: 'Заглушка' } });

    expect(device.host).toBeNull();
    expect(device.port).toBeNull();
    expect(device.scheme).toBe('https');
    expect(device.enabled).toBe(true);
    expect(device.adoptionState).toBe('new');
    expect(device.passwordKeyId).toBeNull();
  });

  it('один терминал нельзя завести дважды: серийный номер уникален', async () => {
    await prisma.device.create({ data: { catalogModel: 'iflow.f-kd-3323pmc', name: 'Проходная 1', serialNumber: 'FKD0001' } });

    await expectRejects(() => prisma.device.create({ data: { catalogModel: 'iflow.f-kd-3323pmc', name: 'Проходная 2', serialNumber: 'FKD0001' } }));
  });

  it('устройств без серийного номера может быть сколько угодно', async () => {
    await prisma.device.create({ data: { catalogModel: 'iflow.f-kd-3323pmc', name: 'Проходная 1' } });
    await prisma.device.create({ data: { catalogModel: 'iflow.f-kd-3323pmc', name: 'Проходная 2' } });

    expect(await prisma.device.count({ where: { serialNumber: null } })).toBe(2);
  });

  it('схема — только http или https', async () => {
    await expectRejects(() => prisma.device.create({ data: { catalogModel: 'iflow.f-kd-3323pmc', name: 'Проходная', scheme: 'ftp' } }));
  });

  it('порт — 1…65535', async () => {
    await expectRejects(() => prisma.device.create({ data: { catalogModel: 'iflow.f-kd-3323pmc', name: 'Проходная', port: 0 } }));
    await expectRejects(() => prisma.device.create({ data: { catalogModel: 'iflow.f-kd-3323pmc', name: 'Проходная', port: 65536 } }));
    await prisma.device.create({ data: { catalogModel: 'iflow.f-kd-3323pmc', name: 'Проходная', port: 8443 } });
  });

  it('состояние принятия — только new, adopted, replaced', async () => {
    await expectRejects(() => prisma.device.create({ data: { catalogModel: 'iflow.f-kd-3323pmc', name: 'Проходная', adoptionState: 'quarantine' } }));
  });

  it('кадры проходов по умолчанию не заданы (не управляем)', async () => {
    const device = await prisma.device.create({ data: { catalogModel: 'iflow.f-kd-3323pmc', name: 'Кадры' } });
    expect(device.passagePhotos).toBeNull();
  });

  it('пароль хранится шифром целиком: половина колонок шифра не записывается', async () => {
    const device = await prisma.device.create({ data: { catalogModel: 'iflow.f-kd-3323pmc', name: 'Проходная' } });
    const { passwordKeyId: _, ...withoutKeyId } = passwordColumns(device.id);

    await expectRejects(() => prisma.device.update({ where: { id: device.id }, data: withoutKeyId }));
  });

  it('форма шифра проверяется БД: nonce 12 байт, тег 16', async () => {
    const device = await prisma.device.create({ data: { catalogModel: 'iflow.f-kd-3323pmc', name: 'Проходная' } });
    const columns = passwordColumns(device.id);

    await expectRejects(() =>
      prisma.device.update({ where: { id: device.id }, data: { ...columns, passwordNonce: Buffer.alloc(8) } }),
    );
    await expectRejects(() =>
      prisma.device.update({ where: { id: device.id }, data: { ...columns, passwordTag: Buffer.alloc(8) } }),
    );
  });

  it('пароль, сохранённый в БД, расшифровывается только для своего устройства', async () => {
    const device = await prisma.device.create({ data: { catalogModel: 'iflow.f-kd-3323pmc', name: 'Проходная' } });
    await prisma.device.update({ where: { id: device.id }, data: passwordColumns(device.id) });
    const stored = await prisma.device.findUniqueOrThrow({ where: { id: device.id } });

    const encrypted = {
      nonce: stored.passwordNonce!,
      ciphertext: stored.passwordCipher!,
      tag: stored.passwordTag!,
      keyId: stored.passwordKeyId!,
    };
    expect(cipher.decrypt(device.id, encrypted)).toBe('Test-Pa55word');
    const other = await prisma.device.create({ data: { catalogModel: 'iflow.f-kd-3323pmc', name: 'Другая проходная' } });
    expect(() => cipher.decrypt(other.id, encrypted)).toThrow();
  });

  it('capabilities удаляются вместе с устройством', async () => {
    const device = await prisma.device.create({
      data: { catalogModel: 'iflow.f-kd-3323pmc', name: 'Проходная', capabilities: { create: { firmwareVersion: 'V4.48.40', maxPersons: 1500 } } },
    });

    await prisma.device.delete({ where: { id: device.id } });

    expect(await prisma.deviceCapabilities.count()).toBe(0);
  });

  describe('проверка ключа при старте', () => {
    function keyCheck(): DeviceSecretKeyCheckService {
      return new DeviceSecretKeyCheckService(prisma as unknown as PrismaService, new DevicesRepository(), cipher);
    }

    it('пароли текущим ключом и устройства без пароля — не расхождение', async () => {
      const device = await prisma.device.create({ data: { catalogModel: 'iflow.f-kd-3323pmc', name: 'С паролем' } });
      await prisma.device.update({ where: { id: device.id }, data: passwordColumns(device.id) });
      await prisma.device.create({ data: { catalogModel: 'iflow.f-kd-3323pmc', name: 'Без пароля' } });

      const check = keyCheck();
      await check.check();

      expect(check.mismatch).toBe(false);
    });

    it('пароль чужим ключом (БД восстановили без .env) — расхождение', async () => {
      const foreign = new DeviceSecretCipher(Buffer.alloc(32, 9).toString('base64'));
      const device = await prisma.device.create({ data: { catalogModel: 'iflow.f-kd-3323pmc', name: 'Из бэкапа' } });
      const encrypted = foreign.encrypt(device.id, 'Test-Pa55word');
      await prisma.device.update({
        where: { id: device.id },
        data: {
          passwordNonce: Buffer.from(encrypted.nonce),
          passwordCipher: Buffer.from(encrypted.ciphertext),
          passwordTag: Buffer.from(encrypted.tag),
          passwordKeyId: encrypted.keyId,
        },
      });

      const check = keyCheck();
      await check.check();

      expect(check.mismatch).toBe(true);
    });
  });

  describe('модель справочника (шаг 230, ADR-0046, п. 5)', () => {
    const MIGRATION = join(import.meta.dir, '../../../prisma/migrations/20261031225321_device_catalog_model/migration.sql');

    it('catalog_model NOT NULL и без значения по умолчанию: у новой строки модель задаётся явно', async () => {
      const error = await expectRejects(
        () => prisma.$executeRaw`INSERT INTO devices (id, name, updated_at) VALUES (gen_random_uuid(), 'Без модели', now())`,
      );
      expect(String(error)).toContain('catalog_model');
      const [column] = await prisma.$queryRaw<Array<{ is_nullable: string; column_default: string | null }>>`
        SELECT is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'devices' AND column_name = 'catalog_model'`;
      expect(column).toEqual({ is_nullable: 'NO', column_default: null });
    });

    it('миграция заполнила существующие строки единственной моделью заказчика', async () => {
      const statements = (await readFile(MIGRATION, 'utf8'))
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('--'))
        .join('\n')
        .split(';')
        .map((statement) => statement.trim())
        .filter((statement) => statement !== '');
      const rollback = new Error('rollback');

      // DDL in Postgres is transactional: the column is put back as it was before the migration, then rolled back.
      const filled = await prisma
        .$transaction(async (tx) => {
          await tx.$executeRawUnsafe('ALTER TABLE devices DROP COLUMN catalog_model');
          await tx.$executeRaw`INSERT INTO devices (id, name, updated_at) VALUES (gen_random_uuid(), 'До миграции', now())`;
          for (const statement of statements) await tx.$executeRawUnsafe(statement);
          const rows = await tx.$queryRaw<Array<{ catalog_model: string }>>`SELECT catalog_model FROM devices`;
          throw Object.assign(rollback, { rows });
        })
        .catch((error: unknown) => {
          if (error !== rollback) throw error;
          return (error as Error & { rows: Array<{ catalog_model: string }> }).rows;
        });

      expect(filled).toEqual([{ catalog_model: 'iflow.f-kd-3323pmc' }]);
    });
  });
});
