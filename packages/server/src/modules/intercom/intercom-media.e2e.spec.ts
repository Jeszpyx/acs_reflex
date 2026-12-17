import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  decodeMediaJson,
  MEDIA_CONTENT_TYPE,
  MEDIA_FRAME_TYPES,
  MediaFrameReader,
  type CurrentUser,
  type DeviceItem,
  type ErrorResponse,
  type MediaEnd,
  type MediaFrame,
  type MediaInit,
} from '@reflex/shared';
import { DomainEventsService } from '../../common/events/domain-events.service';
import { createE2eApp, type E2eApp, type E2eClient } from '../../testing/e2e-app';
import { notSupportResponse, startFakeIsapiDevice, type FakeIsapiDevice } from '../../testing/fake-isapi-device';
import { FAKE_RTSP_CODEC, startFakeRtspServer, type FakeRtspServer, type FakeRtspServerOptions } from '../../testing/fake-rtsp-server';
import { DEVICE_CONNECTION_SETTINGS, type DeviceConnectionSettings } from '../devices/connection/device-connection.constants';
import { DeviceConnections } from '../devices/connection/device-connections';
import { DeviceSupervisor } from '../devices/runtime/device-supervisor';
import { IntercomMediaHub } from './media/intercom-media-hub';
import {
  DEFAULT_INTERCOM_MEDIA_SETTINGS,
  INTERCOM_MEDIA_SETTINGS,
  MAX_VIEWERS,
  MAX_VIEWERS_PER_DEVICE,
  type IntercomMediaSettings,
} from './media/intercom-media.settings';

const MINUTE = 60_000;
const CREDENTIALS = { login: 'admin', password: 'Fake-Passw0rd-89' };

/** Сроки ужаты: боевые (10 с, 1–2–5 с, 5 с) проверяются по константам ниже. */
const FAST: IntercomMediaSettings = {
  ...DEFAULT_INTERCOM_MEDIA_SETTINGS,
  lingerMs: 400,
  reconnectDelaysMs: [50, 100, 200],
  heartbeatMs: 200,
  // IDR фейка — раз в 10 с (ниже): кэш не должен истечь раньше.
  gopMaxMs: 20_000,
  slowViewerMs: 500,
  rtspTimeouts: { connectMs: 1_000, requestMs: 1_000, silenceMs: 1_000, teardownMs: 300 },
};

/**
 * IDR раз в 250 кадров (10 с): второй зритель, получивший ключевой кадр за
 * доли секунды, получил его из кэша, а не дождался следующего.
 */
const GOP_LENGTH = 250;

interface Terminal {
  readonly rtsp: FakeRtspServer;
  readonly isapi: FakeIsapiDevice;
  deviceId: string;
}

interface Stream {
  readonly status: number;
  readonly headers: Headers;
  readonly frames: MediaFrame[];
  readonly openedAt: number;
  /** Сервер закрыл поток (или клиент прервал). */
  readonly done: Promise<void>;
  isDone(): boolean;
  close(): void;
}

/**
 * Шаг 175: видео и звук терминала в браузер — хаб, лимиты, кэш группы кадров,
 * медленный зритель, обрыв и пароль RTSP, закрытие по событиям. Фейковый
 * ISAPI-терминал отдаёт в `adminAccesses` порт фейкового RTSP-сервера.
 */
describe('Видео терминала: поток GET /intercom/:deviceId/media (e2e)', () => {
  let e2e: E2eApp;
  let manager: E2eClient;
  let watcher: E2eClient;
  let main: Terminal;
  let slow: Terminal;
  let wrongPassword: Terminal;
  const streams: Stream[] = [];

  const connectionSettings: DeviceConnectionSettings = {
    backoffInitialMs: 0,
    backoffMaxMs: 0,
    lostAuditDelayMs: 60 * MINUTE,
    livenessIntervalMs: 60 * MINUTE,
    offlineGraceMs: 0,
  };

  async function terminal(serial: string, rtspOptions: Partial<FakeRtspServerOptions> = {}): Promise<Terminal> {
    const rtsp = await startFakeRtspServer({ username: CREDENTIALS.login, password: CREDENTIALS.password, gopLength: GOP_LENGTH, ...rtspOptions });
    const isapi = startFakeIsapiDevice({ credentials: CREDENTIALS, identity: { serialNumber: serial }, rtsp });
    // Только опрос: поток событий — не дело этого шага.
    isapi.route('POST', '/ISAPI/Event/notification/subscribeEvent', () => notSupportResponse());
    return { rtsp, isapi, deviceId: '' };
  }

  async function addDevice(name: string, target: Terminal): Promise<void> {
    const created = await manager.post<DeviceItem>('/devices', { name });
    expect(created.status).toBe(201);
    target.deviceId = created.body.id;
    const connection = { host: '127.0.0.1', port: target.isapi.port, scheme: 'http', ...CREDENTIALS };
    expect((await manager.put(`/devices/${target.deviceId}/connection`, connection)).status).toBe(200);
    await e2e.prisma.device.update({ where: { id: target.deviceId }, data: { adoptionState: 'adopted' } });
  }

  beforeAll(async () => {
    main = await terminal('DS-MEDIA-0175');
    // P-кадры больше highWaterMark HTTP-ответа: backpressure воспроизводится детерминированно.
    slow = await terminal('DS-MEDIA-SLOW', { pFrameBytes: 32_000 });
    wrongPassword = await terminal('DS-MEDIA-AUTH', { password: 'Other-Passw0rd-1' });
    e2e = await createE2eApp('intercom-media', {
      override: (builder) =>
        builder
          .overrideProvider(DEVICE_CONNECTION_SETTINGS)
          .useValue(connectionSettings)
          .overrideProvider(INTERCOM_MEDIA_SETTINGS)
          .useValue(FAST),
    });
    manager = await e2e.operator(['devices.manage']);
    watcher = await e2e.operator(['intercom.use']);
    await addDevice('Проходная', main);
    await addDevice('Цех', slow);
    await addDevice('Склад', wrongPassword);
    await e2e.get(DeviceSupervisor).runOnce();
    await e2e.get(DeviceConnections).whenIdle();
    for (const target of [main, slow, wrongPassword]) expect(e2e.get(DeviceConnections).onlineSince(target.deviceId)).not.toBeNull();
  });

  afterAll(async () => {
    for (const stream of streams) stream.close();
    await e2e?.close();
    for (const target of [main, slow, wrongPassword]) {
      await target?.isapi.stop();
      await target?.rtsp.stop();
    }
  });

  const hub = () => e2e.get(IntercomMediaHub);

  async function open(client: E2eClient, deviceId: string, read = true): Promise<Stream> {
    const controller = new AbortController();
    const openedAt = performance.now();
    const response = await client.raw(`/intercom/${deviceId}/media`, { signal: controller.signal });
    const frames: MediaFrame[] = [];
    let finished = false;
    const done = (async () => {
      // Не читающий зритель (медленный) тело не трогает вовсе.
      if (!read || !response.ok || !response.body) return;
      const parser = new MediaFrameReader();
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { value, done: end } = await reader.read();
          if (end) break;
          frames.push(...parser.push(value));
        }
      } catch {
        // Прервано клиентом или сервером.
      }
    })().finally(() => {
      finished = read;
    });
    const stream: Stream = {
      status: response.status,
      headers: response.headers,
      frames,
      openedAt,
      done,
      isDone: () => finished,
      close: () => controller.abort(),
    };
    streams.push(stream);
    return stream;
  }

  const types = (stream: Stream) => stream.frames.map((frame) => frame.type);
  const count = (stream: Stream, type: number) => stream.frames.filter((frame) => frame.type === type).length;
  const endOf = (stream: Stream) => {
    const end = stream.frames.find((frame) => frame.type === MEDIA_FRAME_TYPES.end);
    return end ? decodeMediaJson<MediaEnd>(end).reason : null;
  };

  async function closeAll(): Promise<void> {
    for (const stream of streams.splice(0)) stream.close();
    await until(() => hub().state.viewers === 0);
  }

  it('без intercom.use — 403, RTSP не открывается', async () => {
    const res = await manager.raw(`/intercom/${main.deviceId}/media`);
    expect(res.status).toBe(403);
    expect(main.rtsp.connections).toBe(0);
  });

  it('устройство не принято — intercom.deviceUnavailable со статусом словами', async () => {
    const created = await manager.post<DeviceItem>('/devices', { name: 'Без адреса' });
    const res = await watcher.raw(`/intercom/${created.body.id}/media`);
    expect(res.status).toBe(409);
    const body = (await res.json()) as ErrorResponse;
    expect(body.code).toBe('intercom.deviceUnavailable');
    expect(body.message).toBe('Видео и разговор через устройство «Без адреса» недоступны. Состояние: Не принято');
  });

  it('порт RTSP — из возможностей терминала (Security/adminAccesses)', async () => {
    const capabilities = await e2e.prisma.deviceCapabilities.findUniqueOrThrow({ where: { deviceId: main.deviceId } });
    expect(capabilities.rtspPort).toBe(main.rtsp.port);
  });

  it('первый кадр init с codec-строкой, затем ключевой кадр и звук; запись в журнале', async () => {
    const stream = await open(watcher, main.deviceId);
    expect(stream.status).toBe(200);
    expect(stream.headers.get('content-type')).toBe(MEDIA_CONTENT_TYPE);
    expect(stream.headers.get('cache-control')).toBe('no-store');
    expect(stream.headers.get('x-accel-buffering')).toBe('no');

    await until(() => count(stream, MEDIA_FRAME_TYPES.audio) >= 3 && count(stream, MEDIA_FRAME_TYPES.video) >= 2);
    const media = stream.frames.filter((frame) => frame.type !== MEDIA_FRAME_TYPES.heartbeat);
    expect(media[0]!.type).toBe(MEDIA_FRAME_TYPES.init);
    expect(decodeMediaJson<MediaInit>(media[0]!)).toEqual({ codec: FAKE_RTSP_CODEC, audio: 'pcmu', sampleRate: 8000 });
    expect(media[1]!.type).toBe(MEDIA_FRAME_TYPES.keyframe);
    // Annex B: кадр начинается со стартового кода и SPS.
    expect([...media[1]!.data.subarray(0, 5)]).toEqual([0, 0, 0, 1, 0x67]);
    expect(media.find((frame) => frame.type === MEDIA_FRAME_TYPES.audio)!.data).toHaveLength(160);

    const me = await watcher.get<CurrentUser>('/auth/me');
    const journal = await e2e.prisma.event.findMany({ where: { type: 'intercom.videoOpened', deviceId: main.deviceId } });
    expect(journal).toHaveLength(1);
    expect(journal[0]!.actorUserId).toBe(me.body.id);
    expect(journal[0]!.summary).toBe('Открыто видео устройства Проходная');
  });

  it('второй зритель — одна RTSP-сессия на двоих, сразу получает кэш с IDR', async () => {
    const second = await open(watcher, main.deviceId);
    await until(() => count(second, MEDIA_FRAME_TYPES.keyframe) >= 1);
    // IDR фейка — раз в 10 с: за доли секунды ключевой кадр мог прийти только из кэша.
    expect(performance.now() - second.openedAt).toBeLessThan(1_500);
    expect(types(second).filter((type) => type !== MEDIA_FRAME_TYPES.heartbeat).slice(0, 2)).toEqual([
      MEDIA_FRAME_TYPES.init,
      MEDIA_FRAME_TYPES.keyframe,
    ]);
    expect(main.rtsp.connections).toBe(1);
    expect(main.rtsp.count('PLAY')).toBe(1);
  });

  it('heartbeat идёт и при видео', async () => {
    const [first] = streams;
    await until(() => count(first!, MEDIA_FRAME_TYPES.heartbeat) >= 2);
  });

  it(`пятый зритель устройства — отказ (не больше ${MAX_VIEWERS_PER_DEVICE}), всего — не больше ${MAX_VIEWERS}`, async () => {
    expect([MAX_VIEWERS_PER_DEVICE, MAX_VIEWERS]).toEqual([4, 8]);
    await open(watcher, main.deviceId);
    await open(watcher, main.deviceId);
    expect(hub().state.viewers).toBe(4);
    const fifth = await watcher.raw(`/intercom/${main.deviceId}/media`);
    expect(fifth.status).toBe(429);
    expect(((await fifth.json()) as ErrorResponse).code).toBe('intercom.tooManyViewers');
    expect(hub().state.viewers).toBe(4);
  });

  it('последний ушёл — TEARDOWN через lingerMs (в бою — 10 с)', async () => {
    expect(DEFAULT_INTERCOM_MEDIA_SETTINGS.lingerMs).toBe(10_000);
    const teardowns = main.rtsp.count('TEARDOWN');
    for (const stream of streams.splice(0)) stream.close();
    await until(() => hub().state.viewers === 0);
    const left = performance.now();
    await Bun.sleep(FAST.lingerMs / 2);
    expect(main.rtsp.count('TEARDOWN')).toBe(teardowns);
    expect(hub().state.playing(main.deviceId)).toBe(true);
    await until(() => main.rtsp.count('TEARDOWN') === teardowns + 1);
    expect(performance.now() - left).toBeGreaterThanOrEqual(FAST.lingerMs - 50);
    expect(hub().state.sessions).toBe(0);
    await until(() => main.rtsp.openConnections === 0);
  });

  it('медленный зритель (не читает тело) закрыт, другой продолжает получать', async () => {
    const reading = await open(watcher, slow.deviceId);
    await open(watcher, slow.deviceId, false);
    await until(() => hub().state.viewers === 2 && count(reading, MEDIA_FRAME_TYPES.keyframe) >= 1);

    await until(() => hub().state.viewers === 1, 8_000);
    const before = count(reading, MEDIA_FRAME_TYPES.video);
    await until(() => count(reading, MEDIA_FRAME_TYPES.video) >= before + 10);
    expect(reading.isDone()).toBe(false);
    expect(endOf(reading)).toBeNull();
    await closeAll();
  });

  it('обрыв RTSP — reconnecting и продолжение с init и ключевого кадра', async () => {
    const stream = await open(watcher, main.deviceId);
    await until(() => count(stream, MEDIA_FRAME_TYPES.keyframe) >= 1);
    const connections = main.rtsp.connections;

    main.rtsp.closeAfter(0);
    await until(() => count(stream, MEDIA_FRAME_TYPES.reconnecting) === 1);
    const at = types(stream).indexOf(MEDIA_FRAME_TYPES.reconnecting);
    await until(() => types(stream).slice(at).includes(MEDIA_FRAME_TYPES.keyframe) && count(stream, MEDIA_FRAME_TYPES.video) >= 3);
    const after = types(stream).slice(at + 1).filter((type) => type !== MEDIA_FRAME_TYPES.heartbeat);
    expect(after.slice(0, 2)).toEqual([MEDIA_FRAME_TYPES.init, MEDIA_FRAME_TYPES.keyframe]);
    expect(main.rtsp.connections).toBe(connections + 1);
    expect(stream.isDone()).toBe(false);
    await closeAll();
  });

  it('обрыв без восстановления — после попыток 1 → 2 → 5 с end(unavailable)', async () => {
    expect(DEFAULT_INTERCOM_MEDIA_SETTINGS.reconnectDelaysMs).toEqual([1_000, 2_000, 5_000]);
    const stream = await open(watcher, main.deviceId);
    await until(() => count(stream, MEDIA_FRAME_TYPES.keyframe) >= 1);
    const connections = main.rtsp.connections;

    // Терминал замолк целиком: сторож тишины рвёт сессию, новые не отвечают.
    main.rtsp.stall();
    await stream.done;
    expect(endOf(stream)).toBe('unavailable');
    expect(count(stream, MEDIA_FRAME_TYPES.reconnecting)).toBe(1);
    expect(main.rtsp.connections).toBe(connections + FAST.reconnectDelaysMs.length);
    expect(hub().state.sessions).toBe(0);
  }, 15_000);

  it('неверный пароль RTSP — end(authFailed) без повторов', async () => {
    const stream = await open(watcher, wrongPassword.deviceId);
    await stream.done;
    expect(endOf(stream)).toBe('authFailed');
    expect(types(stream).filter((type) => type !== MEDIA_FRAME_TYPES.heartbeat)).toEqual([MEDIA_FRAME_TYPES.end]);

    await Bun.sleep(FAST.reconnectDelaysMs.reduce((a, b) => a + b, 0) + 100);
    // Вызов digest и одна подпись — второй 401 подряд, и больше ни одного запроса.
    expect(wrongPassword.rtsp.requests.map((request) => request.method)).toEqual(['OPTIONS', 'DESCRIBE', 'DESCRIBE']);
    expect(wrongPassword.rtsp.connections).toBe(1);
    expect(hub().state.sessions).toBe(0);
  });

  it('отзыв права закрывает поток пользователя, чужой — продолжает', async () => {
    const victim = await e2e.operator(['intercom.use']);
    const victimStream = await open(victim, slow.deviceId);
    const otherStream = await open(watcher, slow.deviceId);
    await until(() => count(victimStream, MEDIA_FRAME_TYPES.keyframe) >= 1 && count(otherStream, MEDIA_FRAME_TYPES.keyframe) >= 1);

    const me = await victim.get<CurrentUser>('/auth/me');
    e2e.get(DomainEventsService).emit('user.permissionsChanged', { userId: me.body.id });

    await victimStream.done;
    expect(endOf(victimStream)).toBe('forbidden');
    expect(hub().state.viewers).toBe(1);
    const before = count(otherStream, MEDIA_FRAME_TYPES.video);
    await until(() => count(otherStream, MEDIA_FRAME_TYPES.video) > before);
    await closeAll();
  });

  it('выключение устройства закрывает поток и сессию RTSP', async () => {
    const stream = await open(watcher, slow.deviceId);
    await until(() => count(stream, MEDIA_FRAME_TYPES.keyframe) >= 1);
    const teardowns = slow.rtsp.count('TEARDOWN');

    expect((await manager.put(`/devices/${slow.deviceId}/enabled`, { enabled: false })).status).toBe(200);
    await stream.done;
    expect(endOf(stream)).toBe('deviceChanged');
    await until(() => slow.rtsp.count('TEARDOWN') === teardowns + 1);
    expect(hub().state.sessions).toBe(0);

    const again = await watcher.raw(`/intercom/${slow.deviceId}/media`);
    expect(again.status).toBe(409);
    expect(((await again.json()) as ErrorResponse).message).toBe('Видео и разговор через устройство «Цех» недоступны. Состояние: Выключено');
  });

  it('остановка сервера — end(shutdown) зрителям и TEARDOWN', async () => {
    expect((await manager.put(`/devices/${slow.deviceId}/enabled`, { enabled: true })).status).toBe(200);
    await e2e.get(DeviceSupervisor).runOnce();
    await e2e.get(DeviceConnections).whenIdle();
    const stream = await open(watcher, slow.deviceId);
    await until(() => count(stream, MEDIA_FRAME_TYPES.keyframe) >= 1);
    const teardowns = slow.rtsp.count('TEARDOWN');

    await hub().onModuleDestroy();
    await stream.done;
    expect(endOf(stream)).toBe('shutdown');
    expect(slow.rtsp.count('TEARDOWN')).toBe(teardowns + 1);
    expect(hub().state.sessions).toBe(0);
  });
});

async function until(condition: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error('until: condition not met');
    await Bun.sleep(10);
  }
}
