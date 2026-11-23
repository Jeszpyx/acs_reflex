import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import {
  AppException,
  visibleEventTypes,
  type ArchiveProgress,
  type EventType,
  type Permission,
  type SseFrameData,
  type SseFrameIds,
  type TransientEventType,
} from '@reflex/shared';
import type { Response } from 'express';
import { SSE_MAX_BUFFERED_BYTES } from './sse.constants';

/** Heartbeat (ADR-0007) — один буфер на весь процесс: кадр не меняется никогда. */
const HEARTBEAT_CHUNK = Buffer.from('event: sse.heartbeat\ndata: {}\n\n');

/** Одно активное подключение к общему потоку. */
export interface SseConnection {
  readonly id: string;
  readonly userId: string;
  /** Эффективные права на момент подключения; сменились — фильтр потока меняет хаб (`applyPermissions`). */
  readonly permissions: ReadonlySet<Permission>;
  readonly response: Response;
  readonly connectedAt: Date;
  /**
   * Сессия, которой открыт поток (шаг 192): отзыв сессии или истечение её
   * срока закрывают поток сразу — иначе вкладка после выхода получала бы
   * события до переподключения (OWASP A01/A07, ADR-0036).
   */
  readonly sessionTokenHash: string;
  readonly sessionExpiresAt: Date;
  /**
   * Порог дедупликации на стыке догона и потока (шаг 40): broadcast()
   * не отправляет этому соединению сообщения с id ≤ этого значения — они
   * уже либо попали в ответ replay(), либо покрыты им по построению.
   * Без порога событие, записанное ровно во время выполнения replay(),
   * могло бы прийти клиенту дважды: один раз из replay(), второй раз
   * из broadcast() диспетчера, который не знает, что догон уже идёт.
   * `0n` для соединений без Last-Event-ID — ничего не отсекает.
   */
  readonly minBroadcastId: bigint;
}

/**
 * Сообщение для рассылки клиентам.
 *
 * Тип события, идентификаторы затронутых сущностей и — для уведомления на
 * вкладке — оператор и строка журнала (`SseFrameData`, шаг 194). Клиент в
 * ответ вызывает invalidateQueries (запрет на setQueryData в AGENTS.md), сами
 * данные он перечитывает. `id` — идентификатор записи `event_outbox`: на нём
 * строится Last-Event-ID (шаг 40).
 */
export interface OutboxMessage {
  readonly id: string;
  readonly type: EventType;
  readonly data: SseFrameData;
}

/** Соединение в реестре с типами событий, которые ему видны. */
interface Entry {
  readonly connection: SseConnection;
  /** Меняется на месте при смене прав оператора — соединение при этом не рвётся. */
  visibleTypes: ReadonlySet<EventType>;
}

const NOTHING_VISIBLE: ReadonlySet<EventType> = new Set();
const PERMISSIONS_CHANGED_CHUNK = Buffer.from('event: sse.permissionsChanged\ndata: {}\n\n');

/** Соединений с одного пользователя — несколько вкладок нормальны, сотня нет. */
const MAX_CONNECTIONS_PER_USER = 10;

/** Соединений всего — Pi обслуживает 1–7 одновременных пользователей, запас на порядок. */
const MAX_TOTAL_CONNECTIONS = 100;

/**
 * Реестр активных SSE-подключений.
 *
 * Общий поток на всё приложение (см. `docs/modules/journal-sse.md`): браузер
 * держит не более 6 HTTP/1.1-соединений на домен, поток на каждый ресурс
 * исчерпал бы лимит и заблокировал обычные запросы.
 *
 * Главное требование — не течь: процесс на Pi с 4 ГБ памяти работает
 * неделями, и любое соединение, не удалённое из реестра при закрытии,
 * — это утечка, которая проявится у заказчика, а не в тестах.
 */
@Injectable()
export class SseHub implements OnModuleDestroy {
  private readonly connections = new Map<string, Entry>();
  private revocations = 0;

  register(connection: SseConnection): void {
    if (this.connections.size >= MAX_TOTAL_CONNECTIONS) {
      throw new AppException('sse.tooManyConnections');
    }

    const perUser = this.countByUser(connection.userId);
    if (perUser >= MAX_CONNECTIONS_PER_USER) {
      throw new AppException('sse.tooManyConnections');
    }

    // Права раз и навсегда для соединения (они и так закэшированы до
    // переподключения): на каждый кадр — `Set.has`, а не построение списка
    // из сотни типов на каждое соединение (шаг 193).
    this.connections.set(connection.id, { connection, visibleTypes: new Set(visibleEventTypes(connection.permissions)) });
  }

  unregister(id: string): void {
    this.connections.delete(id);
  }

  count(): number {
    return this.connections.size;
  }

  /**
   * Рассылка сообщения всем подключениям, которым позволено видеть его тип
   * (`visibleEventTypes` — тот же каталог прав, что и у журнала событий,
   * шаг 34). Сбой записи в одно соединение не должен прерывать рассылку
   * остальным: сеть у одного клиента не связана с остальными.
   *
   * Кадр собирается и кодируется в UTF-8 один раз, и один и тот же буфер
   * пишется во все соединения (шаг 193): работа на событие не растёт с
   * числом вкладок сверх самой записи в сокет.
   *
   * `late` — запись с id меньше уже разосланных (заполненный пропуск, см.
   * OutboxDispatcher): порог `minBroadcastId` её не отсекает. Догон мог её не
   * застать — она закоммичена позже, — а повтор безвреден: клиент лишь ещё
   * раз инвалидирует запросы.
   */
  broadcast(message: OutboxMessage, options: { readonly late?: boolean } = {}): void {
    if (this.connections.size === 0) return;

    const chunk = Buffer.from(outboxFrame(message));
    const id = BigInt(message.id);

    for (const entry of [...this.connections.values()]) {
      if (!entry.visibleTypes.has(message.type)) continue;
      if (!options.late && id <= entry.connection.minBroadcastId) continue;
      this.send(entry.connection, chunk);
    }
  }

  /**
   * Транзитный кадр (шаг 95, ADR-0013): без строки `id:` — браузер не
   * сдвигает Last-Event-ID, кадр не участвует в догоне и не отсекается
   * порогом `minBroadcastId` (он про записи outbox). Фильтр по правам и
   * один буфер на всех — как у `broadcast()`.
   *
   * Напрямую не вызывается: сигналы идут через `TransientEventsPublisher`,
   * который держит троттлинг. Служебный `sse.resyncRequired` адресован одному
   * соединению и пишется `SseController` сам.
   */
  broadcastTransient(type: TransientEventType, ids: SseFrameIds, progress?: ArchiveProgress): void {
    if (this.connections.size === 0) return;

    // `progress` — только у хода задачи переноса журнала (шаг 235).
    const data: SseFrameData = progress === undefined ? { ids } : { ids, progress };
    const chunk = Buffer.from(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);

    for (const entry of [...this.connections.values()]) {
      if (!entry.visibleTypes.has(type)) continue;
      this.send(entry.connection, chunk);
    }
  }

  /**
   * Транзитный кадр только перечисленным пользователям (шаг 215). Права
   * соединения не смотрятся: адресата выбрал вызов, а не каталог. Один буфер
   * на всех, как у `broadcastTransient`. Звонок (`ringing`) шлётся отсюда
   * напрямую, без троттлинга.
   */
  sendTransientToUsers(type: TransientEventType, ids: SseFrameIds, userIds: readonly string[]): void {
    if (this.connections.size === 0 || userIds.length === 0) return;

    const wanted = new Set(userIds);
    const data: SseFrameData = { ids };
    const chunk = Buffer.from(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);

    for (const entry of [...this.connections.values()]) {
      if (!wanted.has(entry.connection.userId)) continue;
      this.send(entry.connection, chunk);
    }
  }

  /**
   * Heartbeat во все соединения (ADR-0007) — один таймер и один буфер на все
   * потоки (`SseConnectionKeeper`), а не таймер на соединение.
   */
  heartbeat(): void {
    for (const entry of [...this.connections.values()]) {
      this.send(entry.connection, HEARTBEAT_CHUNK);
    }
  }

  /** Соединения конкретного пользователя — нужны при отзыве прав (см. OutboxDispatcher). */
  connectionsOf(userId: string): SseConnection[] {
    const result: SseConnection[] = [];
    for (const { connection } of this.connections.values()) {
      if (connection.userId === userId) result.push(connection);
    }
    return result;
  }

  /**
   * Разрывает соединение: клиент получит конец потока и переподключится
   * заново — уже с актуальными правами (SseController перечитывает их
   * при каждом новом подключении). Используется при немедленном отзыве прав.
   */
  disconnect(id: string): void {
    const entry = this.connections.get(id);
    if (!entry) return;

    this.connections.delete(id);
    try {
      entry.connection.response.end();
    } catch {
      // Сокет уже разорван — из реестра соединение убрано, этого достаточно.
    }
  }

  /**
   * Счётчик отзывов — прав и сессий. Подключение читает права и догон из БД
   * до регистрации; отзыв в эти миллисекунды ещё не находит соединение в
   * реестре и не закрывает его. `SseController` сравнивает счётчик до чтения
   * и после — изменился, значит, что-то отозвали, и права с сессией
   * перечитываются до регистрации. Один счётчик на всё: отзывы редки, лишняя
   * перепроверка дешевле, чем учёт по пользователям.
   */
  revocationEpoch(): number {
    return this.revocations;
  }

  /**
   * Права оператора меняются (ADR-0036): до того как прочитаны новые, его
   * потокам не уходит ничего — ни одного кадра по старым правам. Синхронно,
   * в момент события, а новые права ставит `applyPermissions`.
   */
  suspendUser(userId: string): void {
    this.revocations += 1;
    for (const entry of this.connections.values()) {
      if (entry.connection.userId === userId) entry.visibleTypes = NOTHING_VISIBLE;
    }
  }

  /**
   * Новые права оператора — его открытым потокам, без разрыва соединения, и
   * им же личный кадр `sse.permissionsChanged`: вкладка перечитает права и
   * данные, меню и кнопки обновятся без перезагрузки страницы.
   */
  applyPermissions(userId: string, permissions: ReadonlySet<Permission>): void {
    const visibleTypes = new Set(visibleEventTypes(permissions));
    for (const entry of [...this.connections.values()]) {
      if (entry.connection.userId !== userId) continue;
      entry.visibleTypes = visibleTypes;
      this.send(entry.connection, PERMISSIONS_CHANGED_CHUNK);
    }
  }

  /** Права оператора прочитать не удалось: закрыть его потоки — переподключатся и прочитают сами. */
  disconnectUser(userId: string): void {
    this.revocations += 1;
    for (const { connection } of [...this.connections.values()]) {
      if (connection.userId === userId) this.disconnect(connection.id);
    }
  }

  /** Закрывает потоки отозванной сессии (шаг 192): выход, «закрыть сессию», смена пароля, отключение. */
  disconnectSession(tokenHash: string): void {
    this.revocations += 1;
    for (const { connection } of [...this.connections.values()]) {
      if (connection.sessionTokenHash === tokenHash) this.disconnect(connection.id);
    }
  }

  /** Закрывает потоки сессий, чей срок вышел к `now` (шаг 192). Браузер переподключится и получит 401. */
  disconnectExpired(now: number): void {
    for (const { connection } of [...this.connections.values()]) {
      if (connection.sessionExpiresAt.getTime() <= now) this.disconnect(connection.id);
    }
  }

  /**
   * Запись кадра в одно соединение.
   *
   * Медленный клиент (шаг 193): сокет, который не читает (вкладка уснула,
   * сеть повисла), копит неотправленное в памяти процесса без предела. Больше
   * `SSE_MAX_BUFFERED_BYTES` в очереди — соединение закрывается, а не кадр
   * пропускается: пропуск — тихая потеря данных у клиента, а разрыв браузер
   * заметит, переподключится с Last-Event-ID и получит догон.
   */
  private send(connection: SseConnection, chunk: Buffer): void {
    if (connection.response.writableLength > SSE_MAX_BUFFERED_BYTES) {
      this.disconnect(connection.id);
      return;
    }
    try {
      connection.response.write(chunk);
    } catch {
      // Соединение уже мертво — 'close' на request его уберёт из реестра;
      // рассылку остальным это падение прерывать не должно.
    }
  }

  private countByUser(userId: string): number {
    let count = 0;
    for (const { connection } of this.connections.values()) {
      if (connection.userId === userId) count += 1;
    }
    return count;
  }

  /**
   * Закрывает все соединения при остановке приложения.
   *
   * Клиент должен получить конец потока и переподключиться к новому
   * процессу, а не висеть на сокете мёртвого. Без этого `systemctl restart`
   * оставляет вкладки с неработающим SSE до перезагрузки страницы вручную.
   */
  onModuleDestroy(): void {
    for (const id of [...this.connections.keys()]) {
      this.disconnect(id);
    }
  }
}

/** Кадр записи outbox — и для живой рассылки, и для догона (`SseController`). */
export function outboxFrame(message: OutboxMessage): string {
  // JSON.stringify экранирует перевод строки: summary с «\n» не разорвёт кадр на поля SSE.
  return `id: ${message.id}\nevent: ${message.type}\ndata: ${JSON.stringify(message.data)}\n\n`;
}
