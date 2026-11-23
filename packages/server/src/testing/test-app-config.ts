import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_MEMORY_PROFILE, MEMORY_PROFILES } from '../common/memory-profile/memory-profile';
import type { AppConfigService } from '../config/app-config.service';

/**
 * Публичный API AppConfigService — keyof класса не включает private-поля.
 *
 * Тип выведен из класса, а не описан вручную: новый геттер в
 * AppConfigService, для которого здесь нет значения, даёт ошибку
 * компиляции, а не тихий `undefined` в рантайме e2e-теста. Так уже
 * упускали `eventsRetentionDays` (шаг 42) — порог ротации партиций
 * в EventsPartitionService получал `Invalid Date`, и ни один тест
 * этого не заметил.
 */
/** Отпечаток оборудования тестов; лицензии e2e выпускаются под него (`e2e-app.ts`). */
export const TEST_HWID_FILE = fileURLToPath(new URL('./test-hwid.json', import.meta.url));

/** Фиксированный мастер-ключ пин-кодов для тестов — не секрет, в бою ключ генерируется на устройстве. */
export const TEST_PIN_MASTER_KEY = Buffer.alloc(32, 1).toString('base64');

export type TestAppConfig = { readonly [K in keyof AppConfigService]: AppConfigService[K] };

/**
 * Единственная подделка AppConfigService для всех e2e-тестов.
 *
 * ```ts
 * .overrideProvider(AppConfigService)
 * .useValue(createTestAppConfig({ databaseUrl: database.databaseUrl, licensePublicKey }))
 * ```
 */
export function createTestAppConfig(
  required: { databaseUrl: string; licensePublicKey: string },
  overrides: Partial<TestAppConfig> = {},
): TestAppConfig {
  return {
    nodeEnv: 'test',
    isTest: true,
    isProduction: false,
    port: 0,
    host: '127.0.0.1',
    // Отпечаток — из файла в репозитории, а не из .hwid.dev.json разработчика
    // (он в .gitignore) и не из DEV_HWID_FILE его .env: тесты не зависят от
    // рабочей копии и проходят в CI.
    devHwidFile: TEST_HWID_FILE,
    allowedOrigins: ['http://localhost:5173'],
    // Не задан: адрес QR берётся из Origin; тест PUBLIC_BASE_URL задаёт свой.
    publicBaseUrl: null,
    pinMasterKey: TEST_PIN_MASTER_KEY,
    // Временный каталог, а не data/photos рабочей копии. Тест фото задаёт
    // свой через mkdtemp; остальные e2e сюда ничего не пишут.
    photoStorageDir: join(tmpdir(), 'reflex-test-photos'),
    photoXAccelPrefix: null,
    // Фоновая работа с устройствами в тестах выключена: тест зовёт runOnce() сам
    // и поднимает своё фейковое устройство (AGENTS.md, «Устройства», п. 9).
    deviceWorkersEnabled: false,
    deviceDebug: false,
    // Не зависеть от systemd машины, где идут тесты; тест ClockTrust задаёт режим сам.
    deviceClockTrust: 'trusted',
    // Значения по умолчанию из env.schema.ts; loopback фейкового устройства
    // разрешён тем, что nodeEnv здесь не production.
    deviceAllowedNetworks: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'],
    // Как без MEMORY_PROFILE: пул 10, прежние лимиты устройств.
    memoryProfile: MEMORY_PROFILES[DEFAULT_MEMORY_PROFILE],
    passagePhotosDir: join(tmpdir(), 'reflex-test-passage-photos'),
    // Сроки хранения — в storage_settings (шаг 232, ADR-0047); переменные .env действуют
    // только на первом запуске, а у каждого e2e база своя — это и есть первый запуск.
    // Тест, которому нужен срок, задаёт его `setStorageSettings` (testing/storage-settings.ts).
    passagePhotosRetentionDays: undefined,
    // Оригиналы документов (ADR-0041) выключены (как REPORT_ORIGINALS_RETENTION_DAYS=0):
    // тест документов включает их со своим каталогом, остальные e2e ничего не пишут на диск.
    reportOriginalsDir: join(tmpdir(), 'reflex-test-report-originals'),
    reportOriginalsRetentionDays: 0,
    // Снимки пропущенных вызовов (шаг 217): каталог задаёт их тест; выключить их срок 0
    // больше нельзя (ADR-0047, п. 1), остальные e2e пропущенных вызовов не создают.
    intercomSnapshotsDir: join(tmpdir(), 'reflex-test-intercom-snapshots'),
    intercomSnapshotRetentionDays: undefined,
    // Бэкап в тестах не ведётся; тест health задаёт файл сам.
    backupStatusFile: null,
    // Станция на свободном порту и только loopback: e2e не занимает 5060 и не слушает сеть.
    intercomSipPort: 0,
    intercomSipBind: '127.0.0.1',
    intercomSipAdvertisedHost: null,
    // Порт назначает ОС: тесты не занимают 40000–40099 и не слушают сеть.
    intercomRtpPorts: { ephemeral: true },
    databaseUrl: required.databaseUrl,
    licensePublicKey: required.licensePublicKey,
    ...overrides,
  };
}
