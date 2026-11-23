/**
 * Incremental multipart parser for ISAPI (stage2 plan, «Транспорт ISAPI»,
 * multipart) — no dependencies (ban №2).
 *
 * What it is for:
 * - the event stream (`subscribeEvent`, recon В5): `multipart/mixed;
 *   boundary=MIME_boundary`, open for hours, one part per event or heartbeat;
 * - multipart answers such as `CaptureFaceData` (recon В16: XML + JPEG).
 *
 * How the terminal writes it (recon logs `stream-subscribe.log.md`,
 * `capture-face.log.md`):
 * - the boundary is short (`MIME_boundary`) and could in principle occur in a
 *   JPEG, so a part with `Content-Length` is read by byte count, not by
 *   looking for the delimiter in its body;
 * - `Content-Length` counts the body without the CRLF that precedes the next
 *   delimiter (106 declared, 108 bytes between delimiters);
 * - a stream never sends the closing `--MIME_boundary--`: it is cut by the
 *   terminal or by us, and the end of input is a normal end;
 * - `CaptureFaceData` opens with an "envelope" part `Content-Type:
 *   multipart/form-data; boundary=MIME_boundary` whose `Content-Length` spans
 *   the rest of the answer and whose body is the inner parts with the same
 *   boundary, written right after the blank line without a CRLF.
 *
 * Decisions:
 * - A part with `Content-Length` is emitted as soon as its last byte arrives,
 *   not when the next delimiter does. Otherwise every event of the stream
 *   would wait for the next part — up to a heartbeat interval (10–18 s).
 * - A part without `Content-Length` ends at the next delimiter or at the end
 *   of input (the missing closing delimiter).
 * - Only parts the caller keeps (`keep`, textual by default) are buffered,
 *   up to `maxPartBytes`. The rest — JPEGs, anything unknown — are counted
 *   and dropped as they pass: a picture never sits in memory unasked.
 * - A kept part over the limit is not an error but a skipped part
 *   (`tooLarge`): the stream is only a signal (plan, «События устройств»),
 *   and breaking it would make the terminal re-send the same oversized part
 *   on every reconnect.
 * - A multipart part inside multipart (the envelope) is transparent: its
 *   headers and `Content-Length` are ignored and parsing goes on looking for
 *   the next delimiter. An inner boundary other than the outer one is not
 *   seen on the terminal and is not supported: its parts pass as junk.
 * - Errors are for what cannot be a multipart stream at all: no delimiter
 *   within `maxJunkBytes`, a header block over `maxHeaderBytes`.
 */

export type MultipartLimits = {
  /** Body of a kept part; a larger one is skipped (`tooLarge`), not buffered. */
  maxPartBytes: number;
  /** Header block of one part. */
  maxHeaderBytes: number;
  /** Preamble, or bytes between the end of a counted body and the next delimiter. */
  maxJunkBytes: number;
};

export const DEFAULT_MULTIPART_LIMITS: MultipartLimits = {
  // Stream parts are 270–900 bytes (recon), the capture XML is 133 bytes.
  // 64 KB is far above any textual part and still bounds a runaway one.
  maxPartBytes: 64 * 1024,
  // Recon headers are ~140 bytes.
  maxHeaderBytes: 8 * 1024,
  // Normally only the CRLF before a delimiter; a device that is not sending
  // multipart at all is recognised within this many bytes.
  maxJunkBytes: 64 * 1024,
};

export type MultipartOptions = {
  /** From the `Content-Type` header of the response — see `multipartBoundary`. */
  boundary: string;
  limits?: Partial<MultipartLimits>;
  /** Which parts are buffered; the rest are only counted. Default: `isTextualPart`. */
  keep?: (part: MultipartPartHead) => boolean;
};

export type MultipartPartHead = {
  /** Header names in lower case; a repeated header keeps the last value. */
  headers: Readonly<Record<string, string>>;
  /** Media type in lower case, without parameters (`application/json`). */
  contentType: string | undefined;
  /** `Content-Disposition` `name` (`AccessControllerEvent`, `FaceData`). */
  name: string | undefined;
  filename: string | undefined;
  /** Declared `Content-Length`, when present and a valid number. */
  contentLength: number | undefined;
};

/**
 * Why a part has no body:
 * - `notKept`   — `keep` said no (binary); only counted;
 * - `tooLarge`  — kept, but over `maxPartBytes`;
 * - `truncated` — input ended before the declared `Content-Length`.
 */
export type MultipartSkipReason = 'notKept' | 'tooLarge' | 'truncated';

export type MultipartPart = MultipartPartHead & {
  /** Body bytes that passed, kept or not. */
  size: number;
  body: Uint8Array | null;
  skipped: MultipartSkipReason | null;
};

export type MultipartErrorReason = 'boundary' | 'noDelimiter' | 'headersTooLarge' | 'ended';

/**
 * The message never quotes the input: a stream part is a device body and a
 * body may carry a pin (AGENTS.md, «Устройства», п. 1). Reason and offset only.
 */
export class MultipartError extends Error {
  constructor(
    readonly reason: MultipartErrorReason,
    readonly offset?: number,
  ) {
    super(offset === undefined ? `multipart: ${reason}` : `multipart: ${reason} at offset ${offset}`);
    this.name = 'MultipartError';
  }
}

/** JSON, XML and text parts — what the stream and ResponseStatus consist of. */
export function isTextualPart(part: MultipartPartHead): boolean {
  const type = part.contentType;
  if (type === undefined) return false;
  return type.startsWith('text/') || type.endsWith('/json') || type.endsWith('/xml') || type.endsWith('+json') || type.endsWith('+xml');
}

/** `boundary` parameter of a `Content-Type` header, quoted or not. */
export function multipartBoundary(contentType: string | null | undefined): string | undefined {
  if (!contentType) return undefined;
  const match = /(?:^|;)\s*boundary\s*=\s*(?:"([^"]*)"|([^;\s]*))/i.exec(contentType);
  const value = match?.[1] ?? match?.[2];
  return value ? value : undefined;
}

/** A part being read: `chunks` is null when it is only counted, and then `skipped` says why. */
type Body<K extends 'counted' | 'scanned'> = {
  kind: K;
  head: MultipartPartHead;
  size: number;
  chunks: Uint8Array[] | null;
  skipped: MultipartSkipReason | null;
};

type State =
  | { kind: 'junk'; seen: number }
  | { kind: 'delimiterTail' }
  | { kind: 'headers' }
  | (Body<'counted'> & { remaining: number })
  | Body<'scanned'>
  | { kind: 'done' };

const CR = 0x0d;
const LF = 0x0a;
const DASH = 0x2d;
const encoder = new TextEncoder();
const EMPTY = new Uint8Array(0);

/**
 * Push-style parser: feed chunks as they come (`push`), call `end` when the
 * input is over. Each call returns the parts completed by it.
 */
export class MultipartParser {
  private readonly limits: MultipartLimits;
  private readonly keep: (part: MultipartPartHead) => boolean;
  /** `--boundary`: the delimiter as it starts a line. */
  private readonly dashBoundary: Uint8Array;
  /** `\n--boundary`: the delimiter inside a body (the `\r` before it is optional). */
  private readonly bodyDelimiter: Uint8Array;
  private pending: Uint8Array = EMPTY;
  /** Input offset of `pending[0]`, for error messages. */
  private offset = 0;
  private state: State = { kind: 'junk', seen: 0 };
  private ended = false;

  constructor(options: MultipartOptions) {
    // RFC 2046: 1–70 characters, the last one not a space.
    if (!/^[0-9A-Za-z'()+_,\-./:=? ]{0,69}[0-9A-Za-z'()+_,\-./:=?]$/.test(options.boundary)) {
      throw new MultipartError('boundary');
    }
    this.limits = { ...DEFAULT_MULTIPART_LIMITS, ...options.limits };
    this.keep = options.keep ?? isTextualPart;
    this.dashBoundary = encoder.encode(`--${options.boundary}`);
    this.bodyDelimiter = encoder.encode(`\n--${options.boundary}`);
  }

  /** The closing delimiter was seen; the rest of the input is an epilogue and is ignored. */
  get done(): boolean {
    return this.state.kind === 'done';
  }

  push(chunk: Uint8Array): MultipartPart[] {
    if (this.ended) throw new MultipartError('ended');
    if (this.state.kind === 'done') return [];
    this.pending = this.pending.length === 0 ? chunk : concat(this.pending, chunk);
    const parts: MultipartPart[] = [];
    while (this.step(parts)) {
      // each step consumes input or changes state; stops when it needs more
    }
    return parts;
  }

  /**
   * End of input. The closing delimiter is optional (the stream is cut, not
   * closed): a part read to the delimiter is complete at the end of input, a
   * counted one short of its `Content-Length` is `truncated`.
   */
  end(): MultipartPart[] {
    if (this.ended) return [];
    this.ended = true;
    const state = this.state;
    const parts: MultipartPart[] = [];
    if (state.kind === 'counted') {
      parts.push({ ...state.head, size: state.size, body: null, skipped: 'truncated' });
    } else if (state.kind === 'scanned') {
      this.append(state, this.pending.subarray(0, this.scannedTailStart()));
      parts.push(finish(state));
    }
    // `junk`, `delimiterTail`, `headers`: nothing started a body — a stream cut
    // between parts or inside a header block. Nothing to emit.
    this.pending = EMPTY;
    this.state = { kind: 'done' };
    return parts;
  }

  /** One transition; `false` when more input is needed. */
  private step(parts: MultipartPart[]): boolean {
    const state = this.state;
    switch (state.kind) {
      case 'junk':
        return this.stepJunk(state);
      case 'delimiterTail':
        return this.stepDelimiterTail();
      case 'headers':
        return this.stepHeaders();
      case 'counted':
        return this.stepCounted(state, parts);
      case 'scanned':
        return this.stepScanned(state, parts);
      case 'done':
        this.pending = EMPTY;
        return false;
    }
  }

  /** Preamble or the gap after a counted body: skip to the next `--boundary`. */
  private stepJunk(state: { kind: 'junk'; seen: number }): boolean {
    const at = indexOf(this.pending, this.dashBoundary, 0);
    if (at < 0) {
      // Keep a possible partial delimiter at the end.
      const drop = Math.max(0, this.pending.length - (this.dashBoundary.length - 1));
      state.seen += drop;
      this.consume(drop);
      if (state.seen > this.limits.maxJunkBytes) throw new MultipartError('noDelimiter', this.offset);
      return false;
    }
    state.seen += at;
    if (state.seen > this.limits.maxJunkBytes) throw new MultipartError('noDelimiter', this.offset + at);
    this.consume(at + this.dashBoundary.length);
    this.state = { kind: 'delimiterTail' };
    return true;
  }

  /** After `--boundary`: `--` closes, otherwise optional padding and a line break. */
  private stepDelimiterTail(): boolean {
    const tail = delimiterTail(this.pending, 0);
    if (tail === 'incomplete') return false;
    if (tail === 'invalid') {
      // `--boundary` followed by something else is not a delimiter.
      this.state = { kind: 'junk', seen: 0 };
      return true;
    }
    if (tail === 'close') {
      this.state = { kind: 'done' };
      return true;
    }
    this.consume(tail);
    this.state = { kind: 'headers' };
    return true;
  }

  private stepHeaders(): boolean {
    const found = headerBlockEnd(this.pending);
    if (found === null) {
      if (this.pending.length > this.limits.maxHeaderBytes) throw new MultipartError('headersTooLarge', this.offset);
      return false;
    }
    if (found.end > this.limits.maxHeaderBytes) throw new MultipartError('headersTooLarge', this.offset);
    const head = parseHead(new TextDecoder().decode(this.pending.subarray(0, found.end)));
    this.consume(found.next);

    if (head.contentType?.startsWith('multipart/')) {
      // The envelope of `CaptureFaceData`: its body is the inner parts.
      this.state = { kind: 'junk', seen: 0 };
      return true;
    }
    let skipped: MultipartSkipReason | null = this.keep(head) ? null : 'notKept';
    if (head.contentLength !== undefined) {
      // Decided up front: a kept part declared over the limit is not buffered at all.
      if (skipped === null && head.contentLength > this.limits.maxPartBytes) skipped = 'tooLarge';
      this.state = { kind: 'counted', head, size: 0, chunks: skipped ? null : [], skipped, remaining: head.contentLength };
    } else {
      this.state = { kind: 'scanned', head, size: 0, chunks: skipped ? null : [], skipped };
    }
    return true;
  }

  private stepCounted(state: Extract<State, { kind: 'counted' }>, parts: MultipartPart[]): boolean {
    if (state.remaining > 0) {
      if (this.pending.length === 0) return false;
      const take = Math.min(state.remaining, this.pending.length);
      // Copy: `pending` may be the caller's chunk, and it is reused after this call.
      if (state.chunks) state.chunks.push(this.pending.slice(0, take));
      state.remaining -= take;
      state.size += take;
      this.consume(take);
      if (state.remaining > 0) return false;
    }
    parts.push(finish(state));
    // The CRLF and the next delimiter come after the counted body.
    this.state = { kind: 'junk', seen: 0 };
    return true;
  }

  private stepScanned(state: Extract<State, { kind: 'scanned' }>, parts: MultipartPart[]): boolean {
    let from = 0;
    for (;;) {
      const at = indexOf(this.pending, this.bodyDelimiter, from);
      if (at < 0) {
        // Hold back a possible partial delimiter (and the CR before it).
        const flush = Math.max(0, this.pending.length - this.bodyDelimiter.length);
        this.append(state, this.pending.subarray(0, flush));
        this.consume(flush);
        return false;
      }
      const tail = delimiterTail(this.pending, at + this.bodyDelimiter.length);
      if (tail === 'invalid') {
        from = at + 1;
        continue;
      }
      const dataEnd = at > 0 && this.pending[at - 1] === CR ? at - 1 : at;
      if (tail === 'incomplete') {
        this.append(state, this.pending.subarray(0, dataEnd));
        this.consume(dataEnd);
        return false;
      }
      this.append(state, this.pending.subarray(0, dataEnd));
      parts.push(finish(state));
      if (tail === 'close') {
        this.state = { kind: 'done' };
        return true;
      }
      this.consume(at + this.bodyDelimiter.length + tail);
      this.state = { kind: 'headers' };
      return true;
    }
  }

  private append(state: Extract<State, { kind: 'scanned' }>, data: Uint8Array): void {
    if (data.length === 0) return;
    state.size += data.length;
    if (!state.chunks) return;
    if (state.size > this.limits.maxPartBytes) {
      // Over the limit: drop what was buffered and only count from here on.
      state.chunks = null;
      state.skipped = 'tooLarge';
      return;
    }
    // Copy: `pending` may be the caller's chunk.
    state.chunks.push(data.slice());
  }

  /**
   * Where a body read to the end of input stops: before a delimiter whose
   * line break never came, or before one cut off midway — at least the CRLF
   * that precedes every delimiter is not body.
   */
  private scannedTailStart(): number {
    const data = this.pending;
    let end = indexOf(data, this.bodyDelimiter, 0);
    if (end < 0) {
      end = data.length;
      for (let k = Math.min(data.length, this.bodyDelimiter.length); k > 0; k--) {
        if (startsWith(data, this.bodyDelimiter.subarray(0, k), data.length - k)) {
          end = data.length - k;
          break;
        }
      }
    }
    return end > 0 && data[end - 1] === CR ? end - 1 : end;
  }

  private consume(count: number): void {
    if (count === 0) return;
    this.pending = count >= this.pending.length ? EMPTY : this.pending.subarray(count);
    this.offset += count;
  }
}

/** The whole body at once (a `CaptureFaceData` answer). */
export function parseMultipart(body: Uint8Array, options: MultipartOptions): MultipartPart[] {
  const parser = new MultipartParser(options);
  return [...parser.push(body), ...parser.end()];
}

/**
 * Parts of a stream as they arrive. Stops reading at the closing delimiter;
 * when the consumer stops iterating, the source is released (`for await`
 * cancels a `ReadableStream` on early exit).
 */
export async function* readMultipart(
  source: AsyncIterable<Uint8Array>,
  options: MultipartOptions,
): AsyncGenerator<MultipartPart, void, undefined> {
  const parser = new MultipartParser(options);
  for await (const chunk of source) {
    yield* parser.push(chunk);
    if (parser.done) return;
  }
  yield* parser.end();
}

// ---------------------------------------------------------------- helpers

/**
 * What follows `--boundary` at `from`: `close` for `--`, the length of
 * `[ \t]*\r?\n` for an opening delimiter, `invalid` for anything else.
 */
function delimiterTail(bytes: Uint8Array, from: number): 'close' | 'invalid' | 'incomplete' | number {
  if (from >= bytes.length) return 'incomplete';
  if (bytes[from] === DASH) {
    if (from + 1 >= bytes.length) return 'incomplete';
    return bytes[from + 1] === DASH ? 'close' : 'invalid';
  }
  let i = from;
  // RFC 2046 transport padding; bounded so junk cannot hold the parser here.
  while (i < bytes.length && i - from < 64 && (bytes[i] === 0x20 || bytes[i] === 0x09)) i++;
  if (i >= bytes.length) return i - from < 64 ? 'incomplete' : 'invalid';
  if (bytes[i] === LF) return i + 1 - from;
  if (bytes[i] === CR) {
    if (i + 1 >= bytes.length) return 'incomplete';
    return bytes[i + 1] === LF ? i + 2 - from : 'invalid';
  }
  return 'invalid';
}

/**
 * End of a header block: `end` — length of the header text, `next` — where
 * the body starts. An empty line right away is an empty block. CRLF and bare
 * LF line breaks are both accepted.
 */
function headerBlockEnd(bytes: Uint8Array): { end: number; next: number } | null {
  if (bytes.length >= 1 && bytes[0] === LF) return { end: 0, next: 1 };
  if (bytes.length >= 2 && bytes[0] === CR && bytes[1] === LF) return { end: 0, next: 2 };
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== LF) continue;
    // `\n\n` or `\n\r\n` after a line.
    if (i + 1 < bytes.length && bytes[i + 1] === LF) return { end: i, next: i + 2 };
    if (i + 2 < bytes.length && bytes[i + 1] === CR && bytes[i + 2] === LF) return { end: i, next: i + 3 };
  }
  return null;
}

function parseHead(text: string): MultipartPartHead {
  const headers: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  const type = headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
  const length = headers['content-length'];
  const disposition = headers['content-disposition'];
  return {
    headers,
    contentType: type ? type : undefined,
    name: disposition === undefined ? undefined : dispositionParam(disposition, 'name'),
    filename: disposition === undefined ? undefined : dispositionParam(disposition, 'filename'),
    // A length that is not a plain number is ignored: the part is read to the delimiter.
    contentLength: length !== undefined && /^\d{1,15}$/.test(length) ? Number(length) : undefined,
  };
}

function dispositionParam(disposition: string, param: string): string | undefined {
  const match = new RegExp(`(?:^|;)\\s*${param}\\s*=\\s*(?:"([^"]*)"|([^;\\s]*))`, 'i').exec(disposition);
  return match?.[1] ?? match?.[2] ?? undefined;
}

function finish(state: Body<'counted' | 'scanned'>): MultipartPart {
  return { ...state.head, size: state.size, body: state.chunks ? join(state.chunks, state.size) : null, skipped: state.skipped };
}

function startsWith(bytes: Uint8Array, prefix: Uint8Array, at: number): boolean {
  for (let j = 0; j < prefix.length; j++) if (bytes[at + j] !== prefix[j]) return false;
  return true;
}

function indexOf(haystack: Uint8Array, needle: Uint8Array, from: number): number {
  const first = needle[0]!;
  const last = haystack.length - needle.length;
  for (let i = haystack.indexOf(first, from); i !== -1 && i <= last; i = haystack.indexOf(first, i + 1)) {
    let j = 1;
    while (j < needle.length && haystack[i + j] === needle[j]) j++;
    if (j === needle.length) return i;
  }
  return -1;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

function join(chunks: Uint8Array[], size: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}
