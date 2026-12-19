import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { AppException, assertNever } from '@reflex/shared';
import type { Device } from '../../../../generated/prisma/client';
import { driverOf } from '../catalog/device-driver';
import { DEVICE_SECRET_CIPHER, type DeviceSecretCipher } from '../credentials/device-secret-cipher';
import { DeviceExchangeLog } from '../diagnostics/device-exchange-log';
import {
  IsapiAuthGuard,
  IsapiClient,
  ISAPI_TRANSPORT_SETTINGS,
  type IsapiEndpoint,
  type IsapiTransportSettings,
} from '../isapi/isapi-client';

export const DEFAULT_DEVICE_PORT = { http: 80, https: 443 } as const;

/** The columns a client is built from. */
export type DeviceConnectionFields = Pick<
  Device,
  | 'id'
  | 'catalogModel'
  | 'host'
  | 'port'
  | 'scheme'
  | 'login'
  | 'passwordNonce'
  | 'passwordCipher'
  | 'passwordTag'
  | 'passwordKeyId'
  | 'tlsCertificatePem'
> & {
  /** Для ZKTeco Push обязателен; у ISAPI может отсутствовать в пробных клиентах. */
  serialNumber?: string | null;
};

/**
 * Why the runtime cannot talk to a device at all — nothing is sent then:
 * - `modelUnknown` — the catalog of this release has no such model (the
 *   system was rolled back below the device, ADR-0046, п. 5): no driver to
 *   talk to it. Checked first;
 * - `notConfigured` — no address, login or password (ISAPI) / no serial (ZKTeco Push);
 * - `certificateNotConfirmed` — HTTPS, but the operator has not confirmed the
 *   certificate yet (step 92): the password goes only to a pinned one.
 */
export type ConnectionGap = 'modelUnknown' | 'notConfigured' | 'certificateNotConfirmed';

export function connectionGap(device: DeviceConnectionFields): ConnectionGap | null {
  if (driverOf(device) === null) return 'modelUnknown';
  const driver = driverOf(device);
  // ADR-0053: Push — идентичность по SN, исходящего HTTP нет.
  if (driver === 'zkteco') {
    const sn = device.serialNumber?.trim() ?? '';
    return sn === '' ? 'notConfigured' : null;
  }
  if (device.host === null || device.login === null || device.passwordCipher === null) return 'notConfigured';
  if (device.scheme !== 'http' && device.tlsCertificatePem === null) return 'certificateNotConfirmed';
  return null;
}

/**
 * The ISAPI clients of the devices, one per device, plus the one thing every
 * client of a device must share — its IsapiAuthGuard (ADR-0012, «Правила
 * 401»): a password refusal on one channel stops the others, or each channel
 * spends its own attempt toward the terminal's IP lock.
 *
 * The client is the one the device's lane uses (main slot — one nonce context,
 * one request at a time). It is rebuilt when the connection parameters change;
 * the guard is not: a new address does not undo a password refusal (only a
 * new password or the operator's retry does — DeviceConnections).
 */
@Injectable()
export class DeviceClients {
  private readonly guards = new Map<string, IsapiAuthGuard>();
  private readonly clients = new Map<string, { key: string; client: IsapiClient }>();
  private readonly streamClients = new Map<string, { key: string; client: IsapiClient }>();
  private readonly doorClients = new Map<string, { key: string; client: IsapiClient }>();

  constructor(
    @Inject(DEVICE_SECRET_CIPHER) private readonly cipher: DeviceSecretCipher,
    @Inject(ISAPI_TRANSPORT_SETTINGS) private readonly transport: IsapiTransportSettings,
    private readonly exchanges: DeviceExchangeLog,
  ) {}

  guardOf(deviceId: string): IsapiAuthGuard {
    let guard = this.guards.get(deviceId);
    if (!guard) {
      guard = new IsapiAuthGuard();
      this.guards.set(deviceId, guard);
    }
    return guard;
  }

  /**
   * The lane's client of a configured device (`connectionGap` is `null`).
   * Throws what `DeviceSecretCipher.decrypt` throws when the password was
   * encrypted with another key.
   */
  clientOf(device: DeviceConnectionFields): IsapiClient {
    const key = connectionKey(device);
    const cached = this.clients.get(device.id);
    if (cached?.key === key) return cached.client;
    const client = this.build(device);
    this.clients.set(device.id, { key, client });
    return client;
  }

  /**
   * The event stream's client (step 101): its own nonce context — the stream
   * is opened while the lane's requests go on (ADR-0012, п. 3) — and the
   * device's guard, so a refusal on either channel stops both.
   */
  streamClientOf(device: DeviceConnectionFields): IsapiClient {
    const key = connectionKey(device);
    const cached = this.streamClients.get(device.id);
    if (cached?.key === key) return cached.client;
    const client = this.build(device);
    this.streamClients.set(device.id, { key, client });
    return client;
  }

  /**
   * The client of the lane's reserved slot (step 120): door control runs
   * there while the main slot is busy — at the same time as the main slot's
   * request, so in a nonce context of its own (ADR-0012, п. 3; DeviceLane,
   * `LaneSlot`). The device's guard, as every client of it.
   */
  doorClientOf(device: DeviceConnectionFields): IsapiClient {
    const key = connectionKey(device);
    const cached = this.doorClients.get(device.id);
    if (cached?.key === key) return cached.client;
    const client = this.build(device);
    this.doorClients.set(device.id, { key, client });
    return client;
  }

  /**
   * A client of the device's credentials at another address — the IP change
   * (step 123) asks there whether the terminal moved. Not cached, and a guard
   * of its own: whoever answers at the probed address is not proven to be the
   * terminal, and its refusal of the password must not stop the device
   * (ADR-0012, «Правила 401»). The caller makes one attempt per address on a
   * refusal — a stranger's IP lock is not ours to trip.
   */
  clientAt(device: DeviceConnectionFields, host: string): IsapiClient {
    return this.build({ ...device, host }, 'elsewhere');
  }

  /** Forgets devices outside `deviceIds` (removed); their guard goes with them. */
  retainOnly(deviceIds: ReadonlySet<string>): void {
    for (const id of this.clients.keys()) if (!deviceIds.has(id)) this.clients.delete(id);
    for (const id of this.streamClients.keys()) if (!deviceIds.has(id)) this.streamClients.delete(id);
    for (const id of this.doorClients.keys()) if (!deviceIds.has(id)) this.doorClients.delete(id);
    for (const id of this.guards.keys()) if (!deviceIds.has(id)) this.guards.delete(id);
    this.exchanges.retainOnly(deviceIds);
  }

  /**
   * `elsewhere` — a client at another address (`clientAt`): a guard of its
   * own, and its exchanges are not the device's diagnostics — the look for a
   * moved terminal fails by design until it answers (step 125).
   */
  private build(device: DeviceConnectionFields, at: 'device' | 'elsewhere' = 'device'): IsapiClient {
    // A point of the driver choice (ADR-0046, п. 10): a second driver breaks the build here.
    const driver = driverOf(device);
    switch (driver) {
      case 'isapi':
        return this.buildIsapi(device, at);
      case 'zkteco':
        // Исходящего ISAPI-клиента у Push нет (ADR-0053).
        throw new AppException('device.notConfigured', { name: device.id, deviceId: device.id });
      case null:
        throw new AppException('device.modelUnknown', { deviceId: device.id });
      default:
        return assertNever(driver);
    }
  }

  private buildIsapi(device: DeviceConnectionFields, at: 'device' | 'elsewhere'): IsapiClient {
    const authGuard = at === 'device' ? this.guardOf(device.id) : new IsapiAuthGuard();
    const password = this.cipher.decrypt(device.id, {
      nonce: device.passwordNonce!,
      ciphertext: device.passwordCipher!,
      tag: device.passwordTag!,
      keyId: device.passwordKeyId!,
    });
    return new IsapiClient(
      endpointOf(device),
      { login: device.login!, password },
      {
        label: device.id,
        settings: this.transport,
        authGuard,
        onExchange: at === 'device' ? this.exchanges.observerOf(device.id) : undefined,
      },
    );
  }
}

export function endpointOf(device: DeviceConnectionFields): IsapiEndpoint {
  const port = device.port ?? undefined;
  if (device.scheme === 'http') return { scheme: 'http', host: device.host!, port };
  return { scheme: 'https', host: device.host!, port, pinnedCertificatePem: device.tlsCertificatePem };
}

/** `host` or `host:port` as the operator entered it — for messages. */
export function addressOf(device: Pick<Device, 'host' | 'port'>): string {
  const host = device.host ?? '';
  // IPv6 in brackets, or the port merges into the address.
  if (device.port === null) return host;
  return `${host.includes(':') ? `[${host}]` : host}:${device.port}`;
}

/**
 * Everything a client is built from. The password enters as its ciphertext
 * nonce (a new password always gets a new nonce), the certificate as a hash:
 * the key is compared, never shown, but there is no reason to keep secrets in it.
 */
export function connectionKey(device: DeviceConnectionFields): string {
  // Для Push номер задаёт соединение. ISAPI узнаёт его при первом опросе, без смены параметров связи.
  if (driverOf(device) === 'zkteco') return 'zkteco|' + (device.serialNumber?.trim() ?? '');
  const pem = device.tlsCertificatePem === null ? '' : createHash('sha256').update(device.tlsCertificatePem).digest('hex');
  const nonce = device.passwordNonce === null ? '' : Buffer.from(device.passwordNonce).toString('hex');
  return [device.scheme, device.host, device.port, device.login, nonce, device.passwordKeyId, pem].join('|');
}
