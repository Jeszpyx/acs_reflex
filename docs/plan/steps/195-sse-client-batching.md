# Шаг 195. Клиент: инвалидации пачкой, свёрнутая вкладка ждёт

**Этап:** вне плана · **Зависит от:** [194] · **Тип:** клиент, производительность ·
[ADR-0036](../../adr/0036-live-notices-and-sse-performance.md), п. 5

## Цель

Пачка кадров даёт не больше одного перезапроса каждого запроса; свёрнутая вкладка не ходит на сервер, пока её не
откроют (кроме свежих тревог). Подписка на кадры для уведомлений — без перерисовок.

## 1. `lib/sse/invalidation-batcher.ts` — чистая логика

```ts
export class InvalidationBatcher {
  constructor(options: { delayMs: number; flush: (keys: QueryKey[]) => void; isHidden: () => boolean; urgent: readonly QueryKey[] });
  add(keys: readonly QueryKey[]): void;   // дубли по hashKey убираются
  resume(): void;                          // вкладка снова видна — отдать отложенное
  dispose(): void;                         // снять таймер
}
```

- `add` копит ключи в `Map<hash, key>`, первый ключ ставит таймер `delayMs`; по таймеру — `flush(ключи)`.
- Скрытая вкладка: по таймеру срочные ключи (совпадают с `urgent` по `partialMatchKey`) уходят в `flush`, остальные —
  в отложенные. `resume()` — отложенные одной пачкой в `flush`.
- Константа `SSE_INVALIDATION_BATCH_MS = 100` — в файле, с комментарием (человек 100 мс не замечает, пачка из
  ingestion за это время собирается).

## 2. `SseProvider`

- `flush(keys)` → **один** `queryClient.invalidateQueries({ predicate: (q) => keys.some((k) => partialMatchKey(q.queryKey, k)) })`.
- `visibilitychange` → `visible` → `batcher.resume()`.
- `sse.resyncRequired` и пересоздание потока — как раньше, `invalidateQueries()` целиком (мимо пачки).
- `URGENT_INVALIDATION_KEYS = [queryKeys.journal.doorAlarms]` — экспорт из `invalidation-map.ts`, с комментарием.
- Подписка на кадры: контекст `SseFramesContext` с `subscribe(listener: (type: EventType, data: SseFrameData | null) => void): () => void`;
  хук `useSseFrames(listener)` (листенер — через `useRef`, переподписки на каждый рендер нет). Кадр разбирается один
  раз, если нужен карте данных **или** есть подписчики.

## Тесты

`lib/sse/invalidation-batcher.spec.ts` (bun test, фейковые таймеры — `setSystemTime` не нужен, достаточно
`delayMs: 5` и `await Bun.sleep(10)`):

1. Три `add` с повторами → один `flush` с уникальными ключами.
2. Скрытая вкладка: обычный ключ не уходит, срочный — уходит; `resume()` отдаёт обычный.
3. `dispose()` — `flush` не вызывается.

## Документация

`docs/modules/journal-sse.md` — абзац «Клиент» (пачка, скрытая вкладка, срочные ключи, `useSseFrames`).
AGENTS.md, «Клиент», строка про SSE — без изменений по смыслу (всё ещё только `invalidateQueries`).
