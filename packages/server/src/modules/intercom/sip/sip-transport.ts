import { createSocket, type Socket } from 'node:dgram';
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';
import type { SipClock } from './sip-clock';
import type { SipPeer } from './sip-message';

/** Датаграмма больше этого отбрасывается, не разбираясь (шаг 213). */
export const SIP_MAX_DATAGRAM = 4096;

/** Жетонное ведро: 50 сообщений/с с одного адреса, запас — на ту же секунду. */
const RATE_PER_SEC = 50;

interface Bucket {
  tokens: number;
  at: number;
}

type InterfaceAddresses = Record<string, Pick<NetworkInterfaceInfo, 'family' | 'internal' | 'address'>[] | undefined>;

/**
 * Адрес в Contact и Via, когда сокет слушает все интерфейсы.
 * Петля — 127.0.0.1; иначе свой адрес в той же подсети, что и терминал.
 */
export function sipContactHost(bind: string, peer: string, interfaces: () => InterfaceAddresses = networkInterfaces): string {
  if (bind !== '0.0.0.0' && bind !== '::') return bind;
  if (peer.startsWith('127.')) return '127.0.0.1';
  const prefix = `${peer.split('.').slice(0, 3).join('.')}.`;
  let fallback = '127.0.0.1';
  for (const list of Object.values(interfaces())) {
    for (const item of list ?? []) {
      if (item.family !== 'IPv4' || item.internal) continue;
      fallback = item.address;
      if (item.address.startsWith(prefix)) return item.address;
    }
  }
  return fallback;
}

/**
 * UDP-сокет станции. Чужой адрес, слишком большая датаграмма и лимит
 * сообщений отбрасываются молча: счётчик растёт, в лог на каждое — нет.
 */
export class SipTransport {
  dropped = 0;
  private socket: Socket | null = null;
  private allowed = new Set<string>();
  private readonly buckets = new Map<string, Bucket>();
  private onDatagram: ((payload: Buffer, from: SipPeer) => void) | null = null;

  constructor(private readonly clock: SipClock) {}

  setAllowed(hosts: Iterable<string>): void {
    this.allowed = new Set(hosts);
    // Чужой адрес ведра не получает (incoming отсекает раньше). Снятый с разрешения — забываем.
    for (const address of this.buckets.keys()) {
      if (!this.allowed.has(address)) this.buckets.delete(address);
    }
  }

  /** Размер ведра не больше числа разрешённых адресов: чужие и снятые сюда не попадают. */
  get bucketCount(): number {
    return this.buckets.size;
  }

  listen(handler: (payload: Buffer, from: SipPeer) => void): void {
    this.onDatagram = handler;
  }

  resetRateLimits(): void {
    this.buckets.clear();
  }

  async bind(port: number, address: string): Promise<{ port: number; address: string }> {
    const socket = createSocket('udp4');
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('error', reject);
        socket.bind(port, address, () => {
          socket.off('error', reject);
          resolve();
        });
      });
    } catch (error) {
      socket.close();
      throw error;
    }
    socket.on('error', () => {
      // Ошибка сокета без пакета: в сообщение нечего положить, пакет уже не прочитать.
      this.dropped += 1;
    });
    socket.on('message', (payload, rinfo) => {
      this.incoming(payload, { address: rinfo.address, port: rinfo.port });
    });
    this.socket = socket;
    const bound = socket.address();
    return { port: bound.port, address: bound.address };
  }

  send(message: string, to: SipPeer): void {
    this.socket?.send(Buffer.from(message, 'latin1'), to.port, to.address);
  }

  incoming(payload: Buffer, from: SipPeer): void {
    if (payload.length > SIP_MAX_DATAGRAM || !this.allowed.has(from.address) || !this.take(from.address)) {
      this.dropped += 1;
      return;
    }
    this.onDatagram?.(payload, from);
  }

  async close(): Promise<void> {
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    await new Promise<void>((resolve) => socket.close(() => resolve()));
  }

  private take(address: string): boolean {
    const now = this.clock.now();
    let bucket = this.buckets.get(address);
    if (!bucket) {
      bucket = { tokens: RATE_PER_SEC, at: now };
      this.buckets.set(address, bucket);
    } else {
      bucket.tokens = Math.min(RATE_PER_SEC, bucket.tokens + ((now - bucket.at) / 1000) * RATE_PER_SEC);
      bucket.at = now;
    }
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }
}
