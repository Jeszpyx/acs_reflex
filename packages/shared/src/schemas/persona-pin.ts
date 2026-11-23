import { z } from 'zod';

/**
 * Пин-код: 4–8 цифр — то, что принимают распространённые терминалы. Точный
 * предел конкретной модели этап 2 прочитает из capabilities.
 *
 * Сообщение `regex` фиксированное: введённое значение в `fieldErrors` не
 * попадает (запрет №6 в AGENTS.md).
 */
export const pinSchema = z.string().regex(/^\d{4,8}$/, 'Пин-код — от 4 до 8 цифр');

export const setPinSchema = z.object({ pin: pinSchema });

export type SetPinDto = z.infer<typeof setPinSchema>;
