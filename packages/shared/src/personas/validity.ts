/**
 * Срок доступа сотрудника — две даты, обе включительно, NULL — без
 * ограничения с этой стороны. Даты — строки 'ГГГГ-ММ-ДД': такая форма
 * сравнивается как дата обычными `<`/`>` без создания `Date`, и не тащит
 * за собой часовой пояс (AGENTS.md, «Срок доступа»).
 *
 * Статус не хранится в БД: он меняется сам с течением времени, значит,
 * должен вычисляться на каждый запрос, а не устаревать к следующей полуночи.
 */

/** Диапазон дат, который принимают терминалы Hikvision: верхняя граница — 32-битное время. */
export const VALIDITY_MIN_DATE = '2000-01-01';
export const VALIDITY_MAX_DATE = '2037-12-31';

export const VALIDITY_STATUSES = ['active', 'pending', 'expired'] as const;
export type ValidityStatus = (typeof VALIDITY_STATUSES)[number];

export interface ValidityRange {
  readonly validFrom: string | null;
  readonly validUntil: string | null;
}

/**
 * Статус срока доступа на дату `today`. Границы включительны: в день
 * `validUntil` доступ ещё действует, в день `validFrom` — уже действует.
 */
export function validityStatus(range: ValidityRange, today: string): ValidityStatus {
  if (range.validFrom !== null && range.validFrom > today) return 'pending';
  if (range.validUntil !== null && range.validUntil < today) return 'expired';
  return 'active';
}

/**
 * Местная дата 'ГГГГ-ММ-ДД' по часам среды выполнения (браузер или сервер).
 *
 * Собирается из getFullYear()/getMonth()/getDate() — местного времени,
 * а НЕ через toISOString(): он отдаёт дату по UTC, и с 00:00 до 03:00
 * по Минску «сегодня» оказалось бы вчерашним числом.
 */
export function localDateString(date: Date): string {
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const day = date.getDate();
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}
