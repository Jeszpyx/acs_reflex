import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { NOTIFICATION_MESSAGES, type NotificationRuleItem } from '@reflex/shared';
import type { CommittedTerminalRow } from '../../../common/events/domain-events.map';
import { DomainEventsService } from '../../../common/events/domain-events.service';
import { createE2eApp, type E2eApp, type E2eClient } from '../../../testing/e2e-app';
import { fakeBotToken, startFakeTelegram, type FakeTelegram } from '../../../testing/fake-telegram';
import { EventsPartitionService } from '../../events/events-partition.service';
import { NotificationOutbox, type OutgoingNotification } from '../delivery/notification-outbox';
import { NotificationRouter } from '../router/notification-router';
import {
  DEFAULT_NOTIFICATION_ROUTER_SETTINGS,
  NOTIFICATION_ROUTER_SETTINGS,
  NOTIFICATION_TIME_ZONE,
} from '../router/router-settings';
import { TELEGRAM_API_BASE } from '../telegram/telegram-client';
import { TELEGRAM_POLL_DELAYS, TELEGRAM_POLLING_ENABLED } from '../telegram/telegram-poller';
import type { TelegramChat, TelegramUser } from '../telegram/telegram-types';
import { MISSED_EVENTS_LIST_LINES, MISSED_EVENTS_TTL_MS, MissedEventsService } from './missed-events.service';
import { isapiEventKind } from '../../devices/driver/isapi-event-kinds';

const TZ = 'Europe/Moscow';
const HOUR = 3_600_000;
const PASSAGE = { major: 0x5, minor: 0x4b };
const DENIED = { major: 0x5, minor: 0x06 };

/** Очередь-сборщик: сообщения проверяются без транспорта. */
class CollectingOutbox {
  readonly sent: OutgoingNotification[] = [];
  registerTransport(): void {}
  enqueue(message: OutgoingNotification): string {
    this.sent.push(message);
    return Bun.randomUUIDv7();
  }
  note(): void {}
  history() {
    return [];
  }
  stats() {
    return { queued: 0, channels: [] };
  }
}

async function until(condition: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!(await condition())) {
    if (Date.now() - start > timeoutMs) throw new Error('until: condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Общее для обоих наборов: сотрудник, терминал, события в журнале. */
async function seed(e2e: E2eApp, tag: string) {
  const prisma = e2e.prisma;
  const department = await prisma.department.create({ data: { name: `Цех ${tag}`, parentId: null, depth: 0 } });
  const group = await prisma.accessGroup.create({ data: { name: `Группа ${tag}`, slot: 41 } });
  const persona = await prisma.persona.create({
    data: {
      lastName: 'Иванов',
      firstName: 'Иван',
      gender: 'male',
      searchName: 'иванов иван',
      departmentId: department.id,
      accessGroupId: group.id,
    },
  });
  const device = await prisma.device.create({ data: { catalogModel: 'iflow.f-kd-3323pmc', name: 'Склад' } });
  let serial = 5000n;

  /** Строки терминала в журнале — `hoursAgo` назад, по минуте друг за другом. */
  async function journal(codes: readonly { major: number; minor: number }[], hoursAgo = 8): Promise<CommittedTerminalRow[]> {
    const base = Math.floor((Date.now() - hoursAgo * HOUR) / 1000) * 1000;
    const rows = codes.map((code, index): CommittedTerminalRow => {
      serial += 1n;
      const occurredAt = new Date(base + index * 60_000);
      return {
        occurredAt,
        serialNo: serial,
        kind: isapiEventKind(code.major, code.minor),
        personaId: persona.id,
        departmentId: department.id,
        fromTerritoryId: null,
        toTerritoryId: null,
        cardNo: null,
        deviceUserName: null,
        receivedAt: new Date(),
        photoKey: { deviceId: device.id, serialNo: serial, deviceTime: occurredAt },
      };
    });
    await e2e.get(EventsPartitionService).ensurePartitionsFor(rows.map((row) => row.occurredAt));
    await prisma.event.createMany({
      data: rows.map((row, index) => ({
        deviceId: device.id,
        deviceNameSnapshot: 'Склад',
        occurredAt: row.occurredAt,
        serialNo: row.serialNo,
        major: codes[index]!.major,
        minor: codes[index]!.minor,
        kind: row.kind,
        personaId: row.personaId,
        departmentId: row.departmentId,
        receivedAt: row.receivedAt,
      })),
    });
    return rows;
  }

  async function telegramRecipient(name: string, chatId: number): Promise<string> {
    const recipient = await prisma.notificationRecipient.create({
      data: { name, channel: 'telegram', status: 'active', telegramKind: 'private', chatId: BigInt(chatId) },
    });
    return recipient.id;
  }

  return { deviceId: device.id, journal, telegramRecipient };
}

/**
 * Кнопка «Показать пропущенные» (шаг 218): список сводки «за время без связи»
 * и сборка сообщений по нажатию — на настоящей базе, очередь — сборщик.
 */
describe('Пропущенные события: список и сборка сообщений', () => {
  let e2e: E2eApp;
  let admin: E2eClient;
  const outbox = new CollectingOutbox();
  let data: Awaited<ReturnType<typeof seed>>;
  let recipientA: string;
  let recipientB: string;
  let rule: NotificationRuleItem;

  const service = () => e2e.get(MissedEventsService);
  const count = (batchId: string) => e2e.prisma.notificationMissedEvent.count({ where: { batchId } });

  /** Список сводки, как его сохраняет маршрутизатор. */
  async function saveBatch(
    rows: readonly CommittedTerminalRow[],
    triggers: readonly string[],
    createdAt = new Date(),
  ): Promise<string> {
    const batchId = Bun.randomUUIDv7();
    const saved = await service().save(
      {
        batchId,
        ruleId: rule.id,
        recipientId: recipientA,
        deviceId: data.deviceId,
        deviceName: 'Склад',
        events: rows.map((row, index) => ({ occurredAt: row.occurredAt, serialNo: row.serialNo, trigger: triggers[index]! })),
      },
      createdAt,
    );
    expect(saved).toBe(true);
    return batchId;
  }

  beforeAll(async () => {
    e2e = await createE2eApp('missed-events', {
      override: (builder) =>
        builder.overrideProvider(NotificationOutbox).useValue(outbox).overrideProvider(NOTIFICATION_TIME_ZONE).useValue(TZ),
    });
    admin = e2e.superadmin();
    data = await seed(e2e, 'сборка');
    recipientA = await data.telegramRecipient('Директор', 7001);
    recipientB = await data.telegramRecipient('Охрана', 7002);
  });

  afterAll(async () => {
    await e2e?.close();
  });

  beforeEach(async () => {
    outbox.sent.length = 0;
    const created = await admin.post<NotificationRuleItem>('/notification-rules', {
      name: 'Склад',
      triggers: ['passage', 'denied'],
      deviceIds: [data.deviceId],
      recipientIds: [recipientA],
      attachPhoto: true,
    });
    expect(created.status).toBe(201);
    rule = created.body;
  });

  afterEach(async () => {
    await admin.delete(`/notification-rules/${rule.id}`);
  });

  it('до 50 — по одному, как живые: с опозданием, с кадром по правилу, приоритет bulk', async () => {
    const rows = await data.journal([PASSAGE, DENIED, PASSAGE]);
    const batchId = await saveBatch(rows, ['passage', 'denied', 'passage']);

    expect(await service().resend(batchId, recipientA)).toBe(3);
    expect(outbox.sent.map((message) => message.content.title)).toEqual([
      'Иванов Иван прошёл',
      expect.stringContaining('Иванов Иван'),
      'Иванов Иван прошёл',
    ]);
    for (const message of outbox.sent) {
      expect(message).toMatchObject({ recipientId: recipientA, source: { kind: 'rule', id: rule.id, label: 'Склад' } });
      expect(message.content).toMatchObject({ priority: 'bulk', late: true });
      expect(message.photoKey).toBeDefined();
    }
    expect(outbox.sent[1]!.content.trigger).toBe('denied');
    expect(await count(batchId)).toBe(0);
  });

  it('больше 50 — сообщениями-списками по 30 строк', async () => {
    const rows = await data.journal(Array.from({ length: 61 }, () => PASSAGE), 20);
    const batchId = await saveBatch(
      rows,
      rows.map(() => 'passage'),
    );

    expect(await service().resend(batchId, recipientA)).toBe(61);
    expect(outbox.sent.map((message) => message.content.title)).toEqual([
      NOTIFICATION_MESSAGES.missed.listTitle('Склад', 1, 3),
      NOTIFICATION_MESSAGES.missed.listTitle('Склад', 2, 3),
      NOTIFICATION_MESSAGES.missed.listTitle('Склад', 3, 3),
    ]);
    expect(outbox.sent.map((message) => message.content.lines.length)).toEqual([MISSED_EVENTS_LIST_LINES, 30, 1]);
    expect(outbox.sent[0]!.content.lines[0]).toStartWith('• ');
    expect(outbox.sent[0]!.content.lines[0]).toContain('Иванов И.');
    expect(outbox.sent.every((message) => message.content.priority === 'bulk' && !message.photo)).toBe(true);
  });

  it('список одноразовый: второе нажатие — ничего', async () => {
    const batchId = await saveBatch(await data.journal([PASSAGE]), ['passage']);
    expect(await service().resend(batchId, recipientA)).toBe(1);
    expect(await service().resend(batchId, recipientA)).toBeNull();
    expect(outbox.sent).toHaveLength(1);
  });

  it('чужой получатель — ничего, список цел', async () => {
    const batchId = await saveBatch(await data.journal([PASSAGE]), ['passage']);
    expect(await service().resend(batchId, recipientB)).toBeNull();
    expect(await count(batchId)).toBe(1);
    expect(outbox.sent).toHaveLength(0);
  });

  it('список старше 7 дней — ничего; уборка его удаляет', async () => {
    const old = new Date(Date.now() - MISSED_EVENTS_TTL_MS - HOUR);
    const batchId = await saveBatch(await data.journal([PASSAGE]), ['passage'], old);
    const fresh = await saveBatch(await data.journal([PASSAGE]), ['passage']);
    expect(await service().resend(batchId, recipientA)).toBeNull();

    await service().sweep();
    expect(await count(batchId)).toBe(0);
    expect(await count(fresh)).toBe(1);
  });

  it('удаление правила уносит его списки', async () => {
    const batchId = await saveBatch(await data.journal([PASSAGE]), ['passage']);
    expect((await admin.delete(`/notification-rules/${rule.id}`)).status).toBe(204);
    expect(await count(batchId)).toBe(0);
  });
});

/**
 * Кнопка в Telegram (шаг 218): сводка «за время без связи» уходит с кнопкой,
 * нажатие получателя присылает пропущенные, кнопка снимается; чужой чат и
 * повторное нажатие — «уже отправлен или устарел».
 */
describe('Пропущенные события: кнопка в Telegram (e2e)', () => {
  const TOKEN = fakeBotToken(800300218, 'm');
  const USER: TelegramUser = { id: 7101, is_bot: false, first_name: 'Директор' };
  const STRANGER: TelegramUser = { id: 7102, is_bot: false, first_name: 'Охрана' };
  let e2e: E2eApp;
  let fake: FakeTelegram;
  let data: Awaited<ReturnType<typeof seed>>;
  let updateQueryId = 0;

  const chat = (user: TelegramUser): TelegramChat => ({ id: user.id, type: 'private', first_name: user.first_name });
  const sentTo = (user: TelegramUser) => fake.sent.filter((sent) => sent.chatId === String(user.id));

  /** Нажатие кнопки под сообщением `messageId` чата `user`. */
  function press(user: TelegramUser, messageId: number, callbackData: string): string {
    const id = `query-${++updateQueryId}`;
    fake.pushUpdate({
      callback_query: {
        id,
        from: user,
        message: { message_id: messageId, date: Math.floor(Date.now() / 1000), chat: chat(user) },
        data: callbackData,
      },
    });
    return id;
  }

  async function answerTo(id: string): Promise<string | null> {
    await until(() => fake.answers.some((answer) => answer.callbackQueryId === id));
    return fake.answers.find((answer) => answer.callbackQueryId === id)!.text;
  }

  beforeAll(async () => {
    fake = await startFakeTelegram();
    fake.registerBot(TOKEN, { username: 'reflex_missed_bot' });
    e2e = await createE2eApp('missed-events-telegram', {
      override: (builder) =>
        builder
          .overrideProvider(TELEGRAM_API_BASE)
          .useValue(fake.baseUrl)
          .overrideProvider(TELEGRAM_POLLING_ENABLED)
          .useValue(true)
          .overrideProvider(TELEGRAM_POLL_DELAYS)
          .useValue({ initialMs: 50, maxMs: 200, conflictMs: 200 })
          .overrideProvider(NOTIFICATION_TIME_ZONE)
          .useValue(TZ)
          .overrideProvider(NOTIFICATION_ROUTER_SETTINGS)
          .useValue({ ...DEFAULT_NOTIFICATION_ROUTER_SETTINGS, batchMs: HOUR, tickMs: HOUR, indexReloadMs: 0 }),
    });
    const admin = e2e.superadmin();
    expect((await admin.put('/telegram/bot', { token: TOKEN, enabled: true })).status).toBe(200);
    data = await seed(e2e, 'telegram');
    const recipientId = await data.telegramRecipient('Директор', USER.id);
    await data.telegramRecipient('Охрана', STRANGER.id);
    const created = await admin.post('/notification-rules', {
      name: 'Склад',
      triggers: ['passage'],
      deviceIds: [data.deviceId],
      recipientIds: [recipientId],
    });
    expect(created.status).toBe(201);
  });

  afterAll(async () => {
    await e2e?.close();
    await fake?.stop();
  });

  it('сводка с кнопкой → нажатие присылает пропущенные и снимает кнопку; повтор и чужой чат — отказ', async () => {
    const rows = await data.journal([PASSAGE, PASSAGE]);
    e2e.get(DomainEventsService).emit('journal.committed', { deviceId: data.deviceId, rows });
    const router = e2e.get(NotificationRouter);
    await router.flush();
    await router.tick(Date.now() + DEFAULT_NOTIFICATION_ROUTER_SETTINGS.staleFlushMs + 1_000);

    await until(() => sentTo(USER).length === 1);
    const summary = sentTo(USER)[0]!;
    expect(summary.text).toContain('Получено 2 события терминала «Склад» за время без связи');
    expect(summary.button?.text).toBe(NOTIFICATION_MESSAGES.missed.button);
    const callbackData = summary.button!.data;
    expect(callbackData).toMatch(/^missed:[0-9a-f-]{36}$/);
    const messageId = fake.sent.indexOf(summary) + 1;

    // Чужой чат с тем же callback_data — отказ, ничего не уходит.
    expect(await answerTo(press(STRANGER, 99, callbackData))).toBe(NOTIFICATION_MESSAGES.missed.unavailable);
    expect(sentTo(STRANGER)).toHaveLength(0);

    expect(await answerTo(press(USER, messageId, callbackData))).toBe(NOTIFICATION_MESSAGES.missed.sending(2));
    await until(() => fake.edits.some((edit) => edit.chatId === String(USER.id) && edit.messageId === messageId && edit.buttons === 0));
    expect(fake.edits).toContainEqual({ chatId: String(USER.id), messageId, buttons: 0 });
    expect(fake.edits).not.toContainEqual({ chatId: String(STRANGER.id), messageId: 99, buttons: 0 });
    await until(() => sentTo(USER).length === 3);
    expect(sentTo(USER).slice(1).map((sent) => sent.text)).toEqual([
      expect.stringContaining('Иванов Иван прошёл'),
      expect.stringContaining('Иванов Иван прошёл'),
    ]);
    expect(sentTo(USER).slice(1).every((sent) => sent.button === null)).toBe(true);

    expect(await answerTo(press(USER, messageId, callbackData))).toBe(NOTIFICATION_MESSAGES.missed.unavailable);
    expect(sentTo(USER)).toHaveLength(3);
  });

  it('чужая кнопка — пустой ответ, без снятия', async () => {
    const edits = fake.edits.length;
    expect(await answerTo(press(USER, 1, 'something:else'))).toBeNull();
    expect(fake.edits).toHaveLength(edits);
  });
});
