/**
 * Fake ISAPI device for tests (stage2 plan, «Тестирование»; ADR-0011, ADR-0012).
 *
 * `Bun.serve` on port 0 that behaves like the iFlow F-KD-3323PMC where it
 * matters to the transport:
 * - real digest (MD5, `qop="auth"`, `opaque=""`, no `algorithm`), checked with
 *   node:crypto directly — independently of digest.ts, so a bug there cannot
 *   hide itself;
 * - a nonce lives ~3 s from issue; an expired one gets 401 WITHOUT
 *   `WWW-Authenticate` (ADR-0011, п. 1), and such refusals never count toward
 *   the lock (recon В2);
 * - after N wrong signatures in a row the client is locked out;
 * - read-only answers come from the step 85 samples, with the same lying
 *   `Content-Type`; unknown resources are 404 `notSupport`.
 *
 * State: the clock (`System/time` read and write, step 97), the event log
 * (`AcsEvent` search, step 100) with its stream (step 101) and `AcsCfg` with
 * the pictures it sends after events (step 102), people, week plans and templates
 * (`accessRights`, step 110 — fake-isapi-access-rights.ts), their cards (step 113)
 * and faces (step 114), the door and terminal parameters — `Door/param/1`,
 * `CardReaderCfg/1`, `DeviceLanguage` (step 121). Other steps register their
 * own routes with `route()`.
 *
 * Rule 9 of AGENTS.md, «Устройства»: a test starts its own device and stops it
 * in `afterAll` — `stop()` also cuts open streams, an unclosed streaming
 * `fetch` hangs the `bun test` thread.
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import type { DigestCredentials } from '../modules/devices/isapi/digest';
import type { IsapiEndpoint } from '../modules/devices/isapi/isapi-client';
import {
  formatDeviceTimeZone,
  formatIsapiDateTime,
  parseDeviceTimeZone,
  parseIsapiDateTime,
  wallClockToInstant,
} from '../modules/devices/isapi/time';
import { parseXml, serializeXml } from '../modules/devices/isapi/xml';
import { serverUtcOffsetMinutes } from '../modules/devices/runtime/device-time';
import { FakeAccessRights } from './fake-isapi-access-rights';
import { FakeIntercomTerminal } from './fake-isapi-intercom';

const SAMPLES_DIR = join(import.meta.dir, '../../../../docs/iflow/recon/F-KD-3323PMC-V4.48.40');

/**
 * Read-only resources answered from the step 85 samples (read.log.md there
 * maps each sample to its request). Only what does not depend on device
 * state: counts, searches, plans 1–2 and the event totals belong to the
 * steps that give the fake people, templates and events.
 */
export const FAKE_SAMPLE_ROUTES: Readonly<Record<string, string>> = {
  '/ISAPI/System/deviceInfo': 'system/deviceInfo.xml',
  '/ISAPI/System/capabilities': 'system/capabilities.xml',
  '/ISAPI/System/time': 'system/time.xml',
  '/ISAPI/System/time/capabilities': 'system/time-capabilities.xml',
  '/ISAPI/System/time/ntpServers': 'system/time-ntpServers.xml',
  '/ISAPI/System/Network/interfaces': 'system/network-interfaces.xml',
  '/ISAPI/System/Network/interfaces/1/ipAddress': 'system/network-interface1-ipAddress.xml',
  '/ISAPI/System/Network/capabilities': 'system/network-capabilities.xml',
  '/ISAPI/Security/capabilities': 'system/security-capabilities.xml',
  '/ISAPI/System/DeviceLanguage': 'system/deviceLanguage.xml',
  '/ISAPI/System/DeviceLanguage/capabilities': 'system/deviceLanguage-capabilities.xml',
  '/ISAPI/AccessControl/capabilities': 'acs/capabilities.xml',
  '/ISAPI/AccessControl/AcsCfg': 'acs/acsCfg.json',
  '/ISAPI/AccessControl/AcsCfg/capabilities': 'acs/acsCfg-capabilities.json',
  '/ISAPI/AccessControl/AcsWorkStatus': 'acs/acsWorkStatus.json',
  '/ISAPI/AccessControl/DeployInfo': 'acs/deployInfo.xml',
  '/ISAPI/AccessControl/DeployInfo/capabilities': 'acs/deployInfo-capabilities.xml',
  '/ISAPI/AccessControl/UserInfo/capabilities': 'users/capabilities.json',
  '/ISAPI/AccessControl/UserInfoDetail/Delete/capabilities': 'users/delete-capabilities.json',
  '/ISAPI/AccessControl/ClearPlansCfg/capabilities': 'users/clearPlansCfg-capabilities.json',
  '/ISAPI/AccessControl/CardInfo/capabilities': 'cards/capabilities.json',
  '/ISAPI/AccessControl/CaptureCardInfo/capabilities': 'cards/captureCardInfo-capabilities.json',
  '/ISAPI/AccessControl/Configuration/RFCardCfg/capabilities': 'cards/rfCardCfg-capabilities.json',
  '/ISAPI/AccessControl/Configuration/NFCCfg/capabilities': 'cards/nfcCfg-capabilities.json',
  '/ISAPI/AccessControl/NFCMgr/NFCEncryptionParams/capabilities': 'cards/nfcEncryptionParams-capabilities.json',
  '/ISAPI/AccessControl/M1CardEncryptCfg/capabilities': 'cards/m1CardEncryptCfg-capabilities.xml',
  '/ISAPI/Intelligent/FDLib': 'faces/fdlib.json',
  '/ISAPI/Intelligent/FDLib/capabilities': 'faces/fdlib-capabilities.json',
  '/ISAPI/AccessControl/FaceRecognizeMode': 'faces/faceRecognizeMode.json',
  '/ISAPI/AccessControl/FaceRecognizeMode/capabilities': 'faces/faceRecognizeMode-capabilities.json',
  '/ISAPI/AccessControl/CaptureFaceData/capabilities': 'faces/captureFaceData-capabilities.xml',
  '/ISAPI/AccessControl/UserRightWeekPlanCfg/capabilities': 'plans/weekPlan-capabilities.json',
  '/ISAPI/AccessControl/UserRightPlanTemplate/capabilities': 'plans/template-capabilities.json',
  '/ISAPI/AccessControl/UserRightHolidayGroupCfg/capabilities': 'plans/holidayGroup-capabilities.json',
  '/ISAPI/AccessControl/AcsEvent/capabilities': 'events/acsEvent-capabilities.json',
  '/ISAPI/AccessControl/AcsEventTotalNum/capabilities': 'events/acsEventTotalNum-capabilities.json',
  '/ISAPI/AccessControl/AcsEvent/StorageCfg': 'events/storageCfg.json',
  '/ISAPI/AccessControl/AcsEvent/StorageCfg/capabilities': 'events/storageCfg-capabilities.json',
  '/ISAPI/AccessControl/EventOptimizationCfg': 'events/eventOptimizationCfg.json',
  '/ISAPI/Event/notification/subscribeEventCap': 'events/subscribeEventCap.xml',
  '/ISAPI/Event/notification/httpHosts/capabilities': 'events/httpHosts-capabilities.xml',
  '/ISAPI/AccessControl/Door/param/1': 'door/param-1.xml',
  '/ISAPI/AccessControl/Door/param/1/capabilities': 'door/param-1-capabilities.xml',
  '/ISAPI/AccessControl/Configuration/lockType/capabilities': 'door/lockType-capabilities.json',
  '/ISAPI/AccessControl/FaceCompareCond/capabilities': 'door/faceCompareCond-capabilities.xml',
  '/ISAPI/AccessControl/IdentityTerminal/capabilities': 'door/identityTerminal-capabilities.xml',
  '/ISAPI/AccessControl/maskDetection/capabilities': 'door/maskDetection-capabilities.json',
  '/ISAPI/AccessControl/RemoteControl/door/capabilities': 'door/remoteControl-capabilities.xml',
  '/ISAPI/AccessControl/CardReaderCfg/1': 'door/cardReaderCfg-1.json',
  '/ISAPI/AccessControl/CardReaderCfg/capabilities': 'door/cardReaderCfg-capabilities.json',
  '/ISAPI/AccessControl/Configuration/lockType': 'door/lockType.json',
  '/ISAPI/AccessControl/VerifyWeekPlanCfg/1': 'door/verifyWeekPlan-1.json',
  '/ISAPI/AccessControl/VerifyPlanTemplate/1': 'door/verifyPlanTemplate-1.json',
  '/ISAPI/AccessControl/CardReaderPlan/1': 'door/cardReaderPlan-1.json',
};

/** FDLib without `?format=json` is 404 `notSupport` on the terminal (recon В1). */
const FORMAT_JSON_REQUIRED = new Set(['/ISAPI/Intelligent/FDLib']);

/** Объекты карт (разведка В20): типы, NFC, шифрование NFC, шифрование M1 — в этом порядке. */
const CARD_PATHS = [
  '/ISAPI/AccessControl/Configuration/RFCardCfg',
  '/ISAPI/AccessControl/Configuration/NFCCfg',
  '/ISAPI/AccessControl/NFCMgr/NFCEncryptionParams',
  '/ISAPI/AccessControl/M1CardEncryptCfg',
] as const;

export type FakeCardSettings = {
  cardTypes: Record<string, boolean>;
  nfc: boolean;
  nfcEncryption: boolean;
  m1Encrypt: { enable: string; sectionID: string };
};

function initialCards() {
  return {
    rfCard: (JSON.parse(sample('cards/rfCardCfg.json')) as { RFCardCfg: Record<string, unknown>[] }).RFCardCfg,
    nfc: (JSON.parse(sample('cards/nfcCfg.json')) as { NFCCfg: Record<string, unknown> }).NFCCfg,
    nfcEncryption: JSON.parse(sample('cards/nfcEncryptionParams.json')) as Record<string, unknown>,
    m1Encrypt: parseXml(sample('cards/m1CardEncryptCfg.xml')),
  };
}

// Read once per test process: several devices and many requests share them.
const sampleCache = new Map<string, string>();

function sample(name: string): string {
  let text = sampleCache.get(name);
  if (text === undefined) {
    text = readFileSync(join(SAMPLES_DIR, name), 'utf8');
    // Recon replaced secrets with a literal `<redacted>` — in XML that is an
    // unclosed tag (door/param-1.xml, superPassword). The fake answers an
    // empty value instead: it has no secret to give and must stay parseable.
    if (name.endsWith('.xml')) text = text.replaceAll('<redacted>', '');
    sampleCache.set(name, text);
  }
  return text;
}

// The exact body the terminal sends for an unknown resource (faces/fdlib.alt.xml).
const NOT_SUPPORT_XML = `<?xml version="1.0" encoding="UTF-8"?>
<ResponseStatus version="1.0" xmlns="http://www.hikvision.com/ver10/XMLSchema">
<requestURL></requestURL>
<statusCode>4</statusCode>
<statusString>Invalid Operation</statusString>
<subStatusCode>notSupport</subStatusCode>
<errorCode>1073741825</errorCode>
<errorMsg>notSupport</errorMsg>
</ResponseStatus>
`;

// A successful write, as the terminal answers it (write/door-full-same.xml).
const OK_XML = `<?xml version="1.0" encoding="UTF-8"?>
<ResponseStatus version="1.0" xmlns="http://www.hikvision.com/ver10/XMLSchema">
<requestURL></requestURL>
<statusCode>1</statusCode>
<statusString>OK</statusString>
<subStatusCode>ok</subStatusCode>
</ResponseStatus>
`;

// Второй `TwoWayAudio/open` при открытом канале (разведка 173, Д12, intercom/talk/open-second.xml).
const TALK_BUSY_XML = sample('intercom/talk/open-second.xml');

/** Звук оператора (шаг 176): тело читается потоком, мимо общего разбора запроса. */
const TALK_AUDIO_PATH = '/ISAPI/System/TwoWayAudio/channels/1/audioData';

// «Reboot Required» — a success that takes effect after a restart (ADR-0012, п. 7).
const REBOOT_REQUIRED_XML = `<?xml version="1.0" encoding="UTF-8"?>
<ResponseStatus version="1.0" xmlns="http://www.hikvision.com/ver10/XMLSchema">
<requestURL></requestURL>
<statusCode>7</statusCode>
<statusString>Reboot Required</statusString>
<subStatusCode>rebootRequired</subStatusCode>
</ResponseStatus>
`;

// An invalid field value. The exact answer of the terminal to a bad `System/time`
// was not recorded (recon wrote only valid ones); the shape is the one of the
// ISAPI spec, and only "a refusal" matters to the tests.
const BAD_XML_CONTENT_XML = `<?xml version="1.0" encoding="UTF-8"?>
<ResponseStatus version="1.0" xmlns="http://www.hikvision.com/ver10/XMLSchema">
<requestURL></requestURL>
<statusCode>6</statusCode>
<statusString>Invalid Content</statusString>
<subStatusCode>badXmlContent</subStatusCode>
</ResponseStatus>
`;

// `AcsEvent` without `major`/`minor` (recon behavior.log.md, В4).
const MESSAGE_PARAMETERS_LACK_JSON = JSON.stringify({
  statusCode: 6,
  statusString: 'Invalid Content',
  subStatusCode: 'MessageParametersLack',
  errorCode: 1610612761,
  errorMsg: 'The message parameter is missing',
});

/** JSON resources come as `application/xml` from the terminal (ADR-0011, п. 2). */
function jsonResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'application/xml' } });
}

function xmlResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'application/xml' } });
}

/** 404 `notSupport`, as the terminal answers a resource it does not have. */
export function notSupportResponse(): Response {
  return new Response(NOT_SUPPORT_XML, { status: 404, headers: { 'Content-Type': 'application/xml' } });
}

/**
 * 400 `deployExceedMax`: a second subscription from an address that already
 * holds one (stream/subscribe-second-same-ip.xml; ADR-0011, п. 8).
 */
export function deployExceedMaxResponse(): Response {
  const body = readFileSync(join(SAMPLES_DIR, 'stream/subscribe-second-same-ip.xml'), 'utf8');
  return new Response(body, { status: 400, headers: { 'Content-Type': 'application/xml' } });
}

/**
 * The terminal's `Content-Type` does not follow the body (ADR-0011, п. 2):
 * an XML resource asked with `?format=json` comes as `application/json`.
 * Reproduced so the client's "format by the first byte" is exercised.
 */
function lyingContentType(body: string, url: URL): string {
  if (body.trimStart().startsWith('<')) {
    return url.searchParams.get('format') === 'json' ? 'application/json' : 'application/xml';
  }
  return 'application/json';
}

export type FakeIsapiRequest = {
  method: string;
  url: URL;
  body: Uint8Array;
  /** Fires when the client closes the connection before the answer (step 219). */
  signal: AbortSignal;
  text(): string;
  json<T = unknown>(): T;
};

/** Handler of an authenticated request. Registered with `route()`. */
export type FakeIsapiHandler = (request: FakeIsapiRequest) => Response | Promise<Response>;

/**
 * - `delay`  — answer `ms` later (a slow terminal; the client's timeout fires);
 * - `busy`   — 503 without a body. What the terminal itself sends when busy was
 *              not observed in recon, so no ResponseStatus is made up;
 * - `drop`   — the handler RUNS (a write is applied), then the connection is
 *              reset without an answer: the "was it applied?" case of class e.
 *              Bun's automatic replay of the request is dropped too and also
 *              runs the handler — a dropped write may be applied twice.
 */
export type FakeIsapiFault = { kind: 'delay'; ms: number } | { kind: 'busy' } | { kind: 'drop' };

export type FakeIsapiFaultMatch = {
  method?: string;
  /** Path without query: exact string or a pattern. */
  path?: string | RegExp;
  /** How many requests it hits; unlimited by default (until `clearFaults`). */
  times?: number;
  /** Matching requests let through before it starts hitting — "the second page fails". */
  skip?: number;
};

/**
 * - `none`         — no `Authorization`: 401 with a challenge (the handshake);
 * - `expiredNonce` — unknown or expired nonce: 401 with NO challenge;
 * - `wrong`        — bad signature (password, login, uri): 401 with a challenge, counts toward the lock;
 * - `locked`       — refused during a lockout, whatever the signature;
 * - `ok`           — authenticated; the handler (or a fault) answered.
 */
export type FakeIsapiAuthOutcome = 'none' | 'expiredNonce' | 'wrong' | 'locked' | 'ok';

export type FakeIsapiRequestRecord = {
  method: string;
  /** Request target as received, query included. */
  path: string;
  auth: FakeIsapiAuthOutcome;
  /** HTTP status sent, or `dropped` for the `drop` fault. */
  status: number | 'dropped';
  fault?: FakeIsapiFault['kind'];
  /** Kept for assertions on what the server sent; the journal is never logged. */
  body: Uint8Array;
};

/**
 * The terminal's clock (step 97): `skewMs` from the host clock (plus — ahead),
 * the POSIX zone string as `System/time` carries it, the mode.
 */
export type FakeIsapiClock = { skewMs: number; timeZone: string; timeMode: string };

/**
 * The door after remote commands (step 120): `open` is a pulse — the lock
 * opens for its time and the mode stays; `alwaysOpen` / `alwaysClose` hold
 * until `close`.
 */
export type FakeDoorMode = 'normal' | 'alwaysOpen' | 'alwaysClose';

/**
 * What the fake does with a new IP address (step 123; recon В15 is not
 * answered — the live terminal's behaviour is step 129's):
 * - `move`   — answers OK and then listens on the new address only, same port;
 * - `stay`   — answers OK and stays where it is (the address did not apply);
 * - `vanish` — answers OK and stops listening anywhere (the operator has to go and look);
 * - `drop`   — moves without answering: the connection is cut mid-request, as
 *   when the terminal changes its address before the response leaves.
 */
export type FakeNetworkMove = 'move' | 'stay' | 'vanish' | 'drop';

/** `RemoteControlDoor.cmd` → the terminal's own event, major 3 (event-codes.md: 0x400–0x403). */
const DOOR_COMMAND_EVENTS: Readonly<Record<string, number>> = {
  open: 0x400,
  close: 0x401,
  alwaysOpen: 0x402,
  alwaysClose: 0x403,
};

/**
 * Who is at the terminal when the server asks it to capture (step 124):
 * `face` — the picture its camera takes, `card` — the number of the card
 * presented; `null` — nobody. They show up `afterMs` after the request: the
 * terminal holds it until then (recon В9, В16).
 */
export type FakeCapturePresence = {
  face: Uint8Array | null;
  card: string | null;
  afterMs: number;
  /**
   * Step 219 (recon В22): `silent` — the line is gone, no answer at all until
   * the client lets go; `busy` — the terminal is in another capture and
   * refuses at once (face 400 XML, card 404 JSON `deviceBusy`).
   */
  line?: 'silent' | 'busy';
};

/** A capture refused because the terminal is in another one (recon `capture/busy.*`). */
const CAPTURE_BUSY_XML = sample('capture/busy.xml');
const CAPTURE_BUSY_JSON = sample('capture/busy.json');
/** The end of the card window, nobody presented a card (recon `capture/card-window.json`, 404). */
const CARD_WINDOW_END_JSON = sample('capture/card-window.json');

/** The answer of a face capture nobody came to (recon `capture/face-response.xml`, 400). */
const CAPTURE_TIMEOUT_XML = `<?xml version="1.0" encoding="UTF-8"?>
<ResponseStatus version="1.0" xmlns="http://www.hikvision.com/ver10/XMLSchema">
<requestURL></requestURL>
<statusCode>3</statusCode>
<statusString>Device Error</statusString>
<subStatusCode>captureTimeout</subStatusCode>
<errorCode>805330944</errorCode>
<errorMsg>cancelFlag</errorMsg>
</ResponseStatus>
`;

/** `deviceInfo` fields a test may change — a replaced terminal has another serial. */
export type FakeIsapiIdentity = Partial<Record<'serialNumber' | 'macAddress' | 'model' | 'firmwareVersion', string>>;

/**
 * One entry of the terminal's event log. `time` is the instant; the search
 * writes it with the offset of the fake's zone, as the terminal does
 * (`2026-08-19T15:54:04+03:00`). The optional fields are the `InfoList` ones.
 */
export type FakeAcsEvent = {
  serialNo: number;
  major: number;
  minor: number;
  time: Date;
  employeeNoString?: string;
  name?: string;
  cardNo?: string;
  currentVerifyMode?: string;
  attendanceStatus?: string;
  doorNo?: number;
  cardReaderNo?: number;
};

/**
 * What a test adds: the serial number is the log's next one; the time — the
 * terminal's clock by default. `picture` — the terminal took one (a face at
 * the camera): sent in the stream after the event while `AcsCfg.uploadVerificationPic`
 * is on (recon `stream-pictures.log.md`); never in the log search.
 */
export type FakeAcsEventInput = Omit<FakeAcsEvent, 'serialNo' | 'time'> & { time?: Date; picture?: Uint8Array };

/** `AcsEvent` pages are at most this long, whatever `maxResults` asks (recon В4). */
export const FAKE_ACS_EVENT_PAGE_LIMIT = 30;

/** The terminal's upper bound of `endSerialNo` (AcsEvent capabilities). */
const ACS_EVENT_MAX_SERIAL = 3_000_000_000;

export type FakeIsapiDeviceOptions = {
  credentials?: DigestCredentials;
  /** F-KD-3323PMC: ~3 s from issue, use does not extend it (recon В2). */
  nonceTtlMs?: number;
  /**
   * Consecutive wrong signatures before the lock. Hikvision documents ~5 and
   * ~30 min; recon deliberately did not try it on the live terminal
   * (ADR-0011, «Что осталось открытым»), so these are the plan's figures.
   */
  lockAfterFailures?: number;
  lockoutMs?: number;
  identity?: FakeIsapiIdentity;
  /**
   * By default the clock agrees with the host and the zone is the host's
   * current offset: a test that is not about time sees no correction.
   */
  clock?: Partial<FakeIsapiClock>;
  /**
   * Serve HTTPS with this certificate (testing/self-signed-certificate.ts) —
   * the terminal's default channel (ADR-0011, п. 4). HTTP when absent.
   */
  tls?: { cert: string; key: string };
  /**
   * Heartbeat period of the event stream. By default — what the subscription
   * asked (`heartbeat` seconds); tests make it short instead of waiting 10 s.
   */
  streamHeartbeatMs?: number;
  /** Port to listen on; 0 (any free one) by default — tests always take 0, `dev:devices` a fixed one. */
  port?: number;
  /** Адрес прослушивания. По умолчанию 127.0.0.1; нагрузка SIP сажает терминалы на 127.0.0.2 и дальше. */
  host?: string;
  /**
   * Фейковый RTSP-сервер терминала (`startFakeRtspServer`, шаг 174): его порт
   * уходит в `Security/adminAccesses` строкой `RTSP` (шаг 175). Без него — 554
   * из образца разведки.
   */
  rtsp?: { readonly port: number };
  /**
   * `talkTime` в `VideoIntercom/operationTime` (шаг 176): у терминала 90 (30–300);
   * тесты ставят 1–2 с, чтобы не ждать предела разговора.
   */
  talkTimeSeconds?: number;
};

/** The boundary F-KD-3323PMC uses for its streams (recon В5). */
const STREAM_BOUNDARY = 'MIME_boundary';

/** One open `subscribeEvent` stream. */
type Subscriber = {
  controller: ReadableStreamDefaultController<Uint8Array>;
  heartbeat: ReturnType<typeof setInterval> | null;
};

export const DEFAULT_CREDENTIALS: DigestCredentials = { login: 'admin', password: 'Fake-Passw0rd-89' };

/**
 * Resets the connection without an answer, at once: a body stream that fails
 * before its first byte makes Bun abort the socket, so no status line goes
 * out — the client sees a network error, as with the real terminal cutting an
 * oversized upload (recon В10). (`server.timeout()` would close it only on
 * Bun's ~4 s timer tick — past the nonce lifetime.) `error()` without a
 * reason: with one, Bun reports it as an uncaught error of the test.
 */
function dropConnection(): Response {
  return new Response(
    new ReadableStream({
      pull(controller) {
        controller.error();
      },
    }),
  );
}

type ActiveFault = { fault: FakeIsapiFault; match: FakeIsapiFaultMatch; left: number; skip: number };

export class FakeIsapiDevice {
  readonly credentials: DigestCredentials;
  readonly journal: FakeIsapiRequestRecord[] = [];
  /** People, week plans and templates on the terminal (step 110). */
  readonly accessRights = new FakeAccessRights();
  /** SIP, приоритет вызова и справочник номеров (шаг 214). */
  readonly intercom = new FakeIntercomTerminal();

  private server: ReturnType<typeof Bun.serve>;
  /**
   * The port, kept apart from `server`: a stopped Bun server reports port 0,
   * and a test that reads `port` after the fake vanished (step 125) must get
   * the port it listened on, not a random one.
   */
  private portState = 0;
  /** The address it listens on — 127.0.0.1 until it moves (step 123). */
  private hostState = '127.0.0.1';
  /** `Network/interfaces/1/ipAddress` from the sample, with the fake's own address. */
  private ipAddressXml = parseXml(sample('system/network-interface1-ipAddress.xml').replace('<ipAddress>192.168.0.125</ipAddress>', '<ipAddress>127.0.0.1</ipAddress>'));
  /** See FakeNetworkMove; `rebootRequired` — answer statusCode 7 instead of 1. */
  networkMove: { mode: FakeNetworkMove; rebootRequired: boolean; delayMs: number } = { mode: 'move', rebootRequired: false, delayMs: 50 };
  /** See FakeCapturePresence (step 124). Nobody at the terminal by default. */
  capturePresence: FakeCapturePresence = { face: null, card: null, afterMs: 20 };
  /** Captures the terminal is holding now; the most at once (tests: one per terminal). */
  capturesInFlight = 0;
  maxCapturesInFlight = 0;
  /** Captures whose client closed the connection before the answer (step 219: the operator cancelled). */
  capturesAbandoned = 0;
  /** Captures with no answer (`line: 'silent'`): let go by `stop()`, so a waiting handler does not outlive the test. */
  private readonly heldCaptures = new Set<() => void>();
  private readonly realm = 'DS-FAKE0089';
  private readonly nonceTtlMs: number;
  private readonly lockAfterFailures: number;
  private readonly lockoutMs: number;
  /** Nonce → issue time. */
  private readonly nonces = new Map<string, number>();
  private readonly routes = new Map<string, FakeIsapiHandler>();
  private readonly patternRoutes: Array<{ method: string; pattern: RegExp; handler: FakeIsapiHandler }> = [];
  private faults: ActiveFault[] = [];
  private identity: FakeIsapiIdentity;
  private clockState: FakeIsapiClock;
  private readonly tls: { cert: string; key: string } | undefined;
  private consecutiveFailures = 0;
  private lockedUntil = 0;
  private eventLog: FakeAcsEvent[] = [];
  private nextSerialNo = 1;
  private readonly hidden = new Set<number>();
  /** `Authorization` of dropped requests — to recognise Bun's replay of them. */
  private readonly droppedAuthorizations = new Set<string>();
  private readonly subscribers = new Set<Subscriber>();
  private readonly streamHeartbeatMs: number | undefined;
  private streamsSilent = false;
  /** Команды `PUT VideoIntercom/callSignal` по порядку (шаг 178): `answer`, `hangUp`, `reject`. */
  readonly callSignals: string[] = [];
  /** Открытый сеанс `TwoWayAudio` (шаг 176); `null` — канал звука свободен. */
  private talkSessionId: string | null = null;
  /** Принятый звук по порядку прихода — тесты сверяют порядок кусков; в `journal` не попадает. */
  private readonly talkAudioChunks: Uint8Array[] = [];
  /** Открытые `PUT audioData`: оборвать — `cutTalkAudio`. */
  private readonly talkAudioCuts = new Set<() => void>();
  /** `open`, `open busy`, `close <sessionId|->` — по порядку. */
  readonly talkCalls: string[] = [];
  private doorModeState: FakeDoorMode = 'normal';
  private reboots = 0;
  /**
   * Door and terminal parameters (step 121), from the samples: `Door/param/1`
   * (its super password redacted to empty by `sample`), `CardReaderCfg/1`,
   * `DeviceLanguage`. A PUT changes only the fields it carries — the
   * terminal's behaviour (recon В14); the server sends the whole object anyway.
   */
  private doorParamXml = parseXml(sample('door/param-1.xml'));
  private cardReaderCfg = (JSON.parse(sample('door/cardReaderCfg-1.json')) as { CardReaderCfg: Record<string, unknown> }).CardReaderCfg;
  private deviceLanguage = parseXml(sample('system/deviceLanguage.xml')).childText('language') ?? 'Russian';
  /** Lock contact (`Configuration/lockType`) and the face recognition conditions, from the samples. */
  private lockStatus = (JSON.parse(sample('door/lockType.json')) as { LockType: { status: string } }).LockType.status;
  private faceCompareXml = parseXml(sample('door/faceCompareCond.xml'));
  /** Eco mode (`IdentityTerminal`) and mask detection, from the samples (recon В19). */
  private identityTerminalXml = parseXml(sample('door/identityTerminal.xml'));
  private maskDetection = (JSON.parse(sample('door/maskDetection.json')) as { MaskDetection: Record<string, unknown> }).MaskDetection;
  /** `AcsCfg` from the sample: every picture field off, as the terminal came (recon `acs/acsCfg.json`). */
  private acsCfg = (JSON.parse(sample('acs/acsCfg.json')) as { AcsCfg: Record<string, unknown> }).AcsCfg;
  /** Типы карт, NFC, шифрование NFC и M1 — из образцов разведки В20: всё выключено. */
  private cards = initialCards();

  constructor(options: FakeIsapiDeviceOptions = {}) {
    this.credentials = options.credentials ?? DEFAULT_CREDENTIALS;
    this.nonceTtlMs = options.nonceTtlMs ?? 3_000;
    this.lockAfterFailures = options.lockAfterFailures ?? 5;
    this.lockoutMs = options.lockoutMs ?? 30 * 60_000;
    this.identity = options.identity ?? {};
    this.clockState = {
      skewMs: 0,
      timeZone: formatDeviceTimeZone(serverUtcOffsetMinutes(Date.now())),
      timeMode: 'manual',
      ...options.clock,
    };
    this.tls = options.tls;
    this.streamHeartbeatMs = options.streamHeartbeatMs;

    for (const [path, name] of Object.entries(FAKE_SAMPLE_ROUTES)) {
      this.route('GET', path, ({ url }) => {
        if (FORMAT_JSON_REQUIRED.has(path) && url.searchParams.get('format') !== 'json') return notSupportResponse();
        const body = sample(name);
        return new Response(body, { headers: { 'Content-Type': lyingContentType(body, url) } });
      });
    }
    this.route('GET', '/ISAPI/Security/adminAccesses', () => {
      const body = sample('intercom/read/adminAccesses.xml');
      const rtsp = options.rtsp;
      return xmlResponse(rtsp ? body.replace(/(<protocol>RTSP<\/protocol>\s*<portNo>)\d+/, `$1${rtsp.port}`) : body);
    });
    // Каналы видео (шаг 217): основной 101 — как у живого терминала.
    this.route('GET', '/ISAPI/Streaming/channels', () => xmlResponse(sample('intercom/read/streaming-channels.xml')));
    this.route('GET', '/ISAPI/System/deviceInfo', ({ url }) => {
      const body = this.deviceInfo();
      return new Response(body, { headers: { 'Content-Type': lyingContentType(body, url) } });
    });
    this.route('GET', '/ISAPI/System/time', ({ url }) => {
      const body = this.timeXml();
      return new Response(body, { headers: { 'Content-Type': lyingContentType(body, url) } });
    });
    this.route('PUT', '/ISAPI/System/time', (request) => this.setTime(request.text()));
    this.route('POST', '/ISAPI/AccessControl/AcsEvent', (request) => this.searchEvents(request));
    this.route('GET', '/ISAPI/AccessControl/AcsCfg', () => jsonResponse(JSON.stringify({ AcsCfg: this.acsCfg }, null, 2)));
    this.route('PUT', '/ISAPI/AccessControl/AcsCfg', (request) => this.putAcsConfig(request));
    this.route('POST', '/ISAPI/Event/notification/subscribeEvent', (request) => this.subscribe(request.text()));
    this.route('PUT', '/ISAPI/AccessControl/RemoteControl/door/1', (request) => this.controlDoor(request.text()));
    this.route('PUT', '/ISAPI/System/reboot', () => this.reboot());
    this.route('PUT', '/ISAPI/System/TwoWayAudio/channels/1/open', () => this.openTalk());
    this.route('PUT', '/ISAPI/System/TwoWayAudio/channels/1/close', ({ url }) => this.closeTalk(url));
    this.route('PUT', '/ISAPI/VideoIntercom/callSignal', (request) => this.callSignal(request));
    // `callStatus` у терминала всегда `idle`, и во время вызова (разведка 173, Д3).
    this.route('GET', '/ISAPI/VideoIntercom/callStatus', () => jsonResponse(sample('intercom/call/callStatus-first.json')));
    this.route('GET', '/ISAPI/VideoIntercom/operationTime', () => {
      const body = sample('intercom/read/operationTime.xml');
      const seconds = options.talkTimeSeconds;
      return xmlResponse(seconds === undefined ? body : body.replace(/<talkTime>\d+<\/talkTime>/, `<talkTime>${seconds}</talkTime>`));
    });
    this.route('GET', '/ISAPI/System/Network/interfaces/1/ipAddress', () => xmlResponse(serializeXml(this.ipAddressXml)));
    this.route('PUT', '/ISAPI/System/Network/interfaces/1/ipAddress', (request) => this.putIpAddress(request.text()));
    this.route('GET', '/ISAPI/AccessControl/Door/param/1', () => xmlResponse(serializeXml(this.doorParamXml)));
    this.route('PUT', '/ISAPI/AccessControl/Door/param/1', (request) => this.putDoorParam(request.text()));
    this.route('GET', '/ISAPI/AccessControl/CardReaderCfg/1', () =>
      jsonResponse(JSON.stringify({ CardReaderCfg: this.cardReaderCfg }, null, 2)),
    );
    this.route('PUT', '/ISAPI/AccessControl/CardReaderCfg/1', (request) => this.putCardReaderConfig(request));
    this.route('GET', '/ISAPI/AccessControl/Configuration/lockType', () =>
      jsonResponse(JSON.stringify({ LockType: { status: this.lockStatus } }, null, 2)),
    );
    this.route('PUT', '/ISAPI/AccessControl/Configuration/lockType', (request) => this.putLockType(request));
    this.route('GET', '/ISAPI/AccessControl/FaceCompareCond', () => xmlResponse(serializeXml(this.faceCompareXml)));
    this.route('PUT', '/ISAPI/AccessControl/FaceCompareCond', (request) => this.putFaceCompare(request.text()));
    this.route('GET', '/ISAPI/AccessControl/IdentityTerminal', () => xmlResponse(serializeXml(this.identityTerminalXml)));
    this.route('PUT', '/ISAPI/AccessControl/IdentityTerminal', (request) => this.putIdentityTerminal(request.text()));
    this.route('GET', '/ISAPI/AccessControl/maskDetection', () =>
      jsonResponse(JSON.stringify({ MaskDetection: this.maskDetection }, null, 2)),
    );
    this.route('PUT', '/ISAPI/AccessControl/maskDetection', (request) => this.putMaskDetection(request));
    this.route('GET', '/ISAPI/System/DeviceLanguage', () => xmlResponse(this.languageXml()));
    this.route('PUT', '/ISAPI/System/DeviceLanguage', (request) => this.putLanguage(request.text()));
    this.installCardRoutes();
    this.route('POST', '/ISAPI/AccessControl/CaptureFaceData', (request) => this.captureFace(request.text(), request.signal));
    this.route('GET', '/ISAPI/AccessControl/CaptureCardInfo', (request) => this.captureCard(request.signal));
    this.accessRights.install(this);
    this.intercom.install(this);

    const host = options.host ?? '127.0.0.1';
    if (host !== '127.0.0.1') {
      this.hostState = host;
      this.ipAddressXml = parseXml(
        sample('system/network-interface1-ipAddress.xml').replace('<ipAddress>192.168.0.125</ipAddress>', `<ipAddress>${host}</ipAddress>`),
      );
    }
    this.server = this.listen(host, options.port ?? 0);
    this.portState = this.server.port!;
  }

  private listen(hostname: string, port: number): ReturnType<typeof Bun.serve> {
    return Bun.serve({
      port,
      hostname,
      // Bun closes a connection idle for 10 s by default — the event stream
      // with a 10 s heartbeat would be cut (stage2 plan, «Тестирование»).
      idleTimeout: 0,
      ...(this.tls ? { tls: this.tls } : {}),
      fetch: (request) => this.handle(request),
    });
  }

  get port(): number {
    return this.portState;
  }

  /** Where it listens now: 127.0.0.1, or the address it moved to (step 123). */
  get host(): string {
    return this.hostState;
  }

  /** `addressingType` of its network interface — `dhcp` to see the operator warned. */
  setAddressingType(type: 'static' | 'dhcp'): void {
    this.ipAddressXml.child('addressingType')!.setText(type);
  }

  /** With HTTPS — pinned to the device's own certificate. */
  get endpoint(): IsapiEndpoint {
    if (this.tls) return { scheme: 'https', host: this.hostState, port: this.port, pinnedCertificatePem: this.tls.cert };
    return { scheme: 'http', host: this.hostState, port: this.port };
  }

  /** Adds or replaces a handler; later steps add their resources this way. */
  route(method: string, path: string, handler: FakeIsapiHandler): void {
    this.routes.set(`${method.toUpperCase()} ${path}`, handler);
  }

  /**
   * A handler for paths with a number in them (`UserRightWeekPlanCfg/128`).
   * Exact routes are looked up first, so `route()` still overrides one path.
   */
  routePattern(method: string, pattern: RegExp, handler: FakeIsapiHandler): void {
    this.patternRoutes.push({ method: method.toUpperCase(), pattern, handler });
  }

  /** The handler of a route — to put it back after a test replaced it. */
  routeOf(method: string, path: string): FakeIsapiHandler | undefined {
    return this.routes.get(`${method.toUpperCase()} ${path}`);
  }

  /** Faults are checked in the order added; the first matching one applies. */
  inject(fault: FakeIsapiFault, match: FakeIsapiFaultMatch = {}): void {
    this.faults.push({ fault, match, left: match.times ?? Number.POSITIVE_INFINITY, skip: match.skip ?? 0 });
  }

  clearFaults(): void {
    this.faults = [];
  }

  setIdentity(identity: FakeIsapiIdentity): void {
    this.identity = { ...this.identity, ...identity };
  }

  get clock(): Readonly<FakeIsapiClock> {
    return this.clockState;
  }

  /** Moves the terminal's clock, zone or mode — as someone at the terminal would. */
  setClock(clock: Partial<FakeIsapiClock>): void {
    this.clockState = { ...this.clockState, ...clock };
  }

  /** The event log, in serial order. */
  get events(): readonly FakeAcsEvent[] {
    return this.eventLog;
  }

  /**
   * Appends to the log with the next serial numbers; returns the numbers
   * given. Each event also goes to the open event streams — even one hidden
   * by `hideEvents`: the terminal sends first and writes its log after.
   */
  addEvents(...events: FakeAcsEventInput[]): number[] {
    return events.map(({ picture, ...event }) => {
      const serialNo = this.nextSerialNo++;
      const logged: FakeAcsEvent = { ...event, serialNo, time: event.time ?? new Date(Date.now() + this.clockState.skewMs) };
      this.eventLog.push(logged);
      const upload = picture !== undefined && this.acsCfg.uploadVerificationPic === true;
      // One write, as the terminal sends them: the picture right after its event.
      const parts = [this.streamPart('AccessControllerEvent', this.eventAlert(logged, upload))];
      if (upload) parts.push(this.picturePart(picture));
      this.broadcast(concatBytes(parts));
      return serialNo;
    });
  }

  get doorMode(): FakeDoorMode {
    return this.doorModeState;
  }

  /** Reboots accepted (`PUT System/reboot`). The fake stays on the line: going down is the test's to stage. */
  /** A field of `Door/param/1` as the terminal holds it now. */
  doorParam(field: string): string | undefined {
    return this.doorParamXml.childText(field);
  }

  /** Changes `Door/param/1` — as someone in the terminal's web page would. */
  setDoorParam(fields: Record<string, string>): void {
    for (const [field, value] of Object.entries(fields)) this.doorParamXml.child(field)?.setText(value);
  }

  /** A firmware whose `Door/param` lacks this field. */
  dropDoorParam(field: string): void {
    this.doorParamXml.children = this.doorParamXml.children.filter(
      (node) => typeof node === 'string' || node.localName !== field,
    );
  }

  /** `Door/param/1`, the lock contact and the face recognition conditions back to the samples. */
  resetDoorParam(): void {
    this.doorParamXml = parseXml(sample('door/param-1.xml'));
    this.lockStatus = (JSON.parse(sample('door/lockType.json')) as { LockType: { status: string } }).LockType.status;
    this.faceCompareXml = parseXml(sample('door/faceCompareCond.xml'));
    this.identityTerminalXml = parseXml(sample('door/identityTerminal.xml'));
    this.maskDetection = (JSON.parse(sample('door/maskDetection.json')) as { MaskDetection: Record<string, unknown> }).MaskDetection;
    this.cards = initialCards();
    this.installCardRoutes();
  }

  /** Настройки карт сейчас (разведка В20) — что записал сервер. */
  get cardSettings(): FakeCardSettings {
    return {
      cardTypes: Object.fromEntries(this.cards.rfCard.map((item) => [String(item.cardType), item.enabled === true])),
      nfc: this.cards.nfc.enable === true,
      nfcEncryption: this.cards.nfcEncryption.enabled === true,
      m1Encrypt: {
        enable: this.cards.m1Encrypt.childText('enable') ?? '',
        sectionID: this.cards.m1Encrypt.childText('sectionID') ?? '',
      },
    };
  }

  /** Меняет тип карты — как в веб-странице терминала. */
  setCardType(cardType: string, enabled: boolean): void {
    for (const item of this.cards.rfCard) if (item.cardType === cardType) item.enabled = enabled;
  }

  /** Прошивка без объектов карт: все четыре отвечают 404 `notSupport`. */
  dropCardSettings(): void {
    for (const path of CARD_PATHS) {
      this.routes.delete(`GET ${path}`);
      this.routes.delete(`PUT ${path}`);
    }
  }

  private installCardRoutes(): void {
    const [rfCard, nfc, nfcEncryption, m1Encrypt] = CARD_PATHS;
    this.route('GET', rfCard, () => jsonResponse(JSON.stringify({ RFCardCfg: this.cards.rfCard }, null, 2)));
    this.route('PUT', rfCard, (request) => this.putRfCard(request));
    this.route('GET', nfc, () => jsonResponse(JSON.stringify({ NFCCfg: this.cards.nfc }, null, 2)));
    this.route('PUT', nfc, (request) => this.putFlag(request, 'NFCCfg', 'enable', (value) => (this.cards.nfc = value)));
    this.route('GET', nfcEncryption, () => jsonResponse(JSON.stringify(this.cards.nfcEncryption, null, 2)));
    this.route('PUT', nfcEncryption, (request) =>
      this.putFlag(request, null, 'enabled', (value) => (this.cards.nfcEncryption = value)),
    );
    this.route('GET', m1Encrypt, () => xmlResponse(serializeXml(this.cards.m1Encrypt)));
    this.route('PUT', m1Encrypt, (request) => this.putM1Encrypt(request.text()));
  }

  /** `PUT RFCardCfg`: элемент — по `cardType` из списка терминала, `enabled` — булево. */
  private putRfCard(request: FakeIsapiRequest): Response {
    try {
      const list = request.json<{ RFCardCfg?: unknown }>().RFCardCfg;
      if (!Array.isArray(list)) throw new Error('no RFCardCfg');
      for (const item of list as Record<string, unknown>[]) {
        const held = this.cards.rfCard.find((candidate) => candidate.cardType === item.cardType);
        if (held === undefined || typeof item.enabled !== 'boolean') throw new Error('bad card type');
        held.enabled = item.enabled;
      }
    } catch {
      return jsonResponse(sample('behavior/acsEvent-beginSerialNo.json'), 400);
    }
    return jsonResponse(sample('stream/acsCfg-saveCapPic-put.json'));
  }

  /** `PUT NFCCfg` / `NFCEncryptionParams`: одно булево поле, под корнем или на верхнем уровне. */
  private putFlag(
    request: FakeIsapiRequest,
    root: string | null,
    field: string,
    store: (value: Record<string, unknown>) => void,
  ): Response {
    try {
      const body = request.json<Record<string, unknown>>();
      const object = (root === null ? body : body[root]) as Record<string, unknown> | undefined;
      if (typeof object?.[field] !== 'boolean') throw new Error('bad flag');
      store({ ...object });
    } catch {
      return jsonResponse(sample('behavior/acsEvent-beginSerialNo.json'), 400);
    }
    return jsonResponse(sample('stream/acsCfg-saveCapPic-put.json'));
  }

  /** `PUT M1CardEncryptCfg`: как `FaceCompareCond` — каждый переданный элемент заменяет хранимый. */
  private putM1Encrypt(body: string): Response {
    let root;
    try {
      root = parseXml(body);
    } catch {
      return xmlResponse(BAD_XML_CONTENT_XML, 400);
    }
    if (root.localName !== 'M1CardEncryptCfg') return xmlResponse(BAD_XML_CONTENT_XML, 400);
    for (const element of root.elements) {
      const held = this.cards.m1Encrypt.child(element.localName);
      if (held === undefined) return xmlResponse(BAD_XML_CONTENT_XML, 400);
      this.cards.m1Encrypt.children[this.cards.m1Encrypt.children.indexOf(held)] = element;
    }
    return xmlResponse(OK_XML);
  }

  /** `CardReaderCfg/1` as the terminal holds it now. */
  get cardReaderConfig(): Readonly<Record<string, unknown>> {
    return this.cardReaderCfg;
  }

  setCardReaderConfig(fields: Record<string, unknown>): void {
    this.cardReaderCfg = { ...this.cardReaderCfg, ...fields };
  }

  /** `Configuration/lockType` status now (`alwaysClose` / `alwaysOpen`). */
  get lockType(): string {
    return this.lockStatus;
  }

  setLockType(status: string): void {
    this.lockStatus = status;
  }

  /** A field of `FaceCompareCond` now. */
  faceCompare(field: string): string | undefined {
    return this.faceCompareXml.childText(field);
  }

  /** A field of `IdentityTerminal.ecoMode` now. */
  ecoMode(field: string): string | undefined {
    return this.identityTerminalXml.child('ecoMode')?.childText(field);
  }

  /** Changes a top-level field of `IdentityTerminal` — as someone in the terminal's web page would. */
  setIdentityTerminalField(name: string, value: string): void {
    this.identityTerminalXml.child(name)?.setText(value);
  }

  /** The whole `IdentityTerminal` now — what the server must not change besides eco mode. */
  get identityTerminal(): string {
    return serializeXml(this.identityTerminalXml);
  }

  /** `maskDetection` as the terminal holds it now. */
  get maskDetectionConfig(): Readonly<Record<string, unknown>> {
    return this.maskDetection;
  }

  /** `DeviceLanguage.language` now. */
  get language(): string {
    return this.deviceLanguage;
  }

  setLanguage(language: string): void {
    this.deviceLanguage = language;
  }
  get rebootCount(): number {
    return this.reboots;
  }

  /** `AcsCfg` as the terminal holds it now — what the server wrote. */
  get acsConfig(): Readonly<Record<string, unknown>> {
    return this.acsCfg;
  }

  /** Changes `AcsCfg` — as someone in the terminal's web page would. */
  setAcsConfig(fields: Record<string, unknown>): void {
    this.acsCfg = { ...this.acsCfg, ...fields };
  }

  /** Open `subscribeEvent` streams. */
  get subscriptions(): number {
    return this.subscribers.size;
  }

  /** The terminal ends every open stream (it closed `alertStream` after ~11 s of silence — recon В5). */
  closeStreams(): void {
    for (const subscriber of [...this.subscribers]) {
      this.dropSubscriber(subscriber);
      try {
        subscriber.controller.close();
      } catch {
        // Already closed by the client.
      }
    }
  }

  /** Streams stay open but send nothing, heartbeats included — a hung terminal or a dead line. */
  silenceStreams(silent = true): void {
    this.streamsSilent = silent;
  }

  /**
   * Takes events out of the log; their numbers stay used: the ring overwrote
   * the oldest ones, or a number was never written.
   */
  removeEvents(serialNos: readonly number[]): void {
    const gone = new Set(serialNos);
    this.eventLog = this.eventLog.filter((event) => !gone.has(event.serialNo));
  }

  /**
   * The log is written late (stage2 plan, «журнал с задержкой»): these
   * numbers are not found by a search until `showEvents()`.
   */
  hideEvents(serialNos: readonly number[]): void {
    for (const serialNo of serialNos) this.hidden.add(serialNo);
  }

  showEvents(): void {
    this.hidden.clear();
  }

  /** The log is cleared and numbering starts again from 1 — a reset of the terminal. */
  clearEventLog(): void {
    this.eventLog = [];
    this.nextSerialNo = 1;
    this.hidden.clear();
  }

  /** "3 seconds have passed" without sleeping: every issued nonce becomes unknown. */
  expireNonces(): void {
    this.nonces.clear();
  }

  get locked(): boolean {
    return performance.now() < this.lockedUntil;
  }

  get failures(): number {
    return this.consecutiveFailures;
  }

  /** Ends a lockout early (the terminal's own timer, or a reboot). */
  unlock(): void {
    this.lockedUntil = 0;
    this.consecutiveFailures = 0;
  }

  clearJournal(): void {
    this.journal.length = 0;
  }

  /** Stops the server and cuts every open connection, streams included. */
  async stop(): Promise<void> {
    await this.intercom.stop();
    for (const subscriber of [...this.subscribers]) this.dropSubscriber(subscriber);
    for (const release of [...this.heldCaptures]) release();
    this.cutTalkAudio();
    await this.server.stop(true);
  }

  /**
   * `POST /ISAPI/Event/notification/subscribeEvent` as F-KD-3323PMC answers
   * it (recon В5, `stream-subscribe.log.md`): without `heartbeat`,
   * `channelMode` or `eventMode` — 400 MessageParametersLack; otherwise a
   * `multipart/mixed; boundary=MIME_boundary` stream that opens with
   * `SubscribeEventResponse` and then carries a JSON part per event and a
   * heartbeat every `heartbeat` seconds. Parts carry `Content-Length`; the
   * closing delimiter never comes. Undelivered events are not re-sent on
   * reconnect: for the server that is only a signal like any other.
   */
  private subscribe(body: string): Response {
    let heartbeatSeconds: number;
    try {
      const root = parseXml(body);
      heartbeatSeconds = Number(root.childText('heartbeat'));
      if (!root.childText('channelMode') || !root.childText('eventMode') || !(heartbeatSeconds >= 1 && heartbeatSeconds <= 30)) {
        throw new Error('incomplete subscription');
      }
    } catch {
      return xmlResponse(sample('stream/subscribe-response.xml'), 400);
    }
    const periodMs = this.streamHeartbeatMs ?? heartbeatSeconds * 1000;
    let subscriber: Subscriber | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const own: Subscriber = { controller, heartbeat: null };
        subscriber = own;
        this.subscribers.add(own);
        this.send(own, this.streamPartRaw('application/xml', undefined, sample('stream/subscribe-part-001.xml')));
        own.heartbeat = setInterval(() => {
          if (!this.streamsSilent) this.send(own, this.streamPart(undefined, this.alert('heartBeat')));
        }, periodMs);
      },
      cancel: () => {
        if (subscriber) this.dropSubscriber(subscriber);
      },
    });
    return new Response(stream, { headers: { 'Content-Type': `multipart/mixed; boundary=${STREAM_BOUNDARY}` } });
  }

  private broadcast(part: Uint8Array): void {
    if (this.streamsSilent) return;
    for (const subscriber of this.subscribers) this.send(subscriber, part);
  }

  private send(subscriber: Subscriber, part: Uint8Array): void {
    try {
      subscriber.controller.enqueue(part);
    } catch {
      // The client went away between the check and the write.
      this.dropSubscriber(subscriber);
    }
  }

  private dropSubscriber(subscriber: Subscriber): void {
    if (subscriber.heartbeat) clearInterval(subscriber.heartbeat);
    subscriber.heartbeat = null;
    this.subscribers.delete(subscriber);
  }

  /** `EventNotificationAlert` fields common to events and heartbeats (recon `stream/subscribe-part-*.json`). */
  private alert(eventType: string): Record<string, unknown> {
    const offset = parseDeviceTimeZone(this.clockState.timeZone)?.offsetMinutes ?? 0;
    return {
      ipAddress: '127.0.0.1',
      portNo: this.port,
      protocol: this.tls ? 'HTTPS' : 'HTTP',
      macAddress: this.identity.macAddress ?? '88:de:39:00:00:00',
      channelID: 1,
      dateTime: formatIsapiDateTime(new Date(Date.now() + this.clockState.skewMs), offset),
      activePostCount: 1,
      eventType,
      eventState: 'active',
      eventDescription: eventType === 'heartBeat' ? 'heartBeat' : 'Access Controller Event',
    };
  }

  /** `dateTime` is the event's own time, also for re-sent events (recon `stream/alert-part-*`). */
  private eventAlert(event: FakeAcsEvent, picture: boolean): Record<string, unknown> {
    const offset = parseDeviceTimeZone(this.clockState.timeZone)?.offsetMinutes ?? 0;
    return {
      ...this.alert('AccessControllerEvent'),
      dateTime: formatIsapiDateTime(event.time, offset),
      AccessControllerEvent: {
        deviceName: 'Access Controller',
        majorEventType: event.major,
        subEventType: event.minor,
        ...(event.employeeNoString !== undefined && { employeeNoString: event.employeeNoString }),
        serialNo: event.serialNo,
        currentEvent: true,
        frontSerialNo: event.serialNo - 1,
        ...(picture && { picturesNumber: 1 }),
      },
    };
  }

  /** The picture part as the terminal writes it (recon `stream-pictures.log.md`). */
  private picturePart(jpeg: Uint8Array): Uint8Array {
    const headers = [
      'Content-Disposition: form-data; name="Picture"; filename="Picture.jpg"',
      'Content-Type: image/jpeg',
      `Content-Length: ${jpeg.length}`,
      'Content-ID: pictureImage',
    ];
    const encoder = new TextEncoder();
    return concatBytes([encoder.encode(`--${STREAM_BOUNDARY}\r\n${headers.join('\r\n')}\r\n\r\n`), jpeg, encoder.encode('\r\n')]);
  }

  /**
   * `PUT /ISAPI/AccessControl/AcsCfg`: the whole object back (recon wrote it
   * so, `stream/acsCfg-saveCapPic-put.json`); the fields given replace the held ones.
   */
  private putAcsConfig(request: FakeIsapiRequest): Response {
    try {
      const body = request.json<{ AcsCfg?: unknown }>();
      if (typeof body.AcsCfg !== 'object' || body.AcsCfg === null || Array.isArray(body.AcsCfg)) throw new Error('no AcsCfg');
      this.acsCfg = { ...this.acsCfg, ...(body.AcsCfg as Record<string, unknown>) };
    } catch {
      return jsonResponse(sample('behavior/acsEvent-beginSerialNo.json'), 400);
    }
    return jsonResponse(sample('stream/acsCfg-saveCapPic-put.json'));
  }

  /** A JSON part; events carry `Content-Disposition` with the event type, heartbeats do not (recon). */
  private streamPart(name: string | undefined, body: Record<string, unknown>): Uint8Array {
    return this.streamPartRaw('application/json', name, JSON.stringify(body, null, 2));
  }

  private streamPartRaw(type: string, name: string | undefined, body: string): Uint8Array {
    const bytes = new TextEncoder().encode(body);
    const headers = [
      ...(name === undefined ? [] : [`Content-Disposition: form-data; name="${name}"`]),
      `Content-Type: ${type}; charset="UTF-8"`,
      `Content-Length: ${bytes.length}`,
    ];
    return new TextEncoder().encode(`--${STREAM_BOUNDARY}\r\n${headers.join('\r\n')}\r\n\r\n${body}\r\n`);
  }

  private deviceInfo(): string {
    const root = parseXml(sample(FAKE_SAMPLE_ROUTES['/ISAPI/System/deviceInfo']!));
    for (const [field, value] of Object.entries(this.identity)) {
      if (value !== undefined) root.child(field)?.setText(value);
    }
    return serializeXml(root);
  }

  /** `System/time` from the sample, with the fake's clock: `localTime` with the offset, as the terminal writes it. */
  private timeXml(): string {
    const root = parseXml(sample(FAKE_SAMPLE_ROUTES['/ISAPI/System/time']!));
    const offset = parseDeviceTimeZone(this.clockState.timeZone)?.offsetMinutes ?? 0;
    root.child('timeMode')?.setText(this.clockState.timeMode);
    root.child('localTime')?.setText(formatIsapiDateTime(new Date(Date.now() + this.clockState.skewMs), offset));
    root.child('timeZone')?.setText(this.clockState.timeZone);
    return serializeXml(root);
  }

  /**
   * `PUT /ISAPI/AccessControl/RemoteControl/door/1` with `RemoteControlDoor`
   * (XML only, recon В1). The commands are the terminal's list (recon
   * `door/remoteControl-capabilities.xml`); another one is `notSupport`. Each
   * accepted one lands in the event log as the terminal's own event (recon:
   * `open` → 3/0x400). That `close` ends a hold is the ISAPI meaning, not yet
   * seen on the live terminal (door-control.ts).
   */
  private controlDoor(body: string): Response {
    let command: string | undefined;
    try {
      command = parseXml(body).childText('cmd')?.trim();
    } catch {
      return xmlResponse(BAD_XML_CONTENT_XML, 400);
    }
    const minor = command === undefined ? undefined : DOOR_COMMAND_EVENTS[command];
    if (minor === undefined) return notSupportResponse();
    if (command === 'alwaysOpen' || command === 'alwaysClose') this.doorModeState = command;
    else if (command === 'close') this.doorModeState = 'normal';
    this.addEvents({ major: 3, minor, doorNo: 1 });
    return xmlResponse(OK_XML);
  }

  /**
   * `POST CaptureFaceData` (recon В16): held until a face shows up, then the
   * multipart answer the terminal sends — an envelope part whose body is the
   * XML `captureProgress=100` and the `FaceData.jpg` part (capture-face.log.md);
   * nobody within the window — 400 `captureTimeout`. Only `dataType=binary`,
   * the one the server asks for.
   */
  private async captureFace(body: string, signal: AbortSignal): Promise<Response> {
    try {
      if (parseXml(body).childText('dataType')?.trim() !== 'binary') return xmlResponse(BAD_XML_CONTENT_XML, 400);
    } catch {
      return xmlResponse(BAD_XML_CONTENT_XML, 400);
    }
    if (this.capturePresence.line === 'busy') return xmlResponse(CAPTURE_BUSY_XML, 400);
    return this.holdCapture(signal, async () => {
      await Bun.sleep(this.capturePresence.afterMs);
      const face = this.capturePresence.face;
      if (face === null) return xmlResponse(CAPTURE_TIMEOUT_XML, 400);
      const xml = new TextEncoder().encode(
        '<CaptureFaceData version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema"><captureProgress>100</captureProgress></CaptureFaceData>',
      );
      const inner = concatBytes([
        new TextEncoder().encode(`--${STREAM_BOUNDARY}\r\nContent-Type: application/xml; charset="UTF-8"\r\nContent-Length: ${xml.length}\r\n\r\n`),
        xml,
        new TextEncoder().encode(
          `\r\n--${STREAM_BOUNDARY}\r\nContent-Disposition: form-data; name="FaceData"; filename="FaceData.jpg"\r\nContent-Type: image/jpeg\r\nContent-Length: ${face.length}\r\n\r\n`,
        ),
        face,
        new TextEncoder().encode(`\r\n--${STREAM_BOUNDARY}--\r\n`),
      ]);
      const answer = concatBytes([
        new TextEncoder().encode(
          `--${STREAM_BOUNDARY}\r\nContent-Type: multipart/form-data; boundary=${STREAM_BOUNDARY}\r\nContent-Length: ${inner.length}\r\n\r\n`,
        ),
        inner,
      ]);
      return new Response(answer, { headers: { 'Content-Type': `multipart/form-data; boundary=${STREAM_BOUNDARY}` } });
    });
  }

  /**
   * `GET CaptureCardInfo` (recon В9): answers when a card is presented;
   * nobody there — 404 `deviceError` at the end of the window (recon В22).
   */
  private captureCard(signal: AbortSignal): Promise<Response> {
    if (this.capturePresence.line === 'busy') return Promise.resolve(jsonResponse(CAPTURE_BUSY_JSON, 404));
    return this.holdCapture(signal, async () => {
      await Bun.sleep(this.capturePresence.afterMs);
      const card = this.capturePresence.card;
      if (card !== null) return jsonResponse(JSON.stringify({ CardInfo: { cardNo: card } }, null, 2));
      return jsonResponse(CARD_WINDOW_END_JSON, 404);
    });
  }

  /**
   * One capture held by the terminal. `line: 'silent'` — no answer at all
   * until the client closes the connection (counted in `capturesAbandoned`)
   * or `stop()`; then the connection is reset.
   */
  private async holdCapture(signal: AbortSignal, answer: () => Promise<Response>): Promise<Response> {
    this.capturesInFlight += 1;
    this.maxCapturesInFlight = Math.max(this.maxCapturesInFlight, this.capturesInFlight);
    const onAbandon = (): void => {
      this.capturesAbandoned += 1;
    };
    signal.addEventListener('abort', onAbandon, { once: true });
    try {
      if (this.capturePresence.line === 'silent') {
        await new Promise<void>((resolve) => {
          const release = (): void => {
            this.heldCaptures.delete(release);
            signal.removeEventListener('abort', release);
            resolve();
          };
          this.heldCaptures.add(release);
          signal.addEventListener('abort', release, { once: true });
        });
        return dropConnection();
      }
      return await answer();
    } finally {
      this.capturesInFlight -= 1;
    }
  }

  /** `PUT /ISAPI/System/reboot`: accepted. What the terminal answers was not recorded (recon did not reboot it). */
  /**
   * `PUT Door/param/1`: each element given replaces the held one (recon В14:
   * a partial PUT changes only what it carries). An element the terminal does
   * not have is refused, as an unknown value is.
   */
  private putDoorParam(body: string): Response {
    let root;
    try {
      root = parseXml(body);
    } catch {
      return xmlResponse(BAD_XML_CONTENT_XML, 400);
    }
    if (root.localName !== 'DoorParam') return xmlResponse(BAD_XML_CONTENT_XML, 400);
    for (const element of root.elements) {
      if (this.doorParamXml.child(element.localName) === undefined) return xmlResponse(BAD_XML_CONTENT_XML, 400);
    }
    for (const element of root.elements) {
      const index = this.doorParamXml.children.indexOf(this.doorParamXml.child(element.localName)!);
      this.doorParamXml.children[index] = element;
    }
    return xmlResponse(OK_XML);
  }

  /** `PUT CardReaderCfg/1` (JSON only, recon В1): the fields given replace the held ones. */
  private putCardReaderConfig(request: FakeIsapiRequest): Response {
    try {
      const body = request.json<{ CardReaderCfg?: unknown }>();
      if (typeof body.CardReaderCfg !== 'object' || body.CardReaderCfg === null || Array.isArray(body.CardReaderCfg)) {
        throw new Error('no CardReaderCfg');
      }
      this.cardReaderCfg = { ...this.cardReaderCfg, ...(body.CardReaderCfg as Record<string, unknown>) };
    } catch {
      return jsonResponse(sample('behavior/acsEvent-beginSerialNo.json'), 400);
    }
    return jsonResponse(sample('stream/acsCfg-saveCapPic-put.json'));
  }

  /** `PUT Configuration/lockType`: a status of the terminal's list (capabilities). */
  private putLockType(request: FakeIsapiRequest): Response {
    try {
      const status = request.json<{ LockType?: { status?: unknown } }>().LockType?.status;
      if (status !== 'alwaysClose' && status !== 'alwaysOpen') throw new Error('bad status');
      this.lockStatus = status;
    } catch {
      return jsonResponse(sample('behavior/acsEvent-beginSerialNo.json'), 400);
    }
    return jsonResponse(sample('stream/acsCfg-saveCapPic-put.json'));
  }

  /** `PUT FaceCompareCond`: as `Door/param` — each element given replaces the held one; `maxDistance` from the list. */
  private putFaceCompare(body: string): Response {
    let root;
    try {
      root = parseXml(body);
    } catch {
      return xmlResponse(BAD_XML_CONTENT_XML, 400);
    }
    if (root.localName !== 'FaceCompareCond') return xmlResponse(BAD_XML_CONTENT_XML, 400);
    const offered = parseXml(sample('door/faceCompareCond-capabilities.xml')).child('maxDistance')?.attribute('opt')?.split(',') ?? [];
    const distance = root.childText('maxDistance')?.trim();
    if (distance !== undefined && !offered.includes(distance)) return xmlResponse(BAD_XML_CONTENT_XML, 400);
    for (const element of root.elements) {
      const held = this.faceCompareXml.child(element.localName);
      if (held === undefined) return xmlResponse(BAD_XML_CONTENT_XML, 400);
      this.faceCompareXml.children[this.faceCompareXml.children.indexOf(held)] = element;
    }
    return xmlResponse(OK_XML);
  }

  /**
   * `PUT IdentityTerminal`: the whole object, as the terminal's web page
   * sends it; an element the terminal does not have, or eco mode outside
   * `enable,disable`, is refused.
   */
  private putIdentityTerminal(body: string): Response {
    let root;
    try {
      root = parseXml(body);
    } catch {
      return xmlResponse(BAD_XML_CONTENT_XML, 400);
    }
    if (root.localName !== 'IdentityTerminal') return xmlResponse(BAD_XML_CONTENT_XML, 400);
    for (const element of root.elements) {
      if (this.identityTerminalXml.child(element.localName) === undefined) return xmlResponse(BAD_XML_CONTENT_XML, 400);
    }
    const eco = root.child('ecoMode')?.childText('eco');
    if (eco !== undefined && eco !== 'enable' && eco !== 'disable') return xmlResponse(BAD_XML_CONTENT_XML, 400);
    for (const element of root.elements) {
      const held = this.identityTerminalXml.child(element.localName)!;
      this.identityTerminalXml.children[this.identityTerminalXml.children.indexOf(held)] = element;
    }
    return xmlResponse(OK_XML);
  }

  /** `PUT maskDetection` (JSON): a strategy of the terminal's list. */
  private putMaskDetection(request: FakeIsapiRequest): Response {
    try {
      const body = request.json<{ MaskDetection?: Record<string, unknown> }>().MaskDetection;
      if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Error('no MaskDetection');
      const offered = ['noTipsAndOpenDoor', 'tipsAndOpenDoor', 'tipsAndNotOpenDoor'];
      if (body.noMaskStrategy !== undefined && !offered.includes(String(body.noMaskStrategy))) throw new Error('bad strategy');
      this.maskDetection = { ...this.maskDetection, ...body };
    } catch {
      return jsonResponse(sample('behavior/acsEvent-beginSerialNo.json'), 400);
    }
    return jsonResponse(sample('stream/acsCfg-saveCapPic-put.json'));
  }

  private languageXml(): string {
    const root = parseXml(sample('system/deviceLanguage.xml'));
    root.child('language')?.setText(this.deviceLanguage);
    return serializeXml(root);
  }

  /**
   * `PUT DeviceLanguage`: a language of the terminal's list (capabilities).
   * Whether the live terminal reboots on it was not seen (step 129); the fake
   * just answers OK.
   */
  private putLanguage(body: string): Response {
    let language: string | undefined;
    try {
      language = parseXml(body).childText('language')?.trim();
    } catch {
      return xmlResponse(BAD_XML_CONTENT_XML, 400);
    }
    const offered = parseXml(sample('system/deviceLanguage-capabilities.xml')).child('language')?.attribute('opt')?.split(',') ?? [];
    if (language === undefined || !offered.includes(language)) return xmlResponse(BAD_XML_CONTENT_XML, 400);
    this.deviceLanguage = language;
    return xmlResponse(OK_XML);
  }
  /**
   * `PUT Network/interfaces/1/ipAddress`: takes the whole object, as the
   * server sends it; the move itself per `networkMove` (step 123).
   */
  private putIpAddress(body: string): Response | Promise<Response> {
    let root;
    try {
      root = parseXml(body);
    } catch {
      return xmlResponse(BAD_XML_CONTENT_XML, 400);
    }
    const ip = root.childText('ipAddress')?.trim();
    if (root.localName !== 'IPAddress' || !ip || isIP(ip) !== 4) return xmlResponse(BAD_XML_CONTENT_XML, 400);
    const { mode, rebootRequired, delayMs } = this.networkMove;
    if (mode !== 'stay') this.ipAddressXml = root;

    const port = this.port;
    const old = this.server;
    const moveTo = async (host: string | null) => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      for (const subscriber of [...this.subscribers]) this.dropSubscriber(subscriber);
      await old.stop(true);
      if (host === null) return;
      this.server = this.listen(host, port);
      this.hostState = host;
    };
    if (mode === 'drop') {
      // Cut before the answer leaves: the server sees the outcome as unknown.
      void moveTo(ip);
      return new Promise<Response>(() => {});
    }
    if (mode === 'move') void moveTo(ip);
    if (mode === 'vanish') void moveTo(null);
    return xmlResponse(rebootRequired ? REBOOT_REQUIRED_XML : OK_XML);
  }

  /**
   * Посетитель нажал «Центр» (шаг 178; разведка 173, `intercom/call/stream-part-004..005`):
   * часть `voiceTalkEvent` `request` без `serialNo`, затем строка журнала `5/0x33`.
   * `current: false` — досланная при переподключении часть: журнал не трогается.
   */
  ring(options: { current?: boolean } = {}): void {
    const current = options.current ?? true;
    this.broadcast(this.streamPart('voiceTalkEvent', this.voiceTalkAlert('request', current)));
    if (current) this.addEvents({ major: 5, minor: 0x33, doorNo: 1 });
  }

  /** Терминал снял вызов «Центра» (`call-no-answer/stream-part-006`): в журнал не пишется. */
  cancelCall(options: { current?: boolean } = {}): void {
    this.broadcast(this.streamPart('voiceTalkEvent', this.voiceTalkAlert('cancel', options.current ?? true)));
  }

  private voiceTalkAlert(cmdType: 'request' | 'cancel', current: boolean): Record<string, unknown> {
    const { protocol: _protocol, macAddress: _mac, ...alert } = this.alert('voiceTalkEvent');
    return {
      ...alert,
      eventDescription: 'Voice Talk Interactive Event',
      VoiceTalkEvent: {
        deviceName: 'DS-K1T343MX',
        talkType: 0,
        cmdType,
        target: { communityNumber: '0', unitType: 'center', callType: 'voice' },
        currentEvent: current,
      },
    };
  }

  /** `PUT VideoIntercom/callSignal` — 200 на любую команду (Д3), команда записывается. */
  private callSignal(request: FakeIsapiRequest): Response {
    try {
      const body = request.json<{ CallSignal?: { cmdType?: unknown } }>();
      const cmdType = body.CallSignal?.cmdType;
      if (typeof cmdType !== 'string') throw new Error('no cmdType');
      this.callSignals.push(cmdType);
    } catch {
      return jsonResponse(JSON.stringify({ statusCode: 6, statusString: 'Invalid Content', subStatusCode: 'badJsonContent' }), 400);
    }
    return jsonResponse(sample('intercom/call/callSignal-answer.json'));
  }

  /** Открытый сеанс `TwoWayAudio` (шаг 176); `null` — канал свободен. */
  get talkSession(): string | null {
    return this.talkSessionId;
  }

  /** Канал занят чужим сеансом — как застрявший после потерянного `close` (разведка 173, Д5). */
  holdTalkChannel(): void {
    this.talkSessionId = randomBytes(16).toString('hex');
  }

  /** Весь принятый звук подряд. */
  get talkAudio(): Uint8Array {
    return concatBytes(this.talkAudioChunks);
  }

  /** Сколько `PUT audioData` открыто сейчас. */
  get talkAudioConnections(): number {
    return this.talkAudioCuts.size;
  }

  /** Терминал обрывает приём звука: соединение `audioData` закрывается без ответа. */
  cutTalkAudio(): void {
    for (const cut of [...this.talkAudioCuts]) cut();
  }

  /**
   * `PUT TwoWayAudio/channels/1/open`: `TwoWayAudioSession` с `sessionId` из 32
   * символов `[a-z0-9]` (intercom/talk/open.xml); канал занят — 400
   * `invalidOperation` (Д12).
   */
  private openTalk(): Response {
    if (this.talkSessionId !== null) {
      this.talkCalls.push('open busy');
      return xmlResponse(TALK_BUSY_XML, 400);
    }
    this.talkSessionId = randomBytes(16).toString('hex');
    this.talkCalls.push('open');
    return xmlResponse(
      `<?xml version="1.0" encoding="UTF-8"?>\n<TwoWayAudioSession version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema">\n<sessionId>${this.talkSessionId}</sessionId>\n</TwoWayAudioSession>\n`,
    );
  }

  /**
   * `…/close`: без `sessionId` освобождает любой сеанс (Д5); с чужим —
   * `invalidOperation` (ответ терминала на чужой не снимался — так у фейка).
   * Закрытый канал обрывает и приём звука.
   */
  private closeTalk(url: URL): Response {
    const sessionId = url.searchParams.get('sessionId');
    this.talkCalls.push(`close ${sessionId ?? '-'}`);
    if (sessionId !== null && sessionId !== this.talkSessionId) return xmlResponse(TALK_BUSY_XML, 400);
    this.talkSessionId = null;
    this.cutTalkAudio();
    return xmlResponse(OK_XML);
  }

  /**
   * `PUT audioData?sessionId=…` (Д5): один долгий запрос с `Content-Length` с
   * запасом, тело — µ-law потоком, клиент обрывает соединение раньше. Подпись —
   * по заголовкам, до тела. Фейк отвечает в конце (ответ раньше тела Bun
   * закрывает вместе с соединением), терминал — сразу: сервер не ждёт ответа.
   */
  private async receiveTalkAudio(request: Request, url: URL): Promise<Response> {
    const target = url.pathname + url.search;
    const record: FakeIsapiRequestRecord = { method: request.method, path: target, auth: 'none', status: 0, body: new Uint8Array() };
    this.journal.push(record);
    const auth = this.authenticate(request.method, target, request.headers.get('authorization'));
    record.auth = auth;
    if (auth !== 'ok') {
      record.status = 401;
      return new Response(null, { status: 401, headers: auth === 'expiredNonce' ? {} : { 'WWW-Authenticate': this.challenge() } });
    }
    if (this.talkSessionId === null || url.searchParams.get('sessionId') !== this.talkSessionId || request.body === null) {
      record.status = 400;
      return xmlResponse(TALK_BUSY_XML, 400);
    }
    const reader = request.body.getReader();
    let cut = (): void => undefined;
    const cutting = new Promise<'cut'>((resolve) => (cut = () => resolve('cut')));
    this.talkAudioCuts.add(cut);
    try {
      for (;;) {
        const next = await Promise.race([reader.read(), cutting]);
        if (next === 'cut') {
          record.status = 'dropped';
          return dropConnection();
        }
        if (next.done) break;
        this.talkAudioChunks.push(next.value);
      }
    } catch {
      // Клиент оборвал соединение — так разговор и кончается.
    } finally {
      this.talkAudioCuts.delete(cut);
    }
    record.status = 200;
    return new Response(null, { status: 200 });
  }

  private reboot(): Response {
    this.reboots += 1;
    return xmlResponse(OK_XML);
  }

  /**
   * `PUT /ISAPI/System/time`: the terminal takes `localTime` with an offset,
   * with `Z` or without (= in the new zone) — recon В12. Anything it could not
   * read is refused whole, nothing half-applied.
   */
  private setTime(body: string): Response {
    let root;
    try {
      root = parseXml(body);
    } catch {
      return xmlResponse(BAD_XML_CONTENT_XML, 400);
    }
    const timeZone = root.childText('timeZone')?.trim() ?? this.clockState.timeZone;
    const zone = parseDeviceTimeZone(timeZone);
    const timeMode = root.childText('timeMode')?.trim() ?? this.clockState.timeMode;
    const localTime = root.childText('localTime')?.trim();
    const parsed = localTime === undefined ? undefined : parseIsapiDateTime(localTime);
    if (zone === null || parsed === null || (timeMode !== 'manual' && timeMode !== 'NTP')) {
      return xmlResponse(BAD_XML_CONTENT_XML, 400);
    }
    let skewMs = this.clockState.skewMs;
    if (parsed !== undefined) {
      const instant = parsed.kind === 'absolute' ? parsed.instant : wallClockToInstant(parsed.wall, zone.offsetMinutes);
      skewMs = instant.getTime() - Date.now();
    }
    this.clockState = { skewMs, timeZone, timeMode };
    return xmlResponse(OK_XML);
  }

  /**
   * `POST /ISAPI/AccessControl/AcsEvent` as F-KD-3323PMC answers it (recon В4):
   * `major`/`minor` are required (`0` — any); `beginSerialNo` only together
   * with `endSerialNo`; `startTime`/`endTime` with an offset, `Z` or none
   * (= the terminal's zone); pages of at most 30; sorted by TIME, not by
   * number (`timeReverseOrder` — newest first), so a number may come a page
   * after a greater one. Events of one second keep log order here; a test that
   * needs another order gives the times.
   */
  private searchEvents(request: FakeIsapiRequest): Response {
    let cond: Record<string, unknown>;
    try {
      const body = request.json<{ AcsEventCond?: unknown }>();
      if (typeof body.AcsEventCond !== 'object' || body.AcsEventCond === null) throw new Error('no AcsEventCond');
      cond = body.AcsEventCond as Record<string, unknown>;
    } catch {
      return jsonResponse(sample('behavior/acsEvent-beginSerialNo.json'), 400);
    }
    if (typeof cond.major !== 'number' || typeof cond.minor !== 'number') {
      return jsonResponse(MESSAGE_PARAMETERS_LACK_JSON, 400);
    }
    // A lone beginSerialNo gets this very answer (recon behavior/acsEvent-beginSerialNo.json).
    const hasBegin = cond.beginSerialNo !== undefined;
    const hasEnd = cond.endSerialNo !== undefined;
    if (hasBegin !== hasEnd || (hasEnd && Number(cond.endSerialNo) > ACS_EVENT_MAX_SERIAL)) {
      return jsonResponse(sample('behavior/acsEvent-beginSerialNo.json'), 400);
    }

    const offset = parseDeviceTimeZone(this.clockState.timeZone)?.offsetMinutes ?? 0;
    const instantOf = (value: unknown): number | null => {
      if (typeof value !== 'string') return null;
      const parsed = parseIsapiDateTime(value);
      if (parsed === null) return null;
      return (parsed.kind === 'absolute' ? parsed.instant : wallClockToInstant(parsed.wall, offset)).getTime();
    };
    const start = instantOf(cond.startTime);
    const end = instantOf(cond.endTime);

    const matches = this.eventLog
      .filter(
        (event) =>
          !this.hidden.has(event.serialNo) &&
          (cond.major === 0 || event.major === cond.major) &&
          (cond.minor === 0 || event.minor === cond.minor) &&
          (!hasBegin || (event.serialNo >= Number(cond.beginSerialNo) && event.serialNo <= Number(cond.endSerialNo))) &&
          (start === null || event.time.getTime() >= start) &&
          (end === null || event.time.getTime() <= end),
      )
      // Stable sort: events of one second keep log order.
      .sort((a, b) => a.time.getTime() - b.time.getTime());
    if (cond.timeReverseOrder === true) matches.reverse();

    const position = Math.max(0, Number(cond.searchResultPosition ?? 0) || 0);
    const size = Math.min(FAKE_ACS_EVENT_PAGE_LIMIT, Math.max(1, Number(cond.maxResults ?? FAKE_ACS_EVENT_PAGE_LIMIT) || 1));
    const page = matches.slice(position, position + size);
    const status = matches.length === 0 ? 'NO MATCH' : position + page.length < matches.length ? 'MORE' : 'OK';

    const acsEvent: Record<string, unknown> = {
      searchID: typeof cond.searchID === 'string' ? cond.searchID : '',
      totalMatches: matches.length,
      responseStatusStrg: status,
      numOfMatches: page.length,
    };
    if (page.length > 0) {
      acsEvent.InfoList = page.map(({ time, serialNo, ...fields }) => ({
        ...fields,
        time: formatIsapiDateTime(time, offset),
        serialNo,
      }));
    }
    return jsonResponse(JSON.stringify({ AcsEvent: acsEvent }));
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'PUT' && url.pathname === TALK_AUDIO_PATH) return this.receiveTalkAudio(request, url);
    const target = url.pathname + url.search;
    const body = new Uint8Array(await request.arrayBuffer());
    const record: FakeIsapiRequestRecord = { method: request.method, path: target, auth: 'none', status: 0, body };
    this.journal.push(record);

    const authorization = request.headers.get('authorization');
    const auth = this.authenticate(request.method, target, authorization);
    record.auth = auth;
    if (auth !== 'ok') {
      // Expired nonce: no challenge at all — the F-KD-3323PMC quirk (ADR-0011, п. 1).
      const headers: Record<string, string> = auth === 'expiredNonce' ? {} : { 'WWW-Authenticate': this.challenge() };
      record.status = 401;
      return new Response(null, { status: 401, headers });
    }

    // Bun's `fetch` silently repeats a request once, same headers, when a
    // reused keep-alive connection is reset before an answer. That replay is
    // part of the dropped exchange, not a new request: it is dropped too, or
    // the client would never see the drop. The handler still runs for it —
    // the real terminal would get and apply the replay as well.
    const replayOfDropped = authorization !== null && this.droppedAuthorizations.delete(authorization);
    const fault: FakeIsapiFault | undefined = replayOfDropped ? { kind: 'drop' } : this.takeFault(request.method, url.pathname);
    if (fault) record.fault = fault.kind;
    if (fault?.kind === 'delay') await Bun.sleep(fault.ms);
    if (fault?.kind === 'busy') {
      record.status = 503;
      return new Response(null, { status: 503 });
    }

    const handler =
      this.routes.get(`${request.method} ${url.pathname}`) ??
      this.patternRoutes.find((route) => route.method === request.method && route.pattern.test(url.pathname))?.handler;
    const response = handler
      ? await handler({
          method: request.method,
          url,
          body,
          signal: request.signal,
          text: () => new TextDecoder().decode(body),
          json: <T>() => JSON.parse(new TextDecoder().decode(body)) as T,
        })
      : notSupportResponse();

    if (fault?.kind === 'drop') {
      record.status = 'dropped';
      // Only the first drop of an exchange waits for Bun's replay.
      if (!replayOfDropped && authorization !== null) this.droppedAuthorizations.add(authorization);
      return dropConnection();
    }
    record.status = response.status;
    return response;
  }

  private takeFault(method: string, path: string): FakeIsapiFault | undefined {
    const active = this.faults.find(
      ({ match, left }) =>
        left > 0 &&
        (match.method === undefined || match.method.toUpperCase() === method) &&
        (match.path === undefined || (typeof match.path === 'string' ? match.path === path : match.path.test(path))),
    );
    if (!active) return undefined;
    if (active.skip > 0) {
      active.skip -= 1;
      return undefined;
    }
    active.left -= 1;
    return active.fault;
  }

  private challenge(): string {
    const nonce = randomBytes(16).toString('hex');
    this.nonces.set(nonce, performance.now());
    // The exact form F-KD-3323PMC sends: no `algorithm` (= MD5), empty opaque.
    return `Digest qop="auth", realm="${this.realm}", nonce="${nonce}", stale="false", opaque="", domain="::"`;
  }

  private authenticate(method: string, target: string, header: string | null): FakeIsapiAuthOutcome {
    if (!header || !/^Digest\s/i.test(header)) return 'none';
    if (this.locked) return 'locked';

    const p = Object.fromEntries(
      [...header.matchAll(/(\w+)=(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g)].map((m) => [m[1]!.toLowerCase(), m[2] ?? m[3] ?? '']),
    );
    const now = performance.now();
    for (const [nonce, issuedAt] of this.nonces) {
      if (now - issuedAt > this.nonceTtlMs) this.nonces.delete(nonce);
    }
    if (!this.nonces.has(p.nonce ?? '')) return 'expiredNonce';

    const md5 = (value: string) => createHash('md5').update(value, 'utf8').digest('hex');
    const ha1 = md5(`${this.credentials.login}:${this.realm}:${this.credentials.password}`);
    const ha2 = md5(`${method}:${target}`);
    const expected = md5(`${ha1}:${p.nonce}:${p.nc}:${p.cnonce}:auth:${ha2}`);
    const valid =
      p.username === this.credentials.login &&
      p.realm === this.realm &&
      p.uri === target &&
      p.qop === 'auth' &&
      (p.algorithm === undefined || p.algorithm.toUpperCase() === 'MD5') &&
      p.response === expected;
    if (valid) {
      this.consecutiveFailures = 0;
      return 'ok';
    }
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.lockAfterFailures) this.lockedUntil = now + this.lockoutMs;
    return 'wrong';
  }
}

export function startFakeIsapiDevice(options: FakeIsapiDeviceOptions = {}): FakeIsapiDevice {
  return new FakeIsapiDevice(options);
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}
