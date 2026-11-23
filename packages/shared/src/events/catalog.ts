/**
 * Реестр типов событий — единственный источник правды.
 *
 * На него опираются: AuditWriter (запись, шаг 35), фильтрация SSE по правам
 * (шаг 39) и журнал событий в интерфейсе (шаг 43).
 *
 * Ключ `type` попадает как есть в колонку `events.type` (строка, не enum
 * Prisma — см. комментарий к модели Event в schema.prisma): каталог
 * пополняется по мере добавления модулей без миграции БД.
 *
 * `requiredPermission` — право, без которого событие не видно ни в журнале,
 * ни в SSE-потоке. Это делает фильтрацию по правам (шаг 39) декларативной:
 * диспетчер смотрит `EVENT_CATALOG[type].requiredPermission`, а не ведёт
 * отдельную цепочку `if` на каждый тип события.
 *
 * `{fio}` в шаблоне — только в именительном падеже («{fio}: выдана карта»,
 * «сотрудник {fio}»): ФИО нигде не склоняется (запрет №2 в AGENTS.md, для
 * склонения нужна библиотека), и «Сотруднику {fio}» превратилось бы
 * в «Сотруднику Иванов Иван Иванович».
 */

import type { Permission } from '../permissions/catalog';
import { formatTemplate } from '../text/template';
import type { EventSeverity } from './severity';

export const EVENT_GROUPS = {
  auth: 'Вход в систему',
  users: 'Пользователи системы',
  personas: 'Сотрудники',
  positions: 'Должности',
  departments: 'Подразделения',
  schedules: 'Расписания',
  accessGroups: 'Группы доступа',
  territories: 'Территории',
  devices: 'Устройства',
  reports: 'Отчёты',
  workTime: 'Рабочее время',
  system: 'Система',
  notifications: 'Рассылки',
  intercom: 'Домофония',
} as const;

export type EventGroup = keyof typeof EVENT_GROUPS;

interface EventDefinition {
  readonly group: EventGroup;
  readonly title: string;
  /** Право, без которого событие не видно ни в журнале, ни в SSE. */
  readonly requiredPermission: Permission;
  /** Шаблон summary на русском с плейсхолдерами `{имя}`. */
  readonly template: string;
  /**
   * Важность в журнале (ADR-0023, п. 10) — та же шкала, что у кодов терминала.
   * Нет — `info`. `warning` — сбой или отказ, `alarm` — нужен оператор сейчас.
   */
  readonly severity?: EventSeverity;
  /**
   * Транзитный SSE-кадр (шаг 95, ADR-0013): не пишется ни в `events`, ни в
   * `event_outbox`, уходит без строки `id:` и не догоняется по Last-Event-ID.
   * Это сигнал «перечитай», и его можно потерять без вреда: данные лежат
   * в своей таблице или в памяти сервера. В журнале таких событий нет —
   * `journalEventTypes` и `JOURNAL_TRIGGER_TYPES` на клиенте исключают их
   * по этому признаку, а не по именам.
   */
  readonly transient?: true;
}

export const EVENT_CATALOG = {
  // --- Вход в систему ---
  // Видны только по users.view: журнал попыток входа — инструмент
  // администратора, а не общая информация для всех операторов.
  'auth.loginSucceeded': {
    group: 'auth',
    title: 'Успешный вход',
    requiredPermission: 'users.view',
    template: 'Пользователь {login} вошёл в систему',
  },
  'auth.loginFailed': {
    group: 'auth',
    title: 'Неудачная попытка входа',
    requiredPermission: 'users.view',
    severity: 'warning',
    template: 'Неудачная попытка входа под логином {login}',
  },
  'auth.logout': {
    group: 'auth',
    title: 'Выход из системы',
    requiredPermission: 'users.view',
    template: 'Пользователь {login} вышел из системы',
  },
  'auth.sessionRevoked': {
    group: 'auth',
    title: 'Завершение сессии',
    requiredPermission: 'users.view',
    template: 'Сессия пользователя {login} завершена принудительно',
  },
  'auth.tooManyAttempts': {
    group: 'auth',
    title: 'Превышен лимит попыток входа',
    requiredPermission: 'users.view',
    severity: 'warning',
    template: 'С адреса {ipAddress} превышен лимит попыток входа',
  },
  // Перебор пароля одной учётки с разных адресов: лимит по адресу его не
  // видит — в локальной сети адрес можно сменить. Пишется в момент блокировки.
  'auth.accountLocked': {
    group: 'auth',
    title: 'Вход в учётную запись временно заблокирован',
    requiredPermission: 'users.view',
    severity: 'warning',
    template: 'Учётная запись {login}: слишком много неудачных попыток входа, вход временно заблокирован',
  },

  // --- Пользователи системы ---
  'user.created': {
    group: 'users',
    title: 'Создание пользователя',
    requiredPermission: 'users.view',
    template: 'Создан пользователь {login}',
  },
  'user.updated': {
    group: 'users',
    title: 'Изменение пользователя',
    requiredPermission: 'users.view',
    template: 'Изменён пользователь {login}',
  },
  'user.deleted': {
    group: 'users',
    title: 'Удаление пользователя',
    requiredPermission: 'users.view',
    template: 'Удалён пользователь {login}',
  },
  'user.permissionsChanged': {
    group: 'users',
    title: 'Изменение прав пользователя',
    requiredPermission: 'users.view',
    template: 'Изменены права пользователя {login}',
  },
  'user.passwordChanged': {
    group: 'users',
    title: 'Смена пароля',
    requiredPermission: 'users.view',
    template: 'Изменён пароль пользователя {login}',
  },
  'user.deactivated': {
    group: 'users',
    title: 'Отключение пользователя',
    requiredPermission: 'users.view',
    template: 'Отключена учётная запись пользователя {login}',
  },

  // --- Должности ---
  'position.created': {
    group: 'positions',
    title: 'Создание должности',
    requiredPermission: 'positions.view',
    template: 'Создана должность {name}',
  },
  'position.updated': {
    group: 'positions',
    title: 'Изменение должности',
    requiredPermission: 'positions.view',
    template: 'Изменена должность {name}',
  },
  'position.deleted': {
    group: 'positions',
    title: 'Удаление должности',
    requiredPermission: 'positions.view',
    template: 'Удалена должность {name}',
  },

  // --- Подразделения ---
  'department.created': {
    group: 'departments',
    title: 'Создание подразделения',
    requiredPermission: 'departments.view',
    template: 'Создано подразделение {name}',
  },
  'department.updated': {
    group: 'departments',
    title: 'Изменение подразделения',
    requiredPermission: 'departments.view',
    template: 'Изменено подразделение {name}',
  },
  'department.deleted': {
    group: 'departments',
    title: 'Удаление подразделения',
    requiredPermission: 'departments.view',
    template: 'Удалено подразделение {name}',
  },
  'department.moved': {
    group: 'departments',
    title: 'Перемещение подразделения',
    requiredPermission: 'departments.view',
    template: 'Подразделение {name} перемещено в «{parentName}»',
  },
  'department.movedToRoot': {
    group: 'departments',
    title: 'Перемещение подразделения',
    requiredPermission: 'departments.view',
    template: 'Подразделение {name} перемещено на верхний уровень',
  },

  // --- Расписания ---
  'schedule.created': {
    group: 'schedules',
    title: 'Создание расписания',
    requiredPermission: 'schedules.view',
    template: 'Создано расписание {name}',
  },
  'schedule.updated': {
    group: 'schedules',
    title: 'Изменение расписания',
    requiredPermission: 'schedules.view',
    template: 'Изменено расписание {name}',
  },
  'schedule.deleted': {
    group: 'schedules',
    title: 'Удаление расписания',
    requiredPermission: 'schedules.view',
    template: 'Удалено расписание {name}',
  },

  // --- Группы доступа ---
  'accessGroup.created': {
    group: 'accessGroups',
    title: 'Создание группы доступа',
    requiredPermission: 'accessGroups.view',
    template: 'Создана группа доступа {name}',
  },
  'accessGroup.updated': {
    group: 'accessGroups',
    title: 'Изменение группы доступа',
    requiredPermission: 'accessGroups.view',
    template: 'Изменена группа доступа {name}',
  },
  'accessGroup.deleted': {
    group: 'accessGroups',
    title: 'Удаление группы доступа',
    requiredPermission: 'accessGroups.view',
    template: 'Удалена группа доступа {name}',
  },

  // --- Территории ---
  // «Удаление» зоны — скрытие (ADR-0025, п. 3): строки проходов ссылаются на неё навсегда.
  'territory.created': {
    group: 'territories',
    title: 'Создание зоны',
    requiredPermission: 'territories.view',
    template: 'Создана зона {name}',
  },
  'territory.updated': {
    group: 'territories',
    title: 'Изменение зоны',
    requiredPermission: 'territories.view',
    template: 'Изменена зона {name}',
  },
  'territory.deleted': {
    group: 'territories',
    title: 'Скрытие зоны',
    requiredPermission: 'territories.view',
    template: 'Скрыта зона {name}',
  },
  'territory.restored': {
    group: 'territories',
    title: 'Восстановление зоны',
    requiredPermission: 'territories.view',
    template: 'Восстановлена зона {name}',
  },

  // --- Устройства ---
  'device.created': {
    group: 'devices',
    title: 'Создание устройства',
    requiredPermission: 'devices.view',
    template: 'Создано устройство {name}',
  },
  'device.updated': {
    group: 'devices',
    title: 'Изменение устройства',
    requiredPermission: 'devices.view',
    template: 'Изменено устройство {name}',
  },
  'device.deleted': {
    group: 'devices',
    title: 'Удаление устройства',
    requiredPermission: 'devices.view',
    template: 'Удалено устройство {name}',
  },

  // Этап 2 (шаг 90 заводит типы, пишут их шаги 92–123). {name} — имя устройства.
  // Секретов в параметрах нет: ни пароля, ни сертификата, ни тел запросов.
  // Адрес, порт, логин, пароль — без значений пароля.
  'device.connectionChanged': {
    group: 'devices',
    title: 'Изменение подключения устройства',
    requiredPermission: 'devices.view',
    template: 'Изменены параметры подключения устройства {name}',
  },
  // Пишется с задержкой (офлайн дольше 2 мин) — против мигания.
  'device.connectionLost': {
    group: 'devices',
    title: 'Потеря связи с устройством',
    requiredPermission: 'devices.view',
    severity: 'warning',
    template: 'Потеряна связь с устройством {name}',
  },
  'device.connectionRestored': {
    group: 'devices',
    title: 'Восстановление связи с устройством',
    requiredPermission: 'devices.view',
    template: 'Восстановлена связь с устройством {name}, связи не было {downtime}',
  },
  'device.authFailed': {
    group: 'devices',
    title: 'Устройство не принимает пароль',
    requiredPermission: 'devices.view',
    severity: 'warning',
    template: 'Устройство {name} не принимает пароль — связь остановлена',
  },
  'device.identityMismatch': {
    group: 'devices',
    title: 'Подмена устройства',
    requiredPermission: 'devices.view',
    severity: 'alarm',
    template: 'По адресу устройства {name} отвечает другой терминал (серийный номер {serialNumber}) — устройство в карантине',
  },
  // Шаг 94: сертификат закреплённого терминала сменился. Серийного номера нет:
  // терминалу с неподтверждённым сертификатом пароль не отправляется, а без
  // него deviceInfo не прочитать.
  'device.certificateMismatch': {
    group: 'devices',
    title: 'Подмена устройства',
    requiredPermission: 'devices.view',
    severity: 'alarm',
    template: 'Сертификат устройства {name} сменился — возможно, терминал заменён. Устройство в карантине',
  },
  // Без серийного номера (шаг 96): при карантине по сертификату его не
  // прочитать — неподтверждённому сертификату пароль не уходит, а новый
  // терминал читается только после подтверждения.
  'device.replacementConfirmed': {
    group: 'devices',
    title: 'Подтверждение замены устройства',
    requiredPermission: 'devices.view',
    template: 'Подтверждена замена терминала устройства {name}',
  },
  // Шаг 96. Выключение — обслуживание: на терминале при этом ничего не отзывается.
  'device.enabled': {
    group: 'devices',
    title: 'Включение устройства',
    requiredPermission: 'devices.view',
    template: 'Устройство {name} включено',
  },
  'device.disabled': {
    group: 'devices',
    title: 'Выключение устройства',
    requiredPermission: 'devices.view',
    template: 'Устройство {name} выключено',
  },
  'device.adopted': {
    group: 'devices',
    title: 'Принятие устройства',
    requiredPermission: 'devices.view',
    template: 'Устройство {name} принято',
  },
  // Шаг 221 (ADR-0044, п. 11): принятие без очистки — свои остались на терминале.
  'device.adoptedKeepingOwn': {
    group: 'devices',
    title: 'Принятие устройства со своими',
    requiredPermission: 'devices.view',
    template: 'Принято устройство {name}: оставлены сотрудники системы — {count}',
  },
  'device.cleared': {
    group: 'devices',
    title: 'Очистка устройства',
    requiredPermission: 'devices.view',
    template: 'Устройство {name} очищено',
  },
  'device.foreignPersonsRemoved': {
    group: 'devices',
    title: 'Удаление чужих людей с устройства',
    requiredPermission: 'devices.view',
    template: 'Устройство {name}: удалено людей, которых нет в системе — {count}',
  },
  'device.eventLogReset': {
    group: 'devices',
    title: 'Сброс журнала устройства',
    requiredPermission: 'devices.view',
    severity: 'warning',
    template: 'Журнал событий устройства {name} сброшен',
  },
  'device.eventsGap': {
    group: 'devices',
    title: 'Потеря событий устройства',
    requiredPermission: 'devices.view',
    severity: 'warning',
    template: 'Устройство {name}: потеряны события с № {from} по № {to}',
  },
  // Только большая поправка (> 1 мин); мелкие — без записи, износ SD.
  'device.clockCorrected': {
    group: 'devices',
    title: 'Поправка часов устройства',
    requiredPermission: 'devices.view',
    template: 'Часы устройства {name} поправлены на {drift}',
  },
  // {command} — текст команды из словаря (шаг 120), как {operation} у persona.bulkUpdated.
  'device.doorControlled': {
    group: 'devices',
    title: 'Управление дверью',
    requiredPermission: 'devices.view',
    template: 'Устройство {name}: {command}',
  },
  'device.rebooted': {
    group: 'devices',
    title: 'Перезагрузка устройства',
    requiredPermission: 'devices.view',
    template: 'Устройство {name} перезагружено',
  },
  'device.networkChanged': {
    group: 'devices',
    title: 'Смена адреса устройства',
    requiredPermission: 'devices.view',
    template: 'Адрес устройства {name} изменён: {oldHost} → {newHost}',
  },
  'device.settingsChanged': {
    group: 'devices',
    title: 'Изменение настроек устройства',
    requiredPermission: 'devices.view',
    template: 'Изменены настройки устройства {name}',
  },
  // {placement} — UI_MESSAGES.territories.placementSummary: зона, вторая сторона, направления (шаг 131).
  'device.placementChanged': {
    group: 'devices',
    title: 'Изменение размещения устройства',
    requiredPermission: 'devices.view',
    template: 'Изменено размещение устройства {name}: {placement}',
  },
  'device.fullResyncRequested': {
    group: 'devices',
    title: 'Полная пересинхронизация устройства',
    requiredPermission: 'devices.view',
    template: 'Запущена полная пересинхронизация устройства {name}',
  },
  // Транзитные сигналы устройств (шаг 95), данные кадра — {deviceId}: состояние
  // связи живёт в памяти (шаг 94), ход синхронизации — тоже (шаг 112).
  // Троттлинг — 1 с на устройство.
  'device.statusChanged': {
    group: 'devices',
    title: 'Изменение состояния устройства',
    requiredPermission: 'devices.view',
    template: 'Изменилось состояние устройства',
    transient: true,
  },
  'device.syncProgress': {
    group: 'devices',
    title: 'Ход синхронизации устройства',
    requiredPermission: 'devices.view',
    template: 'Изменился ход синхронизации устройства',
    transient: true,
  },

  // --- Домофония (этап 6) ---
  // Одна запись на открытие потока видео (шаг 175): кто и какое устройство.
  // Конца просмотра в журнале нет — видео ничего не меняет, а запись на каждое
  // закрытие вкладки — лишний износ SD.
  'intercom.videoOpened': {
    group: 'intercom',
    title: 'Просмотр видео с терминала',
    requiredPermission: 'devices.view',
    template: 'Открыто видео устройства {name}',
  },
  // Разговор оператора с терминалом (шаг 176): начало и конец — после того, как
  // терминал открыл и закрыл канал звука. Сам звук не пишется нигде (ADR-0033, п. 7).
  'intercom.talkStarted': {
    group: 'intercom',
    title: 'Начало разговора через терминал',
    requiredPermission: 'devices.view',
    template: 'Начат разговор через устройство {name}',
  },
  // {reason} — UI_MESSAGES.intercom.talkEndReasons, {duration} — talkDuration.
  'intercom.talkEnded': {
    group: 'intercom',
    title: 'Конец разговора через терминал',
    requiredPermission: 'devices.view',
    template: 'Окончен разговор через устройство {name}: {reason}, длительность {duration}',
  },
  // Транзитный (шаг 176), данные кадра — {deviceId}: кто говорит, живёт в памяти
  // сервера; окно видео перечитывает GET /intercom/:deviceId/status.
  'intercom.talkChanged': {
    group: 'intercom',
    title: 'Изменился разговор через терминал',
    requiredPermission: 'intercom.use',
    template: 'Изменился разговор через терминал',
    transient: true,
  },
  // Справочник номеров (шаг 211). {changes} — что изменилось: адресаты, флаг, «откуда».
  'intercom.numberCreated': {
    group: 'intercom',
    title: 'Создание номера домофона',
    requiredPermission: 'intercom.manage',
    template: 'Создан номер {number} «{name}»',
  },
  'intercom.numberUpdated': {
    group: 'intercom',
    title: 'Изменение номера домофона',
    requiredPermission: 'intercom.manage',
    template: 'Изменён номер {number} «{name}»: {changes}',
  },
  // {count} — сколько привязок кнопки «Центр» обнулилось (общая и у терминалов).
  'intercom.numberDeleted': {
    group: 'intercom',
    title: 'Удаление номера домофона',
    requiredPermission: 'intercom.manage',
    template: 'Удалён номер {number} «{name}». Кнопка «Центр» сброшена: {count}',
  },
  // Общая настройка или замена у терминала. {where} и {call} — UI_MESSAGES.intercom.
  'intercom.centerChanged': {
    group: 'intercom',
    title: 'Кнопка «Центр»',
    requiredPermission: 'intercom.manage',
    template: 'Кнопка «Центр» {where}: {call}',
  },
  // Вызов по номеру (шаг 215). Кадр адресный (`SseHub.sendTransientToUsers`):
  // право ниже не проверяется при доставке. `intercom.manage` — чтобы ошибочный
  // общий broadcast не ушёл операторам без этого права.
  'intercom.callForMe': {
    group: 'intercom',
    title: 'Входящий вызов домофона',
    requiredPermission: 'intercom.manage',
    template: 'Входящий вызов домофона',
    transient: true,
  },
  // {who} — имя ответившего, именительный. {waited} — talkDuration.
  'intercom.callAnswered': {
    group: 'intercom',
    title: 'Ответ на вызов домофона',
    requiredPermission: 'intercom.manage',
    template: 'Отвечен вызов с устройства {device}: номер {number} «{name}», ответил {who}, звонило {waited}',
  },
  // {duration} — talkDuration. {who} — callHungUpBy* или talkEndReasons.
  'intercom.callEnded': {
    group: 'intercom',
    title: 'Конец вызова домофона',
    requiredPermission: 'intercom.manage',
    template: 'Завершён вызов с устройства {device}: номер {number} «{name}», длительность {duration}, {who}',
  },
  // {reason} — callMissReasons. {recipients} — имена. id адресатов — в params.recipientIds
  // (шаг 217 положит снимок в ту же транзакцию).
  'intercom.callMissed': {
    group: 'intercom',
    title: 'Пропущенный вызов домофона',
    requiredPermission: 'intercom.manage',
    template: 'Пропущенный вызов с устройства {device}: номер {number} «{name}». {reason}. Адресаты: {recipients}',
  },
  'intercom.callDoorOpened': {
    group: 'intercom',
    title: 'Дверь открыта из разговора',
    requiredPermission: 'intercom.manage',
    template: 'Дверь открыта из разговора: номер {number}, {who}',
  },

  // --- Журнал ---
  // Сигнал «в журнал записаны события терминала» (шаги 100, 103; ADR-0023):
  // строки уже в events, SSE только будит хвост живой ленты. Один ключ
  // троттлинга на все устройства — иначе каждый проход был бы отдельным
  // кадром в каждой вкладке. Записи аудита будят ленту своими кадрами.
  'journal.appended': {
    group: 'system',
    title: 'Новые события',
    requiredPermission: 'journal.view',
    template: 'Появились новые события',
    transient: true,
  },
  // Сигнал «записана тревога двери» (шаг 105): клиенты с правом перечитывают
  // свежие тревоги (GET /events/door-alarms) и показывают нотификацию.
  // Отдельно от appended — иначе каждый проход будил бы запрос тревог во всех
  // вкладках. Троттлинг — на устройство: тревоги двух дверей не схлопываются
  // в одну секунду ожидания друг друга, а перечитывание всё равно их соберёт.
  'journal.doorAlarm': {
    group: 'system',
    title: 'Тревога двери',
    requiredPermission: 'journal.view',
    template: 'Тревога двери',
    transient: true,
  },

  // Сигнал «решён проход по датчику двери» (ADR-0024): строка доступа уже
  // показана, итог («прошёл» / «не прошёл») известен через секунды. Лента не
  // перечитывает страницы — она перечитывает проходы последних минут и
  // накладывает их итог на показанные строки. Один ключ на все устройства.
  'journal.passageDecided': {
    group: 'system',
    title: 'Решён проход по датчику двери',
    requiredPermission: 'journal.view',
    template: 'Решён проход по датчику двери',
    transient: true,
  },

  // Сигнал фотоконтроля: у устройства новый проход или пришёл кадр прохода.
  // Данные кадра — {deviceId}: открытый экран перечитывает только окно этого
  // устройства. Отдельно от journal.appended — у того один ключ на все
  // устройства, и каждое окно перечитывалось бы на каждый чужой проход.
  // Кадр приходит в потоке отдельно от строки журнала (ADR-0017), поэтому
  // сигнал шлют оба: и запись строки, и сохранение кадра.
  'photoControl.passage': {
    group: 'devices',
    title: 'Новый проход на фотоконтроле',
    requiredPermission: 'photoControl.view',
    template: 'Новый проход',
    transient: true,
  },
  // Сигнал «записана тревога двери» для фотоконтроля (шаг 198, ADR-0036): окно
  // двери обводится красной рамкой. Свой тип рядом с journal.doorAlarm — у
  // охранника поста может быть photoControl.view без journal.view.
  'photoControl.doorAlarm': {
    group: 'devices',
    title: 'Тревога двери на фотоконтроле',
    requiredPermission: 'photoControl.view',
    template: 'Тревога двери',
    transient: true,
  },

  // --- Сотрудники ---
  'persona.created': {
    group: 'personas',
    title: 'Создание сотрудника',
    requiredPermission: 'personas.view',
    template: 'Создан сотрудник {fio}',
  },
  'persona.updated': {
    group: 'personas',
    title: 'Изменение сотрудника',
    requiredPermission: 'personas.view',
    template: 'Изменён сотрудник {fio}',
  },
  'persona.deleted': {
    group: 'personas',
    title: 'Удаление сотрудника',
    requiredPermission: 'personas.view',
    template: 'Удалён сотрудник {fio}',
  },
  'persona.restored': {
    group: 'personas',
    title: 'Восстановление сотрудника',
    requiredPermission: 'personas.view',
    template: 'Восстановлен сотрудник {fio}',
  },
  'persona.bulkUpdated': {
    group: 'personas',
    title: 'Массовое изменение сотрудников',
    requiredPermission: 'personas.view',
    // {operation} — UI_MESSAGES.personaBulk.operationSummary: та же строка, что в подтверждении (шаг 77).
    template: '{operation}: изменено сотрудников — {count}',
  },
  'persona.bulkDeleted': {
    group: 'personas',
    title: 'Массовое удаление сотрудников',
    requiredPermission: 'personas.view',
    // «пин-кодов — N», а не «пин-кодов: N» — см. тест каталога «пин-код нигде не фигурирует»;
    // pinCount, а не pins — чтобы параметр нельзя было принять за сами пин-коды.
    template:
      'Массовое удаление: удалено сотрудников — {count}, отозвано карт — {cardCount}, автономеров — {plateCount}, пин-кодов — {pinCount}',
  },

  // --- Идентификаторы ---
  'persona.cardAssigned': {
    group: 'personas',
    title: 'Присвоение карты',
    requiredPermission: 'personas.view',
    template: '{fio}: выдана карта {cardNo}',
  },
  'persona.cardRevoked': {
    group: 'personas',
    title: 'Отзыв карты',
    requiredPermission: 'personas.view',
    template: '{fio}: отозвана карта {cardNo}',
  },
  'persona.plateAssigned': {
    group: 'personas',
    title: 'Закрепление автономера',
    requiredPermission: 'personas.view',
    template: '{fio}: закреплён автономер {plateNo}',
  },
  'persona.plateRevoked': {
    group: 'personas',
    title: 'Открепление автономера',
    requiredPermission: 'personas.view',
    template: '{fio}: откреплён автономер {plateNo}',
  },
  // Пин-код нигде не фигурирует — ни в ключе, ни в шаблоне, ни в параметрах:
  // фиксируется только факт установки/сброса (запрет №6 в AGENTS.md).
  'persona.pinSet': {
    group: 'personas',
    title: 'Установка пин-кода',
    requiredPermission: 'personas.view',
    template: '{fio}: установлен пин-код',
  },
  'persona.pinCleared': {
    group: 'personas',
    title: 'Сброс пин-кода',
    requiredPermission: 'personas.view',
    template: '{fio}: сброшен пин-код',
  },
  'persona.photoChanged': {
    group: 'personas',
    title: 'Изменение фото',
    requiredPermission: 'personas.view',
    template: '{fio}: изменена фотография',
  },
  // Системное: пишет синхронизация, когда терминал отказал фото — один раз на
  // файл (повторный отказ того же фото другим терминалом не пишется). {reason} —
  // UI_MESSAGES.photoCheck.reasons.
  'persona.photoRejected': {
    group: 'personas',
    title: 'Фото не подошло для терминала',
    requiredPermission: 'personas.view',
    severity: 'warning',
    template: '{fio}: устройство «{name}» не приняло фото — {reason}',
  },
  // Системное: явный отказ (FACE_DISCARD_REASONS) — фото удалено, а не помечено.
  // Вместо persona.photoRejected, не вместе с ним.
  'persona.photoDiscarded': {
    group: 'personas',
    title: 'Фото удалено: не подошло для терминала',
    requiredPermission: 'personas.view',
    severity: 'warning',
    template: '{fio}: устройство «{name}» не приняло фото — {reason}. Фото удалено',
  },

  // --- Отчёты ---
  // Шаг 143 (ADR-0030, п. 8): кто выгрузил какой документ. Без списков
  // сотрудников — только название, период и номер.
  'report.exported': {
    group: 'reports',
    title: 'Выгрузка отчёта',
    requiredPermission: 'reports.view',
    severity: 'info',
    template: 'Выгружен отчёт «{title}» ({period}), документ № {number}',
  },
  // Шаг 147: «Мои отчёты». Набор свой у оператора, но запись журнала — как
  // остальной аудит: видна по праву на отчёты.
  'reportPreset.created': {
    group: 'reports',
    title: 'Сохранение отчёта',
    requiredPermission: 'reports.view',
    template: 'Сохранён отчёт «{name}» ({report})',
  },
  'reportPreset.updated': {
    group: 'reports',
    title: 'Изменение сохранённого отчёта',
    requiredPermission: 'reports.view',
    template: 'Изменён сохранённый отчёт «{name}» ({report})',
  },
  'reportPreset.deleted': {
    group: 'reports',
    title: 'Удаление сохранённого отчёта',
    requiredPermission: 'reports.view',
    template: 'Удалён сохранённый отчёт «{name}» ({report})',
  },

  // --- Рабочее время ---
  // Шаг 148: справочник графиков работы (ADR-0031, п. 1).
  'workSchedule.created': {
    group: 'workTime',
    title: 'Создание графика работы',
    requiredPermission: 'workTime.view',
    template: 'Создан график работы «{name}»',
  },
  'workSchedule.updated': {
    group: 'workTime',
    title: 'Изменение графика работы',
    requiredPermission: 'workTime.view',
    template: 'Изменён график работы «{name}»',
  },
  'workSchedule.deleted': {
    group: 'workTime',
    title: 'Удаление графика работы',
    requiredPermission: 'workTime.view',
    template: 'Удалён график работы «{name}»',
  },
  // Шаг 150: назначение графика с даты (ADR-0031, п. 4) — с сотрудником или подразделением.
  // subject — ФИО или «подразделение «…»», validFrom — ДД.ММ.ГГГГ (WORK_TIME_MESSAGES.assignment).
  'workScheduleAssignment.saved': {
    group: 'workTime',
    title: 'Назначение графика работы',
    requiredPermission: 'workTime.view',
    template: '{subject}: с {validFrom} — {name}',
  },
  'workScheduleAssignment.deleted': {
    group: 'workTime',
    title: 'Отмена назначения графика работы',
    requiredPermission: 'workTime.view',
    template: '{subject}: отменено назначение с {validFrom} — {name}',
  },
  // Шаг 149: производственный календарь (ADR-0031, п. 3). date — ДД.ММ.ГГГГ, kind — из WORK_TIME_MESSAGES.
  'holiday.saved': {
    group: 'workTime',
    title: 'Изменение производственного календаря',
    requiredPermission: 'workTime.view',
    template: 'Календарь: {date} — {kind} «{name}»',
  },
  'holiday.deleted': {
    group: 'workTime',
    title: 'Удаление дня из производственного календаря',
    requiredPermission: 'workTime.view',
    template: 'Календарь: {date} удалён ({kind} «{name}»)',
  },
  'holiday.fixedAdded': {
    group: 'workTime',
    title: 'Добавление фиксированных праздников',
    requiredPermission: 'workTime.view',
    template: 'Календарь {year} года: добавлено фиксированных праздников — {count}',
  },
  // Шаг 149: отсутствия (ADR-0031, п. 5) — с сотрудником, видны в журнале по нему.
  'absence.created': {
    group: 'workTime',
    title: 'Добавление отсутствия',
    requiredPermission: 'workTime.view',
    template: '{fio}: {kind} с {dateFrom} по {dateTo}',
  },
  'absence.updated': {
    group: 'workTime',
    title: 'Изменение отсутствия',
    requiredPermission: 'workTime.view',
    template: '{fio}: отсутствие изменено — {kind} с {dateFrom} по {dateTo}',
  },
  'absence.deleted': {
    group: 'workTime',
    title: 'Удаление отсутствия',
    requiredPermission: 'workTime.view',
    template: '{fio}: отсутствие удалено — {kind} с {dateFrom} по {dateTo}',
  },

  // --- Система ---
  'system.activated': {
    group: 'system',
    title: 'Активация системы',
    requiredPermission: 'users.view',
    template: 'Система активирована',
  },
  // ADR-0027: ключ заменён после замены оборудования или окончания grace-периода.
  'system.licenseReplaced': {
    group: 'system',
    title: 'Замена лицензионного ключа',
    requiredPermission: 'users.view',
    template: 'Установлен новый лицензионный ключ {licenseId}',
  },
  'system.started': {
    group: 'system',
    title: 'Запуск сервера',
    requiredPermission: 'users.view',
    template: 'Сервер запущен',
  },
  // Шаг 97: после него сервер выставляет время терминалам. devices.view, а не
  // users.view: это видят те же операторы, что и баннер «время не подтверждено».
  'system.clockConfirmed': {
    group: 'system',
    title: 'Подтверждение времени сервера',
    requiredPermission: 'devices.view',
    template: 'Время сервера подтверждено: {serverTime}',
  },
  // Шаг 232 (ADR-0047, п. 6): {changes} — UI_MESSAGES.system.storageChangesSummary, только
  // изменённые сроки «было → стало». Шаг 233: {removed} — UI_MESSAGES.system.storageRemovedSummary,
  // итог предпросмотра на момент сохранения (или пусто). Сама уборка файлов в журнал не пишется.
  'storage.settingsChanged': {
    group: 'system',
    title: 'Изменение сроков хранения данных',
    requiredPermission: 'system.view',
    severity: 'info',
    template: 'Изменены сроки хранения данных: {changes}{removed}',
  },
  // Шаг 235 (ADR-0047, п. 8, 14): месяц журнала перенесён в архив или возвращён — одна запись на
  // месяц, в одной транзакции с переносом. {month} — «март 2023» (UI_MESSAGES.system.archiveMonthName).
  // Автоархив пишет их без оператора (система).
  'journal.monthArchived': {
    group: 'system',
    title: 'Перенос месяца журнала в архив',
    requiredPermission: 'system.view',
    severity: 'info',
    template: 'Месяц {month} перенесён в архив',
  },
  'journal.monthRestored': {
    group: 'system',
    title: 'Возврат месяца журнала из архива',
    requiredPermission: 'system.view',
    severity: 'info',
    template: 'Месяц {month} возвращён из архива',
  },
  // Транзитный (шаг 235): ход задачи переноса — {done, total, month} в кадре, экран «Хранение»
  // перечитывает задачу. Один ключ троттлинга: задача одна.
  'storage.archiveProgress': {
    group: 'system',
    title: 'Ход переноса журнала в архив',
    requiredPermission: 'system.view',
    template: 'Изменился ход переноса журнала в архив',
    transient: true,
  },
  // --- Рассылки ---
  // Шаг 159: {changes} — UI_MESSAGES.notifications.botSavedSummary: включён ли бот,
  // сменён ли токен, задан ли прокси. Без значений: ни токена, ни адреса прокси.
  'telegram.botSaved': {
    group: 'notifications',
    title: 'Изменение настроек Telegram-бота',
    requiredPermission: 'notifications.view',
    template: 'Сохранены настройки Telegram-бота: {changes}',
  },
  // Шаг 169: {changes} — UI_MESSAGES.notifications.mailSavedSummary: включена ли почта, сервер,
  // порт, отправитель, сменён ли пароль. Без пароля.
  'mail.settingsSaved': {
    group: 'notifications',
    title: 'Изменение настроек почты',
    requiredPermission: 'notifications.view',
    template: 'Сохранены настройки почты: {changes}',
  },
  // Проверочное письмо — действие администратора на любой адрес (мимо получателей): {to} — адрес.
  'mail.testSent': {
    group: 'notifications',
    title: 'Проверочное письмо',
    requiredPermission: 'notifications.view',
    template: 'Отправлено проверочное письмо на {to}',
  },
  // Шаг 160: получатели рассылок. {name} — имя получателя в системе; {chat} —
  // UI_MESSAGES.notifications.telegramChatLabel: имя из Telegram и @username.
  // `linked` и `lost` — действия из Telegram, без оператора (actor: null).
  'notificationRecipient.created': {
    group: 'notifications',
    title: 'Добавление получателя рассылок',
    requiredPermission: 'notifications.view',
    template: 'Добавлен получатель рассылок «{name}»',
  },
  'notificationRecipient.updated': {
    group: 'notifications',
    title: 'Изменение получателя рассылок',
    requiredPermission: 'notifications.view',
    template: 'Изменён получатель рассылок «{name}»',
  },
  'notificationRecipient.deleted': {
    group: 'notifications',
    title: 'Удаление получателя рассылок',
    requiredPermission: 'notifications.view',
    template: 'Удалён получатель рассылок «{name}»',
  },
  'notificationRecipient.linkIssued': {
    group: 'notifications',
    title: 'Новая ссылка подключения Telegram',
    requiredPermission: 'notifications.view',
    template: 'Получатель «{name}»: выдана новая ссылка подключения Telegram',
  },
  // Перевыпуск ссылки у получателя с чатом: прежний чат отвязан.
  'notificationRecipient.unlinked': {
    group: 'notifications',
    title: 'Отвязка чата Telegram',
    requiredPermission: 'notifications.view',
    template: 'Получатель «{name}»: чат Telegram отвязан, выдана новая ссылка подключения',
  },
  'notificationRecipient.linked': {
    group: 'notifications',
    title: 'Запрос подключения из Telegram',
    requiredPermission: 'notifications.view',
    template: 'Получатель «{name}»: чат Telegram {chat} ждёт подтверждения',
  },
  // {chat} — UI_MESSAGES.notifications.confirmedTarget: чат Telegram или адрес почты (шаг 170).
  'notificationRecipient.confirmed': {
    group: 'notifications',
    title: 'Подтверждение получателя рассылок',
    requiredPermission: 'notifications.view',
    template: 'Получатель «{name}»: подключение {chat} подтверждено',
  },
  // Шаг 170: получатель-адрес почты. {email} — адрес; кода в записи нет никогда.
  'notificationRecipient.codeSent': {
    group: 'notifications',
    title: 'Код подтверждения почты',
    requiredPermission: 'notifications.view',
    template: 'Получатель «{name}»: код подтверждения отправлен на {email}',
  },
  'notificationRecipient.emailChanged': {
    group: 'notifications',
    title: 'Смена адреса почты получателя',
    requiredPermission: 'notifications.view',
    template: 'Получатель «{name}»: адрес почты изменён на {email}, отправлен код подтверждения',
  },
  'notificationRecipient.rejected': {
    group: 'notifications',
    title: 'Отклонение получателя рассылок',
    requiredPermission: 'notifications.view',
    template: 'Получатель «{name}»: подключение чата Telegram {chat} отклонено',
  },
  // {reason} — UI_MESSAGES.notifications.recipientLostReasons.
  'notificationRecipient.lost': {
    group: 'notifications',
    title: 'Получатель рассылок отключился',
    requiredPermission: 'notifications.view',
    severity: 'warning',
    template: 'Получатель «{name}» больше не получает рассылку: {reason}',
  },
  // Смена токена на другого бота (ADR-0032, «Последствия»): одной записью, число — в affectedCount.
  'notificationRecipient.botReplaced': {
    group: 'notifications',
    title: 'Получатели отвязаны после смены бота',
    requiredPermission: 'notifications.view',
    severity: 'warning',
    template: 'Подключён другой Telegram-бот — получатели отвязаны от чатов: {count}',
  },
  // Шаг 163: правила событий. {state} — UI_MESSAGES.notifications.ruleEnabledState.
  'notificationRule.created': {
    group: 'notifications',
    title: 'Добавление правила рассылки',
    requiredPermission: 'notifications.view',
    template: 'Добавлено правило рассылки «{name}»',
  },
  'notificationRule.updated': {
    group: 'notifications',
    title: 'Изменение правила рассылки',
    requiredPermission: 'notifications.view',
    template: 'Изменено правило рассылки «{name}»',
  },
  'notificationRule.deleted': {
    group: 'notifications',
    title: 'Удаление правила рассылки',
    requiredPermission: 'notifications.view',
    template: 'Удалено правило рассылки «{name}»',
  },
  'notificationRule.toggled': {
    group: 'notifications',
    title: 'Включение и выключение правила рассылки',
    requiredPermission: 'notifications.view',
    template: 'Правило рассылки «{name}» {state}',
  },
  // Шаг 166: отчёты по расписанию. {state} — UI_MESSAGES.notifications.ruleEnabledState.
  'reportDelivery.created': {
    group: 'notifications',
    title: 'Добавление рассылки отчёта',
    requiredPermission: 'notifications.view',
    template: 'Добавлена рассылка отчёта «{name}»',
  },
  'reportDelivery.updated': {
    group: 'notifications',
    title: 'Изменение рассылки отчёта',
    requiredPermission: 'notifications.view',
    template: 'Изменена рассылка отчёта «{name}»',
  },
  'reportDelivery.deleted': {
    group: 'notifications',
    title: 'Удаление рассылки отчёта',
    requiredPermission: 'notifications.view',
    template: 'Удалена рассылка отчёта «{name}»',
  },
  'reportDelivery.toggled': {
    group: 'notifications',
    title: 'Включение и выключение рассылки отчёта',
    requiredPermission: 'notifications.view',
    template: 'Рассылка отчёта «{name}» {state}',
  },
  // «Отправить сейчас»: запуск вне расписания. Сам документ — отдельной записью report.exported владельца.
  'reportDelivery.runRequested': {
    group: 'notifications',
    title: 'Отправка отчёта вне расписания',
    requiredPermission: 'notifications.view',
    template: 'Рассылка отчёта «{name}» запущена вручную',
  },
  // Транзитный сигнал (шаг 166): плановый запуск записал итог в last_run_* без строки журнала —
  // открытый список рассылок перечитывает «Прошлая» и «Следующая». Один ключ на все рассылки.
  'reportDelivery.ran': {
    group: 'notifications',
    title: 'Рассылка отчёта выполнена',
    requiredPermission: 'notifications.view',
    template: 'Рассылка отчёта выполнена',
    transient: true,
  },

  // Служебный сигнал reconnect (шаг 40): SseController отправляет его
  // адресно одному переподключившемуся соединению, когда Last-Event-ID
  // не удаётся догнать (лимит 500 или запись уже вычищена) — не через
  // AuditWriter/broadcast(), поэтому requiredPermission здесь ни на что
  // не фильтрует и никогда не пишется в events/event_outbox. Присутствует
  // в каталоге только потому, что он — единый источник типов SSE-кадров,
  // а тест каталога требует у каждого типа валидное requiredPermission.
  'sse.resyncRequired': {
    group: 'system',
    title: 'Требуется полная перезагрузка данных',
    requiredPermission: 'users.view',
    template: 'Пропущено слишком много событий, требуется перезагрузка данных',
    transient: true,
  },
  // Права этого оператора изменились (ADR-0036): кадр адресован только его
  // потокам — SseHub пишет его напрямую, мимо фильтра прав (как heartbeat).
  // Соединение не рвётся: фильтр потока сервер меняет на месте, а вкладка по
  // кадру перечитывает права и данные — меню и кнопки обновляются сразу, а не
  // после перезагрузки страницы. requiredPermission ни на что не фильтрует.
  'sse.permissionsChanged': {
    group: 'system',
    title: 'Изменились права оператора',
    requiredPermission: 'users.view',
    template: 'Изменились права оператора',
    transient: true,
  },
  // Именованный heartbeat (шаг 41, ADR-0007): без него клиентский watchdog
  // не отличил бы «соединение живо, просто тихо» от «соединение мертво» —
  // SSE-комментарии не порождают событий в EventSource API. Рассылается
  // SseController каждому соединению напрямую, не через broadcast()/outbox
  // (см. sse.resyncRequired выше) — requiredPermission здесь тоже ни на что
  // не фильтрует, присутствует только ради общего источника типов SSE-кадров.
  'sse.heartbeat': {
    group: 'system',
    title: 'Проверка активности соединения',
    requiredPermission: 'users.view',
    template: 'Проверка активности SSE-соединения',
    transient: true,
  },
} as const satisfies Record<string, EventDefinition>;

export type EventType = keyof typeof EVENT_CATALOG;

export const ALL_EVENT_TYPES = Object.keys(EVENT_CATALOG) as EventType[];

/** Типы с `transient: true` — выводятся из каталога, отдельного списка имён нет. */
export type TransientEventType = {
  [K in EventType]: (typeof EVENT_CATALOG)[K] extends { readonly transient: true } ? K : never;
}[EventType];

/** Типы, которые пишет `AuditWriter` и показывает журнал событий. */
export type JournalEventType = Exclude<EventType, TransientEventType>;

/** Транзитный ли тип — по признаку каталога (шаг 95). */
export function isTransientEventType(type: EventType): type is TransientEventType {
  return (EVENT_CATALOG[type] as EventDefinition).transient === true;
}

export const TRANSIENT_EVENT_TYPES: readonly TransientEventType[] = ALL_EVENT_TYPES.filter(isTransientEventType);

/** Проверяет, что строка — известный тип события. */
export function isEventType(value: string): value is EventType {
  return value in EVENT_CATALOG;
}

/**
 * Типы событий, видимые с данным набором прав.
 *
 * Право должно быть передано уже раскрытым (см. `expandPermissions`
 * из `permissions/catalog.ts`) — каталог событий сам импликации не считает.
 */
export function visibleEventTypes(permissions: ReadonlySet<Permission>): EventType[] {
  return ALL_EVENT_TYPES.filter((type) => permissions.has(EVENT_CATALOG[type].requiredPermission));
}

/**
 * Типы, видимые в журнале событий с данным набором прав: `visibleEventTypes`
 * без транзитных — их нет в `events`, и в фильтре журнала они были бы тупиком.
 */
export function journalEventTypes(permissions: ReadonlySet<Permission>): JournalEventType[] {
  return visibleEventTypes(permissions).filter((type): type is JournalEventType => !isTransientEventType(type));
}

/** Важность записи аудита в журнале (ADR-0023, п. 10). */
export function eventSeverity(type: EventType): EventSeverity {
  return (EVENT_CATALOG[type] as EventDefinition).severity ?? 'info';
}

/** Значения параметров, подставляемых в шаблон summary. */
export type EventSummaryParams = Record<string, string | number>;

/**
 * Подставляет параметры в шаблон summary события.
 *
 * Плейсхолдер без соответствующего параметра остаётся как есть —
 * то же поведение, что у `formatErrorMessage`.
 */
export function formatEventSummary(type: EventType, params?: EventSummaryParams): string {
  return formatTemplate(EVENT_CATALOG[type].template, params);
}
