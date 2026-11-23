import { Injectable, Logger } from '@nestjs/common';
import type { DomainEventMap, DomainEventName } from './domain-events.map';

type Listener<K extends DomainEventName> = (payload: DomainEventMap[K]) => void;

/** Возвращается из on() — вызов отписывает подписчика. */
export type Unsubscribe = () => void;

/** Одно доменное событие «на будущую эмиссию» — пара имени и payload с сохранённой связью типов. */
export type PendingDomainEvent = {
  [K in DomainEventName]: { readonly event: K; readonly payload: DomainEventMap[K] };
}[DomainEventName];

/**
 * Доменный EventEmitter — второй, отдельный от журнала аудита механизм
 * событий (см. docs/modules/journal-sse.md, «Три механизма событий»).
 * Живёт в памяти процесса и не переживает перезапуск; нужен для реакций
 * одного модуля на изменения в другом без прямой зависимости между ними.
 *
 * Не `@nestjs/event-emitter` и не голый Node `EventEmitter` — своя карта
 * подписчиков на полсотни строк, потому что:
 *   - нужна типизированная карта «имя события → payload» (Node EventEmitter
 *     типизирует это только через собственные type-safe обёртки, которые
 *     сами по себе уже отдельная зависимость);
 *   - `@nestjs/event-emitter` — новая зависимость под функциональность,
 *     которая укладывается в это самое количество кода (запрет №2 в AGENTS.md).
 *
 * emit — синхронный. Асинхронный (через queueMicrotask/setImmediate)
 * безопаснее в теории — подписчик не тормозит ответ, — но здесь подписчики
 * это invalidate() кэшей в памяти, которые не делают ничего дороже одной
 * Map.delete(). Синхронный emit проще тестировать (не нужен await на
 * побочный эффект) и не создаёт окно, в котором событие эмитировано,
 * а кэш ещё не сброшен.
 */
@Injectable()
export class DomainEventsService {
  private readonly logger = new Logger(DomainEventsService.name);
  private readonly listeners = new Map<DomainEventName, Set<Listener<DomainEventName>>>();

  on<K extends DomainEventName>(event: K, listener: Listener<K>): Unsubscribe {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener as Listener<DomainEventName>);

    return () => {
      set!.delete(listener as Listener<DomainEventName>);
    };
  }

  /**
   * Эмитит событие всем подписчикам синхронно, по очереди.
   *
   * Подписчик — это побочный эффект, а не часть бизнес-операции: его
   * исключение логируется и не мешает ни другим подписчикам, ни вызывающему
   * коду. Иначе сброс кэша, упавший в одном модуле, отменил бы работу
   * другого модуля или (хуже) обрушил бы запрос, который к этому кэшу
   * отношения не имеет.
   */
  emit<K extends DomainEventName>(event: K, payload: DomainEventMap[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;

    for (const listener of set) {
      try {
        listener(payload);
      } catch (error) {
        this.logger.error(
          `Подписчик на доменное событие "${event}" упал`,
          error instanceof Error ? error.stack : String(error),
        );
      }
    }
  }

  /**
   * Эмитит несколько уже готовых событий по очереди — используется
   * функцией `withDomainEvents` (в этом же модуле) после успешного
   * `$transaction`. Отдельный метод, а не просто forEach у вызывающего
   * кода, чтобы место "события эмитятся здесь и только здесь, после
   * коммита" было одно.
   */
  emitAll(events: readonly PendingDomainEvent[]): void {
    for (const { event, payload } of events) {
      this.emit(event, payload);
    }
  }
}
