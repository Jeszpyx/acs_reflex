import { useLocalStorage } from '@mantine/hooks';
import { useCurrentUser } from './useCurrentUser';

/** Описание колонки, достаточное для управления видимостью — без привязки к конкретной таблице. */
export interface VisibilityColumn<Id extends string> {
  id: Id;
  defaultVisible: boolean;
  required?: true;
}

/**
 * Хранит переопределения видимости колонок таблицы в `localStorage` (шаг 61).
 *
 * Настройка личная и не пишется в БД (AGENTS.md, «Целевое железо»: каждая
 * запись в БД — запись на SD-карту). Ключ включает id пользователя, чтобы
 * на общем компьютере поста охраны у каждого оператора был свой набор.
 *
 * Хранятся именно переопределения (`Record<id, boolean>`), а не список
 * видимых колонок: видимость колонки = переопределение ?? `defaultVisible`.
 * Поэтому колонка, добавленная позже (шаг 69), появится по своему
 * `defaultVisible` даже у тех, кто уже настраивал таблицу — а не окажется
 * скрытой молча (см. «Примечание» в задании шага).
 */
export function useColumnVisibility<Id extends string>(
  tableId: string,
  columns: ReadonlyArray<VisibilityColumn<Id>>,
): {
  visible: ReadonlySet<Id>;
  toggle: (id: Id) => void;
  reset: () => void;
} {
  const { data: user } = useCurrentUser();
  // До ответа /auth/me пользователь ещё неизвестен — используем ключ без id,
  // он не будет использован для чтения/записи настроек до логина в любом случае
  // (страница за PermissionGate недостижима без сессии).
  const storageKey = `reflex.columns.v1.${tableId}.${user?.id ?? 'anonymous'}`;

  const [overrides, setOverrides] = useLocalStorage<Record<string, boolean>>({
    key: storageKey,
    defaultValue: {},
    getInitialValueInEffect: false,
    serialize: (value) => JSON.stringify(value),
    deserialize: (value) => {
      if (value === undefined) return {};
      try {
        const parsed: unknown = JSON.parse(value);
        // Испорченное значение (не JSON, не объект) считается пустым —
        // страница не должна падать (задание шага 61).
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
        return parsed as Record<string, boolean>;
      } catch {
        return {};
      }
    },
  });

  const visible = new Set<Id>(
    columns.filter((column) => column.required || (overrides[column.id] ?? column.defaultVisible)).map((column) => column.id),
  );

  function toggle(id: Id) {
    const column = columns.find((c) => c.id === id);
    if (column?.required) return;
    const current = overrides[id] ?? column?.defaultVisible ?? true;
    setOverrides({ ...overrides, [id]: !current });
  }

  function reset() {
    setOverrides({});
  }

  return { visible, toggle, reset };
}
