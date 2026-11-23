import { Logger } from '@nestjs/common';
import type { Socket } from 'bun';

/**
 * Где сломалось:
 * - `connect`     — TCP-соединение не установилось (отказ, нет маршрута);
 * - `timeout`     — нет соединения или ответа за отведённое время;
 * - `closed`      — соединение закрылось, пока ждали ответ;
 * - `protocol`    — в потоке не RTSP: мусор, слишком большой ответ, нет `Session`;
 * - `status`      — ответ не 2xx;
 * - `auth`        — терминал не принял пароль (`RtspAuthError`);
 * - `unsupported` — в SDP нет трека H.264.
 *
 * Ни в одной ошибке нет тел, заголовка `Authorization`, пароля и адреса —
 * только метод, статус и id устройства (AGENTS.md, «Устройства», п. 1).
 */
export type RtspErrorKind = 'connect' | 'timeout' | 'closed' | 'protocol' | 'status' | 'auth' | 'unsupported';

export class RtspError extends Error {
  constructor(
    readonly kind: RtspErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'RtspError';
  }
}

/**
 * Почему закрылось соединение:
 * - `local`    — закрыли мы (`close()` сессии);
 * - `remote`   — терминал закрыл соединение;
 * - `stalled`  — тишина в потоке или нет ответа на keep-alive;
 * - `protocol` — в потоке не RTSP или терминал отверг keep-alive.
 */
export type RtspCloseReason = 'local' | 'remote' | 'stalled' | 'protocol';

export interface RtspResponse {
  readonly status: number;
  /** Имена — в нижнем регистре; повторяющийся заголовок (`WWW-Authenticate`) — все значения по порядку. */
  readonly headers: ReadonlyMap<string, readonly string[]>;
  readonly body: string;
}

export function rtspHeader(response: RtspResponse, name: string): string | undefined {
  return response.headers.get(name.toLowerCase())?.[0];
}

/**
 * Предел ответа RTSP вместе с телом. SDP терминала — меньше 1 КБ; кадр `$`
 * ограничен самим форматом — длина в 2 байтах, не больше 64 КБ.
 */
export const MAX_RTSP_MESSAGE_BYTES = 64 * 1024;
const INTERLEAVED_MARK = 0x24;
const RESPONSE_PREFIX = new TextEncoder().encode('RTSP/');
const HEAD_END = '\r\n\r\n';
const USER_AGENT = 'Reflex';
const EMPTY = new Uint8Array(0);
const utf8 = new TextDecoder();
const latin1 = new TextDecoder('latin1');

/**
 * Разбор потока TCP, где ответы RTSP и кадры `$<канал><длина 2 байта><данные>`
 * идут вперемешку (RFC 2326, §10.12). Кусок, начатый в одном чтении, дособирается
 * в следующем. Всё, что не начинается с `$` или `RTSP/`, и ответ больше
 * `MAX_RTSP_MESSAGE_BYTES` — `RtspError('protocol')`: синхронизацию потока не
 * восстановить, соединение рвётся.
 *
 * Кадры отдаются копией: буфер чтения сокета жить дольше вызова не обязан, а
 * куски NAL лежат в сборке кадра до его конца.
 */
export class RtspStreamParser {
  private pending: Uint8Array = EMPTY;

  constructor(
    private readonly onResponse: (response: RtspResponse) => void,
    private readonly onInterleaved: (channel: number, data: Uint8Array) => void,
  ) {}

  push(chunk: Uint8Array): void {
    // Сокет отдаёт `Buffer`, а у него `slice` — окно, не копия: разбор идёт по простому `Uint8Array`.
    const plain = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const data = this.pending.length === 0 ? plain : joinBytes(this.pending, plain);
    let offset = 0;
    try {
      for (let used = this.next(data, offset); used > 0; used = this.next(data, offset)) offset += used;
    } finally {
      this.pending = data.slice(offset);
    }
  }

  /** Сколько байт занял один ответ или кадр с `offset`; `0` — он ещё не пришёл целиком. */
  private next(data: Uint8Array, offset: number): number {
    const available = data.length - offset;
    if (available === 0) return 0;
    if (data[offset] === INTERLEAVED_MARK) {
      if (available < 4) return 0;
      const size = (data[offset + 2]! << 8) | data[offset + 3]!;
      if (available < 4 + size) return 0;
      this.onInterleaved(data[offset + 1]!, data.slice(offset + 4, offset + 4 + size));
      return 4 + size;
    }
    for (let i = 0; i < Math.min(available, RESPONSE_PREFIX.length); i++) {
      if (data[offset + i] !== RESPONSE_PREFIX[i]) throw new RtspError('protocol', 'RTSP stream out of sync');
    }
    const view = Buffer.from(data.buffer, data.byteOffset, data.length);
    const headEnd = view.indexOf(HEAD_END, offset);
    if (headEnd < 0) {
      if (available > MAX_RTSP_MESSAGE_BYTES) throw new RtspError('protocol', 'RTSP response head too large');
      return 0;
    }
    const [statusLine = '', ...lines] = latin1.decode(data.subarray(offset, headEnd)).split('\r\n');
    const status = /^RTSP\/\d\.\d (\d{3})(?: |$)/.exec(statusLine);
    if (!status) throw new RtspError('protocol', 'RTSP status line malformed');
    const headers = new Map<string, string[]>();
    for (const line of lines) {
      const colon = line.indexOf(':');
      if (colon <= 0) continue;
      const name = line.slice(0, colon).trim().toLowerCase();
      headers.set(name, [...(headers.get(name) ?? []), line.slice(colon + 1).trim()]);
    }
    const bodyStart = headEnd + HEAD_END.length;
    const length = Number(headers.get('content-length')?.[0] ?? '0');
    if (!Number.isSafeInteger(length) || length < 0 || bodyStart - offset + length > MAX_RTSP_MESSAGE_BYTES) {
      throw new RtspError('protocol', 'RTSP response too large');
    }
    if (data.length < bodyStart + length) return 0;
    this.onResponse({
      status: Number(status[1]),
      headers,
      body: utf8.decode(data.subarray(bodyStart, bodyStart + length)),
    });
    return bodyStart + length - offset;
  }
}

function joinBytes(head: Uint8Array, tail: Uint8Array): Uint8Array {
  const out = new Uint8Array(head.length + tail.length);
  out.set(head);
  out.set(tail, head.length);
  return out;
}

/** Обещание с пределом времени: по истечении — отказ ошибкой из `onTimeout`, исходное — без внимания. */
export function withDeadline<T>(promise: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export interface RtspConnectionOptions {
  readonly host: string;
  readonly port: number;
  /** Подпись в логе и ошибках — id устройства, не адрес. */
  readonly label: string;
  readonly connectTimeoutMs: number;
  onInterleaved(channel: number, data: Uint8Array): void;
  /** Ровно один раз — с первой причиной закрытия. */
  onClose(reason: RtspCloseReason): void;
}

interface Waiter {
  resolve(response: RtspResponse): void;
  reject(error: Error): void;
}

/**
 * TCP-соединение RTSP (`Bun.connect`): запросы, ответы по `CSeq` и кадры `$`
 * подписчику. Digest, `Session` и порядок запросов — дело `RtspSession`.
 */
export class RtspConnection {
  private readonly logger = new Logger(RtspConnection.name);
  private readonly parser: RtspStreamParser;
  private readonly waiters = new Map<number, Waiter>();
  private socket: Socket | null = null;
  private cseq = 0;
  private closed = false;
  /** Соединение не дождались (таймаут) — опоздавшее закрывается сразу. */
  private abandoned = false;

  private constructor(private readonly options: RtspConnectionOptions) {
    this.parser = new RtspStreamParser(
      (response) => this.onResponse(response),
      (channel, data) => options.onInterleaved(channel, data),
    );
  }

  static async open(options: RtspConnectionOptions): Promise<RtspConnection> {
    const connection = new RtspConnection(options);
    // Конец потока, закрытие и ошибка сокета — для сессии одно: терминал пропал.
    const closedByDevice = (): void => connection.close('remote');
    const connecting = Bun.connect({
      hostname: options.host,
      port: options.port,
      socket: {
        open: (socket) => {
          if (connection.abandoned) socket.terminate();
          else connection.socket = socket;
        },
        data: (_socket, chunk) => connection.onData(chunk),
        end: closedByDevice,
        close: closedByDevice,
        error: closedByDevice,
      },
    });
    try {
      await withDeadline(connecting, options.connectTimeoutMs, connection.timedOut('connect', options.connectTimeoutMs));
    } catch (error) {
      connection.abandoned = true;
      if (error instanceof RtspError) throw error;
      throw new RtspError('connect', `RTSP connect failed (device ${options.label})`);
    }
    return connection;
  }

  /** Отправляет запрос и ждёт ответ с тем же `CSeq`. */
  request(method: string, url: string, headers: Readonly<Record<string, string>>, timeoutMs: number): Promise<RtspResponse> {
    if (this.closed || !this.socket) {
      return Promise.reject(new RtspError('closed', `RTSP ${method}: connection closed (device ${this.options.label})`));
    }
    const cseq = ++this.cseq;
    const lines = [`${method} ${url} RTSP/1.0`, `CSeq: ${cseq}`, `User-Agent: ${USER_AGENT}`];
    for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`);
    const answer = new Promise<RtspResponse>((resolve, reject) => this.waiters.set(cseq, { resolve, reject }));
    // Запрос — меньше килобайта: в буфер нового сокета ложится целиком.
    this.socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    return withDeadline(answer, timeoutMs, this.timedOut(method, timeoutMs)).finally(() => this.waiters.delete(cseq));
  }

  private timedOut(what: string, ms: number): () => RtspError {
    return () => new RtspError('timeout', `RTSP ${what}: no answer in ${ms} ms (device ${this.options.label})`);
  }

  /** Закрывает сокет; ждущие ответа запросы получают `RtspError('closed')`. Повторный вызов ничего не делает. */
  close(reason: RtspCloseReason): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.values()) {
      waiter.reject(new RtspError('closed', `RTSP connection closed: ${reason} (device ${this.options.label})`));
    }
    this.waiters.clear();
    this.socket?.end();
    this.options.onClose(reason);
  }

  private onData(chunk: Uint8Array): void {
    if (this.closed) return;
    try {
      this.parser.push(chunk);
    } catch (error) {
      this.logger.warn(`RTSP device ${this.options.label}: stream dropped — ${(error as Error).message}`);
      this.close('protocol');
    }
  }

  private onResponse(response: RtspResponse): void {
    const cseq = Number(rtspHeader(response, 'cseq'));
    const waiter = this.waiters.get(cseq);
    this.waiters.delete(cseq);
    waiter?.resolve(response);
  }
}
