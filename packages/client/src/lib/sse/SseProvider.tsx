import {
  ALL_EVENT_TYPES,
  isEventType,
  parseSseFrameData,
  SSE_WATCHDOG_TIMEOUT_MS,
  UI_MESSAGES,
  type EventType,
  type SseFrameData,
} from '@reflex/shared';
import { partialMatchKey, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useCurrentUser } from '../../hooks/useCurrentUser';
import { useActivationStatus } from '../../hooks/useActivationStatus';
import { notify } from '../notify';
import { InvalidationBatcher, SSE_INVALIDATION_BATCH_MS } from './invalidation-batcher';
import {
  invalidationKeysFor,
  invalidationNeedsData,
  TRANSIENT_INVALIDATION_KEYS,
  URGENT_INVALIDATION_KEYS,
} from './invalidation-map';
import { connectSharedStream, type SseStatus } from './shared-stream';

export type { SseStatus } from './shared-stream';

/** Кадр для подписчиков (уведомления по вкладке): тип и разобранные данные, `null` — кадр без данных. */
export type SseFrameListener = (type: EventType, data: SseFrameData | null) => void;

interface SseFrames {
  subscribe(listener: SseFrameListener): () => void;
}

const SseStatusContext = createContext<SseStatus>('connecting');
const SseFramesContext = createContext<SseFrames>({ subscribe: () => () => undefined });

/** Состояние SSE-потока для индикатора в шапке (см. `root.tsx`). */
export function useSseStatus(): SseStatus {
  return useContext(SseStatusContext);
}

/**
 * Подписка на кадры потока (шаг 195) — без перерисовок: листенер держится в
 * ref, подписка одна на всё время жизни компонента. Данные по кадру — только
 * для решения «показать ли уведомление»; сами данные экрана перечитываются
 * инвалидацией, не отсюда.
 */
export function useSseFrames(listener: SseFrameListener): void {
  const frames = useContext(SseFramesContext);
  const ref = useRef(listener);
  useEffect(() => {
    ref.current = listener;
  });
  useEffect(() => frames.subscribe((type, data) => ref.current(type, data)), [frames]);
}

const isPageHidden = () => document.visibilityState === 'hidden';

/** Как часто watchdog проверяет, не затянулась ли тишина — с запасом от таймаута, не на каждый тик. */
const WATCHDOG_CHECK_INTERVAL_MS = 5_000;

/** Типы, на которые подписывается поток; служебные обрабатывает сам `shared-stream`. */
const STREAM_EVENT_TYPES = ALL_EVENT_TYPES.filter((type) => !type.startsWith('sse.'));

/**
 * Подключает интерфейс к общему потоку событий (`GET /api/sse`, шаги 38–40).
 *
 * Открывает поток только когда система готова и пользователь вошёл: до
 * логина `/api/sse` закрыт `SessionGuard`, и `EventSource` бесконечно
 * переподключался бы, стуча 401. Поток — один на браузер (шаг 199,
 * `shared-stream.ts`): его держит одна вкладка и пересылает кадры остальным;
 * переподключение и пересоздание закрытого браузером потока — там же.
 *
 * На каждое известное событие — точечная инвалидация по карте
 * (`invalidation-map.ts`) пачкой раз в 100 мс; свёрнутая вкладка копит ключи
 * до возврата, кроме срочных (шаг 195, ADR-0036). На `sse.resyncRequired` и
 * после переподключения без id — сброс всего кэша. Кадры с данными получают
 * подписчики `useSseFrames`. `setQueryData` здесь не используется никогда:
 * серверную фильтрацию, сортировку и пагинацию на клиенте не воспроизвести
 * (см. AGENTS.md).
 *
 * Watchdog тишины (ADR-0007): при жёсткой остановке сервера (падение
 * процесса, а не graceful shutdown) браузерный `EventSource` не замечает
 * обрыва TCP-соединения — `readyState` остаётся OPEN, `onerror` не
 * срабатывает часами. Поэтому статус `reconnecting` строится не только на
 * `onerror`, но и на отсутствии кадров (включая heartbeat) дольше порога.
 * Watchdog у каждой вкладки свой (ведущая пересылает и heartbeat), поток он
 * не закрывает и не пересоздаёт — это только индикация.
 */
export function SseProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const activationStatus = useActivationStatus();
  const currentUser = useCurrentUser(activationStatus.data?.stage === 'ready');
  const userId = currentUser.isSuccess ? currentUser.data.id : null;
  const shouldConnect = activationStatus.data?.stage === 'ready' && userId !== null;

  const [status, setStatus] = useState<SseStatus>('connecting');

  const listenersRef = useRef(new Set<SseFrameListener>());
  const frames = useMemo<SseFrames>(
    () => ({
      subscribe: (listener) => {
        listenersRef.current.add(listener);
        return () => {
          listenersRef.current.delete(listener);
        };
      },
    }),
    [],
  );

  useEffect(() => {
    if (!shouldConnect || userId === null) {
      setStatus('connecting');
      return;
    }

    // Первое успешное открытие — до него «нет связи» ожидаемо (браузер ещё не
    // пытался), показывать индикатор было бы шумом.
    let everConnected = false;
    let lastFrameAt = 0;

    // Пачка (шаг 195): каждый запрос перезапускается не больше раза за окно,
    // одним вызовом с предикатом — отдельные вызовы по ключам отменяли бы
    // друг другу уже идущий запрос (cancelRefetch).
    const batcher = new InvalidationBatcher({
      delayMs: SSE_INVALIDATION_BATCH_MS,
      urgent: URGENT_INVALIDATION_KEYS,
      isHidden: isPageHidden,
      flush: (keys: readonly QueryKey[]) => {
        void queryClient.invalidateQueries({
          predicate: (query) => keys.some((key) => partialMatchKey(query.queryKey, key)),
        });
      },
    });
    const onVisibilityChange = () => {
      if (!isPageHidden()) batcher.resume();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    const disconnect = connectSharedStream({
      userId,
      eventTypes: STREAM_EVENT_TYPES,
      handlers: {
        alive: () => {
          lastFrameAt = Date.now();
        },
        status: (next) => {
          if (next === 'open') everConnected = true;
          setStatus(next);
        },
        recovered: (scope, notifyUser) => {
          if (scope === 'all') {
            // Сброс всего кэша — мимо пачки: перечитывается всё, отложенное поглощено.
            batcher.dispose();
            void queryClient.invalidateQueries();
          } else {
            // Журнальные события догнал Last-Event-ID, транзитные — нет (шаг 95):
            // пропущенный за время обрыва сигнал не придёт никогда.
            batcher.add(TRANSIENT_INVALIDATION_KEYS);
          }
          if (notifyUser) notify.info(UI_MESSAGES.sse.resynced);
        },
        permissionsChanged: () => {
          // Права другие — другое и меню, и кнопки, и видимые данные: перечитать
          // всё, включая текущего пользователя, мимо пачки (ADR-0036).
          batcher.dispose();
          void queryClient.invalidateQueries();
          notify.info(UI_MESSAGES.sse.permissionsChanged);
        },
        frame: (type, raw) => {
          if (!isEventType(type)) return;
          const listeners = listenersRef.current;
          // Кадр разбирается один раз и только если данные кому-то нужны.
          const data = invalidationNeedsData(type) || listeners.size > 0 ? parseSseFrameData(raw) : null;
          batcher.add(invalidationKeysFor(type, data));
          for (const listener of listeners) {
            try {
              listener(type, data);
            } catch {
              // Сбой одного подписчика (уведомления) не должен ломать поток и остальных.
            }
          }
        },
      },
    });

    const watchdog = setInterval(() => {
      if (!everConnected) return;
      if (Date.now() - lastFrameAt > SSE_WATCHDOG_TIMEOUT_MS) setStatus('reconnecting');
    }, WATCHDOG_CHECK_INTERVAL_MS);

    return () => {
      clearInterval(watchdog);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      disconnect();
      batcher.dispose();
    };
  }, [shouldConnect, userId, queryClient]);

  return (
    <SseStatusContext.Provider value={status}>
      <SseFramesContext.Provider value={frames}>{children}</SseFramesContext.Provider>
    </SseStatusContext.Provider>
  );
}
