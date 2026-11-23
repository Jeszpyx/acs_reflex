import { z } from 'zod';
import { DEFAULT_MEMORY_PROFILE, MEMORY_PROFILE_NAMES } from '../common/memory-profile/memory-profile';
import { parseCidr } from '../common/net/cidr';

/**
 * Схема переменных окружения.
 *
 * Приложение падает при старте, если конфигурация некорректна.
 * Это намеренно: лучше не подняться сразу, чем через час работы
 * упереться в отсутствующий секрет посреди рабочего дня на проходной.
 */
export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),

  PORT: z.coerce.number().int().min(1).max(65535).default(3000),

  /**
   * Адрес, на котором слушает сервер. По умолчанию только loopback: снаружи
   * к серверу ходят через nginx (единственный открытый порт), а прямой доступ
   * мимо него обошёл бы и TLS, и ограничения прокси. `ufw` порт 3000 тоже
   * закрывает, но это вторая линия, а не первая.
   */
  HOST: z.string().trim().min(1).default('127.0.0.1'),

  DATABASE_URL: z
    .string()
    .min(1, 'DATABASE_URL обязателен')
    .refine((url) => url.startsWith('postgresql://') || url.startsWith('postgres://'), {
      message: 'DATABASE_URL должен начинаться с postgresql://',
    }),

  /**
   * Публичный ключ Ed25519 для проверки лицензий (base64).
   * На шаге 11+ станет обязательным; сейчас допускается пустым,
   * чтобы сервер поднимался до реализации лицензирования.
   */
  LICENSE_PUBLIC_KEY: z.string().default(''),

  /**
   * Путь к файлу с подменой HWID для разработки.
   * В production игнорируется: отпечаток всегда читается с железа.
   */
  DEV_HWID_FILE: z.string().optional(),

  /**
   * Список разрешённых Origin через запятую — CsrfGuard сверяет с ним
   * заголовок Origin изменяющих запросов.
   */
  ALLOWED_ORIGINS: z
    .string()
    .default('http://localhost:5173,http://localhost:3000')
    .transform((value) =>
      value
        .split(',')
        .map((origin) => origin.trim())
        .filter((origin) => origin.length > 0),
    ),

  /**
   * Адрес системы для ссылок в документах (шаг 143, ADR-0030, п. 6): QR-код
   * PDF ведёт на `<адрес>/verify/<номер>`. Только схема, хост и порт — без пути.
   * Пусто — адрес берётся из Origin запроса выгрузки, а рассылка по расписанию
   * кладёт в QR `reflex:doc:<номер>`.
   */
  PUBLIC_BASE_URL: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value ? value : undefined))
    .refine((value) => value === undefined || publicOrigin(value) !== null, {
      message: 'PUBLIC_BASE_URL: адрес вида https://skud.example.ru без пути',
    })
    .transform((value) => (value === undefined ? undefined : publicOrigin(value)!)),

  /**
   * Мастер-ключ пин-кодов: base64 от 32 случайных байт. Из него выводятся ключ
   * шифрования, ключ HMAC и отпечаток (ADR-0009). Свой на каждом устройстве и
   * входит в бэкап: без него сохранённые пин-коды не расшифровать.
   */
  PIN_MASTER_KEY: z
    .string({ error: 'PIN_MASTER_KEY обязателен: base64 от 32 случайных байт (openssl rand -base64 32)' })
    .refine(isBase64Of32Bytes, {
      message: 'PIN_MASTER_KEY: base64 от 32 случайных байт (openssl rand -base64 32)',
    }),

  /**
   * Каталог фото сотрудников (ADR-0010). Относительный путь считается от
   * текущего каталога процесса и приводится к абсолютному в AppConfigService.
   */
  PHOTO_STORAGE_DIR: z.string().trim().min(1).default('data/photos'),

  /**
   * Префикс внутреннего location nginx, например `/_photos/`. Задан — сервер
   * отвечает `X-Accel-Redirect`, и файл отдаёт nginx. Пуст — сервер отдаёт
   * файл сам (режим разработки).
   */
  PHOTO_X_ACCEL_PREFIX: z.string().trim().default(''),

  // --- Устройства (этап 2, stage2-devices.md, «Эксплуатация») ---

  /**
   * Фоновая работа с устройствами: связь, приём событий, синхронизация.
   * В тестах выключена — они зовут `runOnce()` сами (AGENTS.md, «Устройства», п. 9).
   */
  DEVICE_WORKERS_ENABLED: z.stringbool().default(true),

  /**
   * Строка на каждый запрос к устройству: метод, путь без query, статус, время.
   * Тела, заголовок Authorization и пароль не пишутся и с этим флагом (ADR-0012).
   */
  DEVICE_DEBUG: z.stringbool().default(false),

  /**
   * Доверять ли часам сервера при установке времени устройствам: `auto` —
   * по признаку синхронизации systemd или подтверждению оператора; `trusted` /
   * `never` — принудительно (stage2-devices.md, «Время»).
   */
  DEVICE_CLOCK_TRUST: z.enum(['auto', 'trusted', 'never']).default('auto'),

  /**
   * Сети, в которых может стоять устройство, — CIDR через запятую. По умолчанию
   * частные диапазоны: сервер сам подключается к адресу, который ввёл оператор,
   * и без списка им можно было бы достучаться куда угодно. Loopback разрешён
   * только вне production — для фейкового устройства в тестах и разработке.
   */
  DEVICE_ALLOWED_NETWORKS: z
    .string()
    .default('10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7')
    .transform((value) =>
      value
        .split(',')
        .map((network) => network.trim())
        .filter((network) => network.length > 0),
    )
    .refine((networks) => networks.length > 0, { message: 'DEVICE_ALLOWED_NETWORKS: нужна хотя бы одна сеть' })
    .refine((networks) => networks.every((network) => parseCidr(network) !== null), {
      message: 'DEVICE_ALLOWED_NETWORKS: сети в виде CIDR через запятую, например 192.168.10.0/24',
    }),

  /**
   * Профиль памяти устройства (ADR-0039): пул соединений с базой и параллельность
   * работы с устройствами. На устройстве его выбирает по объёму памяти
   * `reflex-prestart.sh` (EnvironmentFile юнита); без переменной — `large`,
   * прежние значения.
   */
  MEMORY_PROFILE: z.enum(MEMORY_PROFILE_NAMES).default(DEFAULT_MEMORY_PROFILE),

  // Срока хранения журнала нет: он бессрочный (ADR-0023, п. 7). Прежние
  // EVENTS_RETENTION_DAYS и ACCESS_EVENTS_RETENTION_DAYS в старом .env схема
  // просто отбрасывает, как любую неизвестную переменную.

  /**
   * Каталог кадров проходов. Относительный путь считается от текущего каталога
   * процесса и приводится к абсолютному в AppConfigService.
   */
  PASSAGE_PHOTOS_DIR: z.string().trim().min(1).default('data/passage-photos'),

  // Три срока хранения ниже — только первый запуск (ADR-0047, п. 2): сервер переносит их в
  // строку storage_settings, дальше срок меняется на экране «Система → Хранение», а переменная
  // не действует. Без default: «не задана» и «задана 90» — разные случаи. Значение вне
  // диапазона STORAGE_LIMITS запуск не роняет — берётся срок по умолчанию.

  /** Устарело (ADR-0047, п. 2): срок кадров проходов в днях, только первый запуск. */
  PASSAGE_PHOTOS_RETENTION_DAYS: z.coerce.number().int().min(0).optional(),

  /** Каталог зашифрованных оригиналов документов отчётов (ADR-0041); путь — как у PASSAGE_PHOTOS_DIR. */
  REPORT_ORIGINALS_DIR: z.string().trim().min(1).default('data/report-originals'),

  /** Устарело (ADR-0047, п. 2): срок оригиналов в днях, `0` — не хранить; только первый запуск. */
  REPORT_ORIGINALS_RETENTION_DAYS: z.coerce.number().int().min(0).optional(),

  /** Снимки звонящего у пропущенных вызовов домофона (шаг 217); путь — как у PASSAGE_PHOTOS_DIR. */
  INTERCOM_SNAPSHOTS_DIR: z.string().trim().min(1).default('data/intercom-snapshots'),

  /** Устарело (ADR-0047, п. 2): срок снимков пропущенных вызовов в днях, только первый запуск. */
  INTERCOM_SNAPSHOT_RETENTION_DAYS: z.coerce.number().int().min(0).optional(),

  /**
   * Файл состояния резервного копирования (шаг 83): его пишет
   * deploy/backup/reflex-backup.sh, читают health и раздел «Система». Пусто —
   * бэкап на этой машине не ведётся (разработка): health о нём молчит.
   */
  BACKUP_STATUS_FILE: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value ? value : undefined)),

  // --- Домофония, SIP-станция (шаг 213, ADR-0042) ---

  /**
   * UDP-порт SIP-станции. `0` — свободный порт (тесты). Терминал шлёт сюда
   * REGISTER и INVITE; снаружи порт открыт только для сетей устройств.
   */
  INTERCOM_SIP_PORT: z.coerce.number().int().min(0).max(65535).default(5060),

  /** Адрес, на котором станция слушает UDP. По умолчанию все интерфейсы: терминалы не на loopback. */
  INTERCOM_SIP_BIND: z.string().trim().min(1).default('0.0.0.0'),

  /**
   * Адрес станции, который пишем терминалу (шаг 214). Пусто — интерфейс, с
   * которого сервер видит терминал (UDP connect без отправки). Нужен за NAT
   * и когда интерфейсов несколько, а выбранный ядром терминалу не виден.
   */
  INTERCOM_SIP_ADVERTISED_HOST: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value ? value : undefined)),

  /**
   * UDP-порты RTP вызова: `40000-40099` или `0` (порт назначает ОС, так в тестах).
   * Диапазон — не меньше двух портов. На плате его пускает файрвол только из сетей устройств.
   */
  INTERCOM_RTP_PORTS: z
    .string()
    .trim()
    .default('40000-40099')
    .transform((value, ctx) => {
      const parsed = parseRtpPorts(value);
      if (!parsed) {
        ctx.addIssue({ code: 'custom', message: 'ожидается 0 или диапазон вроде 40000-40099, не меньше двух портов' });
        return z.NEVER;
      }
      return parsed;
    }),
});

/** `0` — эфемерные порты. Иначе включительный диапазон минимум из двух портов. */
function parseRtpPorts(
  value: string,
): { ephemeral: true } | { ephemeral: false; first: number; last: number } | null {
  if (value === '0') return { ephemeral: true };
  const match = /^(\d{1,5})-(\d{1,5})$/.exec(value);
  if (!match) return null;
  const first = Number(match[1]);
  const last = Number(match[2]);
  if (first < 1 || last > 65535 || last < first + 1) return null;
  return { ephemeral: false, first, last };
}

/**
 * Строка — каноничный base64 ровно 32 байт. Обратное кодирование обязательно:
 * `Buffer.from(value, 'base64')` молча выбрасывает посторонние символы, и
 * «ключ» с опечаткой дал бы 32 байта, но другие.
 */
function isBase64Of32Bytes(value: string): boolean {
  const bytes = Buffer.from(value, 'base64');
  return bytes.length === 32 && bytes.toString('base64') === value;
}

/**
 * `http(s)://хост[:порт]` без пути, запроса и логина → origin без
 * завершающего `/`; иначе `null`. Одиночный `/` в конце допускается.
 */
function publicOrigin(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') {
    return null;
  }
  return url.origin;
}

export type Env = z.infer<typeof envSchema>;

/**
 * Разбирает и проверяет переменные окружения.
 *
 * Сообщение об ошибке перечисляет все проблемы сразу — чинить
 * конфигурацию по одной переменной за запуск неудобно.
 */
export function parseEnv(source: Record<string, unknown> = process.env): Env {
  const result = envSchema.safeParse(source);

  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `  ${issue.path.join('.') || '(корень)'}: ${issue.message}`)
      .join('\n');

    throw new Error(`Некорректная конфигурация окружения:\n${problems}\n\nПроверьте файл .env (образец — .env.example)`);
  }

  return result.data;
}
