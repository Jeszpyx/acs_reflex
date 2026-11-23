import { Inject, Injectable } from '@nestjs/common';
import {
  AppException,
  RECOGNITION_PATHS,
  type DeviceSettingsReading,
  type DeviceSettingsView,
  type DeviceVerifyMode,
  type DeviceFaceDistance,
  type DeviceLanguage,
  type DoorContactType,
  type SaveDeviceSettingsDto,
} from '@reflex/shared';
import type { User } from '../../../../generated/prisma/client';
import { DomainEventsService } from '../../../common/events/domain-events.service';
import { OUTBOX_POKER, type OutboxPoker } from '../../../common/events/outbox-poker';
import { withDomainEvents } from '../../../common/events/with-domain-events';
import { PrismaService } from '../../../database/prisma.service';
import { AuditWriter } from '../../audit/audit.writer';
import { addressOf } from '../connection/device-clients';
import { DeviceConnections } from '../connection/device-connections';
import { toDeviceException } from '../connection/device-errors';
import { DevicesRepository, type RuntimeDevice } from '../devices.repository';
import { IsapiError } from '../isapi/isapi-errors';
import { DeviceSettingsRepository, SETTINGS_DOOR_NO, type TerminalSettingsDto } from './device-settings.repository';
import { assertReachable } from './device-reachable';
import { emptyRecognition, recognitionGet, recognitionSet } from './recognition-settings';
import { DeviceTerminalSettings } from './device-terminal-settings';
import { sameSettings, settingsSupportOf, settingsViolation } from './settings-support';
import { savedSettingsResources } from './terminal-settings';

/**
 * Door and terminal parameters (step 121), passage photos (step 102). Every
 * one is set by the system — there is no «leave as on the terminal»:
 *
 * - the device page shows them READ FROM THE TERMINAL (`read`), not from the
 *   database: what the terminal really does;
 * - saving writes the terminal NOW, then the database with the journal entry
 *   — a value the terminal refuses never gets into the database. So the
 *   device must be on the line, and adopted: a terminal not yet adopted is
 *   not ours (ADR-0022, п. 6);
 * - the database is what the server holds the terminal to afterwards
 *   (DeviceTerminalSettings: on each connection and hourly).
 *
 * Like the door and the IP change (steps 120, 123), the device calls go from
 * the service: the operator waits for the terminal's answer. Through the
 * device's lane, outside any transaction (AGENTS.md, «Устройства», пп. 2, 4).
 */
@Injectable()
export class DeviceSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly devices: DevicesRepository,
    private readonly repository: DeviceSettingsRepository,
    private readonly terminal: DeviceTerminalSettings,
    private readonly connections: DeviceConnections,
    private readonly audit: AuditWriter,
    private readonly domainEvents: DomainEventsService,
    @Inject(OUTBOX_POKER) private readonly outbox: OutboxPoker,
  ) {}

  /** What is known without the terminal: what it offers, how holding it to the settings goes. */
  async get(id: string): Promise<DeviceSettingsView> {
    const device = await this.devices.findById(this.prisma, id);
    if (!device) throw new AppException('common.notFound');
    const capabilities = await this.repository.findCapabilities(this.prisma, id);
    return { support: settingsSupportOf(capabilities), terminal: this.terminal.statusOf(id) };
  }

  /**
   * The settings as the terminal has them now. An adopted device whose rows
   * still have empty fields (never saved, or saved before every parameter
   * became the system's) takes the terminal's values once: from then on the
   * server holds them. Like the identity a probe learns — no journal entry:
   * nobody changed anything.
   */
  async read(id: string): Promise<DeviceSettingsReading> {
    const device = await this.reachable(id);
    const values = await this.deviceCall(device, () => this.terminal.read(device));
    const [stored, capabilities] = await Promise.all([
      this.repository.findSettings(this.prisma, id),
      this.repository.findCapabilities(this.prisma, id),
    ]);

    if (device.adoptionState === 'adopted') {
      const filled: TerminalSettingsDto = {
        showName: stored.showName ?? values.showName,
        verifyMode: (stored.verifyMode as DeviceVerifyMode | null) ?? values.verifyMode,
        language: (stored.language as DeviceLanguage | null) ?? values.language,
        faceDistance: (stored.faceDistance as DeviceFaceDistance | null) ?? values.faceDistance,
        door: {
          openDuration: stored.door.openDuration ?? values.door.openDuration,
          alarmTimeout: stored.door.alarmTimeout ?? values.door.alarmTimeout,
          doorSensor: (stored.door.doorSensor as DoorContactType | null) ?? values.door.doorSensor,
          exitButton: (stored.door.exitButton as DoorContactType | null) ?? values.door.exitButton,
          lock: (stored.door.lock as DoorContactType | null) ?? values.door.lock,
        },
        ...emptyRecognition(),
      };
      for (const path of RECOGNITION_PATHS) {
        recognitionSet(filled, path, recognitionGet(stored, path) ?? recognitionGet(values, path));
      }
      if (!sameSettings(filled, stored)) await this.repository.saveSettings(this.prisma, id, filled);
      if (device.passagePhotos === null && values.passagePhotos !== null) {
        await this.devices.setPassagePhotos(this.prisma, id, values.passagePhotos);
      }
    }

    return { values, support: settingsSupportOf(capabilities), readAt: new Date().toISOString() };
  }

  async save(id: string, dto: SaveDeviceSettingsDto, actor: User): Promise<DeviceSettingsView> {
    const device = await this.reachable(id);
    if (device.adoptionState !== 'adopted') {
      throw new AppException('device.notAdopted', { name: device.name, deviceId: device.id });
    }
    const [stored, capabilities] = await Promise.all([
      this.repository.findSettings(this.prisma, id),
      this.repository.findCapabilities(this.prisma, id),
    ]);

    const violation = settingsViolation(dto, stored, settingsSupportOf(capabilities), device);
    if (violation) throw new AppException(violation.code, violation.params, { fieldErrors: violation.fieldErrors });

    // The terminal first: what it refuses stays out of the database.
    const resources = savedSettingsResources(wantedOf(dto), dto.passagePhotos);
    const { unsupported } = await this.deviceCall(device, () => this.terminal.apply(device, resources));
    if (unsupported.length > 0) throw new AppException('device.notSupported', { name: device.name, deviceId: device.id });

    // A repeated save changes nothing: no SD write, no journal entry.
    const settingsChanged = !sameSettings(dto, stored);
    const photosChanged = device.passagePhotos !== dto.passagePhotos;
    if (settingsChanged || photosChanged) {
      await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
        if (settingsChanged) await this.repository.saveSettings(tx, id, dto);
        if (photosChanged) await this.devices.setPassagePhotos(tx, id, dto.passagePhotos);
        await this.audit.write(tx, {
          type: 'device.settingsChanged',
          actor,
          target: { device: { id: device.id, name: device.name } },
          params: { name: device.name },
        });
        return { result: undefined };
      });
    }

    return this.get(id);
  }

  private async reachable(id: string): Promise<RuntimeDevice> {
    const device = await this.devices.findRuntimeDevice(this.prisma, id);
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

function wantedOf(dto: SaveDeviceSettingsDto) {
  return {
    showName: dto.showName,
    verifyMode: dto.verifyMode,
    language: dto.language,
    faceDistance: dto.faceDistance,
    doors: [{ doorNo: SETTINGS_DOOR_NO, ...dto.door }],
    recognition: { face: dto.face, eco: dto.eco, mask: dto.mask },
  };
}

