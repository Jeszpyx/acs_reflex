/**
 * Профиль памяти устройства (ADR-0039): одни и те же пакет и образ ставятся на
 * платы с 1, 2 и 4 ГБ, а настройки базы, предел памяти сервера и параллельность
 * выбираются по объёму памяти при каждом запуске (`cli/apply-memory-profile.ts`
 * из `deploy/systemd/reflex-prestart.sh`). Карту переставили в другую плату —
 * при следующем запуске профиль сменится сам.
 *
 * Здесь — единственное место, где записаны пороги и числа профилей: база, systemd
 * и сервер получают их отсюда и не могут разойтись.
 */

export const MEMORY_PROFILE_NAMES = ['small', 'medium', 'large'] as const;
export type MemoryProfileName = (typeof MEMORY_PROFILE_NAMES)[number];

const MIB = 1024 * 1024;

/**
 * Пороги — по `MemTotal`, а он меньше номинала: ядро и видеопамять забирают своё.
 * Плата «1 ГБ» показывает ~0,9–1 ГиБ, «2 ГБ» — ~1,9, «4 ГБ» — ~3,7–3,8.
 */
export const SMALL_BELOW_BYTES = 1536 * MIB;
export const MEDIUM_BELOW_BYTES = 3072 * MIB;

export type MemoryProfile = {
  readonly name: MemoryProfileName;
  /** Настройки Postgres: дописываются после postgresql.pi.conf и перекрывают его. */
  readonly postgres: {
    readonly sharedBuffers: string;
    readonly effectiveCacheSize: string;
    readonly workMem: string;
    readonly maintenanceWorkMem: string;
    readonly maxConnections: number;
  };
  /** Пределы юнита reflex-server: выше `memoryHigh` ядро отбирает кэш, выше `memoryMax` — перезапуск сервера. */
  readonly systemd: { readonly memoryHigh: string; readonly memoryMax: string };
  /** `--smol`: сборка мусора чаще — меньше пик памяти ценой процессора. */
  readonly bunFlags: readonly string[];
  /** Соединений в пуле сервера: каждое — процесс Postgres со своей памятью. */
  readonly databasePoolSize: number;
  /** Per-report sort/hash budget; ReportLimiter permits one heavy report at a time. */
  readonly reportWorkMem: string;
  /** Одновременных вызовов домофона (шаг 215): набор, звонок, ответ и разговор. */
  readonly intercomCalls: number;
  /**
   * Фоновых потоков (ADR-0050): PDF, с шага 254 — табель и фото. Не больше «ядер − 1»
   * (`worker-pool.settings.ts`): одно ядро — основному потоку.
   */
  readonly workerThreads: number;
  /**
   * Потолок RSS сервера, выше которого пул останавливает фоновую задачу. Ниже
   * `systemd.memoryHigh`: сервер не доходит до отбора памяти ядром и перезапуска юнита.
   */
  readonly workerMemoryCeilingMb: number;
};

export const MEMORY_PROFILES: Readonly<Record<MemoryProfileName, MemoryProfile>> = {
  // ~1 ГБ: ОС ~150 МБ, Docker ~80, Postgres ~200, nginx ~10 — серверу остаётся
  // ~500 МБ. Небольшой объект: единицы терминалов, а не 40.
  small: {
    name: 'small',
    postgres: {
      sharedBuffers: '64MB',
      effectiveCacheSize: '256MB',
      workMem: '2MB',
      maintenanceWorkMem: '32MB',
      maxConnections: 20,
    },
    systemd: { memoryHigh: '448M', memoryMax: '576M' },
    bunFlags: ['--smol'],
    databasePoolSize: 5,
    reportWorkMem: '8MB',
    intercomCalls: 2,
    // Одна PDF за раз: 5000 строк — ~150 МБ сверх сервера (шаг 142).
    workerThreads: 1,
    workerMemoryCeilingMb: 400,
  },
  // ~2 ГБ: прежние значения postgresql.pi.conf («рассчитано на 2 ГБ»).
  medium: {
    name: 'medium',
    postgres: {
      sharedBuffers: '128MB',
      effectiveCacheSize: '768MB',
      workMem: '4MB',
      maintenanceWorkMem: '64MB',
      maxConnections: 30,
    },
    systemd: { memoryHigh: '768M', memoryMax: '1G' },
    bunFlags: [],
    databasePoolSize: 10,
    reportWorkMem: '16MB',
    intercomCalls: 4,
    workerThreads: 2,
    workerMemoryCeilingMb: 704,
  },
  // 4 ГБ и больше: целевое железо плана; сервер ~300 МБ на 40 терминалов (шаг 119).
  large: {
    name: 'large',
    postgres: {
      sharedBuffers: '256MB',
      effectiveCacheSize: '1536MB',
      workMem: '8MB',
      maintenanceWorkMem: '128MB',
      maxConnections: 30,
    },
    systemd: { memoryHigh: '1G', memoryMax: '1536M' },
    bunFlags: [],
    databasePoolSize: 10,
    reportWorkMem: '16MB',
    intercomCalls: 8,
    workerThreads: 2,
    workerMemoryCeilingMb: 960,
  },
};

/**
 * Профиль, когда переменная `MEMORY_PROFILE` не задана (разработка, тесты, сервер,
 * запущенный не юнитом): пул 10 — как у `pg` по умолчанию, лимиты устройств прежние.
 */
export const DEFAULT_MEMORY_PROFILE: MemoryProfileName = 'large';

export function pickMemoryProfile(totalBytes: number): MemoryProfileName {
  if (totalBytes < SMALL_BELOW_BYTES) return 'small';
  if (totalBytes < MEDIUM_BELOW_BYTES) return 'medium';
  return 'large';
}

/** Файл, который Postgres подключает `include_if_exists` в конце postgresql.pi.conf. */
export function renderPostgresConf(profile: MemoryProfile): string {
  const pg = profile.postgres;
  return [
    `# Профиль памяти «${profile.name}» (ADR-0039). Создан apply-memory-profile.ts`,
    '# при запуске сервера — правки вручную будут перезаписаны.',
    `shared_buffers = ${pg.sharedBuffers}`,
    `effective_cache_size = ${pg.effectiveCacheSize}`,
    `work_mem = ${pg.workMem}`,
    `maintenance_work_mem = ${pg.maintenanceWorkMem}`,
    `max_connections = ${pg.maxConnections}`,
    '',
  ].join('\n');
}

/** Переменные для `EnvironmentFile` юнита сервера. */
export function renderServerEnv(profile: MemoryProfile): string {
  return [`MEMORY_PROFILE=${profile.name}`, `REFLEX_BUN_FLAGS=${profile.bunFlags.join(' ')}`, ''].join('\n');
}
