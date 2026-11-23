/**
 * Справочник поддерживаемых устройств (ADR-0046): какие модели можно добавить
 * и каким кодом с ними говорить. Пополняется выпуском системы, а не
 * оператором: поддержка модели — это код и проверка. Оператор справочник
 * только видит.
 *
 * Лимиты и форматы сюда не идут: их даёт `device_capabilities` (AGENTS.md,
 * «Устройства», п. 5).
 */

/** Каким кодом сервер говорит с устройством. */
export const DEVICE_DRIVERS = ['isapi'] as const;
export type DeviceDriver = (typeof DEVICE_DRIVERS)[number];

/** Вид устройства: тексты по виду — когда появится контроллер (ADR-0046, итоги). */
export const DEVICE_KINDS = ['faceTerminal', 'controller'] as const;
export type DeviceKind = (typeof DEVICE_KINDS)[number];

/** Производитель — под чьим именем устройство продаётся; имена — `UI_MESSAGES.devices.vendors`. */
export const DEVICE_VENDORS = ['iflow'] as const;
export type DeviceVendor = (typeof DEVICE_VENDORS)[number];

export interface DeviceCatalogModel {
  /** Ключ записи — хранится в `devices.catalog_model`. */
  key: string;
  vendor: DeviceVendor;
  /** Как модель пишется на коробке. */
  name: string;
  /** Что устройство сообщает о себе (`deviceInfo.model`, SADP) — сверка при проверке связи. */
  reportedModels: readonly string[];
  driver: DeviceDriver;
  kind: DeviceKind;
  /** Есть ли домофония (этап 6). */
  intercom: boolean;
  /** На какой прошивке проверено — подпись, не запрет. */
  testedFirmware: readonly string[];
  /** ADR профиля модели. */
  profile: string;
  /** `false` — снята с поддержки: новые не добавить, уже добавленные работают. */
  addable: boolean;
}

/**
 * Записи не удаляются, только `addable: false`: уже добавленные устройства
 * хранят ключ и должны показывать своё название.
 *
 * Новая модель того же драйвера (ADR-0046, п. 11): разведка
 * (`isapi-recon.ts`) → профиль (ADR, как 0011) → доработка кода, если нужна →
 * запись здесь → выпуск. Новый драйвер — свой ADR и план.
 */
export const DEVICE_CATALOG: readonly DeviceCatalogModel[] = [
  // Проверено не полностью — ADR-0011, «Не проверено»; добавлять можно (ADR-0046, ответ 3).
  {
    key: 'iflow.f-kd-3323pmc',
    vendor: 'iflow',
    name: 'F-KD-3323PMC',
    reportedModels: ['F-KD-3323PMC'],
    driver: 'isapi',
    kind: 'faceTerminal',
    intercom: true,
    testedFirmware: ['V4.48.40'],
    profile: 'ADR-0011',
    addable: true,
  },
];

export function findCatalogModel(key: string): DeviceCatalogModel | null {
  return DEVICE_CATALOG.find((entry) => entry.key === key) ?? null;
}

/** Модели, которые можно добавить сейчас. */
export function addableCatalogModels(): DeviceCatalogModel[] {
  return DEVICE_CATALOG.filter((entry) => entry.addable);
}

/**
 * Запись, чью модель сообщило устройство, среди записей драйвера (ADR-0046,
 * п. 7): точное совпадение после `trim`. Пустая строка — `null`.
 */
export function matchReportedModel(driver: DeviceDriver, reported: string): DeviceCatalogModel | null {
  const model = reported.trim();
  if (model === '') return null;
  return DEVICE_CATALOG.find((entry) => entry.driver === driver && entry.reportedModels.includes(model)) ?? null;
}
