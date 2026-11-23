/**
 * Имя сотрудника — общие функции для сервера и клиента.
 *
 * ФИО нигде не склоняется (запрет №2 в AGENTS.md, для склонения нужна
 * библиотека): всё, что строится отсюда, стоит в именительном падеже.
 */

interface PersonaNameParts {
  readonly lastName: string;
  readonly firstName: string;
  readonly middleName?: string | null;
}

/** «Иванов Иван Иванович» / «Иванов Иван» — для событий, ошибок, заголовков. */
export function personaFullName(p: PersonaNameParts): string {
  return [p.lastName, p.firstName, p.middleName].filter((part): part is string => !!part && part.trim().length > 0).join(' ');
}

/** «Иванов И. И.» / «Иванов И.» — заголовок сотрудника в табеле по дням (шаг 154). */
export function personaShortName(p: PersonaNameParts): string {
  const initials = [p.firstName, p.middleName]
    .map((part) => part?.trim() ?? '')
    .filter((part) => part.length > 0)
    .map((part) => `${part[0]!.toUpperCase()}.`);
  return [p.lastName.trim(), ...initials].join(' ');
}

/**
 * Нижний регистр, ё → е, пробелы схлопнуты и обрезаны — для сравнения
 * ФИО (поиск однофамильцев, шаг 58) и хранения в searchName.
 */
export function normalizePersonaName(p: PersonaNameParts): string {
  return normalizeSearchText(personaFullName(p));
}

/** То же самое для произвольной строки поиска (шаг 59). */
export function normalizeSearchText(value: string): string {
  return value
    .toLowerCase()
    .replaceAll('ё', 'е')
    .trim()
    .replace(/\s+/g, ' ');
}
