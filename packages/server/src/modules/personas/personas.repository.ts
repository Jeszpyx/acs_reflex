import { Injectable } from '@nestjs/common';
import type { PersonaGender, PhotoMimeType } from '@reflex/shared';
import { Prisma, type Persona, type PersonaPhoto, type PersonaPhotoDiscard } from '../../../generated/prisma/client';
import { fromDbDate, toDbDate } from '../../common/time/date-only';
import type { PrismaLike } from '../../database/transaction.types';
import { effectiveGrantsSql } from '../access-groups/effective-grants.sql';

export interface PersonaWithReferences extends Persona {
  department: { id: string; name: string };
  accessGroup: { id: string; name: string };
  position: { id: string; name: string } | null;
  cards: Array<{ id: string; number: string; createdAt: Date }>;
  plates: Array<{ id: string; number: string; originalNumber: string; createdAt: Date }>;
  /**
   * Только слот (0 или 1 строка) — шифротекст пина не читается (ADR-0009).
   * Не `_count`: он дороже на странице из 50 строк (замер: +2,2 мс против +0,9 мс).
   */
  pins: Array<{ slot: number }>;
  photo: PersonaPhotoSummary | null;
  /** Почему фото удалено после отказа терминала; `null` — не удалялось или загружено новое. */
  photoDiscard: PersonaPhotoDiscardSummary | null;
}

export type PersonaPhotoDiscardSummary = Pick<
  PersonaPhotoDiscard,
  'reason' | 'code' | 'deviceId' | 'deviceName' | 'discardedAt'
>;

/** Поля фото для карточки и списка: URL, размеры и приговор терминала. */
export type PersonaPhotoSummary = Pick<
  PersonaPhoto,
  | 'sha256'
  | 'width'
  | 'height'
  | 'uploadedAt'
  | 'terminalVerdict'
  | 'terminalCheckedAt'
  | 'rejectReason'
  | 'rejectCode'
  | 'rejectedByDeviceId'
  | 'rejectedByDeviceName'
>;

const referenceInclude = {
  department: { select: { id: true, name: true } },
  accessGroup: { select: { id: true, name: true } },
  position: { select: { id: true, name: true } },
  cards: { select: { id: true, number: true, createdAt: true }, orderBy: { slot: 'asc' } },
  plates: { select: { id: true, number: true, originalNumber: true, createdAt: true }, orderBy: { slot: 'asc' } },
  // hasPin — только slot, без шифротекста; см. тип PersonaWithReferences.pins.
  pins: { select: { slot: true } },
  // Фото (шаг 68) — одна строка 1:1: поля для URL и размеров и приговор терминала.
  photo: {
    select: {
      sha256: true,
      width: true,
      height: true,
      uploadedAt: true,
      terminalVerdict: true,
      terminalCheckedAt: true,
      rejectReason: true,
      rejectCode: true,
      rejectedByDeviceId: true,
      rejectedByDeviceName: true,
    },
  },
  photoDiscard: { select: { reason: true, code: true, deviceId: true, deviceName: true, discardedAt: true } },
} as const satisfies Prisma.PersonaInclude;

export interface CreatePersonaInput {
  lastName: string;
  firstName: string;
  middleName: string | null;
  gender: PersonaGender;
  personnelNumber: string | null;
  departmentId: string;
  accessGroupId: string;
  positionId: string | null;
  phone: string | null;
  email: string | null;
  telegram: string | null;
  note: string | null;
  validFrom: string | null;
  validUntil: string | null;
}

export type UpdatePersonaInput = CreatePersonaInput;

/** Свежий отказ терминала по фото — строка для `findRecentPhotoRejections`. */
export interface RecentPhotoRejection {
  id: string;
  lastName: string;
  firstName: string;
  middleName: string | null;
  reason: string | null;
  deviceId: string | null;
  deviceName: string;
  at: Date;
  /** Фото удалено (`persona_photo_discards`), а не только помечено. */
  photoRemoved: boolean;
}

/** Parameters of `desiredTerminalStateSql` (step 108). */
export interface DesiredTerminalStateParams {
  readonly deviceId: string;
  /** `payloadProfileKey` of the device: the same person is another body on another limit. */
  readonly profileKey: string;
  readonly payloadVersion: number;
  readonly faceProfileVersion: number;
  /** Only these people — the targeted run on a signal (step 109). */
  readonly personaIds?: readonly string[];
}

/** The persona's part of `UserInfo` (step 112) — dates as 'YYYY-MM-DD', the pin as a flag. */
export interface PersonaTerminalFields {
  readonly terminalNo: number;
  readonly lastName: string;
  readonly firstName: string;
  readonly middleName: string | null;
  readonly validFrom: string | null;
  readonly validUntil: string | null;
  readonly hasPin: boolean;
}

/** Сотрудник прохода по номеру терминала (шаг 91); ФИО — для сверки догона известного терминала (шаг 221). */
export interface TerminalNoPersona {
  readonly id: string;
  readonly departmentId: string;
  readonly lastName: string;
  readonly firstName: string;
  readonly middleName: string | null;
}

/** Сотрудник по номеру терминала — для принятия (шаг 221). */
export interface TerminalPerson {
  readonly id: string;
  readonly terminalNo: number;
  readonly lastName: string;
  readonly firstName: string;
  readonly middleName: string | null;
  /** Не удалён, и эта дверь его пускает. */
  readonly admitted: boolean;
}

/** The photo a terminal face is derived from (step 114): the file's name and what the original is. */
export interface TerminalPhoto {
  readonly sha256: string;
  readonly mimeType: PhotoMimeType;
  /** Терминал уже записывал лицо из этого файла (`terminal_verdict = accepted`): отказ в нём — сбой, а не приговор. */
  readonly accepted: boolean;
}

/** Массовое изменение (шаг 76): отсутствующее поле не трогается, null у должности и дат — «снять». */
export interface BulkPersonaUpdate {
  accessGroupId?: string;
  departmentId?: string;
  positionId?: string | null;
  validFrom?: string | null;
  validUntil?: string | null;
}

/**
 * Единственная дверь в таблицу `personas` (AGENTS.md, «Мягко удалённые
 * персоны фильтруются только в репозитории»).
 *
 * Каждый метод чтения фильтрует `deletedAt: null`, если в названии явно
 * не сказано иное. Исключения — намеренные, и каждое названо в имени:
 * `existsIncludingDeleted` (история удалённого, шаг 71),
 * `findIdsByTerminalNosIncludingDeleted` (проходы с терминала, шаг 91),
 * `findNamesByIdsIncludingDeleted` (ФИО в журнале проходов, шаг 103),
 * `findNotificationNamesIncludingDeleted` (ФИО и пол в рассылке, шаг 164),
 * `findTerminalNosByIdsIncludingDeleted` (стирание с терминала, шаг 108),
 * `findTerminalPeopleIncludingDeleted` (принятие со своими, шаг 221) и методы корзины
 * с `Deleted` в имени — `findDeletedPage`, `countDeleted`, `findDeletedById`,
 * `lockDeletedById`, `restore` (шаг 78). Они видят **только** удалённых.
 *
 * `searchName` вычисляется здесь, в `create`/`update`, из полей имени —
 * снаружи он не принимается и не отдаётся (нормализация — normalizePersonaName
 * из shared). Даты срока доступа репозиторий принимает и отдаёт строками
 * 'ГГГГ-ММ-ДД', переводя их через toDbDate/fromDbDate — снаружи Date для
 * срока не встречается (см. «Даты без времени» в docs/PATTERNS.md).
 *
 * Методы принимают `PrismaLike` первым параметром, а не берут `this.prisma`:
 * границу транзакции задаёт вызывающий сервис — см. «Транзакции и аудит»
 * в `docs/PATTERNS.md`.
 */
@Injectable()
export class PersonasRepository {
  async findById(db: PrismaLike, id: string): Promise<PersonaWithReferences | null> {
    return db.persona.findFirst({
      where: { id, deletedAt: null },
      include: referenceInclude,
    });
  }

  /**
   * Блокирует строку активного сотрудника до конца транзакции (`FOR UPDATE`)
   * и сообщает, найден ли он. Выстраивает в очередь операции над
   * идентификаторами одного сотрудника: две параллельные выдачи карты
   * не выберут один свободный slot. Нужна и номерам, пин-коду, фото (шаги 66–68).
   * Вне транзакции бессмысленна — блокировка снимется сразу.
   */
  async lockById(db: PrismaLike, id: string): Promise<boolean> {
    const rows = await db.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM personas WHERE id = ${id}::uuid AND deleted_at IS NULL FOR UPDATE
    `;
    return rows.length > 0;
  }

  /**
   * Фото активного сотрудника (шаг 68): `null` — сотрудника нет или он удалён,
   * `{ photo: null }` — сотрудник есть, фото нет. Отдельно от findById: отдача
   * фото — запрос на каждую строку списка, карты и номера ей не нужны.
   */
  async findActivePhoto(db: PrismaLike, id: string): Promise<{ photo: PersonaPhoto | null } | null> {
    return db.persona.findFirst({ where: { id, deletedAt: null }, select: { photo: true } });
  }

  /** sha фото не удалённых сотрудников — для ссылок с `?v=` (фотоконтроль); у кого фото нет, в карте нет. */
  async findActivePhotoShasByIds(db: PrismaLike, ids: readonly string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await db.personaPhoto.findMany({
      where: { personaId: { in: [...new Set(ids)] }, persona: { deletedAt: null } },
      select: { personaId: true, sha256: true },
    });
    return new Map(rows.map((row) => [row.personaId, row.sha256]));
  }

  /**
   * Есть ли строка сотрудника — в том числе мягко удалённого. Намеренное
   * исключение из фильтра deletedAt (названо в имени метода): историю
   * удалённого сотрудника смотрят в корзине (шаг 78), 404 — только если
   * строки нет совсем.
   */
  async existsIncludingDeleted(db: PrismaLike, id: string): Promise<boolean> {
    const row = await db.persona.findUnique({ where: { id }, select: { id: true } });
    return row !== null;
  }

  /**
   * `terminal_no` → id сотрудника пачкой (шаг 91), **включая удалённых** —
   * намеренное исключение из фильтра deletedAt, названное в имени: проход
   * удалённого, которого ещё не стёрли с терминала, должен приписаться ему,
   * а не «неизвестному». Номера нет в карте — такого сотрудника нет вовсе
   * (человек заведён на терминале другой программой).
   *
   * С id — текущее подразделение (шаг 100): приём проходов пишет его в
   * журнал как подразделение на момент прохода.
   */
  async findIdsByTerminalNosIncludingDeleted(
    db: PrismaLike,
    terminalNos: readonly number[],
  ): Promise<Map<number, TerminalNoPersona>> {
    if (terminalNos.length === 0) return new Map();
    const rows = await db.persona.findMany({
      where: { terminalNo: { in: [...new Set(terminalNos)] } },
      select: { id: true, terminalNo: true, departmentId: true, lastName: true, firstName: true, middleName: true },
    });
    return new Map(rows.map(({ terminalNo, ...persona }) => [terminalNo, persona]));
  }

  /**
   * Names for the journal of passages (step 103): a passage stays the
   * person's after they are deleted — the row keeps only `persona_id`, the
   * name is resolved on reading (ADR-0015, п. 8). Deleted ones included and
   * marked.
   */
  async findNamesByIdsIncludingDeleted(
    db: PrismaLike,
    ids: readonly string[],
  ): Promise<Map<string, { lastName: string; firstName: string; middleName: string | null; deleted: boolean }>> {
    if (ids.length === 0) return new Map();
    const rows = await db.persona.findMany({
      where: { id: { in: [...new Set(ids)] } },
      select: { id: true, lastName: true, firstName: true, middleName: true, deletedAt: true },
    });
    return new Map(
      rows.map((row) => [
        row.id,
        { lastName: row.lastName, firstName: row.firstName, middleName: row.middleName, deleted: row.deletedAt !== null },
      ]),
    );
  }

  /**
   * ФИО и пол для сообщений рассылки (шаг 164) — одним запросом на пакет
   * событий. Удалённые включены: проход удалённого, ещё не стёртого с
   * терминала, — его проход.
   */
  async findNotificationNamesIncludingDeleted(
    db: PrismaLike,
    ids: readonly string[],
  ): Promise<Map<string, { lastName: string; firstName: string; middleName: string | null; gender: PersonaGender }>> {
    if (ids.length === 0) return new Map();
    const rows = await db.persona.findMany({
      where: { id: { in: [...new Set(ids)] } },
      select: { id: true, lastName: true, firstName: true, middleName: true, gender: true },
    });
    return new Map(
      rows.map((row) => [
        row.id,
        { lastName: row.lastName, firstName: row.firstName, middleName: row.middleName, gender: row.gender as PersonaGender },
      ]),
    );
  }

  /**
   * ФИО и текущее подразделение активного сотрудника — назначение графика
   * работы (шаг 150). `null` — нет или мягко удалён: назначения удалённому
   * не показываются и не меняются.
   */
  async findActiveNameAndDepartment(
    db: PrismaLike,
    id: string,
  ): Promise<{ lastName: string; firstName: string; middleName: string | null; departmentId: string } | null> {
    return db.persona.findFirst({
      where: { id, deletedAt: null },
      select: { lastName: true, firstName: true, middleName: true, departmentId: true },
    });
  }

  /**
   * Активные сотрудники для табеля (шаг 154): явный список и/или **текущие**
   * члены подразделений (уже раскрытых с вложенными); без обоих — все
   * активные. Не больше `take` — вызывающий берёт на одного больше лимита и
   * узнаёт, что сотрудников слишком много. Порядок не задан: сортирует отчёт.
   */
  async findActiveForReport(
    db: PrismaLike,
    scope: { readonly personaIds?: readonly string[]; readonly departmentIds?: readonly string[] },
    take: number,
  ): Promise<
    Array<{
      id: string;
      lastName: string;
      firstName: string;
      middleName: string | null;
      departmentId: string;
      department: { name: string };
    }>
  > {
    return db.persona.findMany({
      where: {
        deletedAt: null,
        ...(scope.personaIds && { id: { in: [...scope.personaIds] } }),
        ...(scope.departmentIds && { departmentId: { in: [...scope.departmentIds] } }),
      },
      select: {
        id: true,
        lastName: true,
        firstName: true,
        middleName: true,
        departmentId: true,
        department: { select: { name: true } },
      },
      take,
    });
  }

  /**
   * Текущее подразделение пачкой — график по подразделению для табеля (шаг
   * 150), **включая удалённых** — намеренное исключение, названное в имени:
   * отчёт за прошлый период показывает и уволенного. Подразделение на прошлую
   * дату не хранится — берётся текущее (ADR-0031, «Последствия»).
   */
  async findDepartmentIdsByIdsIncludingDeleted(db: PrismaLike, ids: readonly string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await db.persona.findMany({
      where: { id: { in: [...new Set(ids)] } },
      select: { id: true, departmentId: true },
    });
    return new Map(rows.map((row) => [row.id, row.departmentId]));
  }

  /**
   * Terminal numbers of people to erase from a terminal (step 108): the
   * reconciliation finds them in `device_personas` only, and the deleted are
   * exactly the people the desired state no longer has — so deleted included.
   */
  /**
   * Сотрудники с этими номерами терминала — с удалёнными (шаг 221: принятие
   * делит людей терминала на своих, «наших не сюда» и чужих). `admitted` —
   * не удалён и его группу пускает эта дверь по нынешнему размещению
   * (`effectiveGrantsSql`). Шаблон на устройстве не требуется, в отличие от
   * `desiredTerminalStateSql`: у непринятого устройства номеров шаблонов ещё нет.
   */
  async findTerminalPeopleIncludingDeleted(
    db: PrismaLike,
    deviceId: string,
    terminalNos: readonly number[],
  ): Promise<TerminalPerson[]> {
    if (terminalNos.length === 0) return [];
    const rows = await db.$queryRaw<
      Array<{ id: string; terminal_no: number; last_name: string; first_name: string; middle_name: string | null; admitted: boolean }>
    >`
      SELECT p.id, p.terminal_no, p.last_name, p.first_name, p.middle_name,
        (p.deleted_at IS NULL AND EXISTS (
          SELECT 1 FROM (${effectiveGrantsSql({ deviceId })}) g WHERE g.access_group_id = p.access_group_id
        )) AS admitted
      FROM personas p
      WHERE p.terminal_no = ANY(${[...new Set(terminalNos)]}::int[])`;
    return rows.map((row) => ({
      id: row.id,
      terminalNo: row.terminal_no,
      lastName: row.last_name,
      firstName: row.first_name,
      middleName: row.middle_name,
      admitted: row.admitted,
    }));
  }

  async findTerminalNosByIdsIncludingDeleted(db: PrismaLike, ids: readonly string[]): Promise<Map<string, number>> {
    if (ids.length === 0) return new Map();
    const rows = await db.persona.findMany({
      where: { id: { in: [...new Set(ids)] } },
      select: { id: true, terminalNo: true },
    });
    return new Map(rows.map((row) => [row.id, row.terminalNo]));
  }

  /**
   * What goes into `UserInfo` of these people (step 112): the sync executor
   * reads it when it sends, after the plan — the latest data. Deleted people
   * are left out: deleted after the plan, they are not written, and the next
   * reconcile erases them. The pin — only whether there is one: the ciphertext
   * is not read here (ADR-0009).
   */
  async findTerminalUsersByIds(db: PrismaLike, ids: readonly string[]): Promise<Map<string, PersonaTerminalFields>> {
    if (ids.length === 0) return new Map();
    const rows = await db.persona.findMany({
      where: { id: { in: [...new Set(ids)] }, deletedAt: null },
      select: {
        id: true,
        terminalNo: true,
        lastName: true,
        firstName: true,
        middleName: true,
        validFrom: true,
        validUntil: true,
        pins: { select: { slot: true } },
      },
    });
    return new Map(
      rows.map((row) => [
        row.id,
        {
          terminalNo: row.terminalNo,
          lastName: row.lastName,
          firstName: row.firstName,
          middleName: row.middleName,
          validFrom: fromDbDate(row.validFrom),
          validUntil: fromDbDate(row.validUntil),
          hasPin: row.pins.length > 0,
        },
      ]),
    );
  }

  /**
   * Card numbers of people to put on a terminal (step 113), read when sent —
   * as `findTerminalUsersByIds`. A deleted person is absent: the next
   * reconcile erases them.
   */
  async findTerminalCardsByIds(db: PrismaLike, ids: readonly string[]): Promise<Map<string, string[]>> {
    if (ids.length === 0) return new Map();
    const rows = await db.persona.findMany({
      where: { id: { in: [...new Set(ids)] }, deletedAt: null },
      select: { id: true, cards: { select: { number: true } } },
    });
    return new Map(rows.map((row) => [row.id, row.cards.map((card) => card.number).sort()]));
  }

  /**
   * The photo a terminal face is made of (step 114), read when sent — as
   * `findTerminalCardsByIds`. `null` — the person has no photo (any more); a
   * deleted person is absent.
   */
  async findTerminalPhotosByIds(db: PrismaLike, ids: readonly string[]): Promise<Map<string, TerminalPhoto | null>> {
    if (ids.length === 0) return new Map();
    const rows = await db.persona.findMany({
      where: { id: { in: [...new Set(ids)] }, deletedAt: null },
      select: { id: true, photo: { select: { sha256: true, mimeType: true, terminalVerdict: true } } },
    });
    return new Map(
      rows.map((row) => [
        row.id,
        row.photo === null
          ? null
          : {
              sha256: row.photo.sha256,
              mimeType: row.photo.mimeType as PhotoMimeType,
              accepted: row.photo.terminalVerdict === 'accepted',
            },
      ]),
    );
  }

  /**
   * Who must be on one device and in what form (step 108; stage2 plan,
   * «Сверка в SQL»; ADR-0019) — a SQL fragment the sync repository wraps into
   * the reconciliation. It lives here because `personas` is read in this file
   * only: the fragment filters deleted people like every other method.
   *
   * A person is desired when not deleted and their group has this device and
   * an ACTIVE template number on it. No number (numbers ran out, not allocated
   * yet) — not desired: `RightPlan` without a template gives no access anyway.
   *
   * Columns: `persona_id`, `terminal_no`, `template_no`, `user_hash`,
   * `cards_hash`, `face_key`. The hashes are over the DATA, not the body:
   * - `jsonb_build_array(...)::text`, not `concat_ws` — that one drops NULLs,
   *   and «no middle name, valid from D» would hash as «no middle name, valid
   *   until D»;
   * - the pin by `persona_pins.set_at` (renewed on every change of the pin),
   *   nothing derived from the pin itself (AGENTS.md, ban №6);
   * - the payload version is in the user AND the cards hash, the face profile
   *   version in the face key only (ADR-0018, item 11);
   * - every parameter has an explicit cast, or Postgres cannot infer its type.
   *
   * Versions and the device profile come as parameters: what goes on a
   * terminal is the devices module's business, this file only knows the rows.
   */
  desiredTerminalStateSql(params: DesiredTerminalStateParams): Prisma.Sql {
    const scope =
      params.personaIds === undefined ? Prisma.empty : Prisma.sql`AND p.id = ANY(${[...params.personaIds]}::uuid[])`;
    return Prisma.sql`
      SELECT p.id AS persona_id, p.terminal_no, t.template_no,
        md5(jsonb_build_array(${params.payloadVersion}::int, ${params.profileKey}::text, p.last_name, p.first_name,
          p.middle_name, p.valid_from, p.valid_until, t.template_no, pin.set_at)::text) AS user_hash,
        md5(jsonb_build_array(${params.payloadVersion}::int, coalesce(c.nums, '[]'::jsonb))::text) AS cards_hash,
        CASE WHEN ph.sha256 IS NULL THEN NULL ELSE ph.sha256 || ':' || ${params.faceProfileVersion}::int::text END AS face_key
      FROM personas p
      JOIN (${effectiveGrantsSql({ deviceId: params.deviceId })}) g ON g.access_group_id = p.access_group_id
      JOIN device_templates t
        ON t.device_id = ${params.deviceId}::uuid AND t.access_group_id = p.access_group_id AND t.state = 'active'
      LEFT JOIN persona_pins pin ON pin.persona_id = p.id
      LEFT JOIN persona_photos ph ON ph.persona_id = p.id
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(pc.number ORDER BY pc.number) AS nums FROM persona_cards pc WHERE pc.persona_id = p.id
      ) c ON true
      WHERE p.deleted_at IS NULL ${scope}`;
  }

  async create(
    db: PrismaLike,
    data: CreatePersonaInput,
    searchName: string,
  ): Promise<PersonaWithReferences> {
    return db.persona.create({
      data: {
        lastName: data.lastName,
        firstName: data.firstName,
        middleName: data.middleName,
        gender: data.gender,
        searchName,
        personnelNumber: data.personnelNumber,
        departmentId: data.departmentId,
        accessGroupId: data.accessGroupId,
        positionId: data.positionId,
        phone: data.phone,
        email: data.email,
        telegram: data.telegram,
        note: data.note,
        validFrom: toDbDate(data.validFrom),
        validUntil: toDbDate(data.validUntil),
      },
      include: referenceInclude,
    });
  }

  async update(
    db: PrismaLike,
    id: string,
    data: UpdatePersonaInput,
    searchName: string,
  ): Promise<PersonaWithReferences> {
    return db.persona.update({
      where: { id },
      data: {
        lastName: data.lastName,
        firstName: data.firstName,
        middleName: data.middleName,
        gender: data.gender,
        searchName,
        personnelNumber: data.personnelNumber,
        departmentId: data.departmentId,
        accessGroupId: data.accessGroupId,
        positionId: data.positionId,
        phone: data.phone,
        email: data.email,
        telegram: data.telegram,
        note: data.note,
        validFrom: toDbDate(data.validFrom),
        validUntil: toDbDate(data.validUntil),
      },
      include: referenceInclude,
    });
  }

  async softDelete(db: PrismaLike, id: string): Promise<void> {
    await db.persona.update({ where: { id }, data: { deletedAt: new Date() } });
  }

  /** До 5 активных однофамильцев по нормализованному ФИО — предупреждение, не запрет. */
  async findActiveByName(db: PrismaLike, searchName: string, excludeId?: string): Promise<Persona[]> {
    return db.persona.findMany({
      where: { searchName, deletedAt: null, ...(excludeId ? { NOT: { id: excludeId } } : {}) },
      take: 5,
      orderBy: { createdAt: 'asc' },
    });
  }

  async findActiveByPersonnelNumber(
    db: PrismaLike,
    personnelNumber: string,
    excludeId?: string,
  ): Promise<Persona | null> {
    return db.persona.findFirst({
      where: {
        personnelNumber,
        deletedAt: null,
        ...(excludeId ? { NOT: { id: excludeId } } : {}),
      },
    });
  }

  /** Страница списка (шаг 59) — `where`/`orderBy` собирает сервис, здесь только фильтр мягкого удаления и include. */
  async findPage(
    db: PrismaLike,
    params: { where: Prisma.PersonaWhereInput; orderBy: Prisma.PersonaOrderByWithRelationInput[]; skip: number; take: number },
  ): Promise<PersonaWithReferences[]> {
    return db.persona.findMany({
      where: { ...params.where, deletedAt: null },
      orderBy: params.orderBy,
      skip: params.skip,
      take: params.take,
      include: referenceInclude,
    });
  }

  /**
   * Все отобранные массовой операцией (шаг 75) — без постраничности: лимит
   * BULK_MAX_PERSONAS проверяет планировщик через count до этого вызова.
   * Порядок — по ФИО, затем id: выборка предпросмотра стабильна между запросами.
   */
  async findForBulk(db: PrismaLike, where: Prisma.PersonaWhereInput): Promise<PersonaWithReferences[]> {
    return db.persona.findMany({
      where: { ...where, deletedAt: null },
      orderBy: [{ searchName: 'asc' }, { id: 'asc' }],
      include: referenceInclude,
    });
  }

  /** Только id отобранных массовой операцией (шаг 76) — по id, в том же порядке, что и блокировка. */
  async findIdsForBulk(db: PrismaLike, where: Prisma.PersonaWhereInput): Promise<string[]> {
    const rows = await db.persona.findMany({
      where: { ...where, deletedAt: null },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    return rows.map((row) => row.id);
  }

  /**
   * `lockById` пачкой (шаг 76). `ORDER BY id` обязателен: две массовые
   * операции, блокирующие пересекающиеся наборы в разном порядке, ждали бы
   * друг друга вечно (deadlock). Удалённых не блокирует — их нет в выборке.
   */
  async lockManyByIds(db: PrismaLike, ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    await db.$queryRaw`
      SELECT id FROM personas WHERE id = ANY(${ids}::uuid[]) AND deleted_at IS NULL ORDER BY id FOR UPDATE
    `;
  }

  /** Одинаковые данные для всех — один UPDATE. Даты — строками, как везде снаружи репозитория. */
  async updateManyByIds(db: PrismaLike, ids: readonly string[], data: BulkPersonaUpdate): Promise<void> {
    await db.persona.updateMany({
      where: { id: { in: [...ids] }, deletedAt: null },
      data: {
        accessGroupId: data.accessGroupId,
        departmentId: data.departmentId,
        positionId: data.positionId,
        validFrom: data.validFrom === undefined ? undefined : toDbDate(data.validFrom),
        validUntil: data.validUntil === undefined ? undefined : toDbDate(data.validUntil),
      },
    });
  }

  async softDeleteMany(db: PrismaLike, ids: readonly string[]): Promise<void> {
    await db.persona.updateMany({ where: { id: { in: [...ids] }, deletedAt: null }, data: { deletedAt: new Date() } });
  }

  async count(db: PrismaLike, where: Prisma.PersonaWhereInput): Promise<number> {
    return db.persona.count({ where: { ...where, deletedAt: null } });
  }

  /**
   * Страница корзины (шаг 78) — только удалённые: сначала недавно удалённые,
   * `id` — уникальный хвост, чтобы строки с равным `deletedAt` не менялись местами.
   */
  /**
   * Отказы терминалов по фото не раньше `since` — у активных сотрудников:
   * помеченные текущие фото (заменённое приговор сбросило) и удалённые (новое
   * фото снимает и эту запись). Новые сверху; для
   * уведомления на любом экране, поэтому не больше `take`.
   */
  async findRecentPhotoRejections(db: PrismaLike, since: Date, take: number): Promise<RecentPhotoRejection[]> {
    const name = { id: true, lastName: true, firstName: true, middleName: true } as const;
    // Два вида отказа — помеченное фото и удалённое — две выборки по `take`, слияние по времени.
    const [marked, discarded] = await Promise.all([
      db.persona.findMany({
        where: { deletedAt: null, photo: { is: { terminalVerdict: 'rejected', terminalCheckedAt: { gte: since } } } },
        select: {
          ...name,
          photo: { select: { rejectReason: true, rejectedByDeviceId: true, rejectedByDeviceName: true, terminalCheckedAt: true } },
        },
        orderBy: { photo: { terminalCheckedAt: 'desc' } },
        take,
      }),
      db.persona.findMany({
        where: { deletedAt: null, photoDiscard: { is: { discardedAt: { gte: since } } } },
        select: { ...name, photoDiscard: { select: { reason: true, deviceId: true, deviceName: true, discardedAt: true } } },
        orderBy: { photoDiscard: { discardedAt: 'desc' } },
        take,
      }),
    ]);
    const rows: RecentPhotoRejection[] = [
      ...marked.flatMap(({ photo, ...persona }) =>
        photo?.terminalCheckedAt
          ? [
              {
                ...persona,
                reason: photo.rejectReason,
                deviceId: photo.rejectedByDeviceId,
                deviceName: photo.rejectedByDeviceName ?? '',
                at: photo.terminalCheckedAt,
                photoRemoved: false,
              },
            ]
          : [],
      ),
      ...discarded.flatMap(({ photoDiscard, ...persona }) =>
        photoDiscard
          ? [
              {
                ...persona,
                reason: photoDiscard.reason,
                deviceId: photoDiscard.deviceId,
                deviceName: photoDiscard.deviceName,
                at: photoDiscard.discardedAt,
                photoRemoved: true,
              },
            ]
          : [],
      ),
    ];
    return rows.sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, take);
  }

  async findDeletedPage(
    db: PrismaLike,
    params: { where: Prisma.PersonaWhereInput; skip: number; take: number },
  ): Promise<PersonaWithReferences[]> {
    return db.persona.findMany({
      where: { ...params.where, deletedAt: { not: null } },
      orderBy: [{ deletedAt: 'desc' }, { id: 'asc' }],
      skip: params.skip,
      take: params.take,
      include: referenceInclude,
    });
  }

  async countDeleted(db: PrismaLike, where: Prisma.PersonaWhereInput): Promise<number> {
    return db.persona.count({ where: { ...where, deletedAt: { not: null } } });
  }

  /** Удалённый сотрудник; `null` — строки нет или сотрудник не удалён. */
  async findDeletedById(db: PrismaLike, id: string): Promise<PersonaWithReferences | null> {
    return db.persona.findFirst({
      where: { id, deletedAt: { not: null } },
      include: referenceInclude,
    });
  }

  /**
   * Как `lockById`, но для удалённого: `false` — сотрудник уже не удалён
   * (его только что восстановил другой оператор) или его нет. Второе
   * параллельное восстановление ждёт на блокировке и после коммита первого
   * видит `deleted_at IS NULL` — строка под условие больше не подходит.
   */
  async lockDeletedById(db: PrismaLike, id: string): Promise<boolean> {
    const rows = await db.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM personas WHERE id = ${id}::uuid AND deleted_at IS NOT NULL FOR UPDATE
    `;
    return rows.length > 0;
  }

  /** Вернуть удалённого (шаг 78); `clearPersonnelNumber` — номер заняли, пока сотрудник был удалён. */
  async restore(
    db: PrismaLike,
    id: string,
    options: { clearPersonnelNumber: boolean },
  ): Promise<PersonaWithReferences> {
    return db.persona.update({
      where: { id, deletedAt: { not: null } },
      data: { deletedAt: null, ...(options.clearPersonnelNumber ? { personnelNumber: null } : {}) },
      include: referenceInclude,
    });
  }

  /**
   * Какие из групп доступа есть хотя бы у одного неудалённого сотрудника (шаг 106):
   * номер шаблона на терминале выдаётся только таким — пустой группе он не нужен,
   * а номеров на терминале меньше, чем групп (126 против 128, ADR-0011).
   */
  async findAccessGroupIdsInUse(db: PrismaLike, accessGroupIds: readonly string[]): Promise<Set<string>> {
    if (accessGroupIds.length === 0) return new Set();
    const rows = await db.persona.groupBy({
      by: ['accessGroupId'],
      where: { deletedAt: null, accessGroupId: { in: [...accessGroupIds] } },
    });
    return new Set(rows.map((row) => row.accessGroupId));
  }

  /**
   * Число неудалённых сотрудников по группам доступа (шаг 138, предпросмотр размещения).
   * Не `_count.personas` у группы: он считает и удалённых. Группы без сотрудников в
   * ответе нет — вызывающий берёт 0.
   */
  async countByAccessGroups(db: PrismaLike, groupIds: readonly string[]): Promise<Map<string, number>> {
    if (groupIds.length === 0) return new Map();
    const rows = await db.persona.groupBy({
      by: ['accessGroupId'],
      where: { deletedAt: null, accessGroupId: { in: [...new Set(groupIds)] } },
      _count: { _all: true },
    });
    return new Map(rows.map((row) => [row.accessGroupId, row._count._all]));
  }

  /** Число активных сотрудников по подразделению — только прямые, без учёта поддерева. */
  async countActiveByDepartment(db: PrismaLike): Promise<Map<string, number>> {
    const rows = await db.persona.groupBy({
      by: ['departmentId'],
      where: { deletedAt: null },
      _count: { _all: true },
    });
    return new Map(rows.map((row) => [row.departmentId, row._count._all]));
  }

  /**
   * Число неудалённых сотрудников по графикам работы — в любой строке истории
   * личных назначений (шаг 151, список графиков). Одним запросом на все графики;
   * строка «как у подразделения» (`NULL`) не считается. Графика без сотрудников в карте нет.
   */
  async countActiveByWorkSchedule(db: PrismaLike): Promise<Map<string, number>> {
    const rows = await db.$queryRaw<Array<{ work_schedule_id: string; count: number }>>`
      SELECT pws.work_schedule_id, count(DISTINCT pws.persona_id)::int AS count
      FROM persona_work_schedules pws
      JOIN (${activePersonasSql()}) p ON p.id = pws.persona_id
      WHERE pws.work_schedule_id IS NOT NULL
      GROUP BY pws.work_schedule_id`;
    return new Map(rows.map((row) => [row.work_schedule_id, row.count]));
  }
}

/** Строки дат срока доступа наружу репозитория — из Date колонки @db.Date. */
export function personaValidity(persona: Persona): { validFrom: string | null; validUntil: string | null } {
  return { validFrom: fromDbDate(persona.validFrom), validUntil: fromDbDate(persona.validUntil) };
}

/**
 * Active (not soft-deleted) personas — the only place the deleted filter is
 * written for raw SQL (reports, step 145). Columns: id, department_id,
 * last_name, first_name, middle_name.
 */
export function activePersonasSql(): Prisma.Sql {
  return Prisma.sql`SELECT id, department_id, last_name, first_name, middle_name FROM personas WHERE deleted_at IS NULL`;
}
