import { describe, expect, it } from 'bun:test';
import { connectionKey, type DeviceConnectionFields } from './device-clients';

const device: DeviceConnectionFields = {
  id: 'test', catalogModel: 'iflow.f-kd-3323pmc', host: '127.0.0.1', scheme: 'http',
  port: 80, login: null, passwordNonce: null, passwordCipher: null, passwordTag: null,
  passwordKeyId: null, tlsCertificatePem: null, serialNumber: null,
};

describe('Ключ соединения терминала', () => {
  it('первый опрос ISAPI уточняет идентичность без переподключения', () => {
    const known = { ...device, serialNumber: 'IF-1' };
    expect(connectionKey(known)).toBe(connectionKey(device));
    expect(connectionKey({ ...known, host: '127.0.0.2' })).not.toBe(connectionKey(known));
  });

  it('для Push соединение определяется серийным номером', () => {
    const push = { ...device, catalogModel: 'zkteco.speedface-v5l', serialNumber: 'ZK-1' };
    expect(connectionKey(push)).not.toBe(connectionKey(device));
    expect(connectionKey({ ...push, serialNumber: 'ZK-2' })).not.toBe(connectionKey(push));
    expect(connectionKey({ ...push, host: null })).toBe(connectionKey(push));
  });
});
