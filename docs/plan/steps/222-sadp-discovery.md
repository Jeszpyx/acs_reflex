# Шаг 222. Поиск терминалов в своей подсети (SADP)

**Этап:** 2 · **Зависит от:** [220], [230] · **Тип:** серверный · **Вне плана** — по запросу заказчика 2026-10-31,
пересмотрен 2026-11-01

## Цель

`POST /api/devices/discovery/search` за ~3 с отвечает списком терминалов Hikvision/iFlow в подсети сервера: модель,
серийный номер, MAC, адрес, прошивка, «активирован» — и сверкой с системой («уже в системе», «вне разрешённых сетей»,
«другая подсеть») и со справочником («не поддерживается»). Ничего не пишет на диск и не ходит по найденным адресам
([ADR-0044](../../adr/0044-device-discovery-activation-adoption.md), п. 1–3, 5 и «Пересмотр 2026-11-01»;
[ADR-0046](../../adr/0046-device-catalog.md), п. 8).

«Был в системе» (удалённые устройства) добавляет шаг 221 — здесь его нет.

Прочитай: ADR-0044, «Итоги разведки 220» (В23–В25 — **тела и способ приёма**); образец ответа
[`discovery/sadp-search-inquiry.xml`](../../iflow/recon/F-KD-3323PMC-V4.48.40/discovery/sadp-search-inquiry.xml);
`cli/recon-discovery.ts` (`SadpChannel`, `ipv4Interfaces` — рабочий образец); `devices/isapi/xml.ts`;
`connection/device-address-policy.ts`; `connection/device-clients.ts` (выбор драйвера `switch` + `assertNever`);
`shared/src/devices/catalog.ts`.

## Что дала разведка (не перепроверять)

- Запрос: `<?xml version="1.0" encoding="utf-8"?><Probe><Uuid>{UUID в верхнем регистре}</Uuid><Types>inquiry</Types></Probe>`
  на `239.255.255.250:37020`, `255.255.255.255:37020` и broadcast подсети `:37020`. `inquiry_v32` и адресный
  (unicast) запрос терминал **не понимает** — не слать.
- Ответ приходит **на исходный адрес и порт отправителя** за 5–100 мс, один на рассылку (дубли по разным адресам
  рассылки — тот же `Uuid`, тот же терминал). Слушать `37020` и вступать в группу **не нужно**: сокет на временном
  порту получает ответ сам. Так поиск не конфликтует с SADP Tool и другими программами на этом компьютере.
- Ответ — `<ProbeMatch>` (~1,9 КиБ, 46 полей). Нужные:

  | Поле | Пример | В `DiscoveredDevice` |
  |---|---|---|
  | `Uuid` | эхо нашего | отбрасывать чужие (не наш поиск) |
  | `DeviceDescription` | `F-KD-3323PMC` | `model` — **буква в букву** `deviceInfo.model` |
  | `DeviceSN` | 38 символов | `serialNumber` — **целиком** `deviceInfo.serialNumber` |
  | `MAC` | `88-de-39-12-34-56` | `macAddress` → `88:DE:39:12:34:56` (как `deviceInfo.macAddress`) |
  | `IPv4Address`, `IPv4SubnetMask`, `IPv4Gateway` | | `host`, `mask`, `gateway` |
  | `SoftwareVersion` | `V4.48.40build 260629` | `firmwareVersion` → `V4.48.40 build 260629` (вставить пробел перед `build`, как в `deviceInfo`) |
  | `HttpPort` | `80` | `httpPort`; HTTPS-порта в ответе **нет** |
  | `Activated` | `true` | `activated` |

  `DeviceType` — число (`852098`), для сверки не годится, не использовать. `Salt`, `UserName` и прочее — не брать.

## 1. Модуль `devices/discovery/`

Общая часть — `discovery/`, механизм Hikvision — `discovery/isapi/` (ADR-0046, п. 8).

```ts
interface DeviceDiscoverySource {
  readonly driver: DeviceDriver;
  search(signal: AbortSignal): Promise<FoundDevice[]>;
}
type FoundDevice = Omit<DiscoveredDevice, 'catalogModel' | 'addressAllowed' | 'sameSubnet' | 'inSystem'>;
```

Список источников — третья точка выбора драйвера (ADR-0046, п. 10): `discoverySourceOf(driver)` — `switch` по
`DeviceDriver` с `assertNever`, ветка `isapi` → `SadpDiscoverySource`. Сервис опрашивает источники всех
`DEVICE_DRIVERS`.

| Файл | Что |
|---|---|
| `isapi/sadp-messages.ts` | `buildInquiry(uuid)`; `parseProbeMatch(body, expectedUuid) → FoundDevice \| null`. Разбор — `parseXml` из `isapi/xml.ts` (DOCTYPE запрещён) с лимитом 16 КиБ. `null`, если: не XML, корень не `ProbeMatch`, `Uuid` не наш, поле длиннее 128 символов, MAC или IPv4 не по форме, нет `IPv4Address` или `MAC`. Пустые `DeviceSN`/`DeviceDescription`/`SoftwareVersion` → `null` в поле |
| `isapi/sadp-transport.ts` | `interface SadpTransport { exchange(probe: Buffer, windowMs: number, signal: AbortSignal): Promise<SadpReply[]> }`, `SadpReply = { from: string; body: Buffer }`. `DgramSadpTransport` (`node:dgram`): по сокету на каждый IPv4-адрес `os.networkInterfaces()` кроме `internal` и кроме маски `255.255.255.255` (VPN-туннели — им не с кем говорить), `bind({ address, port: 0 })`, `setBroadcast(true)`, `setMulticastInterface(address)`; отправка на три адреса; ответы копятся до конца окна или `signal`; **все сокеты закрываются в `finally`**. Ошибка `send` одного интерфейса — пропустить его (в лог код ошибки); не удалось ни на одном — бросить `SadpUnavailableError`. Не больше 512 ответов — дальше игнорировать. Токен `SADP_TRANSPORT` |
| `isapi/sadp-discovery-source.ts` | `SadpDiscoverySource`: `randomUUID().toUpperCase()` → `exchange` → `parseProbeMatch` → дубли по MAC (последний) |
| `server-networks.ts` | `serverIpv4Networks(): Cidr[]` из `os.networkInterfaces()` (адрес + префикс из `netmask`), без `internal`; для `sameSubnet`. Через токен, чтобы тест подставил свои сети |
| `device-discovery.service.ts` | `DeviceDiscoveryService.search()` (п. 2) |
| `device-discovery.controller.ts` | маршрут (п. 3) |

Константы — `DEVICE_DISCOVERY_SETTINGS` (токен, как `DEVICE_CAPTURE_SETTINGS`): `windowMs: 3000`,
`resultTtlMs: 10_000`, `maxDevices: 512`, `maxReplyBytes: 16_384`. Тест подставляет короткое окно.

## 2. Сервис и сверка

Тип — в `shared/src/schemas/device-discovery.ts`:

```ts
interface DiscoveredDevice {
  driver: DeviceDriver;           // чей источник нашёл
  macAddress: string;             // AA:BB:CC:DD:EE:FF
  serialNumber: string | null;
  model: string | null;           // что сообщило устройство
  catalogModel: string | null;    // ключ справочника; null — нет в справочнике или addable: false
  firmwareVersion: string | null;
  host: string;
  mask: string | null;
  gateway: string | null;
  httpPort: number | null;
  activated: boolean;
  addressAllowed: boolean;        // DeviceAddressPolicy.check(host) === 'allowed'
  sameSubnet: boolean;            // host в одной из serverIpv4Networks()
  inSystem: { deviceId: string; name: string } | null;
}
interface DeviceDiscoveryResult { searchedAt: string; devices: DiscoveredDevice[] }
```

- **Один поиск на сервер:** второй вызов во время поиска получает тот же промис; готовый результат отдаётся
  `resultTtlMs` (10 с) без новой рассылки. Ошибка поиска не кэшируется.
- `inSystem` — один запрос `DevicesRepository.findByIdentities(tx, serials, macs)` (по серийному номеру, иначе по
  MAC; MAC в базе — в каком виде хранит `deviceInfo`, сравнивать без учёта регистра).
- `catalogModel` — `matchReportedModel(driver, model)`; запись с `addable: false` — тоже `null`.
- Порядок: не в системе и поддерживается → неактивированные → в системе → не поддерживается; внутри — по адресу
  (числовое сравнение октетов, не строковое).

## 3. API

- `POST /devices/discovery/search` (`devices.manage`) → `DeviceDiscoveryResult`. `POST`: запрос шлёт пакеты в сеть.
  Объявить раньше маршрутов `/:id` (или отдельным контроллером `devices/discovery`, зарегистрированным раньше).
- `SadpUnavailableError` → `AppException('device.discoveryUnavailable')` (503, «Поиск в сети недоступен на этом
  сервере. Введите адрес устройства вручную»). Код — в `shared/src/errors/codes.ts`.
- Лог: `discovery: N replies, M devices, K ms` — только числа. Тела, серийные номера, MAC — не логировать.
- Аудита нет: поиск ничего не меняет (ADR-0044, п. 17).

## 4. Фейк для тестов и разработки

- `testing/fake-sadp-responder.ts`: `startFakeSadpResponder({ devices, bind })` — UDP-сокет; на `inquiry` отвечает
  каждым устройством на адрес и порт отправителя, тело — образец recon (В24) с подставленными полями (`Uuid` — из
  запроса, модель, серийный, MAC, адрес, `Activated`); на `inquiry_v32` молчит. Считает принятые запросы.
- Тесты: `LoopbackSadpTransport` (в `testing/`) шлёт `probe` unicast на `127.0.0.1:<порт фейка>` вместо рассылки —
  подставляется токеном `SADP_TRANSPORT`. Фоновая работа выключена (AGENTS.md, «Устройства», п. 9).
- Разработка: `bun run dev:devices -- --sadp` — фейк слушает `0.0.0.0:37020` и вступает в группу
  `239.255.255.250` (multicast-петля на этом же компьютере доставляет ему рассылку настоящего `DgramSadpTransport`).
  Отвечает за все фейковые терминалы скрипта (адрес `127.0.0.1`, их порты в `HttpPort`), за `DS-K1T671M` (строка «не
  поддерживается») и за один **неактивированный** без HTTP (для вёрстки бейджа). Порт занят — понятное сообщение и
  выход.

## 5. Документы

[devices.md](../../modules/devices.md): «Структура» (`discovery/`, `discovery/isapi/`), маршрут в API, раздел «Поиск в
сети» (SADP, только своя подсеть, источники драйверов, сверка). [DEV_GUIDE](../../DEV_GUIDE.md): `dev:devices -- --sadp`;
Windows спросит разрешение файрвола для `bun.exe` при первом поиске — разрешить в частной сети.

## Тесты

- `sadp-messages.spec.ts`: образец recon — все поля, MAC и прошивка приведены к виду `deviceInfo`; чужой `Uuid` —
  `null`; неактивированный; DOCTYPE, битый XML, тело > 16 КиБ, поле > 128, кривой MAC/IPv4 — `null`;
  `buildInquiry` — точное тело.
- `sadp-transport.spec.ts` (с фейком на loopback через `DgramSadpTransport`, только если это работает без прав
  администратора на CI; иначе — через `LoopbackSadpTransport`): ответы собраны, сокеты закрыты после окна и по
  `signal`.
- `device-discovery.e2e.spec.ts` (фейк, 4 устройства): одно в системе (по серийному) → `inSystem` с названием; одно в
  системе только по MAC (серийный пуст) → `inSystem`; адрес вне `DEVICE_ALLOWED_NETWORKS` → `addressAllowed: false`;
  `DS-K1T671M` → `catalogModel: null`, последним; неактивированный — после «не в системе»; два одновременных запроса
  — одна рассылка (счётчик фейка = 1); повтор через > `resultTtlMs` — новая рассылка; транспорт бросил
  `SadpUnavailableError` → 503 `device.discoveryUnavailable`.
- Матрица доступа: маршрут под `devices.manage`.
