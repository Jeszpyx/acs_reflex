import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { NotificationOutbox } from '../delivery/notification-outbox';
import { TelegramUpdatesHandler } from '../recipients/telegram-updates.handler';
import { TelegramApiError } from './telegram-api-error';
import { TelegramBotService } from './telegram-bot.service';
import type { TelegramClient } from './telegram-client';

/**
 * DI-токен: опрашивать ли бота в фоне. В тестах выключено, как работа с
 * устройствами (AGENTS.md, «Устройства», п. 9); тест включает явно:
 * `overrideProvider(TELEGRAM_POLLING_ENABLED).useValue(true)`.
 */
export const TELEGRAM_POLLING_ENABLED = Symbol('TELEGRAM_POLLING_ENABLED');

/** DI-токен пауз после ошибок опроса — тесты укорачивают. */
export const TELEGRAM_POLL_DELAYS = Symbol('TELEGRAM_POLL_DELAYS');

export interface TelegramPollDelays {
  /** Первая пауза после ошибки; дальше вдвое больше до `maxMs`. */
  initialMs: number;
  maxMs: number;
  /** 409 «другой процесс опрашивает этого бота». */
  conflictMs: number;
}

export const DEFAULT_TELEGRAM_POLL_DELAYS: TelegramPollDelays = {
  initialMs: 1_000,
  maxMs: 60_000,
  conflictMs: 60_000,
};

/** Таймаут long polling, с (ADR-0032, п. 1). */
export const TELEGRAM_POLL_TIMEOUT_SECONDS = 30;
/** Только то, что бот обрабатывает (шаг 160, п. 4); нажатия кнопок — шаг 218. */
export const TELEGRAM_ALLOWED_UPDATES = ['message', 'my_chat_member', 'callback_query'] as const;

/** Разброс пауз ±20 %: несколько серверов за одним прокси не стучатся в такт. */
const JITTER = 0.2;

/**
 * Опрос обновлений бота (шаг 160, ADR-0032 п. 1): long polling `getUpdates`,
 * пока бот включён и настроен. Перезапускается при сохранении настроек бота,
 * останавливается в `onModuleDestroy` (`AbortController`).
 *
 * Удачный `getUpdates` — признак связи с Telegram (шаг 187): канал на паузе
 * в очереди доставки снимается с паузы (`markChannelUp`).
 *
 * `offset` — в памяти: после перезапуска процесса Telegram отдаст
 * необработанное за сутки повторно, обработка идемпотентна. Обновления
 * обрабатываются по одному, по порядку.
 */
@Injectable()
export class TelegramPoller implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TelegramPoller.name);
  private controller: AbortController | null = null;
  private loop: Promise<void> | null = null;
  /** Следующий `offset` и чей он: у другого бота своя нумерация обновлений. */
  private offset = { botId: null as bigint | null, value: 0 };
  /** Перезапуски идут цепочкой: два сохранения подряд не запускают два цикла. */
  private restarting: Promise<void> = Promise.resolve();

  constructor(
    private readonly bot: TelegramBotService,
    private readonly handler: TelegramUpdatesHandler,
    private readonly outbox: NotificationOutbox,
    @Inject(TELEGRAM_POLLING_ENABLED) private readonly enabled: boolean,
    @Inject(TELEGRAM_POLL_DELAYS) private readonly delays: TelegramPollDelays,
  ) {}

  onModuleInit(): void {
    if (!this.enabled) return;
    this.bot.onSaved(() => void this.restart());
    void this.restart();
  }

  async onModuleDestroy(): Promise<void> {
    await this.restarting;
    await this.stop();
  }

  /** Останавливает текущий цикл и, если бот включён и настроен, запускает новый. */
  restart(): Promise<void> {
    this.restarting = this.restarting.then(async () => {
      await this.stop();
      let row, client;
      try {
        row = await this.bot.findBot();
        client = row?.enabled ? this.bot.clientFor(row) : null;
      } catch (error) {
        // Нет БД или испорченный шифртекст: опрос не запускается до следующего сохранения.
        this.logger.error(`Telegram polling not started: ${(error as Error).name}`);
        return;
      }
      if (!row || !client) return;
      if (this.offset.botId !== row.botId) this.offset = { botId: row.botId, value: 0 };
      const controller = new AbortController();
      this.controller = controller;
      this.loop = this.run(client, row.botUsername, controller.signal);
    });
    return this.restarting;
  }

  /** Идёт ли опрос — для тестов и диагностики. */
  get running(): boolean {
    return this.loop !== null;
  }

  private async stop(): Promise<void> {
    this.controller?.abort();
    this.controller = null;
    const loop = this.loop;
    this.loop = null;
    await loop;
  }

  private async run(client: TelegramClient, botUsername: string | null, signal: AbortSignal): Promise<void> {
    let failures = 0;
    let conflictLogged = false;
    while (!signal.aborted) {
      let updates;
      try {
        updates = await client.getUpdates(
          this.offset.value,
          TELEGRAM_POLL_TIMEOUT_SECONDS,
          signal,
          TELEGRAM_ALLOWED_UPDATES,
        );
        failures = 0;
        conflictLogged = false;
        // Telegram ответил — связь есть: накопленное в очереди уходит, не дожидаясь паузы канала (шаг 187).
        if (this.outbox.isPaused('telegram')) this.outbox.markChannelUp('telegram');
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof TelegramApiError && error.kind === 'api' && error.code === 409) {
          if (!conflictLogged) {
            this.logger.warn('Telegram getUpdates: another process polls this bot — retrying every minute');
            conflictLogged = true;
          }
          await pause(this.delays.conflictMs, signal);
        } else {
          // Клиент уже записал в лог метод, вид и код (с ограничением частоты).
          failures += 1;
          await pause(this.backoff(failures), signal);
        }
        continue;
      }

      for (const update of updates) {
        if (signal.aborted) return;
        this.offset.value = update.update_id + 1;
        try {
          await this.handler.handle(botUsername, update, client);
        } catch (error) {
          // Без текста ошибки: в ней могут быть данные запроса (имена, коды).
          this.logger.error(`Telegram update ${update.update_id} failed: ${(error as Error).name}`);
        }
      }
    }
  }

  /** 1 → 2 → 4 … → 60 с с разбросом. */
  private backoff(failures: number): number {
    const base = Math.min(this.delays.maxMs, this.delays.initialMs * 2 ** (failures - 1));
    return Math.round(base * (1 - JITTER + Math.random() * 2 * JITTER));
  }
}

/** Пауза, которую прерывает остановка опроса. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
}
