# Отчёты: reports

`packages/server/src/modules/reports/` · Решения — [ADR-0029](../adr/0029-reports-result-and-effective-passages.md),
план — [stage4-reports.md](../plan/stage4-reports.md). Каркас и первый отчёт — шаг 141; PDF — шаг 142, документы — 143, экран и страница проверки — 144 ([client.md](client.md#отчёты-шаг-144)), присутствие и эвакуация — 145, табель — 154, опоздания и «Не пришли сегодня» — 155, нарушения, посещаемость и график — 156.

## Структура

```
modules/reports/
  reports.module.ts            DepartmentsModule, DevicesModule, TerritoriesModule, WorkTimeModule; PersonasRepository — провайдером
  reports.controller.ts        маршрут на отчёт: GET /reports/passages → service.run('passages', query); POST …/pdf — документ
  reports.service.ts           период, проверка длины, раскрытие подразделений, лимитер, транзакция чтения, подзаголовок; document()
  report-definition.ts         ReportDefinition, ReportContext, DI-токены REPORT_TIME_ZONE, REPORT_CLOCK, REPORT_ROW_LIMIT, REPORT_PDF_ROW_LIMIT
  report-limiter.ts            семафор 1 + очередь 2 → reports.busy
  definitions/passages.report.ts
  definitions/presence.report.ts      «Кто на объекте» (шаг 145)
  definitions/evacuation.report.ts    «Эвакуационный список»
  definitions/timesheet.report.ts     «Табель» — месяц сеткой (шаг 154); loadCalendar — праздники периода
  definitions/timesheet-days.report.ts «Табель по дням»
  definitions/lateness.report.ts     «Опоздания и ранние уходы» (шаг 155)
  definitions/not-arrived.report.ts  «Не пришли сегодня» (шаг 155)
  definitions/violations.report.ts   «Нарушения» (шаг 156)
  definitions/department-attendance.report.ts «Посещаемость подразделений» (шаг 156)
  attendance/attendance-loader.ts     AttendanceLoader: сотрудники, смены, отсутствия, проходы → computeAttendance (154–156)
  attendance/attendance-cells.ts      ячейка дня, подсказки, отметки, показатели и примечания табелей
  presence/presence.service.ts        снимок «кто где»: табло, плашка главной, read() для отчётов
  presence/presence.controller.ts     GET /presence, GET /presence/summary
  presence/presence-groups.ts         люди по зонам, примечания — общее для двух отчётов
  sql/effective-passages.sql.ts
  sql/presence.sql.ts                 presenceSql, PRESENCE_LOOKBACK_DAYS
  sql/terminal-events.sql.ts          terminalEventsSql — отказы, двери, тревоги по категории каталога (шаг 156)
  pdf/pdf-layout.ts            чистая раскладка: ширины колонок, перенос, страницы, график (без pdf-lib)
  pdf/report-pdf-renderer.ts   ReportResult → PDF: ReportPdfRenderer, PageDrawer
  pdf/pdf-fonts.ts             байты шрифтов (кэш), plainFontkit — fontkit без shaping
  pdf/pdf-text.ts              PdfText: куски строки по шрифтам (запасной для «→»), ширина
  pdf/qr.ts                    QR_FACTORY: текст → матрица QR (qrcode-generator, уровень M)
  documents/report-documents.service.ts     выгрузка: номер, QR, PDF, SHA-256, подпись, INSERT + аудит; проверка
  documents/report-documents.repository.ts  report_documents: только create и чтение
  documents/report-signer.ts   Ed25519, ключ HKDF из PIN_MASTER_KEY; REPORT_SIGNER экспортируется (раздел «Система»)
  documents/report-original-cipher.ts  ключ оригинала, AES-256-GCM: sealOriginal / openOriginal (ADR-0041)
  documents/report-original-store.ts   файлы оригиналов по дням, срок хранения, уборка раз в час (ADR-0041)
  documents/verify.controller.ts  публичные GET /verify/:number, POST /verify, POST /verify/:number/original; лимит частоты по IP
  presets/report-presets.controller.ts   «Мои отчёты» (шаг 147): /report-presets
  presets/report-presets.service.ts      свои наборы, право на тип (из REPORT_CATALOG), аудит
  presets/report-presets.repository.ts   report_presets и четыре таблицы области
```

Шрифты — `packages/server/assets/fonts/` (Noto Sans Regular/Bold и Noto Sans Math, `hinted/ttf`, OFL; README там же).

shared: `reports/catalog.ts` (`REPORT_CATALOG`), `reports/result.ts` (`ReportResult`, `isReportSectionEmpty`), `reports/chart.ts` (`chartScale`, `chartLabelEvery` — шаг 156), `reports/params.ts`
(`reportQuerySchema`), `reports/period.ts` (`resolveReportPeriod`), `reports/presence.ts` (`presenceQuerySchema`, `PresenceSnapshot`), `reports/presets.ts` (`saveReportPresetSchema`, `ReportPreset`, `presetToReportQuery`), `reports/document-number.ts`, `reports/document.ts`
(`ReportDocumentPublic`), `time/zoned.ts`, тексты — `messages/reports.ts`
(`REPORT_MESSAGES`).

## API

| Маршрут | Право | Ответ |
|---|---|---|
| `GET /api/reports/passages` | `reports.view` | `ReportResult` — «Проходы за период» |
| `POST /api/reports/passages/pdf` | `reports.view`, `@AllowInRestrictedMode` | PDF-документ того же отчёта (шаг 143, ниже «Документы и проверка») |
| `GET /api/reports/presence`, `/evacuation` | `reports.view` | `ReportResult` — «Кто на объекте», «Эвакуационный список» (шаг 145, ниже «Присутствие») |
| `POST /api/reports/presence/pdf`, `/evacuation/pdf` | `reports.view`, `@AllowInRestrictedMode` | PDF-документ |
| `GET /api/reports/timesheet`, `/timesheetDays` | `reports.timesheet` | `ReportResult` — «Табель», «Табель по дням» (шаг 154, ниже «Табель») |
| `POST /api/reports/timesheet/pdf`, `/timesheetDays/pdf` | `reports.timesheet`, `@AllowInRestrictedMode` | PDF-документ |
| `GET /api/reports/lateness` | `reports.timesheet` | `ReportResult` — «Опоздания и ранние уходы» (шаг 155, ниже «Опоздания») |
| `GET /api/reports/notArrived` | `reports.view` | `ReportResult` — «Не пришли сегодня» (шаг 155) |
| `POST /api/reports/lateness/pdf`, `/notArrived/pdf` | право отчёта, `@AllowInRestrictedMode` | PDF-документ |
| `GET /api/reports/violations`, `/departmentAttendance` | `reports.view` | `ReportResult` — «Нарушения», «Посещаемость подразделений» (шаг 156, ниже) |
| `POST /api/reports/violations/pdf`, `/departmentAttendance/pdf` | `reports.view`, `@AllowInRestrictedMode` | PDF-документ |
| `GET /api/presence` | `reports.view` | `PresenceSnapshot` — табло |
| `GET /api/presence/summary` | `reports.view` | `PresenceSummary` — зоны и общее число |
| `GET/POST /api/report-presets`, `GET/PUT/DELETE /api/report-presets/:id` | `reports.view` | «Мои отчёты» (шаг 147, ниже «Сохранённые отчёты») |
| `GET /api/verify/:number` | `@Public` | `ReportDocumentPublic` — метаданные документа |
| `POST /api/verify` | `@Public`, `@AllowInRestrictedMode` | `{ match: true, document }` или `{ match: false }` |
| `POST /api/verify/:number/original` | `@Public`, `@AllowInRestrictedMode` | PDF-оригинал по ключу из QR (ADR-0041) |

Маршрут на отчёт, а не `GET /reports/:type`: у каждого свой `@RequirePermissions(REPORT_CATALOG.x.permission)`, и
матричный тест прав видит каждый отчёт. `GET` — отчёт открывается в ограниченном режиме лицензии
([ADR-0027](../adr/0027-license-restricted-mode-and-setup-code.md)), ссылку можно переслать.

**Параметры** (`reportQuerySchema`, общие для всех отчётов, query-строка):

| Параметр | Значение |
|---|---|
| `period` | `today`, `yesterday`, `thisWeek`, `lastWeek`, `thisMonth`, `lastMonth`, `custom` |
| | нет параметра — `REPORT_CATALOG[тип].defaultPeriod`: `today`, у табеля — `thisMonth` (шаг 154; подставляет `ReportsService`) |
| `from`, `to` | `ГГГГ-ММ-ДД`, включительно; обязательны при `custom` (иначе 400 с `fieldErrors.from`/`to`), `from ≤ to` |
| `departments` | id через запятую, ≤ 100; с вложенными, пока `includeNested` не `0` |
| `includeNested` | `1` (по умолчанию) / `0` |
| `personas`, `devices` | id через запятую, ≤ 100 |
| `territories` | номера зон через запятую, ≤ 100; зона — откуда **или** куда |
| `threshold` | минуты `0..600`, по умолчанию 0; поле формы «Не показывать меньше, мин» — у отчёта с `threshold` в `fields` (шаг 155) |
| `archive` | `1` / `0` (по умолчанию) → `ReportQueryDto.archive: boolean`; «+ архивные события» (шаг 236, [ADR-0047](../adr/0047-storage-retention-and-events-archive.md), п. 17) — только у отчёта с `REPORT_CATALOG[тип].archivable`, у остальных `archive=1` — 400 `common.validation` с `fieldErrors.archive` (`REPORT_ARCHIVE_UNSUPPORTED`; схема общая и типа не знает — проверяет `ReportsService` до очереди) |

Период — в часовом поясе сервера (`Intl…resolvedOptions().timeZone`, токен `REPORT_TIME_ZONE`). «Сейчас» — токен
`REPORT_CLOCK` (`() => Date`, шаг 155): тест «Не пришли сегодня» подставляет свою минуту. Неделя — с
понедельника; «эта неделя» и «этот месяц» — по сегодня включительно. Границы — `[полночь from, полночь после to)`
через `zonedDayStart` (смещение берётся на нужный момент: переход на летнее время учтён).

**Ошибки:** `reports.periodTooLong` (400, `fieldErrors.period`) — период длиннее `maxPeriodDays` отчёта (проверка до
транзакции); `reports.busy` (503) — очередь занята; `reports.timeout` (503) — Postgres отменил запрос (`57014`,
`isQueryCanceled`; `params.seconds` — 30, с архивом 120 и ещё `params.archive: 1`); `reports.tooLarge` (422, `params.maxRows`) — в PDF больше `REPORT_PDF_MAX_ROWS` строк.

## Лимиты (ADR-0029, п. 5)

- **Лимитер** `ReportLimiter`: одновременно 1 отчёт, ждут ещё 2, следующий — сразу `reports.busy`. Семафор — из
  `devices/runtime/semaphore.ts` как есть.
- **Транзакция чтения:** `prisma.$transaction(…, { timeout: 35 000, maxWait: 5 000 })`, первые запросы —
  `SET TRANSACTION READ ONLY` и `SET LOCAL statement_timeout = '30s'`. Аудита нет — прямой `$transaction`, не
  `withDomainEvents`. **С архивом** (`archive=1`, ADR-0047, п. 17) — `statement_timeout = '120s'` и
  `timeout: 125 000` (константы `ARCHIVE_*` в `reports.service.ts`): старые месяцы читаются с карты, а не из кэша.
  Лимитер тот же.
- **Архив журнала** (шаг 236). Граница — `EventsArchiveState.boundary()`, читается **до** транзакции; в контексте —
  `ReportContext.includeArchive`, `eventsSource` (`eventsSourceSql(includeArchive)`, он же `scope.source`) и
  `archiveBoundary`. С галочкой в подзаголовок добавляется `REPORT_MESSAGES.subtitleWithArchive` («Включая архивные
  события») — подзаголовок общий, поэтому строка попадает и в PDF, и в документ. **Без галочки** у `archivable` отчёта,
  чей период начинается раньше границы (`period.fromInstant < boundary`), первым примечанием идёт
  `{ tone: 'warning', text: REPORT_MESSAGES.archiveNotIncluded(…), kind: 'archiveNotIncluded' }` — молча неполного
  табеля не бывает. Граница в тексте — `archiveBoundaryText`: «01.03.2023», а если в поясе сервера это не полночь
  (пояс восточнее UTC) — «01.03.2023 03:00». По `kind` экран (шаг 239) ставит кнопку «Показать с архивом»; PDF поле
  не читает.
- **Строк на экран** — `REPORT_SCREEN_ROW_LIMIT` (10 000, токен `REPORT_ROW_LIMIT`). Отчёт берёт `LIMIT rowLimit + 1`:
  лишняя строка — `truncated: true` и примечание «сузьте период или область»; показатели тогда считаются отдельным
  агрегатом по всему периоду.
- Кэша результатов на сервере нет (п. 7).

## Результат — `ReportResult`

Содержимое, а не вёрстка: заголовок, `subtitle` (период и область), `period`, `generatedAt`, `orientation`, `kpis`,
`sections` (`table` и `chart` — ниже «Раздел-график»; `table`: колонки с видом значения и относительной шириной `weight`, строки
`data | group | total` из ячеек `{ text, sort?, tone?, hint?, link? }`), `notes`, `truncated`, `rowCount`. Текст ячейки
готовит сервер (дата и время — `ДД.ММ.ГГГГ ЧЧ:ММ:СС` в поясе сервера) — экран, PDF и Telegram показывают одно и то же.
Все тексты — из `REPORT_MESSAGES`; русских строк в `modules/reports` нет (проверка кириллицы в AGENTS.md охватывает
модуль).

Подзаголовок строит каркас и передаёт в `ReportContext.subtitle`: строка периода и по строке на заданный фильтр
(имена в порядке запроса, первые 5 и «и ещё N»; сотрудники и зоны — включая удалённых и скрытых).

## Раздел-график — `chart`

Шаг 156, ADR-0029, «Последствия». `ReportChartSection`: `title`, `unit` (`%` | `people` | `hours`), `bars` по порядку
оси X (`label` «01.10», `value`, `tone?`, `hint?`), `target?` — линия нормы. Пустой раздел (`isReportSectionEmpty`) — без столбцов.
Общие правила (`shared/src/reports/chart.ts`): ось Y — `chartScale` (проценты — 0…100 четвертями; люди и часы — целый шаг
1/2/5 × 10ⁿ, 3–5 делений; все нули — 0…2; норма попадает в шкалу), подписи оси X — каждая N-я (`chartLabelEvery` по ширине
подписи и месту на столбец). Подписи единиц и значений — `REPORT_MESSAGES.chart` («92 %», «23 чел.», «норма 90 %»).

- **Экран** — `components/reports/ReportChart.tsx` ([DESIGN](../ui/DESIGN.md), «График в отчёте»).
- **PDF** — `layoutChart` (`pdf-layout.ts`) раскладывает блок 160 pt (поле, деления, подписи), рендерер рисует: серые
  деления, столбцы заливкой по тону (`BAR_FILLS` — насыщеннее заливок ячеек), подписи оси X, норма — пунктиром, её
  подпись — легендой справа вверху. График не делится между страницами.
- **Telegram** (этап 5, `summarizeReport`) — график не рисуется: строка «минимум 71 % (03.10), среднее 92 %».

Неразрывный пробел (`U+00A0`) в PDF не переносится: «92 %» и «10 000» ужимаются как одно слово (`BREAKING_SPACE` в
`pdf-layout.ts`).

## PDF

ADR-0030, шаги 142–143. `ReportsService.document(type, query, render)` — тот же отчёт с лимитом строк PDF
(`REPORT_PDF_MAX_ROWS` = 20 000, токен `REPORT_PDF_ROW_LIMIT`): `truncated` → `reports.tooLarge`, обрезанный документ не
выдаётся. `render` (сборка PDF и регистрация документа) — под тем же лимитером, что и отчёт, после транзакции чтения.
На диск PDF не пишется. Точка входа — `POST …/pdf` (ниже, «Документы и проверка»).

**Вёрстка** (`pdf-layout.ts`, два прохода — разложить → нарисовать, поэтому «Стр. N из M» известно):

- A4 595×842 pt, `landscape` — 842×595; поля 36 pt. Заголовок 16 pt, подзаголовок 10, таблица 9 (компактный раздел — больше
  `REPORT_COMPACT_COLUMNS` = 15 колонок, сетка табеля, шаг 154 — 7 pt, поле ячейки 1,5 pt, минимум колонки 14 pt; слово,
  которое не влезает в колонку («23:05», «Прогул»), ужимается кеглем до 5 pt, а не режется по буквам).
- Колонки — по `weight`, минимум 28 pt; числа и длительности — вправо. Ячейка — по словам, длинное слово режется,
  не больше 3 строк, дальше «…»; высота строки — по самой высокой ячейке.
- `group` — во всю ширину, полужирным, серая заливка, не остаётся последней на странице. `total` — полужирным с линией
  сверху. Шапка таблицы — на каждой странице, раздел на следующей — «<название> (продолжение)» (у раздела без
  `title` — название отчёта).
- `headerTone` колонки — фон ячейки шапки темнее серой шапки (выходные в сетке табеля), текст — как у шапки.
- Тона: светлая заливка + цвет текста, заливки разной плотности серого (`success` ≈ 0,94, `warning` ≈ 0,87, `danger`
  ≈ 0,81) — различимы при ч/б печати; `muted` — серый текст.
- Первая страница: заголовок, подзаголовок, показатели плашками 120×36 в ряд, примечания (`warning` — жёлтая
  плашка); справа вверху — QR-код 63×63 и под ним «Проверка подлинности» (6 pt) в месте 72×72. Пустой отчёт — строка
  «Нет данных за выбранный период».
- Подвал: строка «Документ № XXXX-XXXX-XXXX» (`documentNumber`; без него — пусто), ниже слева «СКУД «Рефлекс» ·
  сформирован ДД.ММ.ГГГГ ЧЧ:ММ · <оператор>», справа «Стр. N из M».
- Метаданные: `Title` — название отчёта, `Author`/`Creator` — «СКУД «Рефлекс»», `Producer`, `CreationDate` =
  `generatedAt`, язык `ru-RU`. Тексты — `REPORT_MESSAGES.pdf`.

**Скорость и память** (замер — `report-pdf.load.spec.ts`, 5000 строк × 6 колонок, 313 страниц): на dev-машине
~1–2 с и +70 МБ; 20 000 строк — ~6 с и +170 МБ. Держится на трёх решениях — не возвращать:

1. `plainFontkit` (`pdf-fonts.ts`) — fontkit для `registerFontkit` с `layout` без shaping OpenType (`glyphsForString`
   по `cmap`, текст в NFC). pdf-lib берёт из `layout` только глифы, сдвиги GPOS не применяет, а сам shaping Noto
   Sans — ~0,5 мс на строку: 44 с на 5000 строк. Теряются только лигатуры (латинское «ffi» — три буквы) и формы
   сложных письменностей. Разобранный шрифт кэшируется на процесс; подмножество — своё у каждого документа.
2. `PageDrawer` рисует не `page.drawText` (~10 команд-объектов на строку, все живут до `save`), а собирает команды
   страницы (графика, поверх — текст одним `BT…ET`, цвет и шрифт — только при смене) и сразу пишет их сжатым
   потоком (`context.flateStream` + `addContentStream`). Без этого — +435 МБ.
3. `useObjectStreams: false` — словари (`/FontFile2`, `/ToUnicode`) читаются и старыми просмотрщиками.

**Шрифты.** Noto Sans Regular и Bold, запасной — Noto Sans Math (`PdfText`): символ, которого нет в Noto Sans, но есть
в запасном, рисуется им — так «Снаружи → Офис» не становится квадратом. Все три — `hinted/ttf`: у `unhinted` глифы
нечётной длины, а fontkit при подмножестве < 64 КБ пишет `loca` в коротком формате и портит глифы после нечётного
(в PDF пропадают буквы). Тесты `report-pdf-renderer.spec.ts` сверяют контуры подмножества с исходным шрифтом и
проверяют, что нечётных глифов нет.

## Документы и проверка

ADR-0030, шаг 143. Каждый выгруженный PDF — документ: номер, QR-код, строка в `report_documents` (SHA-256 и подпись);
повторное скачивание — новый документ. Сам файл хранится только зашифрованным ключом из QR — «Оригинал по QR» ниже
(ADR-0041, шаг 208).

**Выгрузка** — `POST /api/reports/<тип>/pdf` (свой метод контроллера на отчёт, право — как у отчёта, параметры — те же
query, тело пустое). `POST`, а не `GET`: каждая выгрузка пишет документ и запись журнала. `@AllowInRestrictedMode` —
эвакуационный список нужен и при недействительной лицензии. `ReportDocumentsService.export`:

1. отчёт — `ReportsService.document` (лимит строк PDF, под лимитером);
2. номер — `generateDocumentNumber(randomBytes(8))`: 60 бит в 12 символах base32 Крокфорда, показывается
   `XXXX-XXXX-XXXX` (`shared/src/reports/document-number.ts`);
3. QR (`QR_FACTORY`, уровень `M`) ведёт на `<адрес>/verify/<номер без дефисов>#<ключ оригинала>` — страницу клиента
   (шаг 144, ADR-0041). Адрес — `PUBLIC_BASE_URL`, иначе Origin запроса, если он прошёл проверку CSRF
   (`trustedOriginOf` из `csrf.guard.ts`: из `ALLOWED_ORIGINS` или свой хост), иначе в QR — текст
   `reflex:doc:<номер>#<ключ>`;
4. PDF с номером в подвале и QR → SHA-256 → подпись → **одна транзакция** `withDomainEvents`: `INSERT
   report_documents` + аудит `report.exported` (`entity_type = 'reportDocument'`, `entity_id` — номер; в `params`
   название, период, номер — без списков сотрудников). Совпадение номера (P2002 по `report_documents_pkey`) — один
   повтор с новым номером и заново собранным PDF (номер стоит в QR и подвале), вокруг всей транзакции;
5. **после коммита** — оригинал, зашифрованный ключом из QR, в `REPORT_ORIGINALS_DIR` (сбой — предупреждение в лог,
   выгрузка не падает). `ExportedDocument.originalKey` — для ссылки письма рассылки (`verificationUrl(number, key)`).

Рассылка по расписанию (шаг 166, [notifications](notifications.md#отчёты-по-расписанию)) зовёт `export` с
`source = 'schedule'`, автором-владельцем набора, `trustedOrigin: null` и `ExportOptions`: `now` — «сейчас» отчёта
(плановый момент), `generatedAt` — настоящее время сборки, `extraSubtitle` — пометка «сформирован с опозданием».
Для этого модуль экспортирует `ReportsService`, `ReportDocumentsService`, `ReportPresetsRepository`,
`REPORT_TIME_ZONE` и `REPORT_CLOCK`.

Ответ: `Content-Type: application/pdf`, `Content-Disposition: attachment; filename="report-XXXX-XXXX-XXXX.pdf";
filename*=UTF-8''<«Проходы за период 01.10.2026-13.10.2026.pdf»>`, `X-Document-Number: XXXX-XXXX-XXXX`,
`Cache-Control: no-store`.

**Подпись** (`ReportSigner`, токен `REPORT_SIGNER`): Ed25519 над `reflex-report:v1:<номер>:<sha256 hex>`. Семя —
`hkdfSync('sha256', PIN_MASTER_KEY, '', 'reflex/reports/sign/v1', 32)`, ключ — PKCS#8 из семени. Публичный ключ —
32 байта base64url (экспорт JWK, поле `x`) — в `GET /system` (`reportSigningKey`) и в каждом ответе проверки. Подпись
перепроверяется при каждом чтении (`signatureValid`): после замены `PIN_MASTER_KEY` старые документы показывают
`false`, а проверка по хэшу работает.

**Проверка** — без входа (`VerifyController`, `@Public`; AccessGuard для `@Public` не проверяет ни сессию, ни CSRF):

| Маршрут | Вход | Ответ / ошибки |
|---|---|---|
| `GET /api/verify/:number` | номер в любом виде: регистр, дефисы и пробелы не важны, `I`/`L` → `1`, `O` → `0` | `ReportDocumentPublic`; 400 `reports.documentNumberInvalid`; 404 `reports.documentNotFound` |
| `POST /api/verify` | сырое тело ≤ 25 МБ (`REPORT_VERIFY_MAX_BYTES`; nginx на устройстве пускает к `/api/` ≤ 6 МБ — свои PDF меньше), `application/pdf` или `application/octet-stream` | `{ match: true, document }` или `{ match: false }`; 415 `reports.verifyUnsupportedType`; 413 `photo.tooLarge` |

`ReportDocumentPublic` — номер, тип, название, период, когда, кто (снимок имени), источник, страниц, строк, `sha256`,
`signatureValid`, `publicKey`, `original` (`available` | `expired` | `missing`) и `originalKeptUntil`. **Ничего из
содержимого отчёта.** `POST` открыт и в ограниченном режиме лицензии — это чтение.

Частота — `FixedWindowLimiter` (`common/rate-limit/`, память, окно 60 с с первого запроса, устаревшие ключи
вычищаются не чаще раза в минуту): по IP (`request.ip`; за nginx — из `X-Forwarded-For`, которому верим только от
loopback) `GET` — 30, `POST` — 10 в минуту, оригинал — 10; сверх — 429 `common.tooManyRequests`. После перезапуска
счёт с нуля.

### Оригинал по QR

ADR-0041, шаг 208. Проверка по номеру говорит только «номер выдавался»: бумагу или отредактированный PDF с настоящим
QR так не поймать. QR несёт ещё и **ключ оригинала** — 16 случайных байт (base64url, 22 знака) во фрагменте адреса.
Сервер ключ не хранит: ни в базе, ни в журнале, ни в логах.

- **Шифр** (`report-original-cipher.ts`): ключ шифрования — HKDF-SHA256(ключ оригинала, info
  `reflex/reports/original/v1:<номер>`), AES-256-GCM, AAD — номер. Файл: `RXO1` · IV 12 байт · тег 16 байт ·
  шифротекст. Чужой ключ, чужой номер, испорченный байт — `openOriginal` даёт `null`.
- **Хранилище** (`ReportOriginalStore`): `REPORT_ORIGINALS_DIR/ГГГГ/ММ/ДД/<номер>.rxo`, день — UTC от `generatedAt`;
  запись через временный файл и `rename`. Срок — `storage_settings` (умолч. 365, `0` — не хранить; шаг 232, [storage](storage.md)), читается при операции:
  старше срока — `expired`, даже если файл ещё на месте; папки дней удаляются раз в час (`REPORT_ORIGINAL_SETTINGS`) и сразу после смены
  срока; при сроке 0 уборка удаляет все оригиналы.
  Меньше 1 ГБ свободно — не пишет (строка в лог при смене состояния). Таблицы нет: `report_documents` неизменяема,
  файл находится по номеру и дате из неё.
- **`POST /api/verify/:number/original`**, тело `{ key }` (`reportOriginalRequestSchema`): расшифровка → SHA-256
  сверяется с `file_sha256` → PDF с заголовками как у выгрузки (`attachment`, `no-store`, `nosniff`). Ключ — в теле:
  адреса пишутся в журнал nginx. Ошибки: 400 `reports.originalKeyInvalid`, 404 `reports.originalExpired`,
  `reports.originalMissing` (нет файла или хэш не сошёлся), `reports.documentNotFound`.
- `parseVerifyLink` (`shared/src/reports/document-original.ts`) разбирает адрес из QR, `reflex:doc:…` и номер с бумаги.

## «Проходы за период» — `passages`

`effectivePassagesSql(scope)` + `ORDER BY occurred_at, id`, период до 93 дней, альбомная ориентация.

| Колонка | Вес | Содержимое |
|---|---|---|
| Дата и время | 2 | ссылка `journal` на сотрудника и ±1 мин от прохода |
| Сотрудник | 3 | ФИО включая удалённых (пометка «(удалён)», тон `muted`); ссылка на карточку |
| Подразделение | 3 | на момент прохода: текущее имя или снимок в строке, как в журнале |
| Дверь | 2 | текущее имя или снимок |
| Направление | 3 | «Снаружи → Офис», скрытая зона — «(скрыта)»; нет — «—» |
| Итог | 2 | `confirmed` → «Прошёл, дверь открыта» (`success`), иначе «—» |

Показатели: проходов, сотрудников, дверей. Примечания: есть строки без направления; `truncated`.

## Присутствие

Шаг 145, [ADR-0029](../adr/0029-reports-result-and-effective-passages.md), п. 4. Один ответ на «кто сейчас внутри и в
какой зоне» — `presenceSql(scope)` (`sql/presence.sql.ts`); на нём табло, плашка главной, оба отчёта и (этап 5)
Telegram. Таблицы «где сейчас» и кэша положения нет — ни в БД, ни в памяти.

**Правило.** Для каждого неудалённого сотрудника (`activePersonasSql()` из `personas.repository.ts` — фильтр удалённых
только там) — последний проход `effectivePassagesSql` за `[now − 14 дней, now + 5 мин)` (`PRESENCE_LOOKBACK_DAYS`;
5 мин — часы терминала спешат), у которого есть направление; порядок `occurred_at DESC, id DESC`, `DISTINCT ON`
(шаг 157: на 2000 сотрудников ~100 мс при `work_mem` 16 МБ; `LATERAL` по индексу `persona_id` — ~140 мс, но только
с выключенным JIT, его оценка стоимости включает JIT Postgres, +650 мс). `to_territory_id` задан — внутри этой зоны, иначе
снаружи; прохода нет — снаружи. Проход без направления (дверь не размещена, строки до шага 134) **пропускается**, а
не обнуляет положение. Отказ, `abandoned` и кнопка выхода не проходы (`effectivePassagesSql`) — положение не меняют.

**Область** — `PresenceScope`: `now`; `departmentIds` — **текущее** подразделение сотрудника (`p.department_id`), уже
раскрытое; `territoryIds` — зона, где человек сейчас. Оба — на внешнем запросе, а не в `effectivePassagesSql` (там
они значили бы «на момент прохода» и «откуда или куда»). `[]` — «ничего». Колонки: `persona_id`, `department_id`,
`territory_id`, `since`, `device_id`; только люди внутри.

**Снимок** — `PresenceService`:

- `snapshot(query)` (`GET /presence`, параметры `departments`, `includeNested`, `territories` — `presenceQuerySchema`, без
  периода) и `summary()` (`GET /presence/summary`, без параметров и без имён). **Мимо лимитера отчётов** (табло зовут
  на каждый проход), но в своей транзакции `READ ONLY` с `SET LOCAL statement_timeout = '5s'` и
  `SET LOCAL work_mem = '16MB'` (сортировка `DISTINCT ON` в памяти, а не на диске — шаг 157); отмена →
  `reports.presenceTimeout` (503).
- `read(tx, scope)` — тот же снимок в транзакции вызывающего: отчёты зовут его в транзакции каркаса, под лимитером.
- `zones` — все нескрытые зоны (и с нулём: табло отличает «никого нет» от «зон нет»), скрытая — только если в ней
  кто-то числится; при `territories` — только они. По убыванию числа, затем по имени.
- `people` — по ФИО; имена текущие; `deviceName` — `null`, если дверь удалена; `overDay` — `since` старше 24 ч.
- `exitButtonOnlyDoors` — размещённые двери с `button_direction = 'out'` и `terminal_direction IS DISTINCT FROM 'out'`
  (`DevicesRepository.findExitButtonOnlyDoors`), все, без учёта фильтра.

**Отчёты** `presence` и `evacuation` — книжные, без периода: в каталоге `fields: ['departments', 'territories']`,
`maxPeriodDays: 0`; каркас для отчёта без поля `period` не проверяет длину, не пишет строку периода, `period` в
результате — `null`. Разделы — по зонам с людьми, в порядке снимка, строка `group` «Офис — 42 чел.» (число — всех в
зоне). Лимит строк — на людей; сверх — `truncated` (PDF — `reports.tooLarge`). Примечание `warning` о дверях «выход
только кнопкой», если есть.

| Отчёт | Подзаголовок | Колонки | Показатели |
|---|---|---|---|
| «Кто на объекте» | «На 13.10.2026 14:05» + область | Сотрудник (ссылка), Подразделение, С какого времени (`overDay` → `warning`, подсказка «на объекте дольше суток»), Дверь | всего внутри, зон, дольше суток |
| «Эвакуационный список» | «Сформирован 13.10.2026 в 14:05 — проходы после этого времени не учтены» + область | №, Сотрудник, Подразделение, С, Отметка (пустая) | всего внутри, зон |

Номер в эвакуационном списке сквозной (последний = сколько людей в списке), внутри зоны — по ФИО.

## Сохранённые отчёты

Шаг 147, [ADR-0029](../adr/0029-reports-result-and-effective-passages.md), п. 8 — «Мои отчёты»: набор параметров под
именем. Хранение реляционное — его же будет рассылать этап 5 (`presetToReportQuery`).

**Таблицы** ([DATA_MODEL](../DATA_MODEL.md)): `report_presets` (владелец → `users` Cascade, имя, `report_type`,
`period_kind`, `date_from`/`date_to` только у `custom`, `include_nested`, заведённая заранее `group_by`,
`threshold_minutes` — порог отчёта, шаг 155; 0 хранится как `NULL`; `include_archive` — «+ архивные события», шаг 236) и область `report_preset_departments` · `_personas` · `_territories` · `_devices` (PK пары, FK
Cascade на обе стороны). CHECK — в `migration.sql`; `report_type` без CHECK — проверяет Zod по ключам `REPORT_CATALOG`.

| Маршрут | Право | Вход → ответ |
|---|---|---|
| `GET /api/report-presets` | `reports.view` | `ReportPreset[]` — только свои, по имени |
| `GET /api/report-presets/:id` | `reports.view` | `ReportPreset`; чужой — 404 |
| `POST /api/report-presets` | `reports.view` | `saveReportPresetSchema` → `ReportPreset` |
| `PUT /api/report-presets/:id` | `reports.view` | `saveReportPresetSchema` → `ReportPreset` (замена целиком) |
| `DELETE /api/report-presets/:id` | `reports.view` | 204 |

- `saveReportPresetSchema` (`shared/src/reports/presets.ts`): `name` (1–100, обрезается), `reportType`, `period`,
  `from`/`to` (у не `custom` отбрасываются), `departments`, `includeNested`, `personas`, `territories` (номера), `devices` —
  массивы ≤ 100, повторы схлопываются. `threshold` (0..600, шаг 155) — только у отчёта с полем
  `threshold` в `fields`, у остальных обнуляется; в ответе `ReportPreset.threshold` (0 — без порога).
  `includeArchive` (по умолчанию `false`, шаг 236) — только у `archivable` отчёта, у остальных сбрасывается;
  `presetToReportQuery` переводит его в `archive`, поэтому рассылка по расписанию строит отчёт набора с архивом
  без своего кода. Смена галочки — изменение набора (`sameParams` её сравнивает, аудит `reportPreset.updated`).
- **Право на отчёт** — при `POST`/`PUT`: нет права открыть отчёт этого типа — 403 `permission.denied`. Право — прямо
  из `REPORT_CATALOG` (тест — «Табель» под `reports.timesheet` у владельца с `reports.view`, шаг 154).
- **Чужой набор — 404** (`common.notFound`) на чтение, изменение и удаление: владелец — в каждом запросе репозитория.
- Имя уникально у владельца: `P2002` вокруг транзакции → 409 `reportPreset.nameTaken` с `fieldErrors.name`; `P2003`
  (сущность области удалили, пока открыта форма) → 400 `common.validation`. `PUT` без изменений ничего не пишет.
- Удалённая физически дверь (зона, сотрудник, подразделение) уходит из области каскадом; мягко удалённый сотрудник
  (`deleted: true`) и скрытая зона (`hidden: true`) остаются. Имена — текущие, по запросу на вид сущности, по алфавиту.
- Аудит `reportPreset.created/updated/deleted` (`entity_type = 'reportPreset'`, `params` — имя и название отчёта,
  `requiredPermission: 'reports.view'`), транзакция — `withDomainEvents`; терминалы не трогает (`sync-scope`: `none`).
  SSE → `queryKeys.reportPresets.all`.
- Отчёт набора, убранный из каталога, в списке не показывается.

## Как добавить отчёт

1. `REPORT_CATALOG` (`shared/src/reports/catalog.ts`): группа, право, поля формы, `maxPeriodDays`, ориентация,
   `defaultPeriod`.
2. `REPORT_MESSAGES` (`shared/src/messages/reports.ts`): название, описание, колонки, показатели, примечания.
3. Определение `definitions/<отчёт>.report.ts` — `@Injectable`, `implements ReportDefinition<'<отчёт>'>`; провайдер в
   `ReportsModule` и строка в реестре `ReportsService.definitions` (без неё — ошибка компиляции).
4. Два маршрута в `ReportsController` с `@RequirePermissions(REPORT_CATALOG.<отчёт>.permission)`: `GET <отчёт>` и
   `POST <отчёт>/pdf` (`@AllowInRestrictedMode`, `@HttpCode(200)`, тело — `this.exportPdf(...)`); `POST` — в список
   `RESTRICTED_MODE_MUTATIONS` матричного теста прав.
5. Тесты `reports.<отчёт>.e2e.spec.ts` (`createE2eApp`, `REPORT_TIME_ZONE` = `Europe/Moscow`): право, строки,
   длина периода.

Проходы — только через `effectivePassagesSql` (ниже).

Расчёт или строки по тысячам сотрудников — через `cooperativeMap` (`common/async/cooperative-map.ts`), а не
`Array.map`: сервер — один процесс, и секунды сплошного JS останавливают приём событий терминалов, SSE и остальные
запросы. Так считают `AttendanceLoader` и строки табеля (ADR-0037, п. 6); замер — «приём 100 событий во время
табеля» в `reports.load.spec.ts`.

## Табель

Шаг 154, [ADR-0031](../adr/0031-work-time-accounting.md). Два отчёта на одном расчёте, право `reports.timesheet`
(→ `reports.view`), поля формы — период, подразделения, сотрудники; период по умолчанию — «этот месяц».

**Загрузчик** `AttendanceLoader.load(tx, { personaScope, period, now, timeZone }) → PersonaAttendance[]` — общий для
шагов 154–156. `PersonaAttendance`: `persona` (`id`, `name`, `shortName` «Иванов И. И.», подразделение — **текущее**),
`days` (`AttendanceDay[]` периода), `plans` (план тех же дней), `absences`, `summary` (`summarizeAttendance`).

1. Сотрудники — `PersonasRepository.findActiveForReport`: явный список `personas` и/или **текущие** члены подразделений
   (уже раскрытых с вложенными), без области — все; только активные. Больше 2000 (`ATTENDANCE_MAX_PERSONAS`) —
   `reports.tooLarge` (422, `params.maxRows` = 2000).
2. Смены — `WorkScheduleResolver.resolve` с **дня до периода** (хвост шага 153: утренние выходы ночной смены
   накануне иначе легли бы в первый день; строка этого дня считается и отбрасывается); правила графиков (способ
   подсчёта, допуски) — `WorkSchedulesRepository.findByIds`.
3. Отсутствия — `AbsencesRepository.findForPersonas`, один запрос.
4. Проходы — `effectivePassagesSql({ from: 00:00 дня до периода, to: 00:00 через 2 суток после конца, personaIds })`,
   только с направлением, `ORDER BY persona_id, occurred_at, id` — один запрос, раскладка по сотрудникам в памяти.
5. `computeAttendance` на сотрудника, `summarizeAttendance`.

Число запросов не зависит от числа сотрудников (`attendance-loader.integration.spec.ts`, счёт через `$extends`).

**«Табель»** (`timesheet`, альбомная, до 31 дня): группы по подразделению («Склад — 12 чел.», по имени), внутри — по
ФИО. Колонки: «Сотрудник» (вес 6, ссылка), день (вес 1, по центру, заголовок — число; `headerTone: 'muted'` у
выходного или праздника **по производственному календарю**: сб/вс, кроме переноса `workday`, и `holiday`), «Дней»,
«Часов» (`H:MM`), «Опозд.», «Прогул» (вес 2).

| Статус дня | Текст | Тон | Подсказка |
|---|---|---|---|
| `worked` | `8:10`; неизвестно — `?` | опоздание, ранний уход или `?` — `warning` (сегодня внутри — без тона) | «пришёл 09:07 (опоздание 7 мин), ушёл 18:02», «нет выхода», «сейчас на объекте»; в выходной — «работа в выходной, …» |
| `absent` | `НН` | `danger` | «рабочий день без проходов» |
| `absence` | буква вида (`WORK_TIME_MESSAGES.absenceKinds`) | `muted` | «отпуск: 01.11.2026 — 14.11.2026» |
| `dayOff` / `holiday` | `В` | `muted` | «выходной» / название праздника |
| `noSchedule` | пусто | `muted` | «нет графика» |
| `pending` / `future` | пусто | — | — |

Ссылка непустой ячейки — журнал сотрудника за местные сутки. Время на другой день, чем день табеля, — «08:10 (15.10)».
Показатели (оба отчёта): сотрудников, отработано часов, опозданий, прогулов. Примечания: легенда букв (`info`, только
сетка); «У N сотрудников нет графика работы…» — у кого хотя бы день периода без графика; двери с выходом только по
кнопке (`DevicesRepository.findExitButtonOnlyDoors`).

**«Табель по дням»** (`timesheetDays`, книжная, до 62 дней): группа «Иванов И. И. — Склад», строки дней, `total`.
Колонки: Дата («01.10.2026, чт», ссылка на журнал дня), План («09:00–18:00», «20:00→08:00», «норма 8:00», «выходной»,
название праздника, «нет графика»), Пришёл, Ушёл, Отработано (тон — как в сетке), Опоздание и Ранний уход (`0:07`,
`warning`), Отметки («прогул» — `danger`, вид отсутствия, «в отпуске» и т. п. при проходах в отсутствие, «нет выхода»,
«вход мимо размеченных дверей», «работа в выходной», «аномалий: 2»). Итог: норма, отработано, опоздания и ранние уходы
(минуты), «явок: N, прогулов: M». Лимит строк — на строки дней; сверх — `truncated` (итог только у показанных целиком).

## Опоздания и «Не пришли сегодня»

Шаг 155. Оба отчёта — на `AttendanceLoader` и `computeAttendance` (допуски графика уже учтены расчётом).

**«Опоздания и ранние уходы»** (`lateness`, `reports.timesheet`, книжная, до 93 дней, по умолчанию «этот месяц»;
поля — период, подразделения, сотрудники, `threshold`). Случай — опоздание или ранний уход дня со сменой; короче порога
— не попадает ни в разделы, ни в показатели (порог > 0 — строка «Не короче N мин» в подзаголовке).

- «По сотрудникам» — только у кого есть случаи; по сумме опозданий (убывание), затем ранних уходов, затем ФИО.
  Колонки: Сотрудник (ссылка на карточку), Подразделение, Опозданий, Всего опозданий (`H:MM`), Ранних уходов, Всего
  (`H:MM`), Прогулов (`summary.absentDays`, без порога). Три строки с наибольшей суммой опозданий (> 0) — `danger`.
- «Все случаи» — по дате, времени, ФИО: Дата (ссылка на журнал дня), Сотрудник, Что, По графику (начало или конец
  смены), Факт (первый вход или последний выход), На сколько («7 мин», «1 ч 05 мин», «2 ч» — `formatLateness`). Лимит
  строк — на этот раздел.
- Показатели: опозданий, сотрудников опаздывали, среднее опоздание, ранних уходов. Примечания: допуск (`info`);
  «нет графика» (как у табеля); «нет выхода» не даёт ранних уходов (`info`, если такие дни были).

**«Не пришли сегодня»** (`notArrived`, `reports.view`, группа «Присутствие», без периода — сегодня; поля —
подразделения, сотрудники). Загрузчик на один день: один запрос проходов. В списке — у кого сегодня **смена** (не
отсутствие, не выходной, не норма без времени), статус дня `pending` или `absent` (прохода нет вовсе) и с начала смены
прошло больше допуска опоздания. Колонки: Сотрудник (ссылка), Подразделение, Начало смены, Опаздывает на (на момент
формирования); порядок — подразделение, ФИО. Показатели: не пришли; запланировано сегодня (рабочий день без
отсутствия, включая норму). Подзаголовок — «На 09:20».

## Нарушения и посещаемость

Шаг 156. Оба — `reports.view`, до 31 дня.

**«Нарушения»** (`violations`, группа «Безопасность», книжная, по умолчанию «прошлая неделя»; поля — период, подразделения,
двери). Пустой раздел не выводится — вместо него примечание (`info`) «Отказов в доступе нет» и т. п.

| Раздел | Источник | Колонки |
|---|---|---|
| Отказы в доступе | `terminalEventsSql(scope, ['denied'])`, агрегат «кто × дверь» в SQL | Кто (сотрудник — ссылка, удалённый — «(удалён)»; без сотрудника — «Неизвестный — карта N», иначе «Неизвестный — <имя с терминала>», иначе «Неизвестный»), Отказов, Двери (по числу отказов, до 3 + «и ещё N», полный список — подсказка), Последний. По числу отказов |
| Тревоги дверей | `terminalEventsSql(…, ['door'])` + `DOOR_ALARM_CODES` | Дверь, Взлом, Дверь долго открыта (`danger`), Последняя тревога. По числу тревог |
| Работа в выходные и праздники | `AttendanceLoader`, `flags.workedOnDayOff` | Сотрудник, Дата (подсказка «выходной»/«праздник», ссылка на журнал дня), Пришёл, Ушёл, Отработано |
| Дни без выхода | `flags.noExit` | Сотрудник, Подразделение, Дней, Последний такой день; примечание «чаще всего — выход по кнопке или проход вслед за другим» |
| Сейчас на объекте дольше суток — на ДД.ММ.ГГГГ ЧЧ:ММ | `PresenceService.read`, `overDay`; от периода не зависит | Сотрудник, Подразделение, Зона, С какого времени |

Область: двери сужают отказы и тревоги; подразделения — отказы (на момент события; отказ без сотрудника при этом
отсекается), расчёт и присутствие (текущее подразделение). Тревога двери человека не знает — подразделения её **не**
сужают. Показатели: отказов, тревог дверей, дней работы в выходные, дней без выхода. Лимит строк — на каждый раздел.
Расчёт — те же ограничения, что у табеля (≤ 2000 сотрудников, иначе `reports.tooLarge`).

**«Посещаемость подразделений»** (`departmentAttendance`, группа «Рабочее время», альбомная, по умолчанию «этот месяц»;
поле — подразделения). Только числа, без времён прихода. По дню и **текущему** подразделению:

- запланировано — рабочий по графику день без отсутствия (`plannedMinutes`); сегодняшний `pending` — только если смена с
  допуском уже началась (как «Не пришли сегодня»); норма без времени до прихода не считается;
- пришли — `worked` из запланированных; прогулы — `absent`; отсутствия — `absence` в рабочий по графику день, по видам;
- **явка** = пришли / запланировано, целые проценты; нет запланированных — «—».

Разделы: `chart` «Явка по дням, %» (столбец на день по всему отбору, `target: 90`, `danger` < 70 %, `warning` < 90 %,
день без запланированных — 0 и `muted`, подсказка «01.10, ср: 92 %, пришли 23 из 25, в отпуске 2») и таблица:
Подразделение, Сотрудников, день (заголовок — число, серый у выходного по календарю; «92 %» с тоном по тем же порогам и
подсказкой), «Средняя явка» (пришли / запланировано за весь период); строка `total` «Итого». Показатели: средняя явка,
худший день «71 % (03.10)», прогулов, дней отсутствия. Примечания: что такое явка (`info`), «нет графика» (как у табеля).

## Состоявшийся проход

`effectivePassagesSql(scope)` — `modules/reports/sql/effective-passages.sql.ts` (шаг 140). Единственный ответ на
вопрос «какие проходы сотрудников состоялись за период»: на нём стоят присутствие, табель, опоздания, нарушения и
Telegram. Чистая функция без DI, возвращает подзапрос (`Prisma.Sql`) для своего `WITH`/`FROM` вызывающего — по
образцу `effectiveGrantsSql` ([ADR-0026](../adr/0026-access-by-zones.md), п. 4). Не VIEW и не функция БД: тестовая
схема их не копирует.

**Правило** ([ADR-0029](../adr/0029-reports-result-and-effective-passages.md), п. 3). Проход состоялся, если строка
журнала:

1. событие терминала — `type IS NULL` (записи аудита о том же сотруднике не попадают);
2. с сотрудником — `persona_id IS NOT NULL`, включая мягко удалённых (это история). Неизвестное лицо и кнопка выхода
   (`0x5/0x17`) человека не знают — не проходы;
3. с кодом категории «доступ разрешён» — `PASSAGE_CODES` из `shared/src/events/access-catalog.ts`; отказ, тревога,
   дверь — не проходы;
4. без итога датчика `abandoned` в `passage_outcomes` ([ADR-0024](../adr/0024-passage-confirmation-door-sensor.md),
   п. 4). Строка без итога — устройство «по предъявлению», доступ ждёт решения датчика или старше 7 дней без решения
   (ADR-0024, п. 6) — **считается состоявшейся**: иначе табло «кто на объекте» мигало бы.

**Область** — `PassageScope`:

| Поле | Условие |
|---|---|
| `source` | обязательный источник строк — `eventsSourceSql(includeArchive)` (`modules/events/events-source.sql.ts`, шаг 236): `events` или `(SELECT <EVENT_COLUMNS> FROM events UNION ALL SELECT … FROM events_archive)`. **SQL отчётов не пишет `FROM events` сам** — источник берёт из `ReportContext` (`scope.source`, у табеля — `AttendanceLoadParams.source`). Присутствие («сейчас», 14 дней) — всегда `eventsSourceSql(false)` |
| `from`, `to` | `[from, to)` прямо на `e.occurred_at` (иначе Postgres читает все партиции); UTC-моменты, границы дня считает вызывающий в поясе сервера. С архивом условие Postgres переносит в обе ветви `UNION ALL`: свежий период не трогает ни одной архивной партиции (тест по `EXPLAIN` в `reports.archive.e2e.spec.ts`) |
| `personaIds` | `e.persona_id` |
| `departmentIds` | `e.department_id` — подразделение **на момент прохода**; поддеревья раскрывает вызывающий (`DepartmentsRepository.findSubtreeIdsMany`) |
| `territoryIds` | зона откуда **или** куда (`from_territory_id`, `to_territory_id`) |
| `deviceIds` | `e.device_id` |

`undefined` — без ограничения, пустой список `[]` — «ничего не подходит» (`FALSE`): отчёт по подразделению без
сотрудников обязан быть пустым, а не «по всем». Сортировки внутри нет — её задаёт вызывающий.

**Колонки:** `occurred_at`, `id`, `device_id`, `serial_no`, `persona_id`, `department_id`, `from_territory_id`,
`to_territory_id`, `major`, `minor`, `outcome` (`'confirmed'` или `NULL` — без итога), снимки имён `persona_name_snapshot`,
`department_name_snapshot`, `device_name_snapshot` (шаг 141 — имя, когда записи уже нет).

**Запрет.** Свой `WHERE major = … AND minor = …` (или `IN (PASSAGE_CODES)`) и свой `JOIN passage_outcomes` в отчёте —
ошибка ревью. Старые фильтры по кодам — приём событий (`devices/passages/passage-outcomes.repository.ts`) и
фотоконтроль — отчётами не являются и остаются как есть.

Индексы: период — по ключу партиций, сотрудник — частичный `(persona_id, occurred_at DESC, id DESC)`
([ADR-0023](../adr/0023-unified-events-journal.md)); миграций фрагмент не требует.

**События терминала по категории** — `terminalEventsSql(scope, categories)` (`sql/terminal-events.sql.ts`, шаг 156): строки
терминала (`type IS NULL`) с кодами категорий каталога (список кодов строится из `ACCESS_EVENT_CATALOG` при загрузке модуля;
кода нет в каталоге — не попадает), та же `PassageScope`, **без** условия на сотрудника. Категория `passage` в тип не
входит (`TerminalEventCategory`) — проходы только через `effectivePassagesSql`. Колонки — как у проходов без `outcome`,
плюс `card_no`, `employee_no`, `device_user_name`. Тесты — `terminal-events.integration.spec.ts`.

Тесты — `effective-passages.integration.spec.ts` рядом (своя база, строки журнала — `prisma.event.createMany`).
