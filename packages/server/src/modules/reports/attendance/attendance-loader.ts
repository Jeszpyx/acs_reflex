import { Injectable } from '@nestjs/common';
import {
  AppException,
  addDays,
  computeAttendance,
  personaFullName,
  personaShortName,
  summarizeAttendance,
  zonedDayStart,
  type AbsenceKind,
  type AttendanceDay,
  type AttendanceDayPlan,
  type AttendanceMove,
  type AttendanceSummary,
  type ResolvedReportPeriod,
  type WorkCalculation,
} from '@reflex/shared';
import { cooperativeGroupBy, cooperativeMap } from '../../../common/async/cooperative-map';
import { fromDbDate } from '../../../common/time/date-only';
import type { Prisma } from '../../../../generated/prisma/client';
import type { PrismaLike } from '../../../database/transaction.types';
import { PersonasRepository } from '../../personas/personas.repository';
import { AbsencesRepository } from '../../work-time/absences.repository';
import { WorkScheduleResolver } from '../../work-time/work-schedule-resolver';
import { WorkSchedulesRepository } from '../../work-time/work-schedules.repository';
import { effectivePassagesSql } from '../sql/effective-passages.sql';

/** Больше стольких сотрудников табель не считает — `reports.tooLarge` (шаг 154). */
export const ATTENDANCE_MAX_PERSONAS = 2000;

export interface AttendanceScope {
  /** Явный список сотрудников. */
  readonly personaIds?: readonly string[];
  /** Текущие члены подразделений — уже раскрытых с вложенными. */
  readonly departmentIds?: readonly string[];
}

export interface AttendanceLoadParams {
  readonly personaScope: AttendanceScope;
  readonly period: Pick<ResolvedReportPeriod, 'from' | 'to'>;
  readonly now: Date;
  readonly timeZone: string;
  /** Источник строк журнала — `ReportContext.eventsSource` (ADR-0047, п. 16). */
  readonly source: Prisma.Sql;
}

export interface PersonaAttendance {
  readonly persona: {
    readonly id: string;
    /** «Иванов Иван Иванович». */
    readonly name: string;
    /** «Иванов И. И.». */
    readonly shortName: string;
    readonly departmentId: string;
    readonly departmentName: string;
  };
  /** Дни периода по порядку — без дня до периода. */
  readonly days: readonly AttendanceDay[];
  /** План тех же дней (смена, норма, выходной…) — колонка «План» табеля по дням. */
  readonly plans: readonly AttendanceDayPlan[];
  /** Отсутствия, задевающие период: даты — для подсказки дня. */
  readonly absences: readonly { readonly kind: AbsenceKind; readonly dateFrom: string; readonly dateTo: string }[];
  readonly summary: AttendanceSummary;
}

/** Строка `effectivePassagesSql` — нужные расчёту колонки. */
interface MoveRow {
  persona_id: string;
  occurred_at: Date;
  from_territory_id: number | null;
  to_territory_id: number | null;
}

/** Окно проходов после конца периода: ночная смена последнего дня целиком (ADR-0031, «Последствия»). */
const MOVES_TAIL_DAYS = 2;

/**
 * Расчёт рабочего времени сотрудников за период (шаг 154) — общий для
 * табеля, опозданий и нарушений (шаги 154–156). Число запросов не зависит от
 * числа сотрудников: сотрудники, смены (`WorkScheduleResolver`), правила
 * графиков, отсутствия и проходы — каждое одним запросом на всех; дальше —
 * `computeAttendance` в памяти.
 *
 * День до периода считается вместе с периодом и отбрасывается: иначе утренние
 * выходы ночной смены, начатой накануне, легли бы проходами первого дня
 * (хвост шага 153).
 */
@Injectable()
export class AttendanceLoader {
  constructor(
    private readonly personas: PersonasRepository,
    private readonly resolver: WorkScheduleResolver,
    private readonly workSchedules: WorkSchedulesRepository,
    private readonly absences: AbsencesRepository,
  ) {}

  async load(tx: PrismaLike, params: AttendanceLoadParams): Promise<PersonaAttendance[]> {
    const { personaScope, period, now, timeZone, source } = params;

    const personas = await this.personas.findActiveForReport(tx, personaScope, ATTENDANCE_MAX_PERSONAS + 1);
    if (personas.length > ATTENDANCE_MAX_PERSONAS) {
      throw new AppException('reports.tooLarge', { maxRows: ATTENDANCE_MAX_PERSONAS });
    }
    if (personas.length === 0) return [];
    const ids = personas.map((persona) => persona.id);

    const dayBefore = addDays(period.from, -1);
    const resolved = await this.resolver.resolve(tx, ids, dayBefore, period.to);

    const scheduleIds = new Set<string>();
    for (const days of resolved.values()) for (const day of days) if (day.workScheduleId) scheduleIds.add(day.workScheduleId);
    const rules = new Map(
      (await this.workSchedules.findByIds(tx, [...scheduleIds])).map((schedule) => [
        schedule.id,
        {
          // Значения ограничены CHECK в БД — приведение к литералу безопасно.
          calculation: schedule.calculation as WorkCalculation,
          lateToleranceMinutes: schedule.lateToleranceMinutes,
          earlyToleranceMinutes: schedule.earlyToleranceMinutes,
        },
      ]),
    );

    const absencesByPersona = groupBy(
      (await this.absences.findForPersonas(tx, ids, dayBefore, period.to)).map((absence) => ({
        personaId: absence.personaId,
        kind: absence.kind as AbsenceKind,
        dateFrom: fromDbDate(absence.dateFrom)!,
        dateTo: fromDbDate(absence.dateTo)!,
      })),
      (absence) => absence.personaId,
    );

    // Проходы — один запрос на всех, только с направлением: без него проход не вход и не выход.
    const moveRows = await tx.$queryRaw<MoveRow[]>`
      SELECT p.persona_id, p.occurred_at, p.from_territory_id, p.to_territory_id
      FROM (${effectivePassagesSql({
        source,
        from: zonedDayStart(dayBefore, timeZone),
        to: zonedDayStart(addDays(period.to, 1 + MOVES_TAIL_DAYS), timeZone),
        personaIds: ids,
      })}) p
      WHERE p.from_territory_id IS NOT NULL OR p.to_territory_id IS NOT NULL
      ORDER BY p.persona_id, p.occurred_at, p.id`;
    // На больших журналах это сотни тысяч строк: обычный groupBy блокировал event loop,
    // пока группировал проходы, и замедлял приём событий терминалов.
    const movesByPersona = await cooperativeGroupBy(moveRows, (row) => row.persona_id);

    // Расчёт дней — секунды JS на тысячу сотрудников: с паузами для цикла событий,
    // иначе на это время встали бы приём событий, SSE и остальные запросы (хвост шага 157).
    return cooperativeMap(personas, (persona): PersonaAttendance => {
      const plans = (resolved.get(persona.id) ?? []).map(
        (day): AttendanceDayPlan => ({
          date: day.date,
          planned: day.planned.kind === 'noSchedule' ? { kind: 'noSchedule', date: day.date } : day.planned,
          rules: day.workScheduleId ? (rules.get(day.workScheduleId) ?? null) : null,
        }),
      );
      const absences = (absencesByPersona.get(persona.id) ?? []).map(({ kind, dateFrom, dateTo }) => ({ kind, dateFrom, dateTo }));
      const moves = (movesByPersona.get(persona.id) ?? []).map(
        (row): AttendanceMove => ({
          at: row.occurred_at.toISOString(),
          from: row.from_territory_id,
          to: row.to_territory_id,
        }),
      );

      // Первый день расчёта — день до периода: только чтобы забрать свои проходы.
      const days = computeAttendance({ timeZone, now, days: plans, moves, absences }).slice(1);
      return {
        persona: {
          id: persona.id,
          name: personaFullName(persona),
          shortName: personaShortName(persona),
          departmentId: persona.departmentId,
          departmentName: persona.department.name,
        },
        days,
        plans: plans.slice(1),
        absences,
        summary: summarizeAttendance(days),
      };
    });
  }
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(key(item));
    if (group) group.push(item);
    else groups.set(key(item), [item]);
  }
  return groups;
}
