import { Inject, Injectable } from '@nestjs/common';
import {
  AppException,
  formatErrorMessage,
  type DeviceIdentity,
  type DeviceItem,
  type DeviceProbeResult,
  type ProbeDeviceDto,
  type SaveDeviceConnectionDto,
  type SetDeviceEnabledDto,
} from '@reflex/shared';
import type { User } from '../../../../generated/prisma/client';
import { isUniqueViolation } from '../../../common/database/prisma-errors';
import { DomainEventsService } from '../../../common/events/domain-events.service';
import { OUTBOX_POKER, type OutboxPoker } from '../../../common/events/outbox-poker';
import { withDomainEvents } from '../../../common/events/with-domain-events';
import { PrismaService } from '../../../database/prisma.service';
import { AuditWriter } from '../../audit/audit.writer';
import { driverOf } from '../catalog/device-driver';
import { DEVICE_SECRET_CIPHER, type DeviceSecretCipher } from '../credentials/device-secret-cipher';
import { DevicesRepository, type DeviceWithAccessGroupCount } from '../devices.repository';
import { DevicesService } from '../devices.service';
import { IsapiClient, ISAPI_TRANSPORT_SETTINGS, type IsapiEndpoint, type IsapiTransportSettings } from '../isapi/isapi-client';
import { IsapiError } from '../isapi/isapi-errors';
import { certificateFingerprint, fetchPeerCertificate } from '../isapi/peer-certificate';
import { DeviceLanes } from '../runtime/device-lanes';
import { DeviceClients } from './device-clients';
import { DeviceConnections } from './device-connections';
import { DEVICE_ADDRESS_POLICY, type DeviceAddressPolicy } from './device-address-policy';
import { toDeviceException, type DeviceLabel } from './device-errors';
import { modelCheckRefusal } from './device-model-check';
import { readDeviceProfile } from './device-profile';

const DEFAULT_PORT = { http: 80, https: 443 } as const;

/**
 * Connection form and "check connection" (step 92).
 *
 * The probe goes through the device's lane like any other request (AGENTS.md,
 * «Устройства», п. 2), with the `settings` priority: it waits for the request
 * in flight, not for the whole queue of photos. Its client has a nonce context
 * of its own (it may pin a certificate the lane's client does not have yet),
 * but the device's shared auth guard (step 94): the probe is the operator's
 * "retry" after a password refusal — exactly one attempt per click, and a
 * refusal is stored like one from the background runtime (ADR-0012).
 *
 * Every device exchange happens before the transaction (п. 4): the
 * transaction only stores what the probe learned.
 */
@Injectable()
export class DeviceConnectionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: DevicesRepository,
    private readonly devices: DevicesService,
    private readonly audit: AuditWriter,
    private readonly domainEvents: DomainEventsService,
    @Inject(OUTBOX_POKER) private readonly outbox: OutboxPoker,
    @Inject(DEVICE_SECRET_CIPHER) private readonly cipher: DeviceSecretCipher,
    @Inject(DEVICE_ADDRESS_POLICY) private readonly addressPolicy: DeviceAddressPolicy,
    @Inject(ISAPI_TRANSPORT_SETTINGS) private readonly transport: IsapiTransportSettings,
    private readonly lanes: DeviceLanes,
    private readonly clients: DeviceClients,
    private readonly connections: DeviceConnections,
  ) {}

  async updateConnection(id: string, dto: SaveDeviceConnectionDto, actor: User): Promise<DeviceItem> {
    const existing = await this.findOrThrow(id);
    this.addressPolicy.assertAllowed(dto.host);

    const hasPassword = existing.passwordCipher !== null;
    if (dto.password === '' && !hasPassword) {
      throw new AppException('device.passwordRequired', undefined, {
        fieldErrors: { password: formatErrorMessage('device.passwordRequired') },
      });
    }

    const unchanged =
      dto.password === '' &&
      existing.host === dto.host &&
      existing.port === dto.port &&
      existing.scheme === dto.scheme &&
      existing.login === dto.login;
    // Nothing to write — no SD write and no journal entry for a no-op (as in DevicesService.update).
    if (unchanged) return this.devices.get(id);

    // Encryption is CPU work — outside the transaction (docs/PATTERNS.md, «Транзакции и аудит»).
    const password = dto.password === '' ? undefined : this.cipher.encrypt(id, dto.password);

    await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
      await this.repository.updateConnection(tx, id, {
        host: dto.host,
        port: dto.port,
        scheme: dto.scheme,
        login: dto.login,
        ...(password && { password }),
        // The pin belongs to the terminal, not to the address: a new IP of the
        // same terminal still matches it, a different terminal does not (the
        // probe then asks to confirm the new certificate). Only HTTP makes it
        // meaningless.
        ...(dto.scheme === 'http' && { tlsCertificatePem: null }),
      });

      // Only the device name: no address history in params, and never the password.
      await this.audit.write(tx, {
        type: 'device.connectionChanged',
        actor,
        target: { device: { id: existing.id, name: existing.name } },
        params: { name: existing.name },
      });

      return { result: undefined };
    });

    // After the commit: the runtime picks the new parameters up at once. A new
    // password also lifts a refusal — the repository cleared the stored flag
    // in the same write, the guard is lifted here (one attempt).
    if (password) this.clients.guardOf(id).resume();
    this.connections.poke(id);

    return this.devices.get(id);
  }

  /**
   * Enable / disable (step 96). Disabled = maintenance: the runtime drops the
   * connection on its next tick, nothing is revoked on the terminal — the UI
   * warns that it keeps admitting everyone stored on it (plan, «Принятие
   * устройства, чужие люди, замена»).
   */
  async setEnabled(id: string, dto: SetDeviceEnabledDto, actor: User): Promise<DeviceItem> {
    const device = await this.findOrThrow(id);
    await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
      // A repeated click changes nothing: no SD write beyond the check, no journal entry.
      if (await this.repository.setEnabled(tx, id, dto.enabled)) {
        await this.audit.write(tx, {
          type: dto.enabled ? 'device.enabled' : 'device.disabled',
          actor,
          target: { device: { id: device.id, name: device.name } },
          params: { name: device.name },
        });
      }
      return { result: undefined };
    });
    this.connections.poke(id);
    return this.devices.get(id);
  }

  /**
   * The operator confirms that the quarantined device is now another
   * terminal (step 96).
   *
   * The device becomes `new` again and loses the old terminal's pinned
   * certificate. Chosen over "adopt the new terminal as is": a new device
   * gets nothing but the connection (no people, pins or photos) until it is
   * adopted, and adoption (step 116) is exactly what the plan asks of a
   * confirmed replacement — clearing the terminal, a full upload, a new
   * event epoch. Over HTTPS the operator then confirms the new certificate
   * by a probe, as for a device connected for the first time.
   */
  async confirmReplacement(id: string, actor: User): Promise<DeviceItem> {
    const device = await this.findOrThrow(id);
    const params = { name: device.name, deviceId: device.id };
    await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
      // Conditional: of two operators confirming at once, the second gets a conflict, not a second entry.
      if (!(await this.repository.confirmReplacement(tx, id))) throw new AppException('device.notReplaced', params);
      await this.audit.write(tx, {
        type: 'device.replacementConfirmed',
        actor,
        target: { device: { id: device.id, name: device.name } },
        params: { name: device.name },
      });
      return { result: undefined };
    });
    this.connections.poke(id);
    return this.devices.get(id);
  }

  async probe(id: string, dto: ProbeDeviceDto, actor: User): Promise<DeviceProbeResult> {
    const device = await this.findOrThrow(id);
    const params = { name: device.name, deviceId: device.id };

    // No driver in this release for the device's model — nothing to probe it with.
    if (driverOf(device) === null) throw new AppException('device.modelUnknown', params);
    if (device.host === null || device.login === null || device.passwordCipher === null) {
      throw new AppException('device.notConfigured', params);
    }
    // Disabled = "do not talk to it" (maintenance); the operator enables it first.
    if (!device.enabled) throw new AppException('device.disabled', params);
    // The allowed networks may have changed since the address was saved.
    this.addressPolicy.assertAllowed(device.host);

    const scheme = device.scheme === 'http' ? 'http' : 'https';
    const port = device.port ?? DEFAULT_PORT[scheme];
    const label: DeviceLabel = {
      id: device.id,
      name: device.name,
      // IPv6 in brackets, or the port merges into the address.
      address: device.port === null ? device.host : `${device.host.includes(':') ? `[${device.host}]` : device.host}:${device.port}`,
    };
    const adopted = device.adoptionState !== 'new';
    const lane = this.lanes.laneOf(device.id);

    let endpoint: IsapiEndpoint;
    let pinNow: { pem: string; fingerprint: string } | null = null;
    let fingerprint: string | null = null;

    if (scheme === 'https') {
      // The bare TLS handshake is an exchange with the terminal too — through the lane.
      const peer = await this.deviceCall(label, () =>
        lane.run('settings', () => fetchPeerCertificate(device.host!, port, this.transport.timeoutsMs.probe)),
      );
      const pinned = device.tlsCertificatePem;
      const pinnedFingerprint = pinned === null ? null : certificateFingerprint(pinned);
      fingerprint = peer.fingerprint;

      if (pinned !== null && pinnedFingerprint === peer.fingerprint) {
        endpoint = { scheme, host: device.host, port, pinnedCertificatePem: pinned };
      } else {
        // An adopted terminal with another certificate is a possible
        // replacement: confirming that is its own action (step 96), not a probe.
        if (adopted && pinned !== null) throw toDeviceException(tlsMismatch(), label);
        // Not confirmed yet: nothing, not even a digest response, goes to a
        // certificate the operator has not seen. Stricter than the ADR-0012
        // "HTTPS without verification" first probe — the operator confirms
        // first, then the password goes out, pinned.
        if (dto.trustedFingerprint === undefined) {
          return { outcome: 'certificateUntrusted', fingerprint: peer.fingerprint, pinnedFingerprint };
        }
        if (dto.trustedFingerprint !== peer.fingerprint) throw new AppException('device.certificateChanged', params);
        // Pinned from the first request: if the terminal swapped the
        // certificate after the handshake above, the request fails on TLS.
        endpoint = { scheme, host: device.host, port, pinnedCertificatePem: peer.pem };
        pinNow = peer;
      }
    } else {
      endpoint = { scheme, host: device.host, port };
    }

    let password: string;
    try {
      password = this.cipher.decrypt(device.id, {
        nonce: device.passwordNonce!,
        ciphertext: device.passwordCipher,
        tag: device.passwordTag!,
        keyId: device.passwordKeyId!,
      });
    } catch (error) {
      throw new AppException('device.credentialsKeyMismatch', params, { cause: error });
    }

    // One client per probe; the guard is the device's, lifted for exactly one
    // attempt: this click is the operator's "retry" (ADR-0012, «Правила 401»).
    const guard = this.clients.guardOf(device.id);
    guard.resume();
    const client = new IsapiClient(
      endpoint,
      { login: device.login, password },
      { label: device.id, settings: this.transport, authGuard: guard },
    );
    const profile = await this.deviceCall(label, async () => {
      try {
        return await lane.run('settings', ({ signal }) => readDeviceProfile(client, signal));
      } catch (error) {
        // Stored before the operator hears of it: a restart must not spend another attempt.
        if (error instanceof IsapiError && error.kind === 'authFailed') await this.connections.recordAuthFailure(device);
        throw error;
      }
    });
    if (device.authFailedAt !== null) await this.connections.clearAuthFailure(device.id);
    this.connections.poke(device.id);

    // Another model at the address (ADR-0046, п. 7): refused before anything
    // is stored — the device stays «not checked», as at the other refusals.
    const refusal = modelCheckRefusal(device, profile.identity);
    if (refusal) throw refusal;
    await this.assertSameTerminal(device, profile.identity, adopted);
    await this.saveProbeResult(device, profile.identity, pinNow?.pem ?? null, actor);

    return {
      outcome: 'connected',
      identity: profile.identity,
      capabilities: profile.capabilities,
      certificate: fingerprint === null ? null : { fingerprint, pinnedNow: pinNow !== null },
    };
  }

  private async findOrThrow(id: string): Promise<DeviceWithAccessGroupCount> {
    const device = await this.repository.findById(this.prisma, id);
    if (!device) throw new AppException('common.notFound');
    return device;
  }

  private async deviceCall<T>(label: DeviceLabel, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (error instanceof IsapiError) throw toDeviceException(error, label);
      throw error;
    }
  }

  /**
   * An adopted device must keep answering as the same terminal: its people,
   * pins and photos would otherwise go to another one. Quarantine and
   * confirmation are steps 94 and 96; the probe only refuses.
   * A new device takes whatever answers — that is what connecting it means.
   */
  private async assertSameTerminal(
    device: DeviceWithAccessGroupCount,
    identity: DeviceIdentity,
    adopted: boolean,
  ): Promise<void> {
    if (adopted && device.serialNumber !== null && identity.serialNumber !== device.serialNumber) {
      throw new AppException('device.identityMismatch', { name: device.name, deviceId: device.id });
    }
    if (identity.serialNumber !== null) {
      const holder = await this.repository.findBySerialNumber(this.prisma, identity.serialNumber);
      if (holder && holder.id !== device.id) throw serialNumberTaken(holder);
    }
  }

  /** Writes only what changed: a repeated probe of the same terminal writes nothing. */
  private async saveProbeResult(
    device: DeviceWithAccessGroupCount,
    identity: DeviceIdentity,
    pinPem: string | null,
    actor: User,
  ): Promise<void> {
    const identityChanged =
      device.model !== identity.model ||
      device.serialNumber !== identity.serialNumber ||
      device.macAddress !== identity.macAddress ||
      device.firmwareVersion !== identity.firmwareVersion;
    if (!identityChanged && pinPem === null) return;

    try {
      if (pinPem === null) {
        // Identity is what the terminal reports, not an operator's change —
        // no journal entry for it (the prober's client refreshes its list itself).
        await this.repository.saveProbeResult(this.prisma, device.id, identity);
        return;
      }
      await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
        await this.repository.saveProbeResult(tx, device.id, { ...identity, tlsCertificatePem: pinPem });
        // Pinning a certificate changes how we connect — journaled like the form.
        await this.audit.write(tx, {
          type: 'device.connectionChanged',
          actor,
          target: { device: { id: device.id, name: device.name } },
          params: { name: device.name },
        });
        return { result: undefined };
      });
    } catch (error) {
      // Another device got this terminal between the check and the commit.
      if (isUniqueViolation(error) && identity.serialNumber !== null) {
        const holder = await this.repository.findBySerialNumber(this.prisma, identity.serialNumber);
        if (holder && holder.id !== device.id) throw serialNumberTaken(holder, error);
      }
      throw error;
    }
  }
}

function serialNumberTaken(holder: { id: string; name: string }, cause?: unknown): AppException {
  // {name} is the device that already has the terminal — the UI links to it.
  return new AppException('device.serialNumberTaken', { name: holder.name, deviceId: holder.id }, { cause });
}

/** The pinned certificate no longer matches — same code as a failed pinned request. */
function tlsMismatch(): IsapiError {
  return new IsapiError({ kind: 'tls', errorClass: 'device', method: 'TLS', path: '/' });
}
