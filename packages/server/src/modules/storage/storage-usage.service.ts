import { Inject, Injectable } from '@nestjs/common';
import {
  addArchiveMonths,
  archiveMonthOf,
  STORAGE_FILE_STORE_FIELDS,
  type ArchiveJob,
  type StorageArchivePreview,
  STORAGE_FILE_STORES,
  type StorageDatabaseUsage,
  type StorageEventsMonth,
  type StorageEventsUsage,
  type StorageFileStore,
  type StorageFilesOverview,
  type StorageFilesUsage,
  type StorageOverview,
  type StoragePreview,
  type StorageRemoved,
  type StorageSettings,
  type StorageSettingsValues,
  type StorageSweepPreview,
} from '@reflex/shared';
import { AppConfigService } from '../../config/app-config.service';
import { PrismaService } from '../../database/prisma.service';
import { EventsArchiveState } from '../events/events-archive-state';
import { STORAGE_CLOCK, type StorageClock } from './storage-clock';
import { SYSTEM_METRICS_SOURCE, type SystemMetricsSource } from '../system/metrics/system-metrics.source';
import type { DayFoldersMeasure } from './day-folders';
import { StorageFilesRegistry } from './storage-files.registry';
import { storageGrowth } from './storage-growth';
import { StorageUsageRepository, type EventsPartitionUsage } from './storage-usage.repository';

/** Замер хранилища живёт столько; уборка хранилища сбрасывает его раньше (ADR-0047, п. 20). */
export const STORAGE_USAGE_CACHE_MS = 10 * 60_000;

type CachedMeasure = { at: number; result: Promise<DayFoldersMeasure> };

type JournalCatalog = { databaseBytes: bigint; partitions: EventsPartitionUsage[]; archived: EventsPartitionUsage[] };

/**
 * Сколько места занимает каждая часть данных и что удалит новый срок (шаг 233,
 * ADR-0047, п. 4, 20). Только чтение: каталог Postgres, `statfs` и обход папок
 * дней. Обход дорог на SD (кадры — сотни тысяч файлов), поэтому он кэшируется
 * на 10 минут по хранилищу, сбрасывается после каждой его уборки, а
 * одновременные запросы ждут один обход.
 */
@Injectable()
export class StorageUsageService {
  private readonly cache = new Map<StorageFileStore, CachedMeasure>();
  private readonly subscribed = new Set<StorageFileStore>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: StorageUsageRepository,
    private readonly files: StorageFilesRegistry,
    private readonly config: AppConfigService,
    @Inject(SYSTEM_METRICS_SOURCE) private readonly system: SystemMetricsSource,
    private readonly archive: EventsArchiveState,
    @Inject(STORAGE_CLOCK) private readonly clock: StorageClock,
  ) {}

  /**
   * `GET /storage` — только быстрое (шаг 244): каталог Postgres и `statfs`, без
   * обхода папок. Сроки и последняя задача переноса — от вызывающего
   * (`StorageSettingsService.view()`, `EventsArchiveJobs.job()`), без цикла сервисов.
   */
  async overview(settings: StorageSettings, job: ArchiveJob | null, now: Date = new Date()): Promise<StorageOverview> {
    const [disk, journal] = await Promise.all([
      // Тот же statfs, что у мониторинга сервера и health: диск каталога данных.
      this.system.disk(this.config.photoStorageDir),
      this.journal(),
    ]);
    return {
      settings,
      disk: disk === null ? null : { totalBytes: disk.totalBytes, freeBytes: disk.availableBytes },
      database: this.databaseUsage(journal, now),
      job,
    };
  }

  /**
   * `GET /storage/files` — медленное (шаг 244): обход папок дней трёх хранилищ
   * (из кэша) и скорость роста (шаг 241). Экран показывает быстрое, не дожидаясь его.
   */
  async filesOverview(settings: StorageSettingsValues, now: Date = new Date()): Promise<StorageFilesOverview> {
    const [journal, firstEventAt, ...measured] = await Promise.all([
      this.journal(),
      this.repository.firstEventAt(this.prisma),
      ...STORAGE_FILE_STORES.map((store) => this.measure(store, now.getTime())),
    ]);
    const measures = Object.fromEntries(STORAGE_FILE_STORES.map((store, i) => [store, measured[i]!])) as Record<
      StorageFileStore,
      DayFoldersMeasure
    >;
    // В ответе — только итог хранилища: размеры по дням нужны лишь скорости роста.
    const files = Object.fromEntries(
      STORAGE_FILE_STORES.map((store) => {
        const { files: count, bytes, oldestDay } = measures[store];
        return [store, { files: count, bytes, oldestDay }];
      }),
    ) as Record<StorageFileStore, StorageFilesUsage>;
    const growth = storageGrowth({
      now,
      files: measures,
      retention: Object.fromEntries(
        STORAGE_FILE_STORES.map((store) => [store, settings[STORAGE_FILE_STORE_FIELDS[store]] ?? 0]),
      ) as Record<StorageFileStore, number>,
      events: journal.partitions,
      archived: journal.archived.length > 0,
      firstEventAt,
    });
    return { files, growth };
  }

  /** База и партиции журнала и архива — из каталога Postgres. */
  private async journal(): Promise<JournalCatalog> {
    const [databaseBytes, partitions, archived] = await Promise.all([
      this.repository.databaseBytes(this.prisma),
      this.repository.partitions(this.prisma, 'events'),
      this.repository.partitions(this.prisma, 'events_archive'),
    ]);
    return { databaseBytes, partitions, archived };
  }

  /** База, оперативный журнал и архив по партициям; граница архива — из памяти (шаг 235). */
  private databaseUsage({ databaseBytes, partitions, archived }: JournalCatalog, now: Date): StorageDatabaseUsage {
    const boundary = this.archive.boundary();
    return {
      databaseBytes: Number(databaseBytes),
      events: eventsUsage(partitions, now),
      archive: archived.length === 0 ? null : eventsUsage(archived, now),
      boundary: boundary === null ? null : boundary.toISOString().slice(0, 10),
    };
  }

  /**
   * Замер хранилища из кэша: в течение `STORAGE_USAGE_CACHE_MS` и до его уборки
   * повторный запрос каталог не обходит. Обход идёт — следующий запрос ждёт его.
   */
  measure(store: StorageFileStore, now: number = Date.now()): Promise<DayFoldersMeasure> {
    this.subscribe(store);
    const cached = this.cache.get(store);
    if (cached !== undefined && now - cached.at < STORAGE_USAGE_CACHE_MS) return cached.result;

    const entry: CachedMeasure = { at: now, result: this.files.get(store).measure() };
    this.cache.set(store, entry);
    // Сбой обхода не кэшируется: следующий запрос попробует снова.
    entry.result.catch(() => {
      if (this.cache.get(store) === entry) this.cache.delete(store);
    });
    return entry.result;
  }

  /**
   * Что удалят новые сроки (ADR-0047, п. 4): по хранилищу, у которого срок
   * **уменьшается**, — предпросмотр уборки с новым сроком; у остальных — `null`.
   * Срок 0 у оригиналов меньше любого — «удалится всё».
   */
  async preview(prev: StorageSettingsValues, next: StorageSettingsValues, now: number = this.clock.now().getTime()): Promise<StoragePreview> {
    const previews = await Promise.all(
      STORAGE_FILE_STORES.map((store): Promise<StorageSweepPreview | null> => {
        const field = STORAGE_FILE_STORE_FIELDS[store];
        const from = prev[field];
        const to = next[field];
        if (from === null || to === null || to >= from) return Promise.resolve(null);
        return this.files.get(store).previewSweep(to, now);
      }),
    );
    const files = Object.fromEntries(STORAGE_FILE_STORES.map((store, i) => [store, previews[i]!])) as Record<
      StorageFileStore,
      StorageSweepPreview | null
    >;
    return { files, archive: await this.archivePreview(prev.eventsArchiveAfterMonths, next.eventsArchiveAfterMonths, now) };
  }

  /**
   * Что унёс бы автоархив с новым сроком (шаг 235, ADR-0047, п. 4, 15): месяцы
   * оперативного журнала, целиком старше «начало текущего месяца − N». Срок не
   * меняется или автоархив выключается — `null`, как у хранилища без уменьшения срока.
   */
  private async archivePreview(prev: number | null, next: number | null, now: number): Promise<StorageArchivePreview | null> {
    if (next === null || next === prev) return null;
    const before = addArchiveMonths(archiveMonthOf(new Date(now)), -next);
    const moved = (await this.repository.partitions(this.prisma, 'events'))
      .map((partition) => ({ month: partition.lowerBound.slice(0, 7), rows: Math.max(0, Math.round(partition.reltuples)) }))
      .filter((partition) => partition.month < before)
      .sort((a, b) => a.month.localeCompare(b.month));
    if (moved.length === 0) return null;
    return {
      months: moved.map((partition) => partition.month),
      estimatedRows: moved.reduce((sum, partition) => sum + partition.rows, 0),
    };
  }

  /** Итог предпросмотра для аудита: только хранилища, где есть что удалять. */
  static removed(preview: StoragePreview): StorageRemoved[] {
    return STORAGE_FILE_STORES.flatMap((store) => {
      const item = preview.files[store];
      return item === null ? [] : [{ store, files: item.files, bytes: item.bytes }];
    });
  }

  /** Уборка хранилища сбрасывает его замер: занятое место изменилось. */
  private subscribe(store: StorageFileStore): void {
    if (this.subscribed.has(store)) return;
    this.subscribed.add(store);
    this.files.get(store).onSwept(() => this.cache.delete(store));
  }
}

/**
 * Журнал по партициям: байты и оценка строк — суммой, месяцы — по нижним
 * границам, `months` — по месяцам с оценкой строк каждого (шаг 238). У ни разу
 * не анализированной партиции `reltuples = -1` — это 0.
 * Партиции, созданные наперёд (будущие месяцы), в «самый новый месяц» не идут.
 */
export function eventsUsage(partitions: readonly EventsPartitionUsage[], now: Date): StorageEventsUsage {
  const currentMonth = now.toISOString().slice(0, 7);
  let bytes = 0;
  let estimatedRows = 0;
  let oldestMonth: string | null = null;
  let newestMonth: string | null = null;
  const months: StorageEventsMonth[] = [];
  for (const partition of partitions) {
    bytes += Number(partition.bytes);
    const rows = Math.max(0, Math.round(partition.reltuples));
    estimatedRows += rows;
    const month = partition.lowerBound.slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month)) continue;
    if (oldestMonth === null || month < oldestMonth) oldestMonth = month;
    if (month > currentMonth) continue;
    if (newestMonth === null || month > newestMonth) newestMonth = month;
    months.push({ month, estimatedRows: rows });
  }
  months.sort((a, b) => a.month.localeCompare(b.month));
  return { bytes, estimatedRows, oldestMonth, newestMonth, months };
}
