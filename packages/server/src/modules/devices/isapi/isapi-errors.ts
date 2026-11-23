/**
 * ISAPI transport errors and their classes (stage2 plan, «Транспорт ISAPI»).
 *
 * These are internal errors of the device layer, not `AppException`s: the
 * runtime (DeviceLane, sync) decides by `errorClass` what to do, and the
 * `device.*` codes the UI sees come later (step 90) on top of them.
 *
 * Nothing in an IsapiError may carry a secret: no request or response bodies,
 * no `Authorization` header, no password, no query string (AGENTS.md,
 * «Устройства», п. 1). The fields below are all the diagnostics there are.
 */

/**
 * What the caller should do (plan table, classes a–e):
 * - `data` (a)            — our input is invalid; do not retry until it changes;
 * - `conflict` (b)        — another record holds the card/face; retry with backoff;
 * - `device` (c)          — device-level: full, not supported, auth failed; pause this kind of work;
 * - `transient` (d)       — busy, 5xx, read timeout, dropped connection; exponential backoff;
 * - `unknownOutcome` (e)  — a write timed out or broke mid-flight; retry (operations are idempotent).
 */
export type IsapiErrorClass = 'data' | 'conflict' | 'device' | 'transient' | 'unknownOutcome';

/**
 * Where it failed:
 * - `authFailed`   — 401 WITH a challenge on a fresh one (wrong login/password); the device's clients stop;
 * - `authStopped`  — refused locally: the device's clients are stopped after `authFailed`;
 * - `authExpired`  — the device kept answering 401 without a challenge (nonce expired, even a
 *                    fresh one during a slow exchange). Not a password refusal — never stops;
 * - `authProtocol` — the device offers no usable Digest (Basic only, unknown algorithm);
 * - `status`       — the device answered with a ResponseStatus error or a bad HTTP status;
 * - `timeout`      — no complete answer within the timeout of the request class;
 * - `network`      — connection refused, reset or closed;
 * - `tls`          — the certificate did not match the pinned one (or TLS failed);
 * - `aborted`      — the caller cancelled the request (shutdown);
 * - `tooLarge`     — the response exceeded the size limit;
 * - `badResponse`  — the body is not what the caller asked for (not JSON, broken JSON);
 * - `taskFailed`   — the device accepted a background task (a deletion) and then reported it failed.
 */
export type IsapiErrorKind =
  | 'authFailed'
  | 'authStopped'
  | 'authExpired'
  | 'authProtocol'
  | 'status'
  | 'timeout'
  | 'network'
  | 'tls'
  | 'aborted'
  | 'tooLarge'
  | 'badResponse'
  | 'taskFailed';

export type IsapiErrorDetails = {
  kind: IsapiErrorKind;
  errorClass: IsapiErrorClass;
  method: string;
  /** Path WITHOUT the query string (queries may carry ids and `iv=`). */
  path: string;
  httpStatus?: number;
  statusCode?: number;
  subStatusCode?: string;
  errorCode?: number;
  /** Only when it looks like a field name (`beyondARGSRangeLimit` puts one here). */
  errorMsg?: string;
};

export class IsapiError extends Error {
  readonly kind: IsapiErrorKind;
  readonly errorClass: IsapiErrorClass;
  readonly method: string;
  readonly path: string;
  readonly httpStatus: number | undefined;
  readonly statusCode: number | undefined;
  readonly subStatusCode: string | undefined;
  readonly errorCode: number | undefined;
  readonly errorMsg: string | undefined;

  constructor(details: IsapiErrorDetails) {
    // No `cause`: an underlying fetch error may quote the URL with its query.
    super(describeIsapiError(details));
    this.name = 'IsapiError';
    this.kind = details.kind;
    this.errorClass = details.errorClass;
    this.method = details.method;
    this.path = details.path;
    this.httpStatus = details.httpStatus;
    this.statusCode = details.statusCode;
    this.subStatusCode = details.subStatusCode;
    this.errorCode = details.errorCode;
    this.errorMsg = details.errorMsg;
  }
}

function describeIsapiError(d: IsapiErrorDetails): string {
  const parts = [`ISAPI ${d.method} ${d.path}: ${d.kind}`];
  if (d.httpStatus !== undefined) parts.push(`HTTP ${d.httpStatus}`);
  if (d.subStatusCode !== undefined) parts.push(d.subStatusCode);
  if (d.errorMsg !== undefined) parts.push(`(${d.errorMsg})`);
  parts.push(`[${d.errorClass}]`);
  return parts.join(' ');
}

/** Drops the query string: it is not logged or put into errors (plan, «Никогда не логировать»). */
export function stripQuery(path: string): string {
  const q = path.indexOf('?');
  return q === -1 ? path : path.slice(0, q);
}

/**
 * `errorMsg` (and `subStatusCode`, step 125) is device text from the response body. It is kept only when it
 * is a single identifier-like token — a field name such as `name` or
 * `UserInfo.employeeNo`. Free text is dropped (its meaning is already in
 * `subStatusCode`), and so is anything starting with a digit: a device that
 * ever echoed a value would echo a pin or a card number as digits.
 */
export function safeErrorMsg(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return /^[A-Za-z][A-Za-z0-9_.[\]]{0,63}$/.test(value) ? value : undefined;
}

/**
 * Exceptions to the per-`statusCode` default class, from docs/iflow/ErrorCode.xlsx
 * (only access-control-relevant rows; the table is 2000+ codes for all Hikvision
 * products) and the step 85 recon (docs/iflow/recon/…/README.md, «Коды ответов»).
 */
const SUB_STATUS_CLASS: Readonly<Record<string, IsapiErrorClass>> = {
  // 3 Device Error — default `device`; these are about our input or the moment.
  captureTimeout: 'data', // nobody showed a face within the window
  lowScore: 'data',
  fileSizeExceedError: 'data', // face picture too big
  pictureSizeExceedLimit: 'data',
  fileSizeExceedLimit: 'data',
  deviceAckTimeOut: 'transient',
  sendRequestError: 'transient',
  receiveError: 'transient',

  // 4 Invalid Operation — default `device` (notSupport, lowPrivilege, invalidID,
  // badAuthorization, loginPasswordError, userNameLocked, beyondNumberLimit…).
  alreadyExistThisFace: 'conflict', // same face on another person (ADR-0011, п. 16)
  alreadyExistCertificateNumber: 'conflict',
  poorFaceQuality: 'data',
  pictureDecodingFailed: 'data',
  noFaceInPicture: 'data',
  faceDetectFailed: 'data',
  getHumanFaceFrameFailed: 'data',
  'modelingFailed.': 'data',
  pictureModelingFailed: 'data',
  facePictureModelInvalid: 'data',
  detectionUndersSize: 'data',
  errorUserInfo: 'data',
  taskBusy: 'transient',

  // 6 Invalid Content — default `data` (badJsonContent, MessageParametersLack,
  // beyondARGSRangeLimit, SubpicAnalysisModelingError, illegalEmployeeNo…).
  cardNoAlreadyExist: 'conflict',
  employeeNoAlreadyExist: 'conflict',
  fingerPrintAlreadyExist: 'conflict',
  deviceCardFull: 'device',
  fingerprintFull: 'device',
  deployExceedMax: 'device', // no free subscription slot
  eventNotSupport: 'device',
  planNumberOverlap: 'device', // plan/template number outside the device range
  loginPasswordError: 'device',
  incorrentUserNameOrPassword: 'device', // sic, as in the table
  invalidSearchConditions: 'transient', // search handle expired — search again
};

/**
 * Default class by ResponseStatus `statusCode`:
 * 2 Device Busy → transient; 3 Device Error → device; 4 Invalid Operation →
 * device; 5 Invalid Format → data (our request is malformed); 6 Invalid
 * Content → data; 8 Batch Operation (partial/failed) → data.
 * Unknown codes → data: no retry loop and the error stays visible per record,
 * rather than pausing the whole device on something we do not understand.
 */
const STATUS_CODE_CLASS: Readonly<Record<number, IsapiErrorClass>> = {
  2: 'transient',
  3: 'device',
  4: 'device',
  5: 'data',
  6: 'data',
  8: 'data',
};

/** Class of a ResponseStatus error. Callers never get here for success codes. */
export function classifyResponseStatus(statusCode: number | undefined, subStatusCode: string | undefined): IsapiErrorClass {
  if (subStatusCode !== undefined) {
    const bySub = SUB_STATUS_CLASS[subStatusCode];
    if (bySub) return bySub;
  }
  if (statusCode !== undefined) {
    const byStatus = STATUS_CODE_CLASS[statusCode];
    if (byStatus) return byStatus;
  }
  return 'data';
}

/** Class of an HTTP error whose body carries no ResponseStatus. */
export function classifyHttpStatus(httpStatus: number): IsapiErrorClass {
  if (httpStatus === 403 || httpStatus === 404 || httpStatus === 405 || httpStatus === 501) return 'device';
  if (httpStatus >= 500 || httpStatus === 429 || httpStatus === 408) return 'transient';
  return 'data';
}
