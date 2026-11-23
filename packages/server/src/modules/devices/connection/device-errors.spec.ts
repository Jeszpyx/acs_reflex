import { describe, expect, it } from 'bun:test';
import { IsapiError, type IsapiErrorClass, type IsapiErrorDetails, type IsapiErrorKind } from '../isapi/isapi-errors';
import { toDeviceException, type DeviceLabel } from './device-errors';

const DEVICE: DeviceLabel = { id: '5b1c0f7e-2a51-4c3b-9f7e-0d6c8a1b2c3d', name: 'Проходная 1', address: '192.168.1.64' };

function isapiError(kind: IsapiErrorKind, errorClass: IsapiErrorClass, extra: Partial<IsapiErrorDetails> = {}): IsapiError {
  return new IsapiError({ kind, errorClass, method: 'PUT', path: '/ISAPI/AccessControl/UserInfo/SetUp', ...extra });
}

describe('toDeviceException', () => {
  const cases: Array<[string, IsapiError, string]> = [
    ['неверный пароль', isapiError('authFailed', 'device', { httpStatus: 401 }), 'device.authFailed'],
    ['остановлено после неверного пароля', isapiError('authStopped', 'device'), 'device.authStopped'],
    ['нет годного digest', isapiError('authProtocol', 'device', { httpStatus: 401 }), 'device.authProtocol'],
    ['nonce истекает раз за разом — не пароль', isapiError('authExpired', 'transient'), 'device.busy'],
    ['таймаут', isapiError('timeout', 'transient'), 'device.timeout'],
    ['нет соединения', isapiError('network', 'transient'), 'device.unreachable'],
    ['остановка сервера оборвала запрос', isapiError('aborted', 'transient'), 'device.unreachable'],
    ['чужой сертификат', isapiError('tls', 'device'), 'device.certificateMismatch'],
    ['слишком большой ответ', isapiError('tooLarge', 'device'), 'device.badResponse'],
    ['не ISAPI', isapiError('badResponse', 'device'), 'device.badResponse'],
    [
      'терминал занят',
      isapiError('status', 'transient', { httpStatus: 503, statusCode: 2, subStatusCode: 'deviceBusy' }),
      'device.busy',
    ],
    [
      'не поддерживает',
      isapiError('status', 'device', { httpStatus: 403, statusCode: 4, subStatusCode: 'notSupport' }),
      'device.notSupported',
    ],
    ['404 без тела', isapiError('status', 'device', { httpStatus: 404 }), 'device.notSupported'],
    [
      'отказ по данным',
      isapiError('status', 'data', { httpStatus: 400, statusCode: 6, subStatusCode: 'badJsonContent' }),
      'device.rejected',
    ],
  ];

  for (const [title, error, code] of cases) {
    it(`${title} → ${code}`, () => {
      const exception = toDeviceException(error, DEVICE);

      expect(exception.code).toBe(code as typeof exception.code);
      // По deviceId интерфейс строит ссылку на устройство (правило params из AGENTS.md).
      expect(exception.params?.deviceId).toBe(DEVICE.id);
      expect(exception.message).toContain(DEVICE.name);
      // Исходная ошибка — в cause: попадёт в лог, но не в ответ.
      expect(exception.cause).toBe(error);
    });
  }

  it('нет связи — в сообщении адрес, по которому стучались', () => {
    expect(toDeviceException(isapiError('network', 'transient'), DEVICE).message).toContain('192.168.1.64');
  });

  it('отказ терминала показывает его собственный код, а без кода — HTTP-статус', () => {
    const withCode = toDeviceException(
      isapiError('status', 'data', { httpStatus: 400, statusCode: 6, subStatusCode: 'badJsonContent' }),
      DEVICE,
    );
    const withoutCode = toDeviceException(isapiError('status', 'data', { httpStatus: 400 }), DEVICE);

    expect(withCode.params?.reason).toBe('badJsonContent');
    expect(withoutCode.params?.reason).toBe('HTTP 400');
  });

  it('в params нет ничего из обмена, кроме кода устройства', () => {
    // Ни пути, ни метода, ни тел: params уходят клиенту как есть.
    const exception = toDeviceException(
      isapiError('status', 'data', { httpStatus: 400, statusCode: 6, subStatusCode: 'badJsonContent', errorMsg: 'name' }),
      DEVICE,
    );

    expect(Object.keys(exception.params ?? {}).sort()).toEqual(['deviceId', 'name', 'reason']);
  });
});
