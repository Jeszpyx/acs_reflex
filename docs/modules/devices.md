# Модуль devices — терминалы ISAPI и ZKTeco Push

Связь с терминалами распознавания лиц, приём их событий, синхронизация сотрудников и групп доступа, настройки и
управление дверью, поиск, добавление и принятие терминалов, размещение двери на территории. Поддерживаемое железо —
iFlow F-KD-3323PMC (Hikvision-совместимый, прошивка V4.48.40), [справочник устройств](devices/catalog.md). Потоки
данных — [DATA_FLOW §2–3, §7](../DATA_FLOW.md#2-синхронизация-бд--терминалы). План и обоснования —
[stage2-devices.md](../plan/stage2-devices.md), образцы ответов — [docs/iflow/recon/](../iflow/recon/F-KD-3323PMC-V4.48.40/README.md),
справочник ISAPI — [docs/iflow/](../iflow/). Правила для кода — [modules/devices/AGENTS.md](../../packages/server/src/modules/devices/AGENTS.md).

Для ISAPI серийный номер, полученный при первом опросе, не меняет ключ подключения. Для ZKTeco Push
он определяет сессию. При смене владельца номера, удалении или отключении устройства очередь прежней
сессии завершается с ошибкой. Новое устройство подтверждает доступность своим первым запросом.

## Код

`packages/server/src/modules/devices/` (~90 файлов), классы по папкам — [structure](devices/structure.md#структура).

| Каталог | Что |
|---|---|
| `isapi/` | транспорт ISAPI: digest, ошибки, XML, multipart, время |
| `driver/` | драйвер терминала (`IsapiDriver`, `ZktecoDriver`, `InMemoryDriver`) |
| `zkteco/` | ZKTeco Push, очередь команд и приём запросов — [ADR-0053](../adr/0053-zkteco-push-speedface-v5l.md) |
| `runtime/` | супервизор, очереди устройств, семафоры, часы |
| `connection/` | связь, проверка связи, capabilities, разрешённые сети |
| `credentials/` | шифрование пароля устройства |
| `adoption/` | принятие |
| `events/` | приём событий, поток, кадры проходов |
| `passages/` | фиксация прохода по датчику двери |
| `payload/` | сборка тел ISAPI из БД |
| `sync/` | сверка желаемого и применённого, раунды, исполнитель |
| `faces/` | JPEG лица для терминала, приговоры фото |
| `settings/` | настройки двери и терминала, дверь, перезагрузка, смена IP |
| `capture/` | снятие лица и карты терминалом |
| `copy/`, `placement/` | копия устройства, размещение двери — только БД |
| `diagnostics/` | health и диагностика из памяти |
| `discovery/`, `discovery/isapi/` | поиск в сети, SADP |
| `catalog/` | выбор драйвера по справочнику |
| `cli/` | разведка живого терминала (не часть сервера) |

## Части

| Часть | О чём | Читать, когда… |
|---|---|---|
| [structure](devices/structure.md) | Обязательные правила модуля, ключевые классы по папкам | любая правка модуля |
| [lifecycle](devices/lifecycle.md) | Состояния связи, `adoption_state`, фоновые циклы супервизора | связь, переподключение, расписание фоновых задач |
| [api](devices/api.md) | Маршруты `/api/devices`: права, вход, ответ | новый или изменённый маршрут, клиент устройств |
| [health](devices/health.md) | `GET /api/health`: статусы, коды проблем, что отдаётся | мониторинг, новый код проблемы |
| [catalog](devices/catalog.md) | Справочник поддерживаемых моделей, сверка модели, точка выбора драйвера | новая модель, проверка связи, принятие |
| [discovery](devices/discovery.md) | Поиск в сети (SADP), мастер добавления | поиск, окно добавления |
| [adoption](devices/adoption.md) | Принятие «Оставить своих» / «Очистить», догон проходов, удаление | принятие, `device_retirements` |
| [placement](devices/placement.md) | Размещение двери: зона, стороны, направления, предпросмотр, клиент | зоны, доступ по зонам, копия и удаление устройства |
| [terminal-traps](devices/terminal-traps.md) | Ловушки терминала: что проверено на живом и как обходится | любой код, говорящий с терминалом |
| [recon](devices/recon.md) | Команды разведки живого терминала, что не сделано | шаги [GATE], спорное поведение терминала |

## ADR

[0011](../adr/0011-device-profile-iflow-f-kd-3323pmc.md) профиль терминала ·
[0012](../adr/0012-isapi-transport.md) транспорт ISAPI · [0013](../adr/0013-transient-sse.md) транзитные SSE ·
[0014](../adr/0014-device-time.md) время устройств · [0016](../adr/0016-event-ingestion-protocol.md) приём событий ·
[0017](../adr/0017-passage-photos.md) кадры проходов · [0018](../adr/0018-terminal-mapping.md) сопоставление с
терминалом · [0019](../adr/0019-desired-state-reconciliation.md) сверка ·
[0020](../adr/0020-audit-committed-signal.md) `audit.committed` · [0021](../adr/0021-device-secrets-and-identity.md)
пароль и идентичность · [0022](../adr/0022-device-settings-and-network.md) настройки и смена IP ·
[0024](../adr/0024-passage-confirmation-door-sensor.md) фиксация прохода ·
[0025](../adr/0025-territories-and-door-placement.md) размещение двери · [0026](../adr/0026-access-by-zones.md) доступ
по зонам · [0043](../adr/0043-terminal-capture-cancel-and-loss.md) снятие лица и карты ·
[0044](../adr/0044-device-discovery-activation-adoption.md) поиск и принятие · [0046](../adr/0046-device-catalog.md)
справочник устройств
