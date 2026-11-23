/**
 * Реестр кодов ошибок — единственный источник правды.
 *
 * Код ошибки попадает и в UI-нотификацию, и в ответ внешнего API,
 * поэтому формат ответа для обоих случаев одинаковый.
 *
 * Правила:
 *  - код неизменяем после релиза: клиенты могут на него завязаться;
 *  - формат `домен.чтоСлучилось` в camelCase;
 *  - шаблон сообщения содержит плейсхолдеры `{имя}`, значения приходят в params;
 *  - идентификаторы (personaId и т.п.) обязательно кладутся в params —
 *    по ним UI строит ссылку на конфликтующую запись.
 */

import { formatTemplate } from '../text/template';

/** HTTP-статус, соответствующий коду ошибки. */
export const ErrorStatus = {
  badRequest: 400,
  unauthorized: 401,
  forbidden: 403,
  notFound: 404,
  conflict: 409,
  payloadTooLarge: 413,
  unsupportedMediaType: 415,
  unprocessable: 422,
  tooManyRequests: 429,
  internal: 500,
  badGateway: 502,
  serviceUnavailable: 503,
  gatewayTimeout: 504,
} as const;

export type ErrorStatusValue = (typeof ErrorStatus)[keyof typeof ErrorStatus];

export interface ErrorDefinition {
  /** HTTP-статус ответа. */
  readonly status: ErrorStatusValue;
  /** Шаблон сообщения на русском с плейсхолдерами `{имя}`. */
  readonly template: string;
  /**
   * Ошибку можно подтвердить и повторить запрос с флагом подтверждения.
   * Пример: создание однофамильца.
   */
  readonly confirmable?: true;
}

/**
 * Каталог ошибок. Ключ — код, значение — статус и шаблон.
 *
 * Пополняется по мере добавления модулей. Пока здесь только общие коды
 * и те, что нужны на текущих шагах; доменные добавятся вместе со своими
 * модулями.
 */
export const ERROR_CATALOG = {
  // --- Общие ---
  'common.internal': {
    status: ErrorStatus.internal,
    template: 'Внутренняя ошибка сервера',
  },
  'common.validation': {
    status: ErrorStatus.badRequest,
    template: 'Проверьте правильность заполнения полей',
  },
  'common.notFound': {
    status: ErrorStatus.notFound,
    template: 'Запись не найдена',
  },
  // Ограничение частоты по адресу (шаг 143: публичная проверка документов).
  'common.tooManyRequests': {
    status: ErrorStatus.tooManyRequests,
    template: 'Слишком много запросов. Повторите через минуту',
  },
  'common.malformedJson': {
    status: ErrorStatus.badRequest,
    template: 'Тело запроса не является корректным JSON',
  },
  // Часы сервера ушли в месяц без партиции журнала (ADR-0008): запись встанет
  // сама в течение минуты, когда сервер создаст партицию.
  'common.journalUnavailable': {
    status: ErrorStatus.serviceUnavailable,
    template: 'Журнал событий не принимает запись с текущей датой сервера. Проверьте часы сервера и повторите через минуту',
  },

  // --- Лицензия и активация ---
  'license.notActivated': {
    status: ErrorStatus.forbidden,
    template: 'Система не активирована',
  },
  'license.alreadyActivated': {
    status: ErrorStatus.conflict,
    template: 'Система уже активирована',
  },
  'license.invalidKey': {
    status: ErrorStatus.badRequest,
    template: 'Лицензионный ключ повреждён или введён с ошибкой',
  },
  'license.setupRequired': {
    status: ErrorStatus.forbidden,
    template: 'Система не настроена: создайте учётную запись администратора',
  },
  'license.hardwareMismatch': {
    status: ErrorStatus.forbidden,
    template: 'Лицензионный ключ выдан для другого оборудования',
  },
  // Ограниченный режим (ADR-0027): лицензия недействительна, но отзыв доступа,
  // двери и журнал работают — остальное отклоняется этим кодом.
  'license.restricted': {
    status: ErrorStatus.forbidden,
    template: 'Лицензия недействительна: доступны только журнал, двери и отзыв доступа. Введите новый ключ',
  },
  'license.notReplaceable': {
    status: ErrorStatus.conflict,
    template: 'Лицензия действует — заменять ключ не нужно',
  },
  'license.setupCodeInvalid': {
    status: ErrorStatus.forbidden,
    template: 'Неверный код настройки. Он указан на наклейке устройства или в паспорте изделия',
  },
  'license.setupCodeMissing': {
    status: ErrorStatus.conflict,
    template: 'Код настройки не выпущен. Выпустите его на устройстве: license/cli/setup-code.ts',
  },

  // --- Аутентификация ---
  'auth.invalidCredentials': {
    status: ErrorStatus.unauthorized,
    template: 'Неверный логин или пароль',
  },
  'auth.sessionExpired': {
    status: ErrorStatus.unauthorized,
    template: 'Сессия истекла, войдите заново',
  },
  'auth.userDeactivated': {
    status: ErrorStatus.forbidden,
    template: 'Учётная запись отключена',
  },
  'auth.tooManyAttempts': {
    status: ErrorStatus.tooManyRequests,
    template: 'Слишком много попыток входа. Повторите через {seconds} с',
  },
  // Клиент сам берёт свежий токен и повторяет запрос один раз (api/client.ts) —
  // этот текст видно, только если и повтор не помог.
  'auth.csrfTokenInvalid': {
    status: ErrorStatus.forbidden,
    template: 'Изменения не сохранены: страница устарела. Обновите страницу и повторите действие',
  },
  // Origin запроса — не адрес сервера и не из ALLOWED_ORIGINS: обновление страницы не поможет.
  'auth.originNotAllowed': {
    status: ErrorStatus.forbidden,
    template:
      'Изменения не сохранены: система открыта через адрес, с которого изменения не принимаются. Откройте систему по её основному адресу или сообщите администратору',
  },
  // Только клиент: cookie сессии сменилась входом под другим пользователем в другой вкладке.
  'auth.sessionChanged': {
    status: ErrorStatus.forbidden,
    template: 'Изменения не сохранены: в этом браузере выполнен вход под другой учётной записью. Обновите страницу',
  },
  'auth.sessionNotOwned': {
    status: ErrorStatus.forbidden,
    template: 'Сессия принадлежит другому пользователю',
  },
  'auth.currentPasswordInvalid': {
    status: ErrorStatus.unprocessable,
    template: 'Текущий пароль введён неверно',
  },

  // --- Права ---
  'permission.denied': {
    status: ErrorStatus.forbidden,
    template: 'Недостаточно прав для выполнения операции',
  },
  'permission.notSubset': {
    status: ErrorStatus.conflict,
    template: 'Нельзя выдать права, которых нет у вас: {permissions}',
  },
  'permission.superadminProtected': {
    status: ErrorStatus.forbidden,
    template: 'Главного администратора нельзя изменить или удалить',
  },
  // Иначе оператор с правом изменять пользователей сбросил бы пароль более
  // сильной учётке и вошёл под ней. В params — userId цели (ссылка в UI).
  'permission.targetExceedsOwn': {
    status: ErrorStatus.forbidden,
    template: 'У пользователя {login} есть права, которых нет у вас ({permissions}): изменить его нельзя',
  },

  // --- Пользователи ---
  'user.loginTaken': {
    status: ErrorStatus.conflict,
    template: 'Логин {login} уже занят',
  },
  'user.ownPasswordViaProfile': {
    status: ErrorStatus.unprocessable,
    template: 'Свой пароль меняется в меню пользователя — с вводом текущего пароля',
  },

  // --- SSE ---
  'sse.tooManyConnections': {
    status: ErrorStatus.tooManyRequests,
    template: 'Слишком много открытых соединений. Закройте лишние вкладки',
  },

  // --- Устройства ---
  'device.nameTaken': {
    status: ErrorStatus.conflict,
    template: 'Устройство «{name}» уже есть',
  },
  // Удалить можно повтором с флагом `detachAccessGroups`: устройство уберётся
  // из этих групп в той же транзакции (механизм «можно, но уточните», шаг 62).
  'device.inUse': {
    status: ErrorStatus.conflict,
    confirmable: true,
    template: 'Устройство «{name}» используется в группах доступа: {accessGroups}',
  },

  // Подключение и секреты (шаг 90). Во всех — {name} и deviceId в params.
  // Тексты ошибок устройства не содержат ни пароля, ни тел запросов (AGENTS.md, «Устройства», п. 1).
  'device.notConfigured': {
    status: ErrorStatus.conflict,
    template: 'Устройство «{name}» не настроено: укажите адрес, логин и пароль',
  },
  'device.disabled': {
    status: ErrorStatus.conflict,
    template: 'Устройство «{name}» выключено',
  },
  'device.addressNotIp': {
    status: ErrorStatus.unprocessable,
    template: 'Укажите IP-адрес устройства, например 192.168.1.64, а не имя узла',
  },
  'device.addressNotAllowed': {
    status: ErrorStatus.unprocessable,
    template: 'Адрес {host} не входит в разрешённые сети устройств. Список сетей задаёт администратор сервера',
  },
  'device.serialNumberTaken': {
    status: ErrorStatus.conflict,
    template: 'Этот терминал уже подключён как устройство «{name}»',
  },
  // Справочник устройств (шаг 230, ADR-0046). При создании — fieldErrors.catalogModel,
  // {model} — ключ записи; при проверке связи и принятии — что сообщило устройство.
  'device.modelNotSupported': {
    status: ErrorStatus.unprocessable,
    template: 'Модель {model} не поддерживается системой',
  },
  // {expected} — модель, выбранная при создании; {actual} — модель справочника, которая отвечает по адресу.
  'device.modelMismatch': {
    status: ErrorStatus.conflict,
    template: 'Выбрана модель {expected}, а по адресу отвечает {actual}',
  },
  // Ключа модели нет в справочнике: система откатилась на выпуск старше устройства.
  'device.modelUnknown': {
    status: ErrorStatus.conflict,
    template: 'Модель устройства неизвестна этой версии системы — обновите систему',
  },
  // Поиск в сети (шаг 222): не открылся ни один сокет. Детали ОС — только в лог.
  'device.discoveryUnavailable': {
    status: ErrorStatus.serviceUnavailable,
    template: 'Поиск в сети недоступен на этом сервере. Введите адрес устройства вручную',
  },
  // --- Рассылки: Telegram (шаг 159) ---
  // Токен проверяется getMe до сохранения. Поле — в fieldErrors.token.
  'telegram.tokenRejected': {
    status: ErrorStatus.badRequest,
    template: 'Telegram не принял токен бота — проверьте его у @BotFather',
  },
  'telegram.tokenRequired': {
    status: ErrorStatus.badRequest,
    template: 'Чтобы включить бота, укажите его токен',
  },
  'telegram.unreachable': {
    status: ErrorStatus.badGateway,
    template: 'Нет связи с Telegram — проверьте доступ в интернет или адрес прокси',
  },
  // Шаг 160: ссылка подключения строится по имени бота из getMe.
  'telegram.botNotConfigured': {
    status: ErrorStatus.conflict,
    template: 'Telegram-бот не подключён — сначала укажите токен бота',
  },
  // --- Рассылки: почта (шаг 169, ADR-0034) ---
  // Новые параметры проверяются входом на SMTP до сохранения. Ни пароля, ни ответа сервера в тексте.
  // Поле — в fieldErrors.password.
  'mail.authFailed': {
    status: ErrorStatus.badRequest,
    template:
      'Почтовый сервер не принял логин или пароль. Для Яндекса и Mail.ru нужен пароль приложения, а не пароль от ящика',
  },
  'mail.passwordRequired': {
    status: ErrorStatus.badRequest,
    template: 'Укажите пароль почтового ящика',
  },
  // Поле — в fieldErrors.host.
  'mail.unreachable': {
    status: ErrorStatus.badGateway,
    template: 'Нет связи с почтовым сервером {host}:{port} — проверьте адрес, порт и доступ в интернет',
  },
  'mail.certificateRejected': {
    status: ErrorStatus.badGateway,
    template:
      'Сертификату почтового сервера {host} нельзя доверять. Если это сервер вашей организации с самоподписанным сертификатом — включите «Доверять самоподписанному сертификату»',
  },
  // Поле — в fieldErrors.security: пароль не уходит по сети открытым текстом.
  'mail.insecureNotAllowed': {
    status: ErrorStatus.badRequest,
    template:
      'Без шифрования можно подключаться только к серверу в сети организации или на этом компьютере — выберите TLS или STARTTLS',
  },
  'mail.notConfigured': {
    status: ErrorStatus.conflict,
    template: 'Почта не настроена или выключена — сначала сохраните и включите настройки почтового сервера',
  },
  'mail.testTooOften': {
    status: ErrorStatus.tooManyRequests,
    template: 'Проверочных писем — не больше 5 в час. Повторите через {minutes} мин',
  },
  // Поле — в fieldErrors.to.
  'mail.recipientRejected': {
    status: ErrorStatus.badRequest,
    template: 'Почтовый сервер отказался принять письмо для {to}',
  },
  // {code} — код ответа SMTP (552, 554…).
  'mail.sendFailed': {
    status: ErrorStatus.badGateway,
    template: 'Почтовый сервер не принял письмо (код {code})',
  },
  // --- Рассылки: состояние каналов (шаг 188) ---
  // «Отправить сейчас» для канала без транспорта, с выключенным ботом или почтой. params.channel.
  'notifications.channelOff': {
    status: ErrorStatus.conflict,
    template: 'Канал выключен или не настроен',
  },
  // --- Рассылки: получатели (шаг 160) ---
  'notificationRecipient.notFound': {
    status: ErrorStatus.notFound,
    template: 'Получатель рассылок не найден',
  },
  'notificationRecipient.nameTaken': {
    status: ErrorStatus.conflict,
    template: 'Получатель «{name}» уже есть',
  },
  // Поле — в fieldErrors.userId.
  'notificationRecipient.userNotFound': {
    status: ErrorStatus.badRequest,
    template: 'Оператор не найден',
  },
  // Маршрут одного канала на получателе другого (Telegram — на почтовом).
  'notificationRecipient.wrongChannel': {
    status: ErrorStatus.badRequest,
    template: 'Получатель «{name}» получает рассылку по другому каналу',
  },
  'notificationRecipient.wrongState': {
    status: ErrorStatus.conflict,
    template: 'Получатель «{name}» не ждёт подтверждения подключения',
  },
  // --- Рассылки: получатель-адрес почты (шаг 170, ADR-0034 п. 5) ---
  // Поле — в fieldErrors.email; {name}, {recipientId} — получатель, у которого этот адрес.
  'notificationRecipient.emailTaken': {
    status: ErrorStatus.conflict,
    template: 'Адрес {email} уже получает рассылку — получатель «{name}»',
  },
  // Поле — в fieldErrors.code.
  'notificationRecipient.codeInvalid': {
    status: ErrorStatus.badRequest,
    template: 'Неверный код, осталось попыток: {left}',
  },
  // Попытки кончились или срок вышел. Поле — в fieldErrors.code.
  'notificationRecipient.codeExpired': {
    status: ErrorStatus.badRequest,
    template: 'Код больше не действует — отправьте новый код',
  },
  'notificationRecipient.codeTooOften': {
    status: ErrorStatus.tooManyRequests,
    template: 'Код отправляли недавно — новый можно отправить через {minutes} мин',
  },
  // --- Рассылки: правила событий (шаг 163) ---
  'notificationRule.notFound': {
    status: ErrorStatus.notFound,
    template: 'Правило рассылки не найдено',
  },
  'notificationRule.nameTaken': {
    status: ErrorStatus.conflict,
    template: 'Правило рассылки «{name}» уже есть',
  },
  // Редактор выбирает только события, которые сам вправе видеть (ADR-0032, п. 4) —
  // и в своём правиле, и в чужом. {trigger} — ключ каталога, {title} — его название.
  'notificationRule.triggerForbidden': {
    status: ErrorStatus.forbidden,
    template: 'Недостаточно прав для события «{title}» — правило с ним может изменить только оператор с этим правом',
  },
  // --- Рассылки: отчёты по расписанию (шаг 166) ---
  'reportDelivery.notFound': {
    status: ErrorStatus.notFound,
    template: 'Рассылка отчёта не найдена',
  },
  'reportDelivery.nameTaken': {
    status: ErrorStatus.conflict,
    template: 'Рассылка «{name}» уже есть',
  },
  // Коды итога запуска (`report_deliveries.last_error_code`): их не бросает API, их показывает список рассылок.
  'reportDelivery.missed': {
    status: ErrorStatus.conflict,
    template: 'Пропущено: в плановое время сервер был выключен, а позже 3 часов отчёт не отправляется',
  },
  'reportDelivery.ownerNoAccess': {
    status: ErrorStatus.forbidden,
    template: 'Не отправлено: у владельца сохранённого отчёта больше нет права на этот отчёт или его учётная запись отключена',
  },
  'device.credentialsKeyMismatch': {
    status: ErrorStatus.serviceUnavailable,
    template: 'Пароль устройства «{name}» зашифрован другим ключом сервера — введите пароль устройства заново',
  },
  // Отказы терминала — поверх классов транспорта ISAPI (ADR-0012).
  'device.authFailed': {
    status: ErrorStatus.unprocessable,
    // Предупреждение о блокировке — часть текста: после 3–5 неудач Hikvision
    // блокирует адрес сервера примерно на 30 минут (ADR-0012, «Правила 401»).
    template:
      'Устройство «{name}» не принимает логин или пароль. Проверьте их: после нескольких неудачных попыток терминал блокирует вход примерно на 30 минут',
  },
  'device.authStopped': {
    status: ErrorStatus.conflict,
    template:
      'Связь с устройством «{name}» остановлена: терминал не принял пароль. Смените пароль или повторите попытку',
  },
  'device.authProtocol': {
    status: ErrorStatus.badGateway,
    template: 'Устройство «{name}» не поддерживает защищённый вход по паролю (digest)',
  },
  'device.unreachable': {
    status: ErrorStatus.badGateway,
    template: 'Устройство «{name}» не отвечает по адресу {address}',
  },
  'device.timeout': {
    status: ErrorStatus.gatewayTimeout,
    template: 'Устройство «{name}» не ответило вовремя',
  },
  'device.busy': {
    status: ErrorStatus.serviceUnavailable,
    template: 'Устройство «{name}» занято — повторите позже',
  },
  // Отказ подписки deployExceedMax: терминал держит одну подписку на IP-адрес (и 5 всего) —
  // обычно это наша прежняя, которую он ещё не отпустил после обрыва. Поток переподключается сам.
  'device.subscriptionsTaken': {
    status: ErrorStatus.serviceUnavailable,
    template: 'Устройство «{name}» ещё держит прежнюю подписку на события — переподключение',
  },
  'device.certificateMismatch': {
    status: ErrorStatus.badGateway,
    template: 'Сертификат устройства «{name}» не совпадает с закреплённым: возможно, терминал заменён',
  },
  'device.notSupported': {
    status: ErrorStatus.unprocessable,
    template: 'Устройство «{name}» не поддерживает эту операцию',
  },
  // Шаг 121: значение настройки, которого терминал не объявил в capabilities
  // (или терминал ещё не подключался — что он умеет, неизвестно). Поле — в fieldErrors.
  'device.settingNotSupported': {
    status: ErrorStatus.unprocessable,
    template: 'Устройство «{name}» не поддерживает это значение настройки',
  },
  // Параметр, который терминал поддерживает, оставлен пустым: «как на устройстве» нет,
  // все параметры задаёт система. Поле — в fieldErrors.
  'device.settingRequired': {
    status: ErrorStatus.unprocessable,
    template: 'Укажите значение',
  },
  // Шаг 121: число вне пределов, которые терминал объявил в capabilities.
  'device.settingOutOfRange': {
    status: ErrorStatus.unprocessable,
    template: 'Допустимо от {min} до {max}',
  },
  'device.rejected': {
    status: ErrorStatus.unprocessable,
    // {reason} — код устройства (subStatusCode, например badJsonContent): для разбора с терминалом.
    template: 'Устройство «{name}» отклонило запрос (код {reason})',
  },
  'device.badResponse': {
    status: ErrorStatus.badGateway,
    template: 'Устройство «{name}» ответило не так, как терминал ISAPI: проверьте адрес и порт',
  },
  'device.identityMismatch': {
    status: ErrorStatus.conflict,
    template: 'По адресу устройства «{name}» отвечает другой терминал — подтвердите замену',
  },
  // Связь (шаг 94): HTTPS, а отпечаток сертификата оператор ещё не подтвердил — пароль не отправляется.
  'device.certificateNotConfirmed': {
    status: ErrorStatus.conflict,
    template: 'Сертификат устройства «{name}» не подтверждён — подтвердите отпечаток',
  },
  // Связь (шаг 94): {features} — имена функций ISAPI (UserInfo, AcsEvent…), как их пишет терминал.
  'device.unsupported': {
    status: ErrorStatus.unprocessable,
    template: 'Терминал устройства «{name}» не подходит: нет обязательных функций ISAPI ({features})',
  },
  // Форма подключения (шаг 92): пароль только на запись, пустое поле — «не менять»;
  // у устройства без пароля «не менять» нечего.
  'device.passwordRequired': {
    status: ErrorStatus.unprocessable,
    template: 'Укажите пароль устройства',
  },
  // Шаг 96: подтвердить замену можно только у устройства в карантине.
  'device.notReplaced': {
    status: ErrorStatus.conflict,
    template: 'Устройство «{name}» не в карантине — подтверждать нечего',
  },
  // Оператор подтвердил один отпечаток, а терминал к моменту подтверждения отдаёт другой.
  'device.certificateChanged': {
    status: ErrorStatus.conflict,
    template: 'Сертификат устройства «{name}» сменился после проверки — проверьте связь ещё раз',
  },
  // Шаг 106: ошибка уровня устройства, а не операции оператора — показывается в
  // статусе синхронизации. Сотрудники этих групп на терминал не попадут, пока
  // номер не освободится. В params — accessGroupId первой группы (для ссылки).
  'device.templateNumbersExhausted': {
    status: ErrorStatus.conflict,
    template:
      'На устройстве «{name}» кончились номера шаблонов прав — сотрудники групп {accessGroups} не получат доступ через этот терминал',
  },
  // Шаг 114: лицо сотрудника не ушло на терминал — ошибка у сотрудника на этом
  // устройстве (статус синхронизации, шаг 118); остальные его данные на терминале.
  // {maxKb} — сколько терминал примет. Без vips отправляется только JPEG-оригинал.
  'device.faceNeedsVips': {
    status: ErrorStatus.unprocessable,
    template:
      'Фото не отправлено на устройство «{name}»: на сервере не установлен vips, а без него терминал примет только фото в JPEG до {maxKb} КБ',
  },
  // Терминал получил фото и отказал (не нашёл лицо, плохое качество): ошибка у
  // сотрудника на этом устройстве, фото помечается «не подходит». {reason} —
  // UI_MESSAGES.photoCheck.reasons, {code} — код терминала для разбора.
  'device.faceRejected': {
    status: ErrorStatus.unprocessable,
    template: 'Устройство «{name}» не приняло фото: {reason} (код {code})',
  },
  // Отказ в фото, которое терминалы уже принимали (тот же файл): сбой терминала,
  // а не приговор фото — оно не удаляется и не помечается, лицо отправляется
  // повторно с растущей паузой (время повтора — в retryAt пары).
  'device.faceRetrying': {
    status: ErrorStatus.unprocessable,
    template:
      'Устройство «{name}» не приняло фото, которое терминалы уже принимали (код {code}) — похоже на сбой терминала, отправка повторится автоматически',
  },
  'device.faceNotPrepared': {
    status: ErrorStatus.unprocessable,
    template: 'Фото не удалось подготовить для устройства «{name}» (до {maxKb} КБ) — загрузите другое фото',
  },
  // Шаг 115: ключ сервера не расшифровывает сохранённый пин (чужой PIN_MASTER_KEY
  // после восстановления, испорченная строка). Сотрудник записан на терминал без
  // пина — прежний пин там не остаётся; ошибка у сотрудника на этом устройстве.
  'device.pinNotSent': {
    status: ErrorStatus.unprocessable,
    template:
      'Пин-код не отправлен на устройство «{name}»: ключ шифрования сервера не подходит к сохранённому пин-коду — сотрудник записан без пин-кода. Обратитесь к администратору',
  },
  // Шаг 116: принятие устройства. Говорить с терминалом можно только на связи —
  // проверка и очистка идут через его очередь.
  'device.notOnline': {
    status: ErrorStatus.conflict,
    template: 'Устройство «{name}» сейчас не на связи — дождитесь подключения',
  },
  'device.alreadyAdopted': {
    status: ErrorStatus.conflict,
    template: 'Устройство «{name}» уже принято',
  },
  'device.quarantined': {
    status: ErrorStatus.conflict,
    template: 'Устройство «{name}» в карантине — сначала подтвердите замену терминала',
  },
  'device.adoptionInProgress': {
    status: ErrorStatus.conflict,
    template: 'Устройство «{name}» уже принимается — дождитесь окончания',
  },
  // Оператор подтвердил удаление N человек, а на терминале уже другие люди
  // (или отвечает другой терминал). {persons} — сколько там сейчас.
  'device.adoptionStale': {
    status: ErrorStatus.conflict,
    template: 'Терминал устройства «{name}» изменился после проверки (людей на нём сейчас: {persons}) — проверьте терминал ещё раз',
  },
  // Шаг 221: «Оставить сотрудников системы», а своих на терминале нет. Поле — fieldErrors.mode.
  'device.adoptionNothingToKeep': {
    status: ErrorStatus.badRequest,
    template: 'На терминале устройства «{name}» нет сотрудников системы — оставлять некого, выберите «Очистить терминал»',
  },
  // Удаление устройства: записанные системой люди остаются на терминале и
  // продолжат проходить. Удалить можно отдельным подтверждением — повтором
  // с флагом `notCleared` (механизм «можно, но уточните», шаг 62).
  'device.notCleared': {
    status: ErrorStatus.conflict,
    confirmable: true,
    template:
      'На терминале устройства «{name}» остаются записанные системой люди ({count}) — после удаления устройства терминал продолжит их пускать',
  },
  // Шаг 117: глубокая сверка (и синхронизация вообще) идёт только с принятым
  // терминалом — на непринятом все люди чужие, их удаляет принятие.
  'device.notAdopted': {
    status: ErrorStatus.conflict,
    template: 'Устройство «{name}» ещё не принято — сначала примите его',
  },
  // Шаг 131: размещение двери. Поле — в fieldErrors.territoryId или outerTerritoryId.
  'device.placementZoneMissing': {
    status: ErrorStatus.unprocessable,
    template: 'Зона не найдена или скрыта — обновите страницу',
  },
  // Шаг 123: смена IP-адреса терминала. Адрес — в fieldErrors.host.
  'device.networkIpVersion': {
    status: ErrorStatus.unprocessable,
    template: 'Терминалу можно задать только адрес IPv4',
  },
  'device.networkSameAddress': {
    status: ErrorStatus.unprocessable,
    template: 'Устройство «{name}» уже на адресе {host}',
  },
  // Адрес записан у другого устройства системы — ссылка по holderId.
  'device.networkAddressTaken': {
    status: ErrorStatus.conflict,
    template: 'Адрес {host} уже у устройства «{holderName}»',
  },
  // Проверка конфликта: на новом адресе и порту терминала кто-то принимает соединения.
  'device.networkAddressBusy': {
    status: ErrorStatus.conflict,
    template: 'По адресу {host} уже кто-то отвечает — выберите свободный адрес',
  },
  'device.networkChangeInProgress': {
    status: ErrorStatus.conflict,
    template: 'Адрес устройства «{name}» уже меняется — дождитесь окончания',
  },
  // Терминал не ответил по новому адресу, но отвечает по прежнему: адрес не сменился.
  'device.networkNotApplied': {
    status: ErrorStatus.badGateway,
    template: 'Терминал устройства «{name}» остался на прежнем адресе {oldHost}: новый адрес {newHost} не применился',
  },
  // По новому адресу ответил не этот терминал, по прежнему — никто.
  'device.networkOtherTerminal': {
    status: ErrorStatus.badGateway,
    template: 'По новому адресу {newHost} отвечает не терминал устройства «{name}», а по прежнему {oldHost} терминал не отвечает. Проверьте терминал на месте',
  },
  'device.networkLost': {
    status: ErrorStatus.badGateway,
    template:
      'Терминал устройства «{name}» не отвечает ни по новому адресу {newHost}, ни по прежнему {oldHost}. Проверьте терминал на месте; если он на новом адресе — укажите его в параметрах подключения',
  },
  // Шаг 124: снятие лица или карты. Одно снятие на терминал: второе сняло бы
  // того, кто стоит перед камерой для первого.
  'device.captureInProgress': {
    status: ErrorStatus.conflict,
    template: 'Терминал «{name}» уже снимает — дождитесь окончания',
  },
  // Лицо не появилось перед камерой за окно терминала (~15 с, captureTimeout),
  // или карту не приложили, пока сервер ждал ответа.
  'device.captureTimeout': {
    status: ErrorStatus.unprocessable,
    template: 'Терминал «{name}» не дождался лица или карты — повторите снятие',
  },
  // Шаг 219 (ADR-0043): отменить снятие на терминале нельзя — брошенное снятие он
  // доводит до конца своего окна. {seconds} — сколько ещё ждать.
  'device.captureBusy': {
    status: ErrorStatus.conflict,
    template: 'Терминал «{name}» ещё занят прошлым снятием — повторите через {seconds} с',
  },
  // Терминал отвечает сам до таймаута сервера: молчание или обрыв посреди снятия — связь.
  'device.captureConnectionLost': {
    status: ErrorStatus.badGateway,
    template: 'Связь с терминалом «{name}» прервалась — снимок не получен. Повторите, когда терминал будет на связи',
  },
  // Оператор отменил снятие или закрыл окно: ответ никто не прочтёт, код — для журнала обмена.
  'device.captureCancelled': {
    status: ErrorStatus.conflict,
    template: 'Снятие терминалом «{name}» отменено',
  },
  // Шаг 97: доверие к часам задано переменной DEVICE_CLOCK_TRUST — кнопка «время верное» его не меняет.
  'device.clockTrustForced': {
    status: ErrorStatus.conflict,
    template: 'Доверие к часам сервера задано настройкой сервера — подтверждение оператора не действует',
  },

  // --- Расписания ---
  'schedule.nameTaken': {
    status: ErrorStatus.conflict,
    template: 'Расписание «{name}» уже есть',
  },
  'schedule.inUse': {
    status: ErrorStatus.conflict,
    template: 'Расписание «{name}» используется в группах доступа: {accessGroups}',
  },
  // Шаг 163: расписание — «когда активно» у правил рассылки (Restrict).
  'schedule.inUseByRules': {
    status: ErrorStatus.conflict,
    template: 'Расписание «{name}» используется в правилах рассылки: {notificationRules}',
  },
  'schedule.inUseByGroupsAndRules': {
    status: ErrorStatus.conflict,
    template:
      'Расписание «{name}» используется в группах доступа: {accessGroups}; в правилах рассылки: {notificationRules}',
  },

  // --- Графики работы (шаг 148) ---
  'workSchedule.nameTaken': {
    status: ErrorStatus.conflict,
    template: 'График работы «{name}» уже есть',
  },
  // Шаг 150: график назначен — FK Restrict. params: workScheduleId, name, departments, personas.
  'workSchedule.inUse': {
    status: ErrorStatus.conflict,
    template:
      'График работы «{name}» нельзя удалить: он назначен подразделениям ({departments}) и сотрудникам ({personas}), в том числе в истории назначений',
  },

  // --- Назначение графиков (шаг 150, ADR-0031, п. 4) ---
  // params: validFrom, minDate — ДД.ММ.ГГГГ.
  'workScheduleAssignment.closedMonth': {
    status: ErrorStatus.badRequest,
    template: 'Месяц закрыт: назначить график можно с {minDate} или позже',
  },
  // params: validFrom — ДД.ММ.ГГГГ.
  'workScheduleAssignment.alreadyActive': {
    status: ErrorStatus.conflict,
    template:
      'Назначение с {validFrom} уже действует — удалить можно только будущее. Чтобы отменить, назначьте другой график с сегодняшнего дня',
  },
  // params: workScheduleId.
  'workScheduleAssignment.scheduleNotFound': {
    status: ErrorStatus.unprocessable,
    template: 'График работы не найден — обновите страницу',
  },

  // --- Отсутствия (шаг 149) ---
  // params: absenceId, personaId, dateFrom, dateTo — даты уже в виде ДД.ММ.ГГГГ.
  'absence.overlaps': {
    status: ErrorStatus.conflict,
    template: 'Даты пересекаются с другим отсутствием сотрудника: {dateFrom}–{dateTo}',
  },
  'absence.personaChanged': {
    status: ErrorStatus.badRequest,
    template: 'Сотрудника в записи об отсутствии сменить нельзя — удалите запись и создайте новую',
  },

  // --- Группы доступа ---
  'accessGroup.nameTaken': {
    status: ErrorStatus.conflict,
    template: 'Группа доступа «{name}» уже есть',
  },
  'accessGroup.itemReferenceMissing': {
    status: ErrorStatus.unprocessable,
    template: 'Зона или расписание не найдены — обновите страницу',
  },
  // Дверь перевесили в другую зону, пока форма группы была открыта (ADR-0026, п. 6).
  'accessGroup.doorNotInZone': {
    status: ErrorStatus.unprocessable,
    template: 'Дверь «{name}» уже не в зоне «{zone}» — обновите страницу',
  },
  'accessGroup.limitReached': {
    status: ErrorStatus.conflict,
    template: 'Достигнут предел: не больше {max} групп доступа — ограничение терминалов',
  },
  'accessGroup.hasPersonas': {
    status: ErrorStatus.conflict,
    template: 'Нельзя удалить группу доступа «{name}»: к ней привязаны сотрудники (в том числе удалённые)',
  },

  // --- Должности ---
  'position.nameTaken': {
    status: ErrorStatus.conflict,
    template: 'Должность «{name}» уже есть',
  },

  // --- Зоны ---
  'territory.nameTaken': {
    status: ErrorStatus.conflict,
    template: 'Зона «{name}» уже есть',
  },
  'territory.notFound': {
    status: ErrorStatus.notFound,
    template: 'Зона не найдена',
  },
  // {devices} и {groups} — имена через запятую: двери зоны (шаг 131) и группы
  // доступа с этой зоной (шаг 137).
  // Три кода, а не один шаблон: пустой список в шаблоне давал «…в группах доступа ()».
  'territory.inUse': {
    status: ErrorStatus.conflict,
    template: 'Зону «{name}» нельзя скрыть: в ней двери ({devices}) и она есть в группах доступа ({groups})',
  },
  'territory.hasDoors': {
    status: ErrorStatus.conflict,
    template: 'Зону «{name}» нельзя скрыть: в ней двери ({devices})',
  },
  'territory.inGroups': {
    status: ErrorStatus.conflict,
    template: 'Зону «{name}» нельзя скрыть: она есть в группах доступа ({groups})',
  },

  // --- Подразделения ---
  'department.nameTaken': {
    status: ErrorStatus.conflict,
    template: 'На этом уровне уже есть подразделение «{name}»',
  },
  'department.parentNotFound': {
    status: ErrorStatus.unprocessable,
    template: 'Родительское подразделение не найдено — обновите страницу',
  },
  'department.hasChildren': {
    status: ErrorStatus.conflict,
    template: 'Нельзя удалить подразделение «{name}»: в нём есть вложенные подразделения',
  },
  'department.hasPersonas': {
    status: ErrorStatus.conflict,
    template: 'Нельзя удалить подразделение «{name}»: к нему привязаны сотрудники (в том числе удалённые)',
  },
  'department.moveCycle': {
    status: ErrorStatus.conflict,
    template: 'Нельзя переместить подразделение «{name}» внутрь самого себя или своего вложенного подразделения',
  },

  // --- Сотрудники ---
  'persona.fioExists': {
    status: ErrorStatus.conflict,
    confirmable: true,
    // ФИО — только в именительном падеже: склонения в проекте нет.
    template: 'Сотрудник «{fio}» уже есть',
  },
  'persona.personnelNumberTaken': {
    status: ErrorStatus.conflict,
    template: 'Табельный номер {personnelNumber} уже занят — владелец: {fio}',
  },
  'persona.cardTaken': {
    status: ErrorStatus.conflict,
    // ФИО — только в именительном падеже: склонения в проекте нет.
    template: 'Карта {cardNo} уже выдана — владелец: {fio}',
  },
  'persona.cardNotFound': {
    status: ErrorStatus.notFound,
    template: 'Карта {cardNo} в системе не найдена',
  },
  // Сотрудника нет или он удалён (шаг 149: отсутствие удалённому не создаётся).
  'persona.notFound': {
    status: ErrorStatus.notFound,
    template: 'Сотрудник не найден или удалён',
  },
  'persona.cardLimit': {
    status: ErrorStatus.conflict,
    template: 'Не больше {max} карт на сотрудника',
  },
  'persona.plateTaken': {
    status: ErrorStatus.conflict,
    // {plateNo} — нормализованная форма: по ней стоит уникальный индекс.
    template: 'Автономер {plateNo} уже закреплён — владелец: {fio}',
  },
  'persona.plateLimit': {
    status: ErrorStatus.conflict,
    template: 'Не больше {max} автономеров на сотрудника',
  },
  'persona.pinTaken': {
    status: ErrorStatus.conflict,
    // Осознанное исключение из правила «идентификатор владельца в params»:
    // «пин 1234 у Иванова» раскрыл бы чужой пин. Факт «занят» скрыть нельзя —
    // этого требует уникальность (ADR-0009).
    template: 'Такой пин-код уже используется — выберите другой',
  },
  // Перебор: отказ «занят» подсказывает, что такой пин у кого-то есть, и в
  // режиме «только пин» по нему можно пройти. 10 отказов за 15 минут — пауза.
  'persona.pinTakenTooOften': {
    status: ErrorStatus.tooManyRequests,
    template: 'Слишком много занятых пин-кодов подряд. Повторите через {minutes} мин',
  },
  'persona.pinKeyMismatch': {
    status: ErrorStatus.serviceUnavailable,
    template:
      'Пин-коды недоступны: ключ шифрования сервера не совпадает с сохранёнными. Обратитесь к администратору',
  },
  'persona.referenceNotFound': {
    status: ErrorStatus.unprocessable,
    template: 'Подразделение, должность или группа доступа не найдены — обновите страницу',
  },
  'persona.bulkTooLarge': {
    status: ErrorStatus.unprocessable,
    // «сотрудников: {count}», а не «{count} сотрудников» — числительное в шаблоне не склоняется.
    template: 'Под условия попадает сотрудников: {count} — за один раз можно не больше {max}. Уточните условия',
  },
  'persona.bulkSelectionChanged': {
    status: ErrorStatus.conflict,
    template:
      'Пока открыт предпросмотр, данные изменились: теперь операция затронет сотрудников — {count}. Посмотрите предпросмотр ещё раз',
  },
  'persona.bulkValidityConflict': {
    status: ErrorStatus.conflict,
    template:
      'У сотрудников — {count} — начало срока окажется позже окончания, например: {fio}. Измените даты или условия',
  },

  // --- Отчёты (ADR-0029, п. 5) ---
  // Один тяжёлый отчёт одновременно и двое ждущих: проходная важнее отчёта.
  'reports.busy': {
    status: ErrorStatus.serviceUnavailable,
    template: 'Сервер формирует другие отчёты. Повторите через минуту',
  },
  // `seconds` — 30, с архивом 120 (ADR-0047, п. 17); с архивом в params ещё `archive: 1`.
  'reports.timeout': {
    status: ErrorStatus.serviceUnavailable,
    template: 'Отчёт не успел сформироваться за {seconds} секунд. Сузьте период или область и повторите',
  },
  // Табло «Кто на объекте» (шаг 145): мимо очереди отчётов, но не дольше 5 с.
  'reports.presenceTimeout': {
    status: ErrorStatus.serviceUnavailable,
    template: 'Список «Кто на объекте» не успел обновиться за 5 секунд. Повторите',
  },
  // Поле — в fieldErrors.period.
  'reports.periodTooLong': {
    status: ErrorStatus.badRequest,
    template: 'Период этого отчёта — не длиннее {maxDays} дн. Сузьте период',
  },
  // PDF длиннее лимита строк (шаг 142).
  'reports.tooLarge': {
    status: ErrorStatus.unprocessable,
    template: 'В отчёте больше {maxRows} строк — сузьте период или область',
  },
  // Проверка подлинности (шаг 143, ADR-0030): номер не разобран или не выдавался.
  'reports.documentNumberInvalid': {
    status: ErrorStatus.badRequest,
    template: 'Номер документа — 12 букв и цифр в виде XXXX-XXXX-XXXX',
  },
  'reports.documentNotFound': {
    status: ErrorStatus.notFound,
    template: 'Документ с таким номером не выдавался',
  },
  'reports.verifyUnsupportedType': {
    status: ErrorStatus.unsupportedMediaType,
    template: 'Для проверки загрузите файл PDF',
  },
  // Оригинал документа по QR (шаг 208, ADR-0041): ключ не подошёл, срок хранения вышел, файла нет.
  'reports.originalKeyInvalid': {
    status: ErrorStatus.badRequest,
    template: 'Ключ оригинала не подходит к документу — отсканируйте QR-код ещё раз',
  },
  'reports.originalExpired': {
    status: ErrorStatus.notFound,
    template: 'Оригинал документа удалён по сроку хранения — сверьте файл документа',
  },
  'reports.originalMissing': {
    status: ErrorStatus.notFound,
    template: 'Оригинал этого документа не сохранился — сверьте файл документа',
  },
  // Сохранённые отчёты (шаг 147): имя уникально у владельца. Поле — fieldErrors.name.
  'reportPreset.nameTaken': {
    status: ErrorStatus.conflict,
    template: 'Отчёт с названием «{name}» уже сохранён',
  },

  // --- Домофония (этап 6) ---
  // Шаг 175: зрителей видео не больше 4 на устройство и 8 всего (ADR-0033, п. 6) —
  // память и сеть Pi; как sse.tooManyConnections — 429.
  'intercom.tooManyViewers': {
    status: ErrorStatus.tooManyRequests,
    template: 'Видео устройства «{name}» сейчас смотрят слишком многие (не больше {max}). Закройте лишние окна видео',
  },
  // {state} — состояние устройства словами (UI_MESSAGES.devices.states или «не принято»).
  'intercom.deviceUnavailable': {
    status: ErrorStatus.conflict,
    template: 'Видео и разговор через устройство «{name}» недоступны. Состояние: {state}',
  },
  // Шаг 176: один разговор на терминал (ADR-0033, п. 6). {userName} — в конце, именительный падеж.
  'intercom.talkBusy': {
    status: ErrorStatus.conflict,
    template: 'Через устройство «{name}» уже говорит другой оператор: {userName}',
  },
  // Разговора нет: завершился сам (тишина, предел времени) или он чужой — без подробностей.
  'intercom.talkNotFound': {
    status: ErrorStatus.notFound,
    template: 'Разговор уже завершён',
  },
  'intercom.talkChunkTooLarge': {
    status: ErrorStatus.payloadTooLarge,
    template: 'Кусок звука больше {max} байт',
  },
  // Канал звука терминала занят чужим сеансом и после освобождения (разведка 173, Д12).
  'intercom.talkRefused': {
    status: ErrorStatus.conflict,
    template: 'Устройство «{name}» не открыло разговор: канал звука занят. Попробуйте позже',
  },
  // Справочник номеров (шаг 211). {numberId} — занявший номер, по нему ссылка.
  'intercom.numberTaken': {
    status: ErrorStatus.conflict,
    template: 'Номер {number} уже занят: «{name}»',
  },
  'intercom.numberNotFound': {
    status: ErrorStatus.notFound,
    template: 'Номер домофона не найден',
  },
  // Учётной записи нет (удалена). Деактивированная остаётся адресатом — это не ошибка.
  'intercom.recipientNotFound': {
    status: ErrorStatus.notFound,
    template: 'Учётная запись не найдена',
  },
  'intercom.deviceNotTerminal': {
    status: ErrorStatus.unprocessable,
    template: 'Выбранное устройство не является терминалом',
  },
  'intercom.phonebookNotApplied': {
    status: ErrorStatus.badGateway,
    template: 'Справочник номеров не залит',
  },
  // Шаг 215: чужой callId и не-адресат неразличимы — не раскрывать, что вызов есть.
  'intercom.callNotFound': {
    status: ErrorStatus.notFound,
    template: 'Вызов не найден',
  },
  // {name} — кто уже взял трубку, именительный падеж. {userId} — для ссылки.
  'intercom.callAlreadyAnswered': {
    status: ErrorStatus.conflict,
    template: 'На вызов уже ответил {name}',
  },
  'intercom.doorNotAllowed': {
    status: ErrorStatus.forbidden,
    template: 'Открыть дверь из этого разговора нельзя',
  },
  // Шаг 217: чужой пропущенный, удалённый по сроку и не снятый снимок неразличимы.
  'intercom.snapshotNotFound': {
    status: ErrorStatus.notFound,
    template: 'Снимка нет: он не снялся или удалён по сроку хранения',
  },

  // --- Фото сотрудника ---
  'photo.tooLarge': {
    status: ErrorStatus.payloadTooLarge,
    template: 'Файл больше {maxMb} МБ',
  },
  'photo.unsupportedType': {
    status: ErrorStatus.unsupportedMediaType,
    template: 'Поддерживаются только изображения JPEG и PNG',
  },
  'photo.invalidImage': {
    status: ErrorStatus.unprocessable,
    template: 'Файл повреждён или не является изображением JPEG или PNG',
  },
  'photo.tooManyPixels': {
    status: ErrorStatus.unprocessable,
    template: 'Изображение слишком большое: не больше {maxMegapixels} Мп',
  },
  // --- Архив журнала событий (шаг 235, ADR-0047, п. 10, 12) ---
  // {latestName} — «август 2026» (UI_MESSAGES.system.archiveMonthName): ФИО и месяцы не склоняются.
  'storage.archiveTooRecent': {
    status: ErrorStatus.unprocessable,
    template:
      'Текущий и прошлый месяц остаются в оперативном журнале: на них табель, и в них ещё приходят события терминалов. Самый поздний месяц, который можно перенести в архив, — {latestName}',
  },
  'storage.restoreBelowAutoArchive': {
    status: ErrorStatus.conflict,
    template:
      'Автоархив держит в архиве месяцы раньше этого: {autoBoundaryName}. Возвращённые месяцы следующей ночью ушли бы обратно — увеличьте срок автоархива или выключите его',
  },
  'storage.archiveBusy': {
    status: ErrorStatus.conflict,
    template: 'Перенос журнала в архив или возврат из архива уже идёт — дождитесь его окончания',
  },
  'storage.archiveNothingToMove': {
    status: ErrorStatus.unprocessable,
    template: 'Переносить нечего: таких месяцев в журнале нет',
  },
  'storage.archiveLockTimeout': {
    status: ErrorStatus.serviceUnavailable,
    template: 'Журнал сейчас занят отчётом — перенос не удался после нескольких попыток. Повторите позже',
  },
  'photo.tooSmall': {
    status: ErrorStatus.unprocessable,
    template: 'Изображение слишком маленькое: не меньше {minSide} пикселей по каждой стороне',
  },
} as const satisfies Record<string, ErrorDefinition>;

// Некорректный/устаревший Last-Event-ID (шаг 40) — не ошибка HTTP-запроса:
// соединение всё равно открывается 200-м, клиент получает сигнал
// sse.resyncRequired внутри потока, а не код из этого каталога.

/** Все допустимые коды ошибок. */
export type ErrorCode = keyof typeof ERROR_CATALOG;

/** Значения параметров, подставляемых в шаблон сообщения. */
export type ErrorParams = Record<string, string | number>;

/**
 * Подставляет параметры в шаблон.
 *
 * Плейсхолдер без соответствующего параметра остаётся как есть —
 * это заметно в UI и указывает на забытый параметр, что лучше
 * молчаливой пустоты в тексте для пользователя.
 */
export function formatErrorMessage(code: ErrorCode, params?: ErrorParams): string {
  return formatTemplate(ERROR_CATALOG[code].template, params);
}

/** HTTP-статус для кода ошибки. */
export function errorStatus(code: ErrorCode): ErrorStatusValue {
  return ERROR_CATALOG[code].status;
}

/** Можно ли повторить запрос с подтверждением. */
export function isConfirmable(code: ErrorCode): boolean {
  // Приведение нужно, пока не все ошибки в каталоге помечены confirmable:
  // TypeScript сужает union до вариантов без этого поля. Первая такая —
  // persona.fioExists (шаг 58).
  return (ERROR_CATALOG[code] as ErrorDefinition).confirmable === true;
}
