/**
 * Health и диагностика устройств (шаг 125, stage2-devices.md, «Права, аудит,
 * SSE, health»). Всё — из памяти сервера: ни запроса к терминалу, ни записи
 * в БД ради них.
 */
import type { DeviceConnectionState } from './device';

/** Сколько последних ошибок обмена с терминалом хранится на устройство (кольцо в памяти). */
export const DEVICE_EXCHANGE_ERRORS_KEPT = 20;

/** По скольким последним ответам терминала считается время ответа. */
export const DEVICE_EXCHANGE_TIMINGS_KEPT = 50;

/**
 * Обмен с терминалом, закончившийся ошибкой, — только то, что знает транспорт:
 * метод, путь без запроса, вид и класс ошибки, коды терминала. Тел запросов и
 * ответов здесь не бывает (AGENTS.md, «Устройства», п. 1).
 */
export interface DeviceExchangeError {
  at: string;
  method: string;
  path: string;
  /** Вид ошибки транспорта: `timeout`, `network`, `status`, `authFailed`… */
  kind: string;
  /** Класс a–e: `data`, `conflict`, `device`, `transient`, `unknownOutcome`. */
  errorClass: string;
  httpStatus: number | null;
  /** Код терминала (`badJsonContent`, `deviceBusy`…), если он его дал. */
  subStatusCode: string | null;
  /** Сколько длился обмен, мс. */
  ms: number;
}

/** Время ответа терминала с запуска сервера. */
export interface DeviceExchangeStats {
  /** Обменов, на которые терминал ответил (отказы терминала — тоже ответ). */
  answered: number;
  /** Обменов, закончившихся ошибкой, — всех видов. */
  failed: number;
  /** Последний ответ терминала; `null` — не было с запуска. */
  lastAt: string | null;
  lastMs: number | null;
  /** Среднее и наибольшее по последним `DEVICE_EXCHANGE_TIMINGS_KEPT` ответам. */
  avgMs: number | null;
  maxMs: number | null;
}

/**
 * Поток событий (шаг 101):
 * - `off`        — не нужен: устройство не принято, не на связи, выключено;
 * - `connecting` — открывается или ждёт переоткрытия после обрыва;
 * - `live`       — открыт;
 * - `pollOnly`   — терминал отказал в подписке, события забираются только опросом.
 */
export const DEVICE_EVENT_STREAM_STATES = ['off', 'connecting', 'live', 'pollOnly'] as const;
export type DeviceEventStreamState = (typeof DEVICE_EVENT_STREAM_STATES)[number];

/** Ошибка в том же виде, что ошибка API: код и готовый текст с сервера. */
export interface DeviceDiagnosticsError {
  code: string;
  message: string;
}

/** `GET /devices/:id/diagnostics` (`devices.view`). */
export interface DeviceDiagnostics {
  deviceId: string;
  exchanges: DeviceExchangeStats;
  /** Последние ошибки обмена, новые сверху; не больше `DEVICE_EXCHANGE_ERRORS_KEPT`. */
  recentErrors: DeviceExchangeError[];
  /** Задач в очереди устройства, ждущих своей очереди. */
  queued: number;
  stream: {
    state: DeviceEventStreamState;
    since: string | null;
    /** Последние данные потока (событие или heartbeat). */
    lastDataAt: string | null;
    error: DeviceDiagnosticsError | null;
    /** Слотов подписки у терминала (`DeployInfo/capabilities`); `null` — не сообщил. Один занимает сервер, пока поток открыт. */
    subscribeSlots: number | null;
  };
  /** Приём событий; `null` — устройство не читалось с запуска сервера. */
  events: {
    /** Последнее успешное чтение журнала терминала. */
    lastFetchAt: string | null;
    error: DeviceDiagnosticsError | null;
    /** Время последней тревоги терминала «нет памяти для офлайн-событий». */
    storageAlarmAt: string | null;
  } | null;
  /** Кадры проходов (шаг 102); `null` — с запуска сервера не приводились. */
  passagePhotos: {
    enabled: boolean | null;
    error: DeviceDiagnosticsError | null;
  } | null;
  /**
   * SIP-станция (шаг 213). `line` — готовая строка: «SIP: зарегистрирован до ЧЧ:ММ»
   * или «нет регистрации». `dropped` — датаграммы, отброшенные станцией с запуска
   * (чужой адрес, лимит, размер, неразобранное); одно число на всю станцию.
   */
  sip: {
    registeredUntil: string | null;
    line: string;
    dropped: number;
  };
  /**
   * Справочник номеров (шаг 214). Считается из хеша в базе и желаемого списка,
   * терминал ради строки не спрашивается. `line` — готовый текст.
   */
  phonebook: {
    matches: boolean;
    line: string;
  };
}

/**
 * Устройства в `/api/health` — без сессии, поэтому только числа и признаки:
 * ни имён, ни адресов, ни идентификаторов.
 */
export interface DevicesHealth {
  total: number;
  /** Устройств в каждом состоянии связи; нули включены. */
  byState: Record<DeviceConnectionState, number>;
  events: {
    /**
     * Наибольшее время с последнего успешного чтения журнала среди принятых
     * устройств на связи, с; `null` — таких нет. При живом потоке журнал
     * читается по сигналам и страховочным опросом раз в 5 мин — до 300 с
     * в тишине нормально.
     */
    maxLagSeconds: number | null;
    /** Устройств, у которых приём событий сейчас с ошибкой. */
    failing: number;
    /** Устройств без потока: терминал отказал в подписке. */
    pollOnly: number;
    /** Устройств, сообщивших «нет памяти для офлайн-событий» с запуска сервера. */
    storageAlarms: number;
  };
  sync: {
    /** Устройств, у которых идёт раунд синхронизации. */
    running: number;
    /**
     * Операций, оставшихся в идущих раундах, плюс людей, не сошедшихся после
     * последних раундов, — в том числе ждущих после отказа терминала (их
     * данные надо исправить, так что ноль бывает не всегда).
     */
    pending: number;
    /** Устройств с ошибкой уровня устройства (кончились номера, переполнен, нет лимитов). */
    failing: number;
  };
  /** Полных месяцев после текущего, на которые созданы партиции журнала `events`; `null` — обслуживание ещё не прошло. */
  eventsPartitionsAhead: number | null;
  /** Кадры проходов не сохраняются: мало свободного места. */
  passagePhotosLowSpace: boolean;
  /** Пароли части устройств зашифрованы другим ключом (ADR-0009): они не подключатся. */
  credentialsKeyMismatch: boolean;
  /**
   * Принятый терминал домофона на связи без SIP-регистрации дольше 2×expires
   * (шаг 214). Без имён и адресов.
   */
  sipNotRegistered: boolean;
}
