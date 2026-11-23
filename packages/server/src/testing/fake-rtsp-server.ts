/**
 * Фейковый RTSP-сервер терминала для тестов (шаг 174): `Bun.listen` на порту 0.
 *
 * Как у F-KD-3323PMC (разведка 173, Д6):
 * - `OPTIONS` без пароля; `DESCRIBE`, `SETUP`, `PLAY`, `GET_PARAMETER`, `TEARDOWN` —
 *   digest MD5 **без `qop`**, подпись проверяется здесь же через node:crypto, а не
 *   общим digest.ts — ошибка там себя не спрячет;
 * - SDP без `sprop-parameter-sets`, с неправдивыми `packetization-mode=0` и
 *   `profile-level-id=4D0014`; `Content-Base`, `RTP-Info` и `timeout` у `Session`
 *   не шлёт (`timeout` — опцией); на `GET_PARAMETER` — 405 (его нет в `Public`), сессия
 *   при этом живёт (шаг 177);
 * - после `PLAY` — синтетика 25 к/с: перед каждым IDR SPS и PPS одиночными NAL,
 *   IDR разбит на FU-A, P-кадры — одиночные NAL; звук PCMU 50 пакетов/с. Первый
 *   кадр сессии — IDR. Перед каждым следующим IDR — два пустых пакета с marker и
 *   своей нумерацией seq (живой терминал, шаг 177).
 *
 * SPS — не из разведки (в SDP терминала его нет): собран по ISO 14496-10, §7.3.2.1
 * для Main 3.1, 1280×720 — `avc1.4d001f`. Содержимое IDR и P-кадров — случайные
 * байты без нулей (декодировать не нужно, а стартовых кодов внутри не будет).
 *
 * Режим `video` (шаг 177) вместо синтетики проигрывает по кругу настоящий
 * файл H.264 — тестовую таблицу для окна разговора на dev-сервере.
 *
 * Тест поднимает свой сервер и останавливает его в `afterAll` (AGENTS.md,
 * «Устройства», п. 9).
 */
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Socket, TCPSocketListener } from 'bun';

export const FAKE_RTSP_SPS = Uint8Array.of(0x67, 0x4d, 0x00, 0x1f, 0xf4, 0x02, 0x80, 0x2d, 0xc8);
export const FAKE_RTSP_PPS = Uint8Array.of(0x68, 0xee, 0x3c, 0x80);
export const FAKE_RTSP_CODEC = 'avc1.4d001f';
const IDR_BYTES = 3000;
const P_FRAME_BYTES = 600;
const FU_A_FRAGMENT_BYTES = 1200;
const AUDIO_PACKET_BYTES = 160;
const TICK_MS = 20;
const VIDEO_PAYLOAD_TYPE = 96;
const AUDIO_PAYLOAD_TYPE = 0;
const REALM = 'IP Camera(fake)';

const SDP = [
  'v=0',
  'o=- 1 1 IN IP4 0.0.0.0',
  's=HIK Media Server',
  'c=IN IP4 0.0.0.0',
  't=0 0',
  'a=control:*',
  'a=range:npt=0.0-',
  'm=video 0 RTP/AVP 96',
  'a=rtpmap:96 H264/90000',
  'a=fmtp:96 profile-level-id=4D0014;packetization-mode=0',
  'a=control:trackID=1',
  'm=audio 0 RTP/AVP 0',
  'a=rtpmap:0 PCMU/8000',
  'a=control:trackID=2',
  '',
].join('\r\n');

export interface FakeRtspServerOptions {
  readonly username: string;
  readonly password: string;
  /** `timeout=` в ответе `SETUP`; терминал его не шлёт — по умолчанию нет. */
  readonly sessionTimeoutSeconds?: number;
  /** IDR раз в столько кадров; у терминала — 50 (`GovLength`). */
  readonly gopLength?: number;
  /**
   * Размер P-кадра (одиночный NAL, не больше ~64 КБ — предел кадра `$`); по
   * умолчанию 600 байт. Крупные кадры — поток, который быстро забивает буферы
   * сокета зрителя, не читающего ответ (шаг 175).
   */
  readonly pFrameBytes?: number;
  /**
   * Вместо случайных байтов — настоящее видео, по кругу (шаг 177): H.264 Annex B,
   * один слайс на кадр, без B-кадров (`loadTestPattern()`). Браузер его
   * декодирует — окно разговора на dev-сервере показывает картинку.
   * `gopLength` и `pFrameBytes` тогда не действуют.
   */
  readonly video?: Uint8Array;
  /** Ответ на `GET_PARAMETER`; у терминала — `405 Method Not Allowed`. */
  readonly getParameterStatus?: string;
}

export interface FakeRtspRequest {
  readonly method: string;
  readonly uri: string;
  /** Пришёл с верной подписью digest. */
  readonly authorized: boolean;
}

interface ConnectionState {
  buffer: string;
  sessionId: string | null;
  videoChannel: number | null;
  audioChannel: number | null;
  timer: ReturnType<typeof setInterval> | null;
  tick: number;
  videoSeq: number;
  audioSeq: number;
  audioTimestamp: number;
  /** Своя нумерация пустых пакетов перед IDR (у терминала — отдельный счётчик). */
  emptySeq: number;
}

function md5(value: string): string {
  return createHash('md5').update(value).digest('hex');
}

/** Случайные байты без нулей: в Annex B не появится ложный стартовый код. */
function noise(size: number): Uint8Array {
  const bytes = new Uint8Array(randomBytes(size));
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === 0) bytes[i] = 1;
  return bytes;
}

/** Тестовая таблица 640×360, 4 с (`testing/assets/README.md`). */
export function loadTestPattern(): Promise<Uint8Array> {
  return Bun.file(fileURLToPath(new URL('./assets/test-pattern.h264', import.meta.url))).bytes();
}

/**
 * Annex B → кадры: NAL до слайса (SPS, PPS, SEI) идут в кадр этого слайса,
 * каждый слайс (тип 1 или 5) закрывает кадр. Нули в конце NAL — часть
 * 4-байтового стартового кода следующего.
 */
export function annexBAccessUnits(data: Uint8Array): Uint8Array[][] {
  const starts: number[] = [];
  for (let i = 0; i + 2 < data.length; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      starts.push(i + 3);
      i += 2;
    }
  }
  const units: Uint8Array[][] = [];
  let current: Uint8Array[] = [];
  starts.forEach((start, index) => {
    let end = index + 1 < starts.length ? starts[index + 1]! - 3 : data.length;
    while (end > start && data[end - 1] === 0) end--;
    const nal = data.subarray(start, end);
    current.push(nal);
    const type = nal[0]! & 0x1f;
    if (type === 1 || type === 5) {
      units.push(current);
      current = [];
    }
  });
  return units;
}

/**
 * Синтетический кадр: IDR раз в `gopLength` (SPS, PPS и FU-A), иначе один P-NAL.
 * Тот же генератор шлёт фейковый SIP-терминал (шаг 216).
 */
export function syntheticH264Payloads(
  frame: number,
  gopLength: number,
  idrBody: Uint8Array,
  pFrameBody: Uint8Array,
): Uint8Array[] {
  if (frame % gopLength === 0) {
    const nal = new Uint8Array(1 + idrBody.length);
    nal[0] = 0x65;
    nal.set(idrBody, 1);
    return [FAKE_RTSP_SPS, FAKE_RTSP_PPS, ...packetize(nal)];
  }
  const nal = new Uint8Array(1 + pFrameBody.length);
  nal[0] = 0x41;
  nal.set(pFrameBody, 1);
  return packetize(nal);
}

/** NAL → нагрузки RTP: короткий — как есть, длинный — FU-A (RFC 6184, §5.8) с NRI и типом исходного. */
function packetize(nal: Uint8Array): Uint8Array[] {
  if (nal.length <= FU_A_FRAGMENT_BYTES) return [nal];
  const body = nal.subarray(1);
  const fragments: Uint8Array[] = [];
  for (let offset = 0; offset < body.length; offset += FU_A_FRAGMENT_BYTES) {
    const chunk = body.subarray(offset, offset + FU_A_FRAGMENT_BYTES);
    const fragment = new Uint8Array(2 + chunk.length);
    fragment[0] = (nal[0]! & 0xe0) | 28;
    fragment[1] = (offset === 0 ? 0x80 : 0) | (offset + FU_A_FRAGMENT_BYTES >= body.length ? 0x40 : 0) | (nal[0]! & 0x1f);
    fragment.set(chunk, 2);
    fragments.push(fragment);
  }
  return fragments;
}

function rtpPacket(payloadType: number, seq: number, timestamp: number, ssrc: number, marker: boolean, payload: Uint8Array): Uint8Array {
  const packet = new Uint8Array(12 + payload.length);
  const view = new DataView(packet.buffer);
  packet[0] = 0x80;
  packet[1] = (marker ? 0x80 : 0) | payloadType;
  view.setUint16(2, seq & 0xffff);
  view.setUint32(4, timestamp >>> 0);
  view.setUint32(8, ssrc);
  packet.set(payload, 12);
  return packet;
}

function interleaved(channel: number, packet: Uint8Array): Uint8Array {
  const frame = new Uint8Array(4 + packet.length);
  frame[0] = 0x24;
  frame[1] = channel;
  frame[2] = packet.length >> 8;
  frame[3] = packet.length & 0xff;
  frame.set(packet, 4);
  return frame;
}

/** Параметры заголовка `Authorization: Digest a="b", c=d`. */
function digestParams(header: string): Map<string, string> {
  const params = new Map<string, string>();
  for (const m of header.replace(/^Digest\s+/i, '').matchAll(/([a-z]+)=(?:"([^"]*)"|([^,\s]+))/gi)) {
    params.set(m[1]!.toLowerCase(), m[2] ?? m[3] ?? '');
  }
  return params;
}

export class FakeRtspServer {
  readonly requests: FakeRtspRequest[] = [];
  /** Сколько соединений принято за всё время. */
  connections = 0;
  private readonly sockets = new Set<Socket<ConnectionState>>();
  private readonly dropped = new Set<number>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly nonce = randomBytes(16).toString('hex');
  private readonly idr = noise(IDR_BYTES);
  private readonly pFrame: Uint8Array;
  private readonly audio = new Uint8Array(AUDIO_PACKET_BYTES).fill(0xff);
  private readonly gopLength: number;
  /** Кадры видеофайла (`options.video`); `null` — синтетика. */
  private readonly fileUnits: Uint8Array[][] | null;
  private stalled = false;
  private nextSession = 0x1000;
  private listener: TCPSocketListener<ConnectionState> | null = null;

  constructor(private readonly options: FakeRtspServerOptions) {
    this.gopLength = options.gopLength ?? 50;
    this.pFrame = noise(options.pFrameBytes ?? P_FRAME_BYTES);
    this.fileUnits = options.video ? annexBAccessUnits(options.video) : null;
  }

  get port(): number {
    return this.listener!.port;
  }

  /** Сейчас открытых соединений. */
  get openConnections(): number {
    return this.sockets.size;
  }

  /** Сколько запросов `method` пришло. */
  count(method: string): number {
    return this.requests.filter((request) => request.method === method).length;
  }

  /** Пакет видео с этим `seq` не уходит (счётчик `seq` идёт дальше — у клиента разрыв). */
  dropPacket(seq: number): void {
    this.dropped.add(seq & 0xffff);
  }

  /** Сервер замолкает целиком: ни кадров, ни ответов на запросы. */
  stall(): void {
    this.stalled = true;
  }

  /** Снова отвечать и слать кадры после `stall`. Сокеты, открытые в тишине, сами не оживают. */
  resume(): void {
    this.stalled = false;
  }

  /** Через `ms` сервер закрывает все соединения. */
  closeAfter(ms: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      for (const socket of this.sockets) socket.end();
    }, ms);
    this.timers.add(timer);
  }

  /** В каждое соединение — байты, которые не RTSP и не кадр `$`. */
  sendGarbage(): void {
    for (const socket of this.sockets) socket.write('GARBAGE\r\n');
  }

  listen(): void {
    this.listener = Bun.listen<ConnectionState>({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open: (socket) => {
          this.connections += 1;
          this.sockets.add(socket);
          socket.data = {
            buffer: '',
            sessionId: null,
            videoChannel: null,
            audioChannel: null,
            timer: null,
            tick: 0,
            videoSeq: 1000,
            audioSeq: 5000,
            audioTimestamp: 0,
            emptySeq: 17_000,
          };
        },
        data: (socket, chunk) => this.onData(socket, chunk.toString('latin1')),
        close: (socket) => this.forget(socket),
        error: (socket) => this.forget(socket),
      },
    });
  }

  stop(): Promise<void> {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const socket of this.sockets) this.forget(socket);
    this.listener?.stop(true);
    return Promise.resolve();
  }

  private forget(socket: Socket<ConnectionState>): void {
    if (socket.data.timer) clearInterval(socket.data.timer);
    socket.data.timer = null;
    if (this.sockets.delete(socket)) socket.terminate();
  }

  private onData(socket: Socket<ConnectionState>, text: string): void {
    const state = socket.data;
    state.buffer += text;
    for (;;) {
      const end = state.buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      const [requestLine = '', ...lines] = state.buffer.slice(0, end).split('\r\n');
      const headers = new Map<string, string>();
      for (const line of lines) {
        const colon = line.indexOf(':');
        if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
      }
      const length = Number(headers.get('content-length') ?? '0');
      if (state.buffer.length < end + 4 + length) return;
      state.buffer = state.buffer.slice(end + 4 + length);
      const [method = '', uri = ''] = requestLine.split(' ');
      this.handle(socket, method, uri, headers);
    }
  }

  private handle(socket: Socket<ConnectionState>, method: string, uri: string, headers: Map<string, string>): void {
    const authorized = this.verify(method, uri, headers.get('authorization'));
    this.requests.push({ method, uri, authorized });
    if (this.stalled) return;
    const cseq = headers.get('cseq') ?? '0';
    const reply = (status: string, extra: string[] = [], body = ''): void => {
      const lines = [`RTSP/1.0 ${status}`, `CSeq: ${cseq}`, ...extra];
      if (body) lines.push('Content-Type: application/sdp', `Content-Length: ${Buffer.byteLength(body)}`);
      socket.write(`${lines.join('\r\n')}\r\n\r\n${body}`);
    };
    if (method === 'OPTIONS') return reply('200 OK', ['Public: OPTIONS, DESCRIBE, SETUP, TEARDOWN, PLAY, PAUSE']);
    if (!authorized) return reply('401 Unauthorized', [`WWW-Authenticate: Digest realm="${REALM}", nonce="${this.nonce}", stale="FALSE"`]);
    const state = socket.data;
    const session = (): string => `Session: ${state.sessionId}`;
    switch (method) {
      case 'DESCRIBE':
        return reply('200 OK', [], SDP);
      case 'SETUP': {
        const channel = Number(/interleaved=(\d+)/.exec(headers.get('transport') ?? '')?.[1] ?? 0);
        if (uri.endsWith('trackID=2')) state.audioChannel = channel;
        else state.videoChannel = channel;
        state.sessionId ??= (this.nextSession++).toString(16).toUpperCase();
        const timeout = this.options.sessionTimeoutSeconds;
        return reply('200 OK', [
          `Session: ${state.sessionId}${timeout === undefined ? '' : `;timeout=${timeout}`}`,
          `Transport: RTP/AVP/TCP;unicast;interleaved=${channel}-${channel + 1};ssrc=7a2f52e3`,
        ]);
      }
      case 'PLAY':
        reply('200 OK', [session()]);
        state.timer ??= setInterval(() => this.tick(socket), TICK_MS);
        return this.tick(socket);
      case 'GET_PARAMETER':
        return reply(this.options.getParameterStatus ?? '405 Method Not Allowed', [session()]);
      case 'TEARDOWN':
        if (state.timer) clearInterval(state.timer);
        state.timer = null;
        return reply('200 OK', [session()]);
      default:
        return reply('501 Not Implemented');
    }
  }

  private verify(method: string, uri: string, authorization: string | undefined): boolean {
    if (!authorization) return false;
    const params = digestParams(authorization);
    if (params.get('username') !== this.options.username || params.get('nonce') !== this.nonce) return false;
    if (params.get('realm') !== REALM || params.get('uri') !== uri) return false;
    const ha1 = md5(`${this.options.username}:${REALM}:${this.options.password}`);
    const ha2 = md5(`${method}:${uri}`);
    return params.get('response') === md5(`${ha1}:${this.nonce}:${ha2}`);
  }

  /** Раз в 20 мс: звук каждый тик, кадр видео — каждый второй (25 к/с). */
  private tick(socket: Socket<ConnectionState>): void {
    if (this.stalled) return;
    const state = socket.data;
    if (state.audioChannel !== null) {
      socket.write(interleaved(state.audioChannel, rtpPacket(AUDIO_PAYLOAD_TYPE, state.audioSeq++, state.audioTimestamp, 0x7a2f52e4, false, this.audio)));
      state.audioTimestamp += AUDIO_PACKET_BYTES;
    }
    if (state.videoChannel !== null && state.tick % 2 === 0) this.sendFrame(socket, state.tick / 2);
    state.tick += 1;
  }

  private sendFrame(socket: Socket<ConnectionState>, frame: number): void {
    const timestamp = frame * 3600;
    const payloads: Uint8Array[] = [];
    if (this.fileUnits) {
      for (const nal of this.fileUnits[frame % this.fileUnits.length]!) payloads.push(...packetize(nal));
    } else {
      payloads.push(...syntheticH264Payloads(frame, this.gopLength, this.idr, this.pFrame));
    }
    const state = socket.data;
    const keyframe = payloads.some((payload) => (payload[0]! & 0x1f) === 5 || ((payload[0]! & 0x1f) === 28 && (payload[1]! & 0x1f) === 5));
    if (keyframe && frame > 0) {
      for (let i = 0; i < 2; i++) {
        socket.write(interleaved(state.videoChannel!, rtpPacket(VIDEO_PAYLOAD_TYPE, state.emptySeq++ & 0xffff, timestamp, 0x7a2f52e3, true, new Uint8Array(0))));
      }
    }
    payloads.forEach((payload, index) => {
      const seq = state.videoSeq++ & 0xffff;
      if (this.dropped.has(seq)) return;
      const marker = index === payloads.length - 1;
      socket.write(interleaved(state.videoChannel!, rtpPacket(VIDEO_PAYLOAD_TYPE, seq, timestamp, 0x7a2f52e3, marker, payload)));
    });
  }
}

export function startFakeRtspServer(options: FakeRtspServerOptions): Promise<FakeRtspServer> {
  const server = new FakeRtspServer(options);
  server.listen();
  return Promise.resolve(server);
}
