# Шаг 188. API состояния каналов и «Отправить сейчас»

**Этап:** 5, фаза S · **Зависит от:** [187] · **Тип:** серверный · **Вне плана** — по запросу заказчика 2026-10-17

## Цель

Экран (шаг 191) должен видеть, что канал не на связи, сколько ждёт и когда следующая попытка, и уметь сказать
«проверь связь и отправь сейчас», не дожидаясь паузы.

Прочитай: [ADR-0035](../../adr/0035-durable-notification-delivery.md), п. 8; шаг 187;
`delivery/notification-log.controller.ts` (образец контроллера); AGENTS.md, «Сервер» — объявление доступа;
`modules/license/allow-in-restricted-mode.decorator.ts` и пример в `auth.controller.ts`.

## 1. Тип — `shared/src/notifications/delivery.ts`

```ts
export interface DeliveryChannelState {
  readonly channel: DeliveryChannel;
  /** ok — на связи; paused — нет связи, ждёт проверки; off — канал выключен или не настроен. */
  readonly state: 'ok' | 'paused' | 'off';
  readonly since: string | null;          // ISO: с какого момента нет связи
  readonly nextAttemptAt: string | null;  // ISO: следующая проверка
  readonly lastErrorCode: string | null;  // код канала, как в журнале
  readonly queued: number;                // ждут отправки в канале
  readonly oldestQueuedAt: string | null; // createdAt самого старого ждущего
}
```

Схема пути — `deliveryChannelParamSchema` (Zod, `z.enum(DELIVERY_CHANNELS)`) в `shared/src/schemas/`.

## 2. Очередь

- `channelStates(): DeliveryChannelState[]` — по `DELIVERY_CHANNELS`. `off` — нет транспорта или
  `transport.isEnabled()` ложно (новый метод транспорта: Telegram — включённый бот с токеном под текущим ключом,
  почта — `activeSender() !== null`).
- `retryNow(channel): Promise<DeliveryChannelState>` — проверка связи **сейчас** (не ждёт `pausedUntil`; если
  проверка уже идёт — ждёт её), удалась — `markChannelUp`; не удалась — пауза следующей длины. Канал на связи — тоже
  сбрасывает адресные отсрочки (`markChannelUp`): «отправить сейчас» значит сейчас.
- Не чаще раза в 5 с на канал: повторный вызов раньше — без новой проверки, текущее состояние.

## 3. Контроллер — `delivery/notification-channels.controller.ts`

| Метод и путь | Доступ | Ответ |
|---|---|---|
| `GET /api/notifications/channels` | `@RequirePermissions('notifications.view')` | `DeliveryChannelState[]` |
| `POST /api/notifications/channels/:channel/retry` | `@RequirePermissions('notifications.manage')`, `@AllowInRestrictedMode()` | 200 `DeliveryChannelState` |

- Канал `off` — 409 `notifications.channelOff` (новый код в `shared/src/errors/codes.ts`, текст «Канал выключен или
  не настроен», `params.channel`).
- Проверка не удалась — **не ошибка запроса**: 200 с `state: 'paused'`.
- Аудита нет (данные не меняются). Матричный тест доступа менять не нужно (`@RequirePermissions`).
- Контроллер — в `controllers` модуля.

## Тесты

`delivery/notification-channels.e2e.spec.ts` (`createE2eApp`, фейковый Telegram и фейковый SMTP):

- «GET channels — очередь и самое старое сообщение»;
- «retry: проверка сразу и досылка очереди»;
- «retry без связи — 200 и paused»;
- «retry выключенного канала — 409»;
- «retry чаще раза в 5 с — без новой проверки» (счёт `getMe` в `fake.calls`);
- «retry без notifications.manage — 403»;
- «retry работает в ограниченном режиме лицензии» (образец перевода в ограниченный режим — поиск
  `license.restricted` в e2e-тестах).

## Подсказки исполнителю

- Путь контроллера: `@Controller('notifications')` + `@Get('channels')`, `@Post('channels/:channel/retry')`; параметр —
  через `ZodValidationPipe` со схемой из shared.
- Время в ответе — ISO-строки (`new Date(ms).toISOString()`), `null` — когда нечего показать.

## Готово, когда

- `bun run test`, `bun run typecheck` — зелёные; проверка кириллицы — пусто.
- `docs/modules/notifications.md` — «Очередь доставки», таблица API: два маршрута.
- `[x]` у 188, заметка, коммит «Шаг 188: …».
