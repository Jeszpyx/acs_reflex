import { createHash, randomBytes } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service';
import { driverOf } from '../catalog/device-driver';
import { DevicesRepository, type RuntimeDevice } from '../devices.repository';
import {
  buildInitOptions,
  buildPushServerOptions,
  formatPushCommand,
  parseCommandResult,
} from './push-protocol';

export type PendingPushCommand = {
  readonly id: number;
  readonly body: string;
  readonly enqueuedAt: number;
  resolve: (returnCode: number) => void;
  reject: (error: Error) => void;
};

type Session = {
  deviceId: string;
  registryCode: string;
  sessionId: string;
  lastSeenAt: number;
  nextCmdId: number;
  queue: PendingPushCommand[];
  /** Команды, отданные на getrequest и ждущие devicecmd. */
  inflight: Map<number, PendingPushCommand>;
};

const DEFAULT_OFFLINE_AFTER_MS = 90_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;

/**
 * Сессии Push по SN: очередь команд, last-seen для online, разбор ответов.
 * Исходящего HTTP к терминалу нет (ADR-0053).
 */
@Injectable()
export class ZktecoPushHub {
  private readonly logger = new Logger(ZktecoPushHub.name);
  private readonly bySn = new Map<string, Session>();
  private readonly snByDeviceId = new Map<string, string>();
  private offlineAfterMs = DEFAULT_OFFLINE_AFTER_MS;
  private commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS;

  constructor(
    private readonly prisma: PrismaService,
    private readonly devices: DevicesRepository,
  ) {}

  configure(options: { offlineAfterMs?: number; commandTimeoutMs?: number }): void {
    if (options.offlineAfterMs !== undefined) this.offlineAfterMs = options.offlineAfterMs;
    if (options.commandTimeoutMs !== undefined) this.commandTimeoutMs = options.commandTimeoutMs;
  }

  /** Есть ли недавняя активность Push у устройства. */
  isFresh(deviceId: string, now = Date.now()): boolean {
    const sn = this.snByDeviceId.get(deviceId);
    if (!sn) return false;
    const session = this.bySn.get(sn);
    return session !== undefined && now - session.lastSeenAt <= this.offlineAfterMs;
  }

  lastSeenAt(deviceId: string): number | null {
    const sn = this.snByDeviceId.get(deviceId);
    if (!sn) return null;
    return this.bySn.get(sn)?.lastSeenAt ?? null;
  }

  /**
   * Ставит команду и ждёт `return` с терминала. Таймаут — отказ (очередь сверки
   * повторит по своим правилам).
   */
  enqueue(deviceId: string, body: string, signal?: AbortSignal): Promise<number> {
    const sn = this.snByDeviceId.get(deviceId);
    if (!sn) {
      return Promise.reject(new Error('ZKTeco Push session is not bound to a serial number yet'));
    }
    let session = this.bySn.get(sn);
    if (!session) {
      session = this.createSession(deviceId, sn);
      this.bySn.set(sn, session);
    }
    const id = session.nextCmdId++;
    return new Promise<number>((resolve, reject) => {
      const pending: PendingPushCommand = {
        id,
        body,
        enqueuedAt: Date.now(),
        resolve,
        reject,
      };
      const onAbort = () => {
        this.dropPending(session!, id, new Error('ZKTeco Push command aborted'));
      };
      if (signal?.aborted) {
        reject(new Error('ZKTeco Push command aborted'));
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        this.dropPending(session!, id, new Error(`ZKTeco Push command ${id} timed out`));
      }, this.commandTimeoutMs);
      const finish = (fn: () => void) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        fn();
      };
      pending.resolve = (code) => finish(() => resolve(code));
      pending.reject = (error) => finish(() => reject(error));
      session!.queue.push(pending);
    });
  }

  async handleCdataGet(sn: string, query: Record<string, string | undefined>): Promise<string> {
    const device = await this.resolveDevice(sn);
    if (!device) return 'OK';
    const session = this.touch(device, sn);
    if (query.options === 'all') {
      return buildInitOptions({
        registryCode: session.registryCode,
        sessionId: session.sessionId,
      });
    }
    return 'OK';
  }

  async handlePing(sn: string): Promise<string> {
    const device = await this.resolveDevice(sn);
    if (!device) return 'OK';
    this.touch(device, sn);
    return 'OK';
  }

  /** GET/POST /iclock/push — конфигурация после registry (§7.5); без неё терминал не крутит getrequest. */
  async handlePushConfig(sn: string): Promise<string> {
    const device = await this.resolveDevice(sn);
    if (!device) return 'OK';
    const session = this.touch(device, sn);
    return buildPushServerOptions({
      registryCode: session.registryCode,
      sessionId: session.sessionId,
    });
  }

  async handleGetRequest(sn: string): Promise<string> {
    const device = await this.resolveDevice(sn);
    if (!device) return 'OK';
    const session = this.touch(device, sn);
    if (session.queue.length === 0) return 'OK';
    const lines: string[] = [];
    // Один getrequest — пачка команд (терминал принимает несколько строк).
    while (session.queue.length > 0 && lines.length < 8) {
      const next = session.queue.shift()!;
      session.inflight.set(next.id, next);
      lines.push(formatPushCommand(next.id, next.body));
    }
    return lines.length === 0 ? 'OK' : `${lines.join('\n')}\n`;
  }

  async handleDeviceCmd(sn: string, body: string): Promise<string> {
    const device = await this.resolveDevice(sn);
    if (!device) return 'OK';
    const session = this.touch(device, sn);
    const parsed = parseCommandResult(body);
    if (parsed === null) {
      this.logger.warn(`ZKTeco deviceCmd: unparsed body from ${maskSn(sn)}`);
      return 'OK';
    }
    const pending = session.inflight.get(parsed.id) ?? session.queue.find((item) => item.id === parsed.id);
    if (!pending) return 'OK';
    session.inflight.delete(parsed.id);
    session.queue = session.queue.filter((item) => item.id !== parsed.id);
    this.logger.log(`ZKTeco ${maskSn(sn)} cmd ${parsed.id} return=${parsed.returnCode}`);
    pending.resolve(parsed.returnCode);
    return 'OK';
  }

  async handleRegistry(sn: string): Promise<string> {
    const device = await this.resolveDevice(sn);
    // По протоколу: успех — `RegistryCode=…`; без кода терминал крутит registry заново.
    if (!device) return 'OK';
    const session = this.touch(device, sn);
    return `RegistryCode=${session.registryCode}`;
  }

  /** Устройство по SN среди добавленных моделей драйвера zkteco. */
  async resolveDevice(sn: string): Promise<RuntimeDevice | null> {
    const trimmed = sn.trim();
    if (trimmed === '') return null;
    const ref = await this.devices.findBySerialNumber(this.prisma, trimmed);
    if (!ref) return null;
    const device = await this.devices.findRuntimeDevice(this.prisma, ref.id);
    if (!device) return null;
    if (driverOf(device) !== 'zkteco') return null;
    if (!device.enabled) return null;
    this.bindSerial(device.id, trimmed);
    return device;
  }

  /** Привязка SN до первого Push (создание устройства с serial_number). */
  bindSerial(deviceId: string, serialNumber: string): void {
    const sn = serialNumber.trim();
    const previous = this.snByDeviceId.get(deviceId);
    if (previous && previous !== sn) this.unbindDevice(deviceId);
    if (!sn) return;
    const owner = this.bySn.get(sn)?.deviceId;
    if (owner && owner !== deviceId) this.unbindDevice(owner);
    this.snByDeviceId.set(deviceId, sn);
    if (!this.bySn.has(sn)) {
      // lastSeenAt=0: без реального Push не считаем online (isFresh = false).
      const session = this.createSession(deviceId, sn);
      session.lastSeenAt = 0;
      this.bySn.set(sn, session);
    } else {
      this.bySn.get(sn)!.deviceId = deviceId;
    }
  }

  /** Удалённые и отключённые терминалы больше не участвуют в очереди. */
  retainOnly(ids: ReadonlySet<string>): void {
    for (const id of this.snByDeviceId.keys()) {
      if (!ids.has(id)) this.unbindDevice(id);
    }
  }

  unbindDevice(deviceId: string): void {
    const sn = this.snByDeviceId.get(deviceId);
    this.snByDeviceId.delete(deviceId);
    if (!sn) return;
    const session = this.bySn.get(sn);
    if (!session || session.deviceId !== deviceId) return;
    for (const pending of [...session.queue, ...session.inflight.values()]) {
      pending.reject(new Error('ZKTeco device unbound'));
    }
    this.bySn.delete(sn);
  }

  private touch(device: RuntimeDevice, sn: string): Session {
    this.bindSerial(device.id, sn);
    const session = this.bySn.get(sn.trim())!;
    session.lastSeenAt = Date.now();
    return session;
  }

  private createSession(deviceId: string, sn: string): Session {
    return {
      deviceId,
      registryCode: randomToken(16),
      sessionId: sessionToken(sn),
      lastSeenAt: Date.now(),
      nextCmdId: 1,
      queue: [],
      inflight: new Map(),
    };
  }

  private dropPending(session: Session, id: number, error: Error): void {
    const fromQueue = session.queue.find((item) => item.id === id);
    const fromInflight = session.inflight.get(id);
    const pending = fromInflight ?? fromQueue;
    if (!pending) return;
    session.queue = session.queue.filter((item) => item.id !== id);
    session.inflight.delete(id);
    pending.reject(error);
  }
}

function randomToken(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

function sessionToken(sn: string): string {
  return createHash('sha256').update(`zkteco-session:${sn}:${Date.now()}`).digest('hex').slice(0, 32);
}

function maskSn(sn: string): string {
  if (sn.length <= 4) return '****';
  return `${sn.slice(0, 2)}…${sn.slice(-2)}`;
}
