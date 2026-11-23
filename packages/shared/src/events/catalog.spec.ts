import { describe, expect, it } from 'bun:test';
import { ALL_PERMISSIONS, isPermission, type Permission } from '../permissions/catalog';
import {
  ALL_EVENT_TYPES,
  EVENT_CATALOG,
  EVENT_GROUPS,
  eventSeverity,
  formatEventSummary,
  isEventType,
  isTransientEventType,
  journalEventTypes,
  TRANSIENT_EVENT_TYPES,
  visibleEventTypes,
  type EventType,
} from './catalog';

/** Определение события без сужения union — каталог объявлен через `satisfies`. */
interface Definition {
  group: string;
  title: string;
  requiredPermission: string;
  template: string;
}

const entries = Object.entries(EVENT_CATALOG) as [EventType, Definition][];

describe('каталог событий', () => {
  it('ключи следуют формату домен.чтоСлучилось', () => {
    for (const type of ALL_EVENT_TYPES) {
      expect(type, type).toMatch(/^[a-z][a-zA-Z]*\.[a-z][a-zA-Z]*$/);
    }
  });

  // Запрет №6: summary уходит в журнал и в кадр SSE (шаг 194) — пин-кода в нём быть не может.
  it('шаблоны summary не подставляют пин-код', () => {
    for (const [type, definition] of entries) {
      expect(definition.template, type).not.toMatch(/\{pin(?!Count\})/i);
    }
  });

  it('каждый тип принадлежит объявленной группе', () => {
    for (const [type, definition] of entries) {
      expect(EVENT_GROUPS, type).toHaveProperty(definition.group);
    }
  });

  it('у каждого типа непустой русский заголовок', () => {
    for (const [type, definition] of entries) {
      expect(definition.title.length, type).toBeGreaterThan(0);
      expect(definition.title, type).toMatch(/[а-яА-ЯёЁ]/);
    }
  });

  it('у каждого типа непустой русский шаблон', () => {
    for (const [type, definition] of entries) {
      expect(definition.template.length, type).toBeGreaterThan(0);
      expect(definition.template, type).toMatch(/[а-яА-ЯёЁ]/);
    }
  });

  it('requiredPermission ссылается на существующее право из PERMISSION_CATALOG', () => {
    // Ловит опечатку в requiredPermission — например, лишнюю или
    // отсутствующую букву в названии права.
    for (const [type, definition] of entries) {
      expect(isPermission(definition.requiredPermission), `${type} → ${definition.requiredPermission}`).toBe(
        true,
      );
    }
  });

  it('в каждой группе есть хотя бы одно событие', () => {
    for (const group of Object.keys(EVENT_GROUPS)) {
      const found = entries.some(([, definition]) => definition.group === group);
      expect(found, group).toBe(true);
    }
  });

  it('пин-код нигде не фигурирует в шаблонах', () => {
    // Запрет №6 в AGENTS.md: пин-код нигде не логируется, в том числе
    // в тексте события. persona.pinSet/pinCleared фиксируют только факт.
    for (const [type, definition] of entries) {
      expect(definition.template, type).not.toMatch(/пин.?код[а-яё]*\s*[:=]/i);
    }
    expect(EVENT_CATALOG['persona.pinSet'].template).not.toContain('{pin');
    expect(EVENT_CATALOG['persona.pinCleared'].template).not.toContain('{pin');
  });

  it('шаблоны не требуют склонять ФИО', () => {
    // ФИО нигде не склоняется (запрет №2 в AGENTS.md) — {fio} в шаблоне
    // стоит либо в начале («{fio}: …»), либо после «сотрудник»
    // в именительном падеже («сотрудник {fio}»). «Сотруднику {fio}»
    // и «У сотрудника {fio}» требовали бы склонения и должны быть отклонены.
    const fioPositionPattern = /(^\{fio\}|сотрудник \{fio\})/;

    for (const [type, definition] of entries) {
      if (!definition.template.includes('{fio}')) continue;
      expect(definition.template, type).toMatch(fioPositionPattern);
    }

    expect('{fio}: выдана карта {cardNo}').toMatch(fioPositionPattern);
    expect('Создан сотрудник {fio}').toMatch(fioPositionPattern);
    expect('Сотруднику {fio} присвоена карта {cardNo}').not.toMatch(fioPositionPattern);
    expect('У сотрудника {fio} отозвана карта {cardNo}').not.toMatch(fioPositionPattern);
  });

  it('ALL_EVENT_TYPES перечисляет весь каталог без дублей', () => {
    expect(ALL_EVENT_TYPES).toHaveLength(entries.length);
    expect(new Set(ALL_EVENT_TYPES).size).toBe(entries.length);
  });
});

describe('транзитные события', () => {
  it('служебные кадры SSE и сигналы устройств и журнала помечены transient', () => {
    expect(new Set<string>(TRANSIENT_EVENT_TYPES)).toEqual(
      new Set([
        'device.statusChanged',
        'device.syncProgress',
        'intercom.callForMe',
        'intercom.talkChanged',
        'journal.appended',
        'journal.doorAlarm',
        'journal.passageDecided',
        'photoControl.doorAlarm',
        'photoControl.passage',
        'reportDelivery.ran',
        'sse.heartbeat',
        'sse.permissionsChanged',
        'sse.resyncRequired',
        'storage.archiveProgress',
      ]),
    );
  });

  it('события журнала аудита транзитными не помечены', () => {
    expect(isTransientEventType('persona.created')).toBe(false);
    expect(isTransientEventType('device.connectionLost')).toBe(false);
  });

  it('журнал не предлагает транзитные типы даже при полном наборе прав', () => {
    const journal = journalEventTypes(new Set<Permission>(ALL_PERMISSIONS));

    for (const type of TRANSIENT_EVENT_TYPES) expect(journal, type).not.toContain(type);
    expect(journal).toContain('device.connectionLost');
    expect(journal).toHaveLength(ALL_EVENT_TYPES.length - TRANSIENT_EVENT_TYPES.length);
  });

  it('права транзитного сигнала — как у данных, о которых он сообщает', () => {
    expect(EVENT_CATALOG['journal.appended'].requiredPermission).toBe('journal.view');
    expect(EVENT_CATALOG['journal.doorAlarm'].requiredPermission).toBe('journal.view');
    expect(EVENT_CATALOG['device.statusChanged'].requiredPermission).toBe('devices.view');
    expect(EVENT_CATALOG['device.syncProgress'].requiredPermission).toBe('devices.view');
  });
});

describe('важность (ADR-0023, п. 10)', () => {
  it('по умолчанию info, сбои и подмена терминала выделены', () => {
    expect(eventSeverity('persona.created')).toBe('info');
    expect(eventSeverity('auth.loginFailed')).toBe('warning');
    expect(eventSeverity('device.connectionLost')).toBe('warning');
    expect(eventSeverity('device.identityMismatch')).toBe('alarm');
  });
});

describe('isEventType', () => {
  it('отличает известный тип события от произвольной строки', () => {
    expect(isEventType('persona.created')).toBe(true);
    expect(isEventType('persona.everything')).toBe(false);
    expect(isEventType('')).toBe(false);
  });
});

describe('visibleEventTypes', () => {
  it('с пустым набором прав возвращает пусто', () => {
    expect(visibleEventTypes(new Set())).toEqual([]);
  });

  it('с полным каталогом прав возвращает все типы', () => {
    const allPermissions = new Set<Permission>(ALL_PERMISSIONS);

    expect(visibleEventTypes(allPermissions)).toHaveLength(ALL_EVENT_TYPES.length);
  });

  it('отдаёт только события, доступные по конкретному праву', () => {
    const visible = visibleEventTypes(new Set<Permission>(['positions.view']));

    expect(visible).toContain('position.created');
    expect(visible).not.toContain('persona.created');
    expect(visible).not.toContain('auth.loginFailed');
  });

  it('auth.* и user.* видны только по users.view', () => {
    const visible = visibleEventTypes(new Set<Permission>(['users.view']));

    expect(visible).toContain('auth.loginFailed');
    expect(visible).toContain('auth.loginSucceeded');
    expect(visible).toContain('user.created');
  });
});

describe('formatEventSummary', () => {
  it('подставляет параметры в шаблон', () => {
    expect(formatEventSummary('persona.cardAssigned', { fio: 'Иванов Иван Иванович', cardNo: '0012345678' })).toBe(
      'Иванов Иван Иванович: выдана карта 0012345678',
    );
  });

  it('возвращает шаблон как есть, когда параметров нет', () => {
    expect(formatEventSummary('system.activated')).toBe('Система активирована');
  });

  it('оставляет плейсхолдер, если параметр забыт', () => {
    expect(formatEventSummary('persona.created')).toContain('{fio}');
  });
});
