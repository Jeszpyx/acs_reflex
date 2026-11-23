# Шаг 143. Документы: номер, подпись, QR и проверка подлинности

**Этап:** 4, фаза Q · **Зависит от:** [142] · **Тип:** серверный

## Цель

Каждый выгруженный PDF становится документом: номер `XXXX-XXXX-XXXX`, QR-код, запись в `report_documents` с SHA-256
файла и подписью. Любой — без входа в систему — может проверить: «этот файл выдала система и он не изменён».

Прочитай: [ADR-0030](../../adr/0030-pdf-documents-authenticity.md) целиком; [ADR-0009](../../adr/0009-pin-encryption-and-hmac-lookup.md)
(мастер-ключ); как `DeviceSecretCipher` (`devices/credentials/`) выводит ключ HKDF — образец.

## 1. Таблица

Миграция `report_documents` — по [stage4, «Модель данных»](../stage4-reports.md#отчёты). Руками в `migration.sql`:
CHECK `id ~ '^[0-9A-HJKMNP-TV-Z]{12}$'`, `file_sha256 ~ '^[0-9a-f]{64}$'`, `octet_length(signature) = 64`,
`source IN ('manual', 'schedule')`. Без FK (как `events`: документ переживает удаление оператора). Только `INSERT` —
допиши таблицу в AGENTS.md, запрет №4, и в ARCHITECTURE, «Инварианты», п. 2.

## 2. Номер документа — `shared/src/reports/document-number.ts`

- `generateDocumentNumber(random: Uint8Array /* 8 байт */): string` — 60 бит в 12 символов base32 Крокфорда
  (алфавит `0123456789ABCDEFGHJKMNPQRSTVWXYZ`).
- `formatDocumentNumber('ABCD…')` → `ABCD-EFGH-JKMN`.
- `parseDocumentNumber(input)` — регистр не важен, дефисы и пробелы игнорируются, `I`/`L` → `1`, `O` → `0`;
  иначе `null`. Unit-тесты на все случаи.

## 3. Подпись — `modules/reports/documents/report-signer.ts`

- Семя: `hkdfSync('sha256', masterKey, empty, 'reflex/reports/sign/v1', 32)`; приватный ключ —
  `createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' })`, где
  префикс — `302e020100300506032b657004220420` (hex). Публичный — `createPublicKey(private)`, экспорт `raw` (32 байта) →
  base64url для показа.
- `sign(number, sha256Hex): Buffer` над строкой `reflex-report:v1:${number}:${sha256Hex}`; `verify(…)`.
- Мастер-ключ — тем же путём, что берёт `DeviceSecretCipher` (через `AppConfigService`), без чтения env напрямую.

## 4. Выгрузка — `POST /reports/<тип>/pdf`

Заменяет временный `GET …/pdf` шага 142 (удалить его). На каждый отчёт — свой метод контроллера, право — как у
отчёта, параметры — те же (query), тело пустое. `@AllowInRestrictedMode()` (эвакуация нужна всегда — ADR-0030, п. 8).

`ReportDocumentsService.export(type, query, user, request)`:

1. Отчёт — тем же `ReportsService.run` с `rowLimit = 20 000` (`reports.tooLarge` сверх).
2. Номер — `generateDocumentNumber(randomBytes(8))`.
3. Адрес для QR: `PUBLIC_BASE_URL` (новая **необязательная** переменная `AppConfigService`, валидация — URL
   `https://…` или `http://…` без пути) → иначе `Origin` запроса, если он прошёл проверку CSRF (есть в
   `ALLOWED_ORIGINS` или совпадает с хостом) → иначе текст `reflex:doc:<номер>`. QR — `qrcode-generator`
   (`qrcode(0, 'M')`), в рендерер — матрица `{ size, isDark(row, col) }` (`pdf/qr.ts`).
4. Рендер с номером и QR (шаг 142 оставил место). Под QR — подпись «Проверка подлинности».
5. `sha256` байтов → подпись → **одна транзакция** `withDomainEvents`: `INSERT report_documents` + аудит
   `report.exported` (`entity_type = 'reportDocument'`, `entity_id` = номер; `params`: название, период, номер;
   **без** списков сотрудников). Совпадение номера (`P2002` по PK) — один повтор с новым номером, вокруг всей
   транзакции.
6. Ответ — PDF, `Content-Disposition` с именем «<Название> <период>.pdf» (`filename*=UTF-8''…`, в `filename` —
   латиница `report-<номер>.pdf`), заголовок `X-Document-Number`.

Каталог аудита: `report.exported` — `requiredPermission: 'reports.view'`, шаблон «Выгружен отчёт «{title}»
({period}), документ № {number}», `severity: 'info'`.

## 5. Проверка — `modules/reports/documents/verify.controller.ts`

| Метод и путь | Доступ | Вход | Ответ |
|---|---|---|---|
| `GET /verify/:number` | `@Public` | номер в любом виде (`parseDocumentNumber`; не разобрался — 400) | `ReportDocumentPublic` или 404 `reports.documentNotFound` |
| `POST /verify` | `@Public` | сырое тело ≤ 25 МБ (`application/pdf` или `application/octet-stream`) — так же, как фото сотрудника принимает сырое тело | `{ match: true, document } \| { match: false }` |

- `ReportDocumentPublic` (shared): номер, название, тип, период, когда, кто (снимок имени), страниц, строк, источник,
  `sha256`, `signatureValid` (проверка при чтении), `publicKey` (base64url). **Ничего из содержимого отчёта.**
- Частота — новый `common/rate-limit/fixed-window-limiter.ts` (ключ — IP, окно 60 с, карта в памяти с очисткой раз в
  минуту): GET — 30, POST — 10 в минуту; сверх — 429 с существующим кодом «слишком много запросов» (найди в
  `codes.ts`; если нет — `common.tooManyRequests`).
- Для `@Public`-POST без сессии CSRF не проверяется — убедись в `AccessGuard`, что публичный маршрут не требует
  токена; если требует — **не** ослабляй guard, а вынеси решение в progress-log и спроси.
- Матричный тест прав: оба маршрута — в закрытый список `@Public`; `POST /reports/*/pdf` — в список
  `@AllowInRestrictedMode`.

## 6. Публичный ключ в «Системе»

`GET /system` (`SystemService`) — поле `reportSigningKey` (base64url). Отображение — шаг 144.

## Тесты

- `document-number.spec.ts` — генерация, формат, разбор с ошибками ввода.
- `report-signer.spec.ts` — подпись проверяется; другой номер или хэш — нет; ключ стабилен при одном мастер-ключе.
- `report-documents.e2e.spec.ts`:
  - «выгрузка без права — 403»;
  - «выгрузка пишет документ и запись журнала, sha256 ответа совпадает с записанным»;
  - «выгрузка в ограниченном режиме лицензии разрешена»;
  - «GET /verify по номеру — метаданные без содержимого, signatureValid = true»;
  - «POST /verify с тем же файлом — match, с одним изменённым байтом — нет»;
  - «неизвестный номер — 404, неразборчивый — 400»;
  - «одиннадцатый POST /verify за минуту — 429»;
  - «PUBLIC_BASE_URL задан — QR ведёт туда» (декодировать QR не нужно: проверь строку, переданную в генератор, через
    подмену фабрики QR провайдером).

## Ограничения

- Файл PDF не хранится — только хэш (ADR-0030, п. 4).
- Таблица неизменяема: ни `UPDATE`, ни `DELETE` в коде.

## После

- `docs/modules/reports.md` — «Документы и проверка»; `docs/DATA_MODEL.md` — группа «Отчёты», правило «только
  INSERT», секреты (подпись от `PIN_MASTER_KEY`); `docs/DEV_GUIDE.md` и `docs/production.md` — `PUBLIC_BASE_URL`;
  `docs/modules/auth-permissions.md` — новые публичные маршруты.
- `[x]` в PROGRESS, заметка, коммит.
