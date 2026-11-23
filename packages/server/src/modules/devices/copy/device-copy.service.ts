import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  AppException,
  formatErrorMessage,
  findCatalogModel,
  type CopyDeviceDto,
  type DeviceItem,
  type PassageConfirmationMode,
  type PassageKind,
  type PlacementDirection,
  UI_MESSAGES,
} from '@reflex/shared';
import type { Device, User } from '../../../../generated/prisma/client';
import { ADVISORY_LOCKS, takeAdvisoryLock } from '../../../common/database/advisory-locks';
import { isUniqueViolation } from '../../../common/database/prisma-errors';
import { DomainEventsService } from '../../../common/events/domain-events.service';
import { OUTBOX_POKER, type OutboxPoker } from '../../../common/events/outbox-poker';
import { withDomainEvents } from '../../../common/events/with-domain-events';
import { PrismaService } from '../../../database/prisma.service';
import { AuditWriter } from '../../audit/audit.writer';
import { DEVICE_ADDRESS_POLICY, type DeviceAddressPolicy } from '../connection/device-address-policy';
import { DeviceConnections } from '../connection/device-connections';
import { DEVICE_SECRET_CIPHER, type DeviceSecretCipher } from '../credentials/device-secret-cipher';
import { DevicesRepository, type DeviceWithAccessGroupCount } from '../devices.repository';
import { DevicesService } from '../devices.service';
import { DeviceSettingsRepository, type TerminalSettingsDto } from '../settings/device-settings.repository';
import { emptyRecognition } from '../settings/recognition-settings';
import { sameSettings } from '../settings/settings-support';

/**
 * A second terminal set up like the first: the operator gives the copy its
 * name, address and — if it differs — password; everything else, the login
 * included, is the source's (copyDeviceSchema).
 *
 * Only the database, one transaction: the copy is a new device, so nothing
 * reaches its terminal before adoption (step 116) — then the runtime holds
 * the terminal to the copied settings (DeviceTerminalSettings) and the sync
 * uploads the people of the copied access groups. No device call here
 * (AGENTS.md, «Устройства», пп. 3, 4).
 *
 * `accessGroups` — «the same zone and groups» (ADR-0026): the copy takes the
 * source's placement, so the groups of «all doors of the zone» let in through it
 * at once, and joins the source in every group row where the source is selected
 * explicitly.
 *
 * The journal gets what creating the device by hand would have written:
 * created, connection, settings, placement, and each access group it joined.
 */
@Injectable()
export class DeviceCopyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: DevicesRepository,
    private readonly settings: DeviceSettingsRepository,
    private readonly devices: DevicesService,
    private readonly audit: AuditWriter,
    private readonly domainEvents: DomainEventsService,
    @Inject(OUTBOX_POKER) private readonly outbox: OutboxPoker,
    @Inject(DEVICE_SECRET_CIPHER) private readonly cipher: DeviceSecretCipher,
    @Inject(DEVICE_ADDRESS_POLICY) private readonly addressPolicy: DeviceAddressPolicy,
    private readonly connections: DeviceConnections,
  ) {}

  async copy(sourceId: string, dto: CopyDeviceDto, actor: User): Promise<DeviceItem> {
    const source = await this.repository.findById(this.prisma, sourceId);
    if (!source) throw new AppException('common.notFound');
    // The copy is the same model (ADR-0046, п. 6) — and only one that may still be added.
    const model = findCatalogModel(source.catalogModel);
    if (model?.addable !== true) {
      throw new AppException('device.modelNotSupported', {
        name: source.name,
        deviceId: source.id,
        model: model ? UI_MESSAGES.devices.catalogModelLabel(model) : source.catalogModel,
      });
    }

    this.addressPolicy.assertAllowed(dto.host);
    // The usual slip of a copy — the source's address left as is: two devices
    // on one terminal would both push their people to it.
    const holder = await this.repository.findOtherByHost(this.prisma, dto.host, sourceId);
    if (holder || source.host === dto.host) {
      const taken = holder ?? source;
      const params = { name: dto.name, host: dto.host, holderName: taken.name, holderId: taken.id };
      throw new AppException('device.networkAddressTaken', params, {
        fieldErrors: { host: formatErrorMessage('device.networkAddressTaken', params) },
      });
    }

    const id = randomUUID();
    // Encryption is CPU work — outside the transaction; the AAD is the new id.
    const password = this.cipher.encrypt(id, dto.password === '' ? this.sourcePassword(source) : dto.password);

    const stored = await this.settings.findSettings(this.prisma, sourceId);
    // CHECKs keep the text columns to the shared lists.
    const terminalSettings = stored as TerminalSettingsDto;
    const hasSettings = !sameSettings(NO_SETTINGS, stored);

    try {
      await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
        // Размещение и выбранные двери источника читаются под блокировкой
        // (ADR-0026, п. 6): его не перевесят, пока копия встаёт рядом.
        await takeAdvisoryLock(tx, ADVISORY_LOCKS.accessLayout);
        const placed = dto.accessGroups ? await this.repository.findById(tx, sourceId) : null;
        const placement = placed && placementOf(placed);
        const rows = placement ? await this.repository.findSelectedDoorRows(tx, sourceId) : [];

        const device = await this.repository.create(tx, {
          id,
          name: dto.name,
          catalogModel: source.catalogModel,
          // CHECKs keep these columns to the shared lists.
          passageConfirmation: source.passageConfirmation as PassageConfirmationMode,
          passageKind: source.passageKind as PassageKind,
          passagePhotos: source.passagePhotos,
        });
        await this.repository.updateConnection(tx, id, {
          host: dto.host,
          port: source.port,
          scheme: source.scheme === 'http' ? 'http' : 'https',
          // Terminals of one site share the login; a source without one has never been configured.
          login: source.login ?? DEFAULT_LOGIN,
          password,
        });
        if (hasSettings) await this.settings.saveSettings(tx, id, terminalSettings);
        if (placement) await this.repository.updatePlacement(tx, id, placement.columns);
        await this.repository.addSelectedDoor(
          tx,
          id,
          rows.map((row) => ({ accessGroupId: row.accessGroup.id, territoryId: row.territoryId })),
        );

        const target = { device: { id, name: device.name } };
        const params = { name: device.name };
        await this.audit.write(tx, { type: 'device.created', actor, target, params: { ...params, catalogModel: device.catalogModel } });
        await this.audit.write(tx, { type: 'device.connectionChanged', actor, target, params });
        if (hasSettings || source.passagePhotos !== null || source.passageConfirmation !== 'presentation') {
          await this.audit.write(tx, { type: 'device.settingsChanged', actor, target, params });
        }
        if (placement) {
          await this.audit.write(tx, {
            type: 'device.placementChanged',
            actor,
            target,
            params: { ...params, placement: placement.summary },
          });
        }
        for (const { accessGroup } of rows) {
          await this.audit.write(tx, {
            type: 'accessGroup.updated',
            actor,
            target: { accessGroup },
            params: { name: accessGroup.name },
          });
        }
        return { result: undefined };
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AppException(
          'device.nameTaken',
          { name: dto.name },
          { fieldErrors: { name: formatErrorMessage('device.nameTaken', { name: dto.name }) }, cause: error },
        );
      }
      throw error;
    }

    // The runtime takes the new device up at once (connects, reads capabilities).
    this.connections.poke(id);
    return this.devices.get(id);
  }

  /** The source's password, for a copy that keeps it. Never leaves the server. */
  private sourcePassword(source: Device): string {
    if (source.passwordCipher === null) {
      throw new AppException('device.passwordRequired', undefined, {
        fieldErrors: { password: formatErrorMessage('device.passwordRequired') },
      });
    }
    try {
      return this.cipher.decrypt(source.id, {
        nonce: source.passwordNonce!,
        ciphertext: source.passwordCipher,
        tag: source.passwordTag!,
        keyId: source.passwordKeyId!,
      });
    } catch (error) {
      throw new AppException('device.credentialsKeyMismatch', { name: source.name, deviceId: source.id }, { cause: error });
    }
  }
}

/** Размещение источника для копии и его описание для журнала; `null` — источник не размещён. */
function placementOf(source: DeviceWithAccessGroupCount) {
  if (!source.territory) return null;
  // CHECK devices_placement держит направления в списке shared.
  const terminalDirection = source.terminalDirection as PlacementDirection | null;
  const buttonDirection = source.buttonDirection as PlacementDirection | null;
  return {
    columns: { territoryId: source.territory.id, outerTerritoryId: source.outerTerritoryId, terminalDirection, buttonDirection },
    summary: UI_MESSAGES.territories.placementSummary({
      zone: source.territory.name,
      outer: source.outerTerritory?.name ?? null,
      terminal: terminalDirection,
      button: buttonDirection,
    }),
  };
}

/** The terminals' factory login — as the connection form suggests it. */
const DEFAULT_LOGIN = 'admin';

/** A device whose settings were never saved nor read: nothing to copy. */
const NO_SETTINGS: TerminalSettingsDto = {
  showName: null,
  verifyMode: null,
  language: null,
  faceDistance: null,
  door: { openDuration: null, alarmTimeout: null, doorSensor: null, exitButton: null, lock: null },
  ...emptyRecognition(),
};
