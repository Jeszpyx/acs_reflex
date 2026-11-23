/**
 * The full `device_capabilities` row (step 94): read on every connect when the
 * firmware changed or the row is missing, and stored — sync, events, time and
 * door settings take limits from it, not from constants (AGENTS.md,
 * «Устройства», п. 5).
 *
 * Every field is `null` when the terminal did not report it; the code that
 * needs the value decides whether to be careful or to refuse.
 */
import {
  DEVICE_FACE_DISTANCES,
  DEVICE_LANGUAGES,
  DEVICE_VERIFY_MODES,
  DOOR_CONTACT_TYPES,
  type DeviceFaceDistance,
  type DeviceLanguage,
  type DeviceRecordCounts,
  type DeviceVerifyMode,
  type DoorContactType,
} from '@reflex/shared';
import type { IsapiClient } from '../isapi/isapi-client';
import { IsapiError } from '../isapi/isapi-errors';
import type { XmlElement } from '../isapi/xml';
import { doorContactFromIsapi } from '../settings/door-contacts';
import {
  recognitionCapabilities,
  type RecognitionCapabilityOption,
  type RecognitionCapabilityRange,
} from '../settings/recognition-settings';

/**
 * Version of what `readDeviceCapabilities` reads. A stored row of a lower
 * version is read again on connect though the firmware is the same: step 121
 * added the settings' options (version 1), rows before it have 0; the lock
 * contact and the face distance came with version 2, `auto` distance — 3 (ADR-0024),
 * face recognition, eco mode and mask — 4 (recon В19); список удаления — из
 * `UserInfo.UserInfoDelCond` (30), а не `UserInfoDetail` (1500) — 5 (разведка В22);
 * порт RTSP для домофонии — 6 (шаг 175); предел разговора `talkTime` — 7 (шаг 176);
 * канал видео `Streaming/channels` — 8 (шаг 217).
 */
export const CAPABILITIES_READ_VERSION = 8;

/** A value of an enumerated setting the terminal offers — a row of `device_capability_options`. */
export type CapabilityOption =
  | { setting: 'verifyMode'; value: DeviceVerifyMode }
  | { setting: 'language'; value: DeviceLanguage }
  | { setting: 'faceDistance'; value: DeviceFaceDistance }
  | { setting: 'doorSensor' | 'exitButton' | 'lock'; value: DoorContactType }
  | RecognitionCapabilityOption;


/** Columns of `device_capabilities` besides the key and `read_at`. */
export type DeviceCapabilitiesRow = {
  firmwareVersion: string;
  maxPersons: number | null;
  maxCards: number | null;
  maxFaces: number | null;
  maxCardsPerPerson: number | null;
  templateNoFirst: number | null;
  templateNoLast: number | null;
  employeeNoMaxLength: number | null;
  nameMaxBytes: number | null;
  /** `YYYY-MM-DD` — a date without time, as `Valid` bounds are. */
  validMinDate: string | null;
  validMaxDate: string | null;
  userSearchPageSize: number | null;
  userDeleteBatchSize: number | null;
  faceMaxBytes: number | null;
  eventPageSize: number | null;
  supportsSerialNoSearch: boolean | null;
  supportsSubscribeEvent: boolean | null;
  subscribeSlots: number | null;
  supportsCaptureFace: boolean | null;
  supportsCaptureCard: boolean | null;
  supportsManualTime: boolean | null;
  supportsNtpTime: boolean | null;
  doorOpenDurationMin: number | null;
  doorOpenDurationMax: number | null;
  doorAlarmTimeoutMin: number | null;
  doorAlarmTimeoutMax: number | null;
  supportsShowName: boolean | null;
  /** Порт RTSP (`Security/adminAccesses`, шаг 175): видео домофонии; `null` — берётся 554. */
  rtspPort: number | null;
  /** Предел разговора, секунды (`VideoIntercom/operationTime`, `talkTime`, шаг 176); `null` — не сообщил. */
  talkTimeSeconds: number | null;
  /** Канал видео (`Streaming/channels`, шаг 217): RTSP и снимок звонящего; `null` — берётся 101. */
  videoChannel: number | null;
  /** `device_capability_options` — stored with the row, replaced with it. */
  options: CapabilityOption[];
  /** `device_capability_ranges` — the recognition numbers' bounds, stored and replaced the same way. */
  ranges: RecognitionCapabilityRange[];
};

/** The answers the row is built from; `null` — the terminal does not have the resource. */
export type CapabilityResources = {
  /** `/ISAPI/AccessControl/capabilities` (XML). */
  accessControl: XmlElement | null;
  /** `/ISAPI/AccessControl/UserInfo/capabilities` (JSON). */
  userInfo: unknown;
  /** `/ISAPI/AccessControl/CardInfo/capabilities` (JSON). */
  cardInfo: unknown;
  /** `/ISAPI/Intelligent/FDLib/capabilities` (JSON). */
  faceLibrary: unknown;
  /** `/ISAPI/AccessControl/UserRightWeekPlanCfg/capabilities` (JSON). */
  weekPlan: unknown;
  /** `/ISAPI/AccessControl/UserRightPlanTemplate/capabilities` (JSON). */
  planTemplate: unknown;
  /** `/ISAPI/AccessControl/AcsEvent/capabilities` (JSON). */
  acsEvent: unknown;
  /** `/ISAPI/Event/notification/subscribeEventCap` (XML). */
  subscribeEvent: XmlElement | null;
  /** `/ISAPI/AccessControl/DeployInfo/capabilities` (XML). */
  deployInfo: XmlElement | null;
  /** `/ISAPI/System/time/capabilities` (XML). */
  time: XmlElement | null;
  /** `/ISAPI/AccessControl/Door/param/1/capabilities` (XML). */
  door: XmlElement | null;
  /** `/ISAPI/AccessControl/AcsCfg/capabilities` (JSON). */
  acsCfg: unknown;
  /** `/ISAPI/AccessControl/CardReaderCfg/capabilities` (JSON). */
  cardReader: unknown;
  /** `/ISAPI/System/DeviceLanguage/capabilities` (XML). */
  language: XmlElement | null;
  /** `/ISAPI/AccessControl/Configuration/lockType/capabilities` (JSON) — контакт замка. */
  lockType?: unknown;
  /** `/ISAPI/AccessControl/FaceCompareCond/capabilities` (XML) — расстояние распознавания. */
  faceCompare?: XmlElement | null;
  /** `/ISAPI/AccessControl/IdentityTerminal/capabilities` (XML) — эко-режим. */
  identityTerminal?: XmlElement | null;
  /** `/ISAPI/AccessControl/maskDetection/capabilities` (JSON) — маска. */
  maskDetection?: unknown;
  /** `/ISAPI/Security/adminAccesses` (XML) — порты протоколов, среди них RTSP. */
  adminAccesses?: XmlElement | null;
  /** `/ISAPI/VideoIntercom/operationTime` (XML) — `talkTime`, предел разговора. */
  operationTime?: XmlElement | null;
  /** `/ISAPI/Streaming/channels` (XML) — каналы видео, среди них основной для домофонии. */
  streamingChannels?: XmlElement | null;
};

/**
 * Template numbers the firmware keeps for itself: 1 «access always» and
 * 2 «access never» (ADR-0011, п. 14). The terminal does not report them —
 * capabilities give only the range — so the fact from recon lives here, and
 * the row carries the result: the allocator (step 106) reads the row, not this.
 */
const FACTORY_TEMPLATE_NOS = 2;

/**
 * What the runtime cannot work without (state `unsupported`): people, the
 * template numbers they are given, and the event search by serial number —
 * the only way events are written (plan, «События устройств»). The names are
 * ISAPI resources: they go into the operator's message as they are.
 */
export function missingMandatoryFeatures(
  row: Pick<DeviceCapabilitiesRow, 'maxPersons' | 'templateNoFirst' | 'templateNoLast' | 'supportsSerialNoSearch'>,
): string[] {
  const missing: string[] = [];
  if (row.maxPersons === null) missing.push('UserInfo');
  if (row.templateNoFirst === null || row.templateNoLast === null) missing.push('UserRightPlanTemplate');
  if (row.supportsSerialNoSearch !== true) missing.push('AcsEvent');
  return missing;
}

export function parseDeviceCapabilities(firmwareVersion: string, sources: CapabilityResources): DeviceCapabilitiesRow {
  const flag = (name: string): boolean | null => {
    const text = sources.accessControl?.childText(name)?.trim();
    return text === undefined ? null : text === 'true';
  };

  const timeModes = optionList(sources.time?.child('timeMode')?.attribute('opt'));
  const openDuration = xmlRange(sources.door?.child('openDuration'));
  const alarmTimeout = xmlRange(sources.door?.child('magneticAlarmTimeout'));
  const recognition = recognitionCapabilities({
    cardReader: sources.cardReader,
    acsCfg: sources.acsCfg,
    maskDetection: sources.maskDetection ?? null,
    faceCompare: sources.faceCompare ?? null,
    identityTerminal: sources.identityTerminal ?? null,
  });

  return {
    firmwareVersion,
    maxPersons: positiveInt(at(sources.userInfo, 'UserInfo', 'maxRecordNum')),
    maxCards: positiveInt(at(sources.cardInfo, 'CardInfo', 'maxRecordNum')),
    maxFaces: positiveInt(at(sources.faceLibrary, 'FDRecordDataMaxNum')),
    maxCardsPerPerson: positiveInt(at(sources.cardInfo, 'CardInfo', 'numberPerPerson')),
    ...templateRange(sources),
    employeeNoMaxLength: positiveInt(at(sources.userInfo, 'UserInfo', 'employeeNo', '@max')),
    nameMaxBytes: positiveInt(at(sources.userInfo, 'UserInfo', 'name', '@max')),
    validMinDate: datePart(at(sources.userInfo, 'UserInfo', 'Valid', 'timeRangeBegin')),
    validMaxDate: datePart(at(sources.userInfo, 'UserInfo', 'Valid', 'timeRangeEnd')),
    userSearchPageSize: positiveInt(at(sources.userInfo, 'UserInfo', 'UserInfoSearchCond', 'maxResults', '@max')),
    // Пачка `UserInfo/Delete` — чем драйвер удаляет людей (разведка В22); `UserInfoDetail/Delete`
    // (1500) остаётся только для `mode: all`.
    userDeleteBatchSize: positiveInt(at(sources.userInfo, 'UserInfo', 'UserInfoDelCond', 'EmployeeNoList', 'maxSize')),
    // Not reported by F-KD-3323PMC (recon В10: the limit was found by trial).
    // Without it the face profile's own budget holds (TERMINAL_FACE_PROFILE,
    // step 114); a reported limit could only lower it.
    faceMaxBytes: null,
    eventPageSize: positiveInt(at(sources.acsEvent, 'AcsEvent', 'AcsEventCond', 'maxResults', '@max')),
    // beginSerialNo works only with endSerialNo (ADR-0011, п. 7): both must be there.
    supportsSerialNoSearch:
      sources.acsEvent === null
        ? null
        : at(sources.acsEvent, 'AcsEvent', 'AcsEventCond', 'beginSerialNo') !== undefined &&
          at(sources.acsEvent, 'AcsEvent', 'AcsEventCond', 'endSerialNo') !== undefined,
    supportsSubscribeEvent: sources.subscribeEvent !== null,
    subscribeSlots: positiveInt(Number(sources.deployInfo?.child('DeployList')?.attribute('size'))),
    supportsCaptureFace: flag('isSupportCaptureFace'),
    supportsCaptureCard: flag('isSupportCaptureCardInfo'),
    supportsManualTime: timeModes === null ? null : timeModes.includes('manual'),
    supportsNtpTime: timeModes === null ? null : timeModes.includes('NTP'),
    doorOpenDurationMin: openDuration.min,
    doorOpenDurationMax: openDuration.max,
    doorAlarmTimeoutMin: alarmTimeout.min,
    doorAlarmTimeoutMax: alarmTimeout.max,
    supportsShowName: sources.acsCfg === null ? null : at(sources.acsCfg, 'AcsCfg', 'showName') !== undefined,
    rtspPort: rtspPort(sources.adminAccesses ?? null),
    talkTimeSeconds: talkTimeSeconds(sources.operationTime ?? null),
    videoChannel: videoChannel(sources.streamingChannels ?? null),
    options: [...settingOptions(sources), ...recognition.options],
    ranges: recognition.ranges,
  };
}

/**
 * The enumerated settings' values the terminal offers (step 121), only those
 * of the shared lists: the terminal lists ~80 verify modes, most for
 * fingerprints and irises it does not have.
 */
function settingOptions(sources: CapabilityResources): CapabilityOption[] {
  const options: CapabilityOption[] = [];
  // JSON capabilities give the list as `{"@opt": "a,b"}`, as a bare "a,b" string, or as an array.
  const verifyModes = jsonOptions(at(sources.cardReader, 'CardReaderCfg', 'defaultVerifyMode'));
  for (const mode of DEVICE_VERIFY_MODES) if (verifyModes.includes(mode)) options.push({ setting: 'verifyMode', value: mode });

  const languages = optionList(sources.language?.child('language')?.attribute('opt')) ?? [];
  for (const language of DEVICE_LANGUAGES) if (languages.includes(language)) options.push({ setting: 'language', value: language });

  for (const [setting, field] of [
    ['doorSensor', 'magneticType'],
    ['exitButton', 'openButtonType'],
  ] as const) {
    const values = optionList(sources.door?.child(field)?.attribute('opt')) ?? [];
    const ours = new Set(values.flatMap((value) => doorContactFromIsapi(setting, value) ?? []));
    // В порядке нашего списка: у датчика названия терминала обратные (door-contacts.ts).
    for (const value of DOOR_CONTACT_TYPES) if (ours.has(value)) options.push({ setting, value });
  }

  // Ours of the terminal's `auto,0.5,1,1.5,2`.
  const distances = optionList(sources.faceCompare?.child('maxDistance')?.attribute('opt')) ?? [];
  for (const distance of DEVICE_FACE_DISTANCES) if (distances.includes(distance)) options.push({ setting: 'faceDistance', value: distance });

  const locks = new Set(jsonOptions(at(sources.lockType, 'LockTypeCap', 'status')).flatMap((value) => doorContactFromIsapi('lock', value) ?? []));
  for (const value of DOOR_CONTACT_TYPES) if (locks.has(value)) options.push({ setting: 'lock', value });
  return options;
}

function jsonOptions(value: unknown): string[] {
  const list = typeof value === 'object' && value !== null && !Array.isArray(value) ? at(value, '@opt') : value;
  if (typeof list === 'string') return list.split(',').map((option) => option.trim());
  if (Array.isArray(list)) return list.filter((option): option is string => typeof option === 'string');
  return [];
}

/**
 * One number serves both the week plan and the template (ADR-0011, п. 14):
 * the usable range is where the two ranges overlap, minus the factory ones.
 */
function templateRange(sources: CapabilityResources): Pick<DeviceCapabilitiesRow, 'templateNoFirst' | 'templateNoLast'> {
  const template = jsonRange(at(sources.planTemplate, 'UserRightPlanTemplate', 'templateNo'));
  const plan = jsonRange(at(sources.weekPlan, 'UserRightWeekPlanCfg', 'planNo'));
  if (template === null || plan === null) return { templateNoFirst: null, templateNoLast: null };
  const first = Math.max(template.min, plan.min, FACTORY_TEMPLATE_NOS + 1);
  const last = Math.min(template.max, plan.max);
  if (first > last) return { templateNoFirst: null, templateNoLast: null };
  return { templateNoFirst: first, templateNoLast: last };
}

export function parseRecordCounts(sources: {
  userInfo: unknown;
  cardInfo: unknown;
  faceLibrary: unknown;
}): DeviceRecordCounts {
  // FDLib/Count lists every library; the visible-light one (`blackFD`, FDID 1)
  // holds the faces we upload — the infrared library is the terminal's own.
  const libraries = at(sources.faceLibrary, 'FDRecordDataInfo');
  const visible = Array.isArray(libraries)
    ? libraries.find((library) => at(library, 'faceLibType') === 'blackFD')
    : undefined;
  return {
    persons: nonNegativeInt(at(sources.userInfo, 'UserInfoCount', 'userNumber')),
    cards: nonNegativeInt(at(sources.cardInfo, 'CardInfoCount', 'cardNumber')),
    faces: nonNegativeInt(at(visible, 'recordDataNumber')),
  };
}

/** Walks a JSON path; anything unexpected is `undefined`, not an exception. */
function at(value: unknown, ...path: string[]): unknown {
  let current = value;
  for (const key of path) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function positiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

function nonNegativeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function jsonRange(value: unknown): { min: number; max: number } | null {
  const min = at(value, '@min');
  const max = at(value, '@max');
  if (typeof min !== 'number' || typeof max !== 'number' || !Number.isInteger(min) || !Number.isInteger(max)) return null;
  return { min, max };
}

/**
 * Порт строки `RTSP` в `AdminAccessProtocolList` (разведка 173: 554; у RTSP
 * нет `enabled` — порт открыт всегда).
 */
function rtspPort(list: XmlElement | null): number | null {
  const entry = list?.childrenNamed('AdminAccessProtocol').find((item) => item.childText('protocol')?.trim().toUpperCase() === 'RTSP');
  const text = entry?.childText('portNo')?.trim();
  if (text === undefined || !/^\d+$/.test(text)) return null;
  const port = Number(text);
  return port >= 1 && port <= 65535 ? port : null;
}

/**
 * `<talkTime min="30" max="300">90</talkTime>` (разведка 173, `intercom/read/operationTime.xml`):
 * значение, а не границы — столько терминал держит разговор. Вне 1…3600 — `null` (CHECK колонки).
 */
function talkTimeSeconds(operationTime: XmlElement | null): number | null {
  const text = operationTime?.childText('talkTime')?.trim();
  if (text === undefined || !/^\d+$/.test(text)) return null;
  const seconds = Number(text);
  return seconds >= 1 && seconds <= 3600 ? seconds : null;
}

/**
 * Первый включённый канал с включённым видео H.264 (разведка 173,
 * `intercom/read/streaming-channels.xml`: 101 и 102, оба 1280×720 со звуком —
 * берётся 101, основной). Хаб не перекодирует: другой кодек браузеру не отдать.
 * Номер вне 1…65535 или не число — пропуск.
 */
function videoChannel(list: XmlElement | null): number | null {
  for (const channel of list?.childrenNamed('StreamingChannel') ?? []) {
    const id = channel.childText('id')?.trim();
    if (id === undefined || !/^\d{1,5}$/.test(id)) continue;
    const number = Number(id);
    if (number < 1 || number > 65535) continue;
    if (channel.childText('enabled')?.trim() === 'false') continue;
    const video = channel.child('Video');
    if (!video || video.childText('enabled')?.trim() === 'false') continue;
    if (video.childText('videoCodecType')?.trim().toUpperCase() !== 'H.264') continue;
    return number;
  }
  return null;
}

/** `<openDuration min="1" max="255"/>`. */
function xmlRange(element: XmlElement | undefined): { min: number | null; max: number | null } {
  const parse = (text: string | undefined): number | null => {
    if (text === undefined || !/^\d+$/.test(text.trim())) return null;
    return Number(text);
  };
  return { min: parse(element?.attribute('min')), max: parse(element?.attribute('max')) };
}

function optionList(opt: string | undefined): string[] | null {
  return opt === undefined ? null : opt.split(',').map((option) => option.trim());
}

/** `2037-12-31T23:59:59` → `2037-12-31`. */
function datePart(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value);
  return match ? match[1]! : null;
}

/**
 * A resource the device does not have answers 404 / `notSupport` (recon В1);
 * for an optional resource that is "no", not a failed connect.
 */
function isMissing(error: unknown): boolean {
  return (
    error instanceof IsapiError &&
    error.kind === 'status' &&
    (error.subStatusCode === 'notSupport' || error.httpStatus === 404 || error.httpStatus === 501)
  );
}

async function optional<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

type Get = (path: string) => ReturnType<IsapiClient['request']>;

function getter(client: IsapiClient, signal: AbortSignal | undefined): Get {
  return (path) => client.request({ method: 'GET', path, signal });
}

/**
 * Nineteen GETs, one at a time, as one lane task. `?format=json` on the JSON
 * resources always (ADR-0011, п. 2).
 */
export async function readDeviceCapabilities(
  client: IsapiClient,
  firmwareVersion: string,
  signal?: AbortSignal,
): Promise<DeviceCapabilitiesRow> {
  const get = getter(client, signal);
  const xml = (path: string) => optional(async () => (await get(path)).xml());
  const json = (path: string) => optional(async () => (await get(path)).json());

  const accessControl = await xml('/ISAPI/AccessControl/capabilities');
  const userInfo = await json('/ISAPI/AccessControl/UserInfo/capabilities?format=json');
  const cardInfo = await json('/ISAPI/AccessControl/CardInfo/capabilities?format=json');
  const faceLibrary = await json('/ISAPI/Intelligent/FDLib/capabilities?format=json');
  const weekPlan = await json('/ISAPI/AccessControl/UserRightWeekPlanCfg/capabilities?format=json');
  const planTemplate = await json('/ISAPI/AccessControl/UserRightPlanTemplate/capabilities?format=json');
  const acsEvent = await json('/ISAPI/AccessControl/AcsEvent/capabilities?format=json');
  const subscribeEvent = await xml('/ISAPI/Event/notification/subscribeEventCap');
  const deployInfo = await xml('/ISAPI/AccessControl/DeployInfo/capabilities');
  const time = await xml('/ISAPI/System/time/capabilities');
  const door = await xml('/ISAPI/AccessControl/Door/param/1/capabilities');
  const acsCfg = await json('/ISAPI/AccessControl/AcsCfg/capabilities?format=json');
  const cardReader = await json('/ISAPI/AccessControl/CardReaderCfg/capabilities?format=json');
  const language = await xml('/ISAPI/System/DeviceLanguage/capabilities');
  const lockType = await json('/ISAPI/AccessControl/Configuration/lockType/capabilities?format=json');
  const faceCompare = await xml('/ISAPI/AccessControl/FaceCompareCond/capabilities');
  const identityTerminal = await xml('/ISAPI/AccessControl/IdentityTerminal/capabilities');
  const maskDetection = await json('/ISAPI/AccessControl/maskDetection/capabilities?format=json');
  const adminAccesses = await xml('/ISAPI/Security/adminAccesses');
  const operationTime = await xml('/ISAPI/VideoIntercom/operationTime');
  const streamingChannels = await xml('/ISAPI/Streaming/channels');

  return parseDeviceCapabilities(firmwareVersion, {
    accessControl,
    userInfo,
    cardInfo,
    faceLibrary,
    weekPlan,
    planTemplate,
    acsEvent,
    subscribeEvent,
    deployInfo,
    time,
    door,
    acsCfg,
    cardReader,
    language,
    lockType,
    faceCompare,
    identityTerminal,
    maskDetection,
    adminAccesses,
    operationTime,
    streamingChannels,
  });
}

/** Three GETs: what is on the terminal now — for the counter check on connect. */
export async function readRecordCounts(client: IsapiClient, signal?: AbortSignal): Promise<DeviceRecordCounts> {
  const get = getter(client, signal);
  const json = (path: string) => optional(async () => (await get(path)).json());
  const userInfo = await json('/ISAPI/AccessControl/UserInfo/Count?format=json');
  const cardInfo = await json('/ISAPI/AccessControl/CardInfo/Count?format=json');
  const faceLibrary = await json('/ISAPI/Intelligent/FDLib/Count?format=json');
  return parseRecordCounts({ userInfo, cardInfo, faceLibrary });
}
