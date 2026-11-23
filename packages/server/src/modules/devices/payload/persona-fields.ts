/**
 * Persona → `UserInfo` fields that depend only on the persona and the device's
 * limits (stage2 plan, «Синхронизация на терминал» → «Желаемое состояние»;
 * ADR-0011, items 11–12). Pure functions: step 107 assembles the full payload
 * (`RightPlan`, `password`, cards, face) around them.
 *
 * Every limit is a parameter, not a constant: it comes from
 * `device_capabilities` (AGENTS.md, «Устройства», item 5). A NULL capability
 * is the caller's decision, not this module's.
 *
 * Anything the terminal would refuse must not be produced here: its refusal
 * is a bare `badJsonContent` that does not say which field was wrong
 * (ADR-0011, item 6).
 */

// ---------------------------------------------------------------- employeeNo

/**
 * `employeeNo = String(terminal_no)`. Digits only — within `[A-Za-z0-9]` of
 * any known firmware, so the character set is not a capability (step 90).
 *
 * Throws instead of cutting: a shortened number would be ANOTHER person's
 * number. With a 32-bit `terminal_no` (at most 10 digits) against the 32 the
 * terminal takes this never fires; it guards a future device with a tiny limit.
 */
export function formatEmployeeNo(terminalNo: number, maxLength: number): string {
  if (!Number.isSafeInteger(terminalNo) || terminalNo < 1) {
    throw new RangeError('terminalNo must be a positive integer');
  }
  const employeeNo = String(terminalNo);
  if (employeeNo.length > maxLength) {
    throw new RangeError(`employeeNo has ${employeeNo.length} characters, the device takes ${maxLength}`);
  }
  return employeeNo;
}

// ---------------------------------------------------------------- name

export interface PersonaNameParts {
  readonly lastName: string;
  readonly firstName: string;
  readonly middleName: string | null;
}

/**
 * The one character that always fits: a code point is at most 4 bytes in
 * UTF-8. Below that even the first letter of the surname may not fit, and an
 * empty name is not something to send.
 */
const MIN_NAME_BYTES = 4;

/**
 * `UserInfo.name` within the device's byte limit (`UserInfo.name@max`, 128 on
 * F-KD-3323PMC; Cyrillic is 2 bytes a letter — recon В8: 64 letters fit,
 * 65 do not):
 * 1. the full name if it fits;
 * 2. otherwise «Иванов И.И.»;
 * 3. otherwise that, cut at a code point boundary.
 *
 * Sanitizing is only whitespace and broken UTF-16: the terminal takes and
 * returns `? : / \ " ' * | ~ ^ $ % & # !`, «ё» and the hyphen unchanged
 * (recon В8), but the form's name rule allows `\s` INSIDE a part — a tab or a
 * line break would reach the terminal screen as is (not tried on the device,
 * so not sent). Lone surrogates would turn into U+FFFD bytes the count here
 * did not see.
 */
export function formatTerminalName(parts: PersonaNameParts, maxBytes: number): string {
  if (!Number.isInteger(maxBytes) || maxBytes < MIN_NAME_BYTES) {
    throw new RangeError(`name byte limit must be an integer of at least ${MIN_NAME_BYTES}`);
  }
  const lastName = cleanPart(parts.lastName);
  const firstName = cleanPart(parts.firstName);
  const middleName = parts.middleName === null ? '' : cleanPart(parts.middleName);

  const full = joinWords([lastName, firstName, middleName]);
  if (utf8Length(full) <= maxBytes) return full;

  const initials = [firstName, middleName].map(initialOf).join('');
  const short = joinWords([lastName, initials]);
  if (utf8Length(short) <= maxBytes) return short;

  return cutToBytes(short, maxBytes).trimEnd();
}

function cleanPart(value: string): string {
  return value.toWellFormed().replace(/\s+/gu, ' ').trim();
}

function joinWords(words: readonly string[]): string {
  return words.filter((word) => word !== '').join(' ');
}

/**
 * «И.» from «Иван», «А.» from «Анна-Мария». The first LETTER: the form allows
 * a part to start with an apostrophe or a hyphen. No letter at all — no initial.
 */
function initialOf(part: string): string {
  const letter = /\p{L}/u.exec(part)?.[0];
  return letter === undefined ? '' : `${letter.toUpperCase()}.`;
}

const encoder = new TextEncoder();

function utf8Length(value: string): number {
  return encoder.encode(value).length;
}

/** The longest prefix within `maxBytes`, never splitting a code point. */
function cutToBytes(value: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const char of value) {
    const size = utf8Length(char);
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += char.length;
  }
  return value.slice(0, end);
}

// ---------------------------------------------------------------- Valid

/** `UserInfo.Valid` as the terminal writes it back (recon, users/search.json). */
export interface TerminalValidity {
  enable: true;
  beginTime: string;
  endTime: string;
  timeType: 'local';
}

/**
 * The persona's access period → `Valid`. Dates are 'YYYY-MM-DD' strings from
 * the repository («Даты без времени» in docs/PATTERNS.md); `bounds` is the
 * device's `Valid` range (`device_capabilities.valid_min_date/valid_max_date`,
 * 2000-01-01 … 2037-12-31 on F-KD-3323PMC).
 *
 * - Both dates are inclusive: from 00:00:00 of the first day to 23:59:59 of
 *   the last.
 * - Local wall clock WITHOUT an offset: with `+03:00` the terminal refuses
 *   (recon В8). No instant is involved — a date has no zone, so the result
 *   does not depend on the server's `TZ`.
 * - An open end (NULL) is the device bound. A date outside the range is
 *   clamped to it rather than refused: the form already keeps dates within
 *   2000–2037, and a device with a narrower range would otherwise reject the
 *   whole person, taking away access that the clamped period still grants.
 *   Clamping keeps `from ≤ until`, which the form guarantees.
 */
export function formatTerminalValidity(
  period: { validFrom: string | null; validUntil: string | null },
  bounds: { min: string; max: string },
): TerminalValidity {
  assertDate(bounds.min);
  assertDate(bounds.max);
  if (bounds.min > bounds.max) throw new RangeError('Valid bounds: min is after max');
  const from = clampDate(period.validFrom ?? bounds.min, bounds);
  const until = clampDate(period.validUntil ?? bounds.max, bounds);
  return { enable: true, beginTime: `${from}T00:00:00`, endTime: `${until}T23:59:59`, timeType: 'local' };
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

function assertDate(value: string): void {
  if (!DATE_ONLY.test(value)) throw new RangeError('expected a YYYY-MM-DD date');
}

// YYYY-MM-DD strings of equal length compare as dates.
function clampDate(value: string, bounds: { min: string; max: string }): string {
  assertDate(value);
  if (value < bounds.min) return bounds.min;
  if (value > bounds.max) return bounds.max;
  return value;
}
