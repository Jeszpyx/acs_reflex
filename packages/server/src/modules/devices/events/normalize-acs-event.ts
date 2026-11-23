/**
 * One `AcsEvent` `InfoList` item → the columns of a terminal row in `events`
 * (step 99; stage2 plan, «События устройств»; ADR-0015). Pure: step 100
 * adds what needs the database — the persona by `employeeNo`, the department,
 * the device name snapshot — and decides what to store (`describeAccessEvent`).
 *
 * The item is device data: nothing here trusts its shape. What cannot be read
 * becomes NULL; only an event without a usable `serialNo` or code is refused —
 * without them there is no primary key and no meaning.
 */
import { parseIsapiDateTime, wallClockToInstant } from '../isapi/time';

/**
 * How far ahead of the server a device time may be and still count as true.
 * Terminals are set to the server's clock (step 97, tolerance 3 s), so
 * 5 minutes is a device whose clock is really wrong, not drift.
 */
export const ACS_EVENT_FUTURE_TOLERANCE_MS = 5 * 60_000;

/**
 * Upper bounds for the text columns. Not device limits (those are for what
 * WE send — AGENTS.md, «Устройства», item 5): a guard against a broken or
 * hostile response writing kilobytes into a table that keeps every row
 * forever, on an SD card. Each is above what ISAPI declares for the field
 * (recon events/acsEvent-capabilities.json: cardNo 20, employeeNo 32,
 * name 128 bytes), so a sane device is never cut.
 */
export const ACS_EVENT_TEXT_LIMITS = {
  employeeNo: 32,
  cardNo: 32,
  // Characters, not bytes: 128 bytes of Latin is 128 characters.
  deviceUserName: 128,
  verifyMode: 32,
  attendanceStatus: 32,
} as const;

// events: major, minor, door_no, reader_no are smallint.
const SMALLINT_MAX = 32767;
// ISAPI serial range (AcsEvent capabilities, 1…3 000 000 000); bigint column.
const SERIAL_MAX = 3_000_000_000;

export type AcsEventContext = {
  /** When the server received the page. */
  receivedAt: Date;
  /**
   * The device's UTC offset (minutes east) from `System/time`, for a time
   * written without an offset. `null` — unknown: such a time is not guessed.
   */
  deviceOffsetMinutes: number | null;
  /**
   * Lower bound of a plausible time: the start of the oldest `events`
   * partition. Earlier than that is before the system existed on this site.
   */
  oldestPartitionStart: Date;
  /**
   * The server's own clock is trusted (`ClockTrust`, step 97). Only then is
   * «in the future» the DEVICE's fault — otherwise the server may be the one
   * that is behind, and the device time is kept.
   */
  serverClockTrusted: boolean;
};

export type NormalizedAcsEvent = {
  serialNo: bigint;
  major: number;
  minor: number;
  occurredAt: Date;
  receivedAt: Date;
  /** The device's own time — only when it was not used as `occurredAt`. */
  deviceReportedAt: Date | null;
  employeeNo: string | null;
  /** Kept by step 100 only when no persona matches `employeeNo`. */
  deviceUserName: string | null;
  cardNo: string | null;
  verifyMode: string | null;
  attendanceStatus: string | null;
  doorNo: number | null;
  readerNo: number | null;
};

export type AcsEventNormalization =
  | { ok: true; event: NormalizedAcsEvent }
  /**
   * `serialNo` is given when it was readable: the event is unusable, but the
   * cursor still has to move past it (step 100) — or it would be refetched forever.
   */
  | { ok: false; reason: 'serialNo' }
  | { ok: false; reason: 'code'; serialNo: bigint };

export function normalizeAcsEvent(item: unknown, context: AcsEventContext): AcsEventNormalization {
  const raw = isRecord(item) ? item : {};

  const serialNo = readInteger(raw.serialNo, 1, SERIAL_MAX);
  if (serialNo === null) return { ok: false, reason: 'serialNo' };
  const major = readInteger(raw.major, 0, SMALLINT_MAX);
  const minor = readInteger(raw.minor, 0, SMALLINT_MAX);
  if (major === null || minor === null) return { ok: false, reason: 'code', serialNo: BigInt(serialNo) };

  const { occurredAt, deviceReportedAt } = resolveTime(raw, context);

  return {
    ok: true,
    event: {
      serialNo: BigInt(serialNo),
      major,
      minor,
      occurredAt,
      receivedAt: context.receivedAt,
      deviceReportedAt,
      // `employeeNoString` on current firmware; the numeric `employeeNo` on older ones (ISAPI spec).
      employeeNo: readText(raw.employeeNoString ?? raw.employeeNo, ACS_EVENT_TEXT_LIMITS.employeeNo),
      deviceUserName: readText(raw.name, ACS_EVENT_TEXT_LIMITS.deviceUserName),
      cardNo: readText(raw.cardNo, ACS_EVENT_TEXT_LIMITS.cardNo),
      verifyMode: readText(raw.currentVerifyMode, ACS_EVENT_TEXT_LIMITS.verifyMode),
      attendanceStatus: readText(raw.attendanceStatus, ACS_EVENT_TEXT_LIMITS.attendanceStatus),
      doorNo: readInteger(raw.doorNo, 1, SMALLINT_MAX),
      readerNo: readInteger(raw.cardReaderNo, 1, SMALLINT_MAX),
    },
  };
}

/**
 * The device time if it is plausible; otherwise the receive time, with the
 * device time kept aside in `deviceReportedAt` (stage2 plan, «Правдоподобие
 * часов»). Plausible: not before the oldest partition, and — when the
 * server's clock is trusted — not more than 5 minutes ahead of it.
 *
 * An unreadable time (missing, malformed, or without an offset while the
 * device's offset is unknown) is the receive time too, with nothing to keep
 * aside. Such a row would get a different `occurred_at` if read again, so the
 * primary key would not catch the duplicate — the cursor does (ADR-0015, item 7).
 */
function resolveTime(
  raw: Record<string, unknown>,
  context: AcsEventContext,
): { occurredAt: Date; deviceReportedAt: Date | null } {
  const reported = readDeviceTime(raw, context.deviceOffsetMinutes);
  if (reported === null) return { occurredAt: context.receivedAt, deviceReportedAt: null };

  const tooOld = reported.getTime() < context.oldestPartitionStart.getTime();
  const tooNew =
    context.serverClockTrusted && reported.getTime() > context.receivedAt.getTime() + ACS_EVENT_FUTURE_TOLERANCE_MS;
  if (tooOld || tooNew) return { occurredAt: context.receivedAt, deviceReportedAt: reported };
  return { occurredAt: reported, deviceReportedAt: null };
}

function readDeviceTime(raw: Record<string, unknown>, deviceOffsetMinutes: number | null): Date | null {
  return deviceTimeOf(raw.time, raw.timeDiff, deviceOffsetMinutes);
}

/**
 * The instant of a device time string — shared with the event stream (step
 * 102): a passage photo is filed under the time the log search reads for the
 * same event, so both must read it the same way. `null` — unreadable, or a
 * wall clock while the device's offset is unknown.
 */
export function deviceTimeOf(time: unknown, timeDiff: unknown, deviceOffsetMinutes: number | null): Date | null {
  if (typeof time !== 'string') return null;
  // `timeDiff` accompanies a `Z` time on some firmware (ISAPI spec 4.2.4).
  const parsed = parseIsapiDateTime(time, typeof timeDiff === 'string' ? timeDiff : undefined);
  if (parsed === null) return null;
  if (parsed.kind === 'absolute') return parsed.instant;
  // A bare wall clock is the DEVICE's zone, never the server's (isapi/time.ts).
  return deviceOffsetMinutes === null ? null : wallClockToInstant(parsed.wall, deviceOffsetMinutes);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * An integer within [min, max]; anything else is NULL. A numeric string is
 * accepted: ISAPI JSON is not consistent about quoting numbers across firmware.
 */
function readInteger(value: unknown, min: number, max: number): number | null {
  const number = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(number) && number >= min && number <= max ? number : null;
}

/**
 * Trimmed text cut to `maxChars` code points (never splitting one); empty is
 * NULL. A number is taken as its digits — the old numeric `employeeNo`.
 * Lone surrogates are replaced: Postgres refuses invalid UTF-8 and would fail
 * the whole page.
 */
function readText(value: unknown, maxChars: number): string | null {
  const text =
    typeof value === 'string' ? value : typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : null;
  if (text === null) return null;
  // U+0000 is valid UTF-16 but Postgres text cannot hold it.
  const clean = text.toWellFormed().replaceAll('\u0000', '').trim();
  if (clean === '') return null;
  const chars = Array.from(clean);
  return chars.length <= maxChars ? clean : chars.slice(0, maxChars).join('').trimEnd();
}
