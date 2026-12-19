import { describe, expect, it } from 'bun:test';
import { ConfigService } from '@nestjs/config';
import { AppConfigService } from './app-config.service';
import { parseEnv, type Env } from './env.schema';

const database = 'postgresql://127.0.0.1:5432/config_test';

function config(overrides: Record<string, string>) {
  const values = parseEnv({
    DATABASE_URL: database,
    PIN_MASTER_KEY: Buffer.alloc(32, 7).toString('base64'),
    ...overrides,
  });
  // Явные пустые значения не дают локальному окружению переопределить необязательные поля.
  const service = new ConfigService<Env, true>({
    ...values,
    INTERCOM_SIP_ADVERTISED_HOST: values.INTERCOM_SIP_ADVERTISED_HOST ?? null,
    PUBLIC_BASE_URL: values.PUBLIC_BASE_URL ?? null,
    PHOTO_X_ACCEL_PREFIX: values.PHOTO_X_ACCEL_PREFIX ?? '',
  });
  return new AppConfigService(service);
}

describe('AppConfigService — преобразование конфигурации сервера', () => {
  it('режим тестов оставляет локальную привязку и раздельные настройки SIP и HTTP', () => {
    const app = config({ NODE_ENV: 'test', PORT: '8081', INTERCOM_SIP_PORT: '0', INTERCOM_RTP_PORTS: '0' });
    expect(app.isTest).toBe(true);
    expect(app.isProduction).toBe(false);
    expect(app.port).toBe(8081);
    expect(app.host).toBe('127.0.0.1');
    expect(app.databaseUrl).toBe(database);
    expect(app.intercomSipPort).toBe(0);
    expect(app.intercomRtpPorts).toEqual({ ephemeral: true });
    expect(app.intercomSipAdvertisedHost).toBeNull();
    expect(app.publicBaseUrl).toBeNull();
    expect(app.photoXAccelPrefix).toBeNull();
    expect(app.deviceDebug).toBe(false);
  });

  it('production игнорирует путь для отладки оборудования и сохраняет нормализованные адреса', () => {
    const app = config({
      NODE_ENV: 'production', DEV_HWID_FILE: 'test-only.txt', LICENSE_PUBLIC_KEY: 'test-public',
      PUBLIC_BASE_URL: 'https://app.example.org/', ALLOWED_ORIGINS: 'https://a.example.org, , https://b.example.org',
      INTERCOM_SIP_ADVERTISED_HOST: '203.0.113.10',
    });
    expect(app.isProduction).toBe(true);
    expect(app.devHwidFile).toBeUndefined();
    expect(app.licensePublicKey).toBe('test-public');
    expect(app.publicBaseUrl).toBe('https://app.example.org');
    expect(app.allowedOrigins).toEqual(['https://a.example.org', 'https://b.example.org']);
    expect(app.intercomSipAdvertisedHost).toBe('203.0.113.10');
  });
});
