import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_STORAGE_SETTINGS, STORAGE_FILE_STORE_FIELDS, STORAGE_FILE_STORES, type StorageFileStore } from '@reflex/shared';
import type { AppConfigService } from '../../config/app-config.service';
import { fakeStorageSettings, type FakeStorageSettings } from '../../testing/storage-settings';
import { DEFAULT_PASSAGE_PHOTO_SETTINGS, PassagePhotoStorage } from '../devices/events/passage-photo-storage';
import { DEFAULT_INTERCOM_SNAPSHOT_SETTINGS, IntercomSnapshotStore } from '../intercom/missed/intercom-snapshot-store';
import { DEFAULT_REPORT_ORIGINAL_SETTINGS, ReportOriginalStore } from '../reports/documents/report-original-store';
import { StorageFilesRegistry, type MeasuredFileStore } from './storage-files.registry';
import { STORAGE_USAGE_CACHE_MS, StorageUsageService, eventsUsage } from './storage-usage.service';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 10, 12, 0, 0);
const BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xd9, 1, 2, 3]);
const FREE = async () => 100 * 1024 ** 3;

describe('предпросмотр совпадает с уборкой', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'reflex-storage-preview-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** Три настоящих хранилища со сроком 365 дней — на запись файлов за 10 дней. */
  function stores(settings: FakeStorageSettings) {
    const config = {
      passagePhotosDir: join(root, 'photos'),
      intercomSnapshotsDir: join(root, 'snapshots'),
      reportOriginalsDir: join(root, 'originals'),
      intercomEnabled: true,
    } as AppConfigService;
    const registry = new StorageFilesRegistry();
    const opts = { freeSpaceCheckMs: 0, sweepIntervalMs: 0 };
    return {
      passagePhotos: new PassagePhotoStorage(config, settings, { ...DEFAULT_PASSAGE_PHOTO_SETTINGS, ...opts }, FREE, registry),
      intercomSnapshots: new IntercomSnapshotStore(config, settings, { ...DEFAULT_INTERCOM_SNAPSHOT_SETTINGS, ...opts }, FREE, registry),
      reportOriginals: new ReportOriginalStore(config, settings, { ...DEFAULT_REPORT_ORIGINAL_SETTINGS, ...opts }, FREE, registry),
    };
  }

  it('три хранилища, файлы за 10 дней: previewSweep(5) — sweep со сроком 5 удаляет ровно столько файлов и байт', async () => {
    const settings = fakeStorageSettings({
      passagePhotosRetentionDays: 365,
      intercomSnapshotsRetentionDays: 365,
      reportOriginalsRetentionDays: 365,
    });
    const all = stores(settings);
    for (let day = 0; day < 10; day += 1) {
      // Два файла в день, один — в последний час дня по UTC: граница дня та же, что у хранилищ.
      for (const [n, at] of [NOW - day * DAY, Date.UTC(2026, 10, 10 - day, 23, 30)].entries()) {
        const serial = day * 2 + n;
        expect(await all.passagePhotos.save({ deviceId: 'dev', serialNo: BigInt(serial), deviceTime: new Date(at) }, BYTES, NOW)).toBe('saved');
        expect(await all.intercomSnapshots.save(`call-${serial}`, new Date(at), BYTES, NOW)).toBe(true);
        expect(await all.reportOriginals.save(`DOC${String(serial).padStart(9, '0')}`, new Date(at), BYTES, NOW)).toBe(true);
      }
    }

    for (const store of STORAGE_FILE_STORES) {
      const before = await all[store].measure();
      const preview = await all[store].previewSweep(5, NOW);
      expect(before.files).toBe(20);
      expect(preview).not.toBeNull();

      settings.set({ [STORAGE_FILE_STORE_FIELDS[store]]: 5 });
      await all[store].sweep(NOW);
      const after = await all[store].measure();

      expect(before.files - after.files).toBe(preview!.files);
      expect(before.bytes - after.bytes).toBe(preview!.bytes);
      expect(after.oldestDay! > preview!.toDay).toBe(true);
      expect(preview!.fromDay).toBe(before.oldestDay!);
    }
  });

  it('срок 0 у оригиналов — предпросмотр «удалится всё», включая сегодняшний день', async () => {
    const settings = fakeStorageSettings({ reportOriginalsRetentionDays: 365 });
    const { reportOriginals } = stores(settings);
    await reportOriginals.save('DOC000000001', new Date(NOW - 3 * DAY), BYTES, NOW);
    await reportOriginals.save('DOC000000002', new Date(NOW), BYTES, NOW);

    expect(await reportOriginals.previewSweep(0, NOW)).toMatchObject({ files: 2, bytes: 2 * BYTES.length });
  });

  it('срок 0 у снимков (вне диапазона, на всякий случай) — уборка и предпросмотр ничего не трогают', async () => {
    const settings = fakeStorageSettings({ intercomSnapshotsRetentionDays: 365 });
    const { intercomSnapshots } = stores(settings);
    await intercomSnapshots.save('call', new Date(NOW - 30 * DAY), BYTES, NOW);

    expect(await intercomSnapshots.previewSweep(0, NOW)).toBeNull();
    settings.set({ intercomSnapshotsRetentionDays: 0 });
    expect(await intercomSnapshots.sweep(NOW)).toBe(0);
    expect((await intercomSnapshots.measure()).files).toBe(1);
  });

  it('хранилища регистрируются в реестре при onModuleInit; незарегистрированное — ошибка разработчика', () => {
    const registry = new StorageFilesRegistry();
    expect(() => registry.get('passagePhotos')).toThrow(/not registered/);
    const settings = fakeStorageSettings();
    const config = { passagePhotosDir: join(root, 'photos') } as AppConfigService;
    const photos = new PassagePhotoStorage(config, settings, { ...DEFAULT_PASSAGE_PHOTO_SETTINGS, sweepIntervalMs: 0 }, FREE, registry);
    photos.onModuleInit();
    expect(registry.get('passagePhotos')).toBe(photos);
  });

  it('выключена — обзор хранения без снимков звонящих, уборка их не трогает', async () => {
    const registry = new StorageFilesRegistry();
    const settings = fakeStorageSettings({ intercomSnapshotsRetentionDays: 365 });
    const config = { intercomSnapshotsDir: join(root, 'snapshots'), intercomEnabled: false } as AppConfigService;
    // Таймер уборки — каждые 5 мс: включённое хранилище за 50 мс убрало бы снимок десятки раз.
    const store = new IntercomSnapshotStore(config, settings, { ...DEFAULT_INTERCOM_SNAPSHOT_SETTINGS, freeSpaceCheckMs: 0, sweepIntervalMs: 5 }, FREE, registry);
    // Снимок, записанный ещё при включённой домофонии, 30 дней назад.
    await store.save('call', new Date(Date.now() - 30 * DAY), BYTES);
    store.onModuleInit();
    try {
      // Срок меньше возраста снимка: включённое хранилище убрало бы его сразу.
      settings.set({ intercomSnapshotsRetentionDays: 7 });
      await Bun.sleep(50);

      expect(await registry.get('intercomSnapshots').measure()).toEqual({ files: 0, bytes: 0, oldestDay: null, days: [] });
      expect(await registry.get('intercomSnapshots').previewSweep(7)).toBeNull();
      expect((await store.measure()).files).toBe(1);
    } finally {
      await store.onModuleDestroy();
    }
  });
});

describe('StorageUsageService', () => {
  /** Хранилище-подделка: считает обходы, уборку зовёт тест. */
  function fakeStore() {
    let listener: (() => void) | null = null;
    const calls = { measure: 0, preview: [] as number[] };
    const store: MeasuredFileStore = {
      measure: async () => {
        calls.measure += 1;
        return { files: calls.measure, bytes: 0, oldestDay: null, days: [] };
      },
      previewSweep: async (days) => {
        calls.preview.push(days);
        return { files: 1, bytes: 2, fromDay: '2026-01-01', toDay: '2026-01-02' };
      },
      onSwept: (l) => {
        listener = l;
        return () => undefined;
      },
    };
    return { store, calls, sweep: () => listener?.() };
  }

  function service(partitions: Array<{ lowerBound: string; reltuples: number }> = []) {
    const registry = new StorageFilesRegistry();
    const fakes = Object.fromEntries(STORAGE_FILE_STORES.map((name) => [name, fakeStore()])) as Record<
      StorageFileStore,
      ReturnType<typeof fakeStore>
    >;
    for (const name of STORAGE_FILE_STORES) registry.register(name, fakes[name].store);
    const usage = new StorageUsageService(
      null as never,
      { partitions: async () => partitions.map((p) => ({ name: 'p', bytes: 0n, ...p })) } as never,
      registry,
      null as never,
      null as never,
      null as never,
      { now: () => new Date(NOW) } as never,
    );
    return { usage, fakes };
  }

  it('кэш замера: 10 минут, затем обход заново; уборка сбрасывает его раньше', async () => {
    const { usage, fakes } = service();

    expect((await usage.measure('passagePhotos', NOW)).files).toBe(1);
    expect((await usage.measure('passagePhotos', NOW + STORAGE_USAGE_CACHE_MS - 1)).files).toBe(1);
    expect((await usage.measure('passagePhotos', NOW + STORAGE_USAGE_CACHE_MS)).files).toBe(2);

    fakes.passagePhotos.sweep();
    expect((await usage.measure('passagePhotos', NOW + STORAGE_USAGE_CACHE_MS + 1)).files).toBe(3);
    // Уборка другого хранилища кэш кадров не трогает.
    expect((await usage.measure('intercomSnapshots', NOW)).files).toBe(1);
    fakes.intercomSnapshots.sweep();
    expect((await usage.measure('passagePhotos', NOW + STORAGE_USAGE_CACHE_MS + 2)).files).toBe(3);
  });

  it('сбой обхода не кэшируется', async () => {
    const { usage, fakes } = service();
    let fail = true;
    const original = fakes.reportOriginals.store.measure;
    fakes.reportOriginals.store.measure = async () => {
      if (fail) throw new Error('EIO');
      return original();
    };

    await usage.measure('reportOriginals', NOW).catch(() => undefined);
    fail = false;
    expect((await usage.measure('reportOriginals', NOW + 1)).files).toBe(1);
  });

  it('предпросмотр: только у хранилищ, где срок уменьшается; 0 у оригиналов — уменьшение', async () => {
    const { usage, fakes } = service();
    const prev = { ...DEFAULT_STORAGE_SETTINGS, reportOriginalsRetentionDays: 365 };

    const preview = await usage.preview(
      prev,
      { ...prev, passagePhotosRetentionDays: 30, intercomSnapshotsRetentionDays: 120, reportOriginalsRetentionDays: 0 },
      NOW,
    );

    expect(preview.files.passagePhotos).not.toBeNull();
    expect(preview.files.intercomSnapshots).toBeNull();
    expect(preview.files.reportOriginals).not.toBeNull();
    expect(preview.archive).toBeNull();
    expect(fakes.passagePhotos.calls.preview).toEqual([30]);
    expect(fakes.intercomSnapshots.calls.preview).toEqual([]);
    expect(fakes.reportOriginals.calls.preview).toEqual([0]);
    expect(StorageUsageService.removed(preview)).toEqual([
      { store: 'passagePhotos', files: 1, bytes: 2 },
      { store: 'reportOriginals', files: 1, bytes: 2 },
    ]);
  });

  it('предпросмотр: 0 → 365 у оригиналов и тот же срок — не уменьшение, null', async () => {
    const { usage } = service();
    const prev = { ...DEFAULT_STORAGE_SETTINGS, reportOriginalsRetentionDays: 0 };

    const preview = await usage.preview(prev, { ...prev, reportOriginalsRetentionDays: 365 }, NOW);

    expect(preview.files).toEqual({ passagePhotos: null, intercomSnapshots: null, reportOriginals: null });
    expect(StorageUsageService.removed(preview)).toEqual([]);
  });

  it('предпросмотр автоархива (шаг 235): месяцы целиком старше «начало месяца − N», с оценкой строк', async () => {
    // NOW — ноябрь 2026: при сроке 3 месяца уходят месяцы раньше августа 2026.
    const { usage } = service([
      { lowerBound: '2026-08-01 00:00:00', reltuples: 50 },
      { lowerBound: '2026-07-01 00:00:00', reltuples: 20 },
      { lowerBound: '2026-06-01 00:00:00', reltuples: -1 },
    ]);
    const prev = { ...DEFAULT_STORAGE_SETTINGS, eventsArchiveAfterMonths: 36 };

    expect((await usage.preview(prev, { ...prev, eventsArchiveAfterMonths: 3 }, NOW)).archive).toEqual({
      months: ['2026-06', '2026-07'],
      estimatedRows: 20,
    });
    expect((await usage.preview(prev, { ...prev, eventsArchiveAfterMonths: 24 }, NOW)).archive).toBeNull();
    expect((await usage.preview(prev, { ...prev, eventsArchiveAfterMonths: null }, NOW)).archive).toBeNull();
    expect((await usage.preview({ ...prev, eventsArchiveAfterMonths: null }, { ...prev, eventsArchiveAfterMonths: 3 }, NOW)).archive)
      .not.toBeNull();
  });
});

describe('eventsUsage — журнал по партициям', () => {
  const now = new Date(Date.UTC(2026, 10, 10));
  const partition = (lowerBound: string, bytes: number, reltuples: number) => ({
    name: `events_${lowerBound.slice(0, 7).replace('-', '_')}`,
    lowerBound,
    bytes: BigInt(bytes),
    reltuples,
  });

  it('байты и строки — суммой; ни разу не анализированная партиция (-1) — 0 строк', () => {
    expect(
      eventsUsage([partition('2026-09-01 00:00:00', 1000, 120.4), partition('2026-10-01 00:00:00', 500, -1)], now),
    ).toEqual({
      bytes: 1500,
      estimatedRows: 120,
      oldestMonth: '2026-09',
      newestMonth: '2026-10',
      months: [
        { month: '2026-09', estimatedRows: 120 },
        { month: '2026-10', estimatedRows: 0 },
      ],
    });
  });

  it('партиции наперёд (будущие месяцы) в «самый новый месяц» и в месяцы не идут, но место считается', () => {
    expect(
      eventsUsage(
        [
          partition('2027-01-01 00:00:00', 10, 0),
          partition('2026-11-01 00:00:00', 10, 0),
          partition('2026-12-01 00:00:00', 10, 0),
          partition('2025-03-01 00:00:00', 10, 5),
        ],
        now,
      ),
    ).toEqual({
      bytes: 40,
      estimatedRows: 5,
      oldestMonth: '2025-03',
      newestMonth: '2026-11',
      months: [
        { month: '2025-03', estimatedRows: 5 },
        { month: '2026-11', estimatedRows: 0 },
      ],
    });
  });

  it('партиций нет — нули и null', () => {
    expect(eventsUsage([], now)).toEqual({ bytes: 0, estimatedRows: 0, oldestMonth: null, newestMonth: null, months: [] });
  });

  it('граница не разобралась — партиция в месяцы не идёт', () => {
    expect(eventsUsage([partition('garbage', 7, 1)], now)).toEqual({
      bytes: 7,
      estimatedRows: 1,
      oldestMonth: null,
      newestMonth: null,
      months: [],
    });
  });
});
