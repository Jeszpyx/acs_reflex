import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  AppException,
  formatErrorMessage,
  type ChangeDeviceNetworkDto,
  type DeviceNetworkChangeStatus,
  type DeviceNetworkView,
  type ErrorCode,
} from '@reflex/shared';
import type { User } from '../../../../generated/prisma/client';
import { DomainEventsService } from '../../../common/events/domain-events.service';
import { OUTBOX_POKER, type OutboxPoker } from '../../../common/events/outbox-poker';
import { withDomainEvents } from '../../../common/events/with-domain-events';
import { BackgroundWork } from '../../../common/lifecycle/background-work';
import { ipFamily } from '../../../common/net/cidr';
import { PrismaService } from '../../../database/prisma.service';
import { AuditWriter } from '../../audit/audit.writer';
import { addressAnswers } from '../connection/address-answers';
import { DEVICE_ADDRESS_POLICY, type DeviceAddressPolicy } from '../connection/device-address-policy';
import { addressOf, DEFAULT_DEVICE_PORT, DeviceClients } from '../connection/device-clients';
import { DeviceConnections } from '../connection/device-connections';
import { toDeviceException } from '../connection/device-errors';
import { parseDeviceIdentity } from '../connection/device-profile';
import { DevicesRepository, type RuntimeDevice } from '../devices.repository';
import { IsapiError } from '../isapi/isapi-errors';
import { DeviceLanes } from '../runtime/device-lanes';
import { NETWORK_ADDRESS_PATH, networkViewOf, withNewAddress } from './device-network';
import { DeviceNetworkChanges } from './device-network-changes';
import { assertReachable } from './device-reachable';

/** DI token of the waits of the IP change — tests shorten them. */
export const DEVICE_NETWORK_SETTINGS = Symbol('DEVICE_NETWORK_SETTINGS');

export type DeviceNetworkSettings = {
  /** The conflict check: how long to wait for a TCP connection to the new address. */
  conflictCheckMs: number;
  /**
   * How long the terminal may take to answer at the new address. Not
   * measured on the live terminal (В15, step 129): an address that needs a
   * reboot («Reboot Required») costs a restart — ~1–2 min on Hikvision-family
   * terminals, so 3 min, as the expected downtime after a reboot (step 120).
   */
  newAddressWaitMs: number;
  /** Then the old address: a terminal that did not move answers at once, a rebooting one within this. */
  oldAddressWaitMs: number;
  /** Pause between two checks of an address. */
  pollIntervalMs: number;
};

export const DEFAULT_DEVICE_NETWORK_SETTINGS: DeviceNetworkSettings = {
  conflictCheckMs: 2_000,
  newAddressWaitMs: 3 * 60_000,
  oldAddressWaitMs: 60_000,
  pollIntervalMs: 3_000,
};

/** What answered at an address: the device's terminal, another one, or nobody. */
type AddressCheck = 'ours' | 'other' | 'silent';

/**
 * The IP address change of a terminal (step 123; stage2 plan, «Смена IP»;
 * ADR-0022, «Смена сети»), `devices.manage`.
 *
 * In the request: the checks (an IPv4 of the allowed networks, not the
 * current one, not another device's, nobody answering there — the conflict
 * check), then the terminal's own object read and written whole with the new
 * address. A refusal of the terminal ends it here, nothing changed. A
 * connection cut mid-PUT is an unknown outcome — the terminal may have
 * switched before its answer left — and goes on to the checks like a success.
 *
 * In the background, minutes: the new address held in memory and asked until
 * the device's terminal answers there (serial number / MAC — not whoever
 * holds the address); if not, the old address. Only an answer at the new
 * address changes the database: the address + `device.networkChanged` with
 * the operator, in one transaction; the runtime reconnects on its next tick
 * (connectionKey). Otherwise the database keeps the old address and the
 * status tells the operator what to do. «Связь потеряна» is suppressed for
 * the whole window (expectDowntime) — the downtime is ours.
 *
 * Every exchange with the terminal goes through its lane, outside any
 * transaction (AGENTS.md, «Устройства», пп. 2, 4); the conflict check is not
 * an exchange with the terminal (addressAnswers).
 */
@Injectable()
export class DeviceNetworkService {
  private readonly logger = new Logger(DeviceNetworkService.name);
  private readonly work = new BackgroundWork();
  private readonly stopping = new AbortController();
  private readonly inFlight = new Set<Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: DevicesRepository,
    private readonly audit: AuditWriter,
    private readonly domainEvents: DomainEventsService,
    @Inject(OUTBOX_POKER) private readonly outbox: OutboxPoker,
    private readonly lanes: DeviceLanes,
    private readonly clients: DeviceClients,
    private readonly connections: DeviceConnections,
    private readonly changes: DeviceNetworkChanges,
    @Inject(DEVICE_ADDRESS_POLICY) private readonly addressPolicy: DeviceAddressPolicy,
    @Inject(DEVICE_NETWORK_SETTINGS) private readonly settings: DeviceNetworkSettings,
  ) {}

  /** The terminal's network as it reports it — the dialog warns of DHCP before the change. */
  async read(deviceId: string): Promise<DeviceNetworkView> {
    const device = await this.reachable(deviceId);
    const client = this.clients.clientOf(device);
    const response = await this.deviceCall(device, () =>
      this.lanes.laneOf(device.id).run('settings', ({ signal }) => client.request({ method: 'GET', path: NETWORK_ADDRESS_PATH, signal })),
    );
    return networkViewOf(response.xml());
  }

  async change(deviceId: string, dto: ChangeDeviceNetworkDto, actor: User): Promise<DeviceNetworkChangeStatus> {
    const device = await this.reachable(deviceId);
    const params = { name: device.name, deviceId: device.id };
    const newHost = dto.host;
    const oldHost = device.host!;
    const refuse = (code: ErrorCode, extra: Record<string, string> = {}): never => {
      const all = { ...params, host: newHost, ...extra };
      throw new AppException(code, all, { fieldErrors: { host: formatErrorMessage(code, all) } });
    };

    if (this.changes.isRunning(device.id)) throw new AppException('device.networkChangeInProgress', params);
    this.addressPolicy.assertAllowed(newHost);
    if (ipFamily(newHost) !== 'ipv4') refuse('device.networkIpVersion');
    if (newHost === oldHost) refuse('device.networkSameAddress');
    const holder = await this.repository.findOtherByHost(this.prisma, newHost, device.id);
    if (holder) refuse('device.networkAddressTaken', { holderName: holder.name, holderId: holder.id });
    const port = device.port ?? DEFAULT_DEVICE_PORT[device.scheme === 'http' ? 'http' : 'https'];
    if (await addressAnswers(newHost, port, this.settings.conflictCheckMs)) refuse('device.networkAddressBusy');
    // Checked again after the await: a second click may have got this far meanwhile.
    if (this.changes.isRunning(device.id)) throw new AppException('device.networkChangeInProgress', params);

    const client = this.clients.clientOf(device);
    this.changes.start(device.id, oldHost, newHost);
    try {
      await this.deviceCall(device, () =>
        this.lanes.laneOf(device.id).run('settings', async ({ signal }) => {
          const current = (await client.request({ method: 'GET', path: NETWORK_ADDRESS_PATH, signal })).xml();
          const body = withNewAddress(current, newHost);
          if (body === null) throw new AppException('device.notSupported', params);
          // Before the write: the terminal may be gone before it answers.
          const quietFor = this.settings.newAddressWaitMs + this.settings.oldAddressWaitMs + this.settings.pollIntervalMs;
          this.connections.expectDowntime(device.id, Date.now() + quietFor);
          try {
            await client.request({ method: 'PUT', path: NETWORK_ADDRESS_PATH, body, contentType: 'application/xml', signal });
          } catch (error) {
            // Cut or silent mid-PUT: the terminal may have switched before
            // answering — the checks below find out. A refusal is a refusal.
            if (error instanceof IsapiError && (error.kind === 'timeout' || error.kind === 'network')) return;
            throw error;
          }
        }),
      );
    } catch (error) {
      // Nothing changed on the terminal: the operator has the reason in the response.
      this.changes.forget(device.id);
      throw error;
    }

    const following = this.work.run(() => this.follow(device, oldHost, newHost, actor));
    if (following) {
      this.inFlight.add(following);
      void following.finally(() => this.inFlight.delete(following));
    }
    return this.changes.statusOf(device.id)!;
  }

  /** Aborts the waits and waits for the checks in flight (DeviceSupervisor shutdown). */
  shutdown(deadlineMs: number): Promise<boolean> {
    this.stopping.abort();
    return this.work.stop({ deadlineMs });
  }

  /** Resolves when no change is being followed — for tests. */
  async whenIdle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  private async follow(device: RuntimeDevice, oldHost: string, newHost: string, actor: User): Promise<void> {
    const params = { name: device.name, deviceId: device.id, oldHost, newHost };
    try {
      this.changes.advance(device.id, 'checkingNew');
      const atNew = await this.waitFor(device, newHost, this.settings.newAddressWaitMs);
      if (this.stopping.signal.aborted) return;

      if (atNew === 'ours') {
        // The terminal answers there — that is its address now, whatever the
        // row says meanwhile (an operator's edit of the connection included).
        await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
          await this.repository.updateHost(tx, device.id, newHost);
          await this.audit.write(tx, {
            type: 'device.networkChanged',
            actor,
            target: { device: { id: device.id, name: device.name } },
            params: { name: device.name, oldHost, newHost },
          });
          return { result: undefined };
        });
        this.changes.finish(device.id, null);
        this.connections.poke(device.id);
        return;
      }

      this.changes.advance(device.id, 'checkingOld');
      const atOld = await this.waitFor(device, oldHost, this.settings.oldAddressWaitMs);
      if (this.stopping.signal.aborted) return;
      const code: ErrorCode =
        atOld === 'ours' ? 'device.networkNotApplied' : atNew === 'other' ? 'device.networkOtherTerminal' : 'device.networkLost';
      this.changes.finish(device.id, { code, params });
      this.logger.warn(`Device ${device.id}: IP change not confirmed (${code})`);
      // The wait is over: from now on a silent terminal is an accident.
      this.connections.endExpectedDowntime(device.id);
      this.connections.poke(device.id);
    } catch (error) {
      // The database, not the terminal: the terminal's answers are handled in waitFor.
      this.logger.error('IP change follow-up failed', error instanceof Error ? error.stack : String(error));
      this.changes.finish(device.id, { code: 'common.internal', params: {} });
    }
  }

  /**
   * Asks the address until the device's terminal answers or `budgetMs` runs
   * out. Another device's answer ends it at once — it will not become ours —
   * and so does a refusal of the password: one attempt per address, a
   * stranger's IP lock is not ours to trip (DeviceClients.clientAt).
   */
  private async waitFor(device: RuntimeDevice, host: string, budgetMs: number): Promise<AddressCheck> {
    const client = this.clients.clientAt(device, host);
    const lane = this.lanes.laneOf(device.id);
    const deadline = Date.now() + budgetMs;
    do {
      try {
        const identity = await lane.run('settings', async ({ signal }) =>
          parseDeviceIdentity(
            (await client.request({ method: 'GET', path: '/ISAPI/System/deviceInfo', timeout: 'probe', signal })).xml(),
          ),
        );
        return sameTerminal(device, identity) ? 'ours' : 'other';
      } catch (error) {
        if (!(error instanceof IsapiError)) throw error;
        if (error.kind === 'aborted') return 'silent';
        // Network and timeouts: not there yet. Anything else is an answer,
        // and not the terminal's (another password, certificate, protocol).
        if (error.kind !== 'network' && error.kind !== 'timeout') return 'other';
      }
      if (!(await pause(this.settings.pollIntervalMs, this.stopping.signal))) return 'silent';
    } while (Date.now() < deadline);
    return 'silent';
  }

  /** See assertReachable. */
  private async reachable(deviceId: string): Promise<RuntimeDevice> {
    const device = await this.repository.findRuntimeDevice(this.prisma, deviceId);
    assertReachable(device, this.connections);
    return device;
  }

  private async deviceCall<T>(device: RuntimeDevice, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (error instanceof IsapiError) {
        // Stored before the operator hears of it: a restart must not spend another attempt (ADR-0012).
        if (error.kind === 'authFailed') await this.connections.recordAuthFailure(device);
        throw toDeviceException(error, { id: device.id, name: device.name, address: addressOf(device) });
      }
      throw error;
    }
  }
}

/**
 * The same terminal: serial number, else MAC — as the runtime checks an
 * adopted device (DeviceConnections.acceptIdentity). A device that never
 * reported either takes the first ISAPI answer with its password.
 */
function sameTerminal(
  device: Pick<RuntimeDevice, 'serialNumber' | 'macAddress'>,
  identity: { serialNumber: string | null; macAddress: string | null },
): boolean {
  if (device.serialNumber !== null) return identity.serialNumber === device.serialNumber;
  if (device.macAddress !== null) return identity.macAddress === device.macAddress;
  return true;
}

/** `false` — stopped by shutdown. */
function pause(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve(true);
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', stop, { once: true });
  });
}
