import { Inject, Injectable } from '@nestjs/common';
import {
  AppException,
  REPORT_ARCHIVE_UNSUPPORTED,
  REPORT_CATALOG,
  REPORT_MESSAGES,
  dateOnlyToDots,
  formatErrorMessage,
  formatTimeOfDay,
  personaFullName,
  reportPeriodDays,
  resolveReportPeriod,
  zonedDateString,
  zonedMinuteOfDay,
  type ErrorParams,
  type ReportNote,
  type ReportQueryDto,
  type ReportResult,
  type ReportType,
  type ResolvedReportPeriod,
} from '@reflex/shared';
import { Prisma } from '../../../generated/prisma/client';
import { AppConfigService } from '../../config/app-config.service';
import { isQueryCanceled } from '../../common/database/prisma-errors';
import { PrismaService } from '../../database/prisma.service';
import type { TransactionClient } from '../../database/transaction.types';
import { DepartmentsRepository } from '../departments/departments.repository';
import { DevicesRepository } from '../devices/devices.repository';
import { EventsArchiveState } from '../events/events-archive-state';
import { eventsSourceSql } from '../events/events-source.sql';
import { PersonasRepository } from '../personas/personas.repository';
import { TerritoriesRepository } from '../territories/territories.repository';
import { DepartmentAttendanceReport } from './definitions/department-attendance.report';
import { EvacuationReport } from './definitions/evacuation.report';
import { LatenessReport } from './definitions/lateness.report';
import { NotArrivedReport } from './definitions/not-arrived.report';
import { PassagesReport } from './definitions/passages.report';
import { PresenceReport } from './definitions/presence.report';
import { TimesheetDaysReport } from './definitions/timesheet-days.report';
import { TimesheetReport } from './definitions/timesheet.report';
import { ViolationsReport } from './definitions/violations.report';
import {
  REPORT_CLOCK,
  REPORT_PDF_ROW_LIMIT,
  REPORT_ROW_LIMIT,
  REPORT_TIME_ZONE,
  type ReportClock,
  type ReportDefinition,
} from './report-definition';
import { ReportLimiter } from './report-limiter';

/**
 * Транзакция Prisma — чуть дольше `statement_timeout` (30 с): отменить запрос
 * должен Postgres (`57014` → `reports.timeout`), а не клиент.
 */
const STATEMENT_TIMEOUT_SECONDS = 30;
const TRANSACTION_TIMEOUT_MS = 35_000;
/** С архивом (ADR-0047, п. 17): старые месяцы читаются с карты памяти, а не из кэша. Лимитер тот же. */
const ARCHIVE_STATEMENT_TIMEOUT_SECONDS = 120;
const ARCHIVE_TRANSACTION_TIMEOUT_MS = 125_000;
const TRANSACTION_MAX_WAIT_MS = 5_000;

/**
 * Каркас отчётов (ADR-0029): период в поясе сервера, проверка длины, раскрытие
 * подразделений, ограничитель, транзакция чтения — и вызов определения.
 * Аудита нет: отчёт — чтение, поэтому прямой `$transaction`, а не `withDomainEvents`.
 * Результаты не кэшируются (ADR-0029, п. 7).
 */
@Injectable()
export class ReportsService {
  private readonly reportWorkMem: string;
  /** Реестр: отчёт каталога без определения — ошибка компиляции. */
  private readonly definitions: { readonly [K in ReportType]: ReportDefinition<K> };

  constructor(
    private readonly prisma: PrismaService,
    config: AppConfigService,
    private readonly limiter: ReportLimiter,
    private readonly departments: DepartmentsRepository,
    private readonly personas: PersonasRepository,
    private readonly territories: TerritoriesRepository,
    private readonly devices: DevicesRepository,
    private readonly archive: EventsArchiveState,
    @Inject(REPORT_TIME_ZONE) private readonly timeZone: string,
    @Inject(REPORT_ROW_LIMIT) private readonly rowLimit: number,
    @Inject(REPORT_PDF_ROW_LIMIT) private readonly pdfRowLimit: number,
    @Inject(REPORT_CLOCK) private readonly clock: ReportClock,
    passages: PassagesReport,
    presence: PresenceReport,
    evacuation: EvacuationReport,
    timesheet: TimesheetReport,
    timesheetDays: TimesheetDaysReport,
    lateness: LatenessReport,
    notArrived: NotArrivedReport,
    violations: ViolationsReport,
    departmentAttendance: DepartmentAttendanceReport,
  ) {
    this.reportWorkMem = config.memoryProfile.reportWorkMem;
    this.definitions = {
      passages,
      presence,
      evacuation,
      timesheet,
      timesheetDays,
      lateness,
      notArrived,
      violations,
      departmentAttendance,
    };
  }

  async run(type: ReportType, query: ReportQueryDto, now: Date = this.clock()): Promise<ReportResult> {
    const period = this.period(type, query, now);
    return this.limited(() => this.build(type, query, period, now, this.rowLimit), query.archive);
  }

  /**
   * Отчёт для документа PDF (шаги 142–143): тот же отчёт с лимитом строк PDF —
   * сверх лимита `reports.tooLarge`, а не обрезанный документ. Лимитер охватывает
   * только расчёт; `render` (сборка PDF и регистрация документа) — после него, в
   * очереди пула фоновых потоков (ADR-0050, п. 7): пока PDF одного оператора
   * собирается на другом ядре, следующий отчёт уже считается.
   */
  async document<T>(
    type: ReportType,
    query: ReportQueryDto,
    render: (result: ReportResult) => Promise<T>,
    now: Date = this.clock(),
    { bypassLimiter = false }: { readonly bypassLimiter?: boolean } = {},
  ): Promise<T> {
    const period = this.period(type, query, now);
    const work = async () => {
      const result = await this.build(type, query, period, now, this.pdfRowLimit);
      if (result.truncated) throw new AppException('reports.tooLarge', { maxRows: this.pdfRowLimit });
      return result;
    };
    // Эвакуационный список при пожаре (шаг 168) не ждёт табеля в очереди: запрос лёгкий.
    return render(await this.limited(work, query.archive, bypassLimiter));
  }

  private async limited<T>(work: () => Promise<T>, includeArchive: boolean, bypassLimiter = false): Promise<T> {
    try {
      return await (bypassLimiter ? work() : this.limiter.run(work));
    } catch (error) {
      if (isQueryCanceled(error)) {
        // С архивом — тот же код, но 120 с и `archive: 1`: клиент подскажет сузить период.
        const params: ErrorParams = includeArchive
          ? { seconds: ARCHIVE_STATEMENT_TIMEOUT_SECONDS, archive: 1 }
          : { seconds: STATEMENT_TIMEOUT_SECONDS };
        throw new AppException('reports.timeout', params, { cause: error });
      }
      throw error;
    }
  }

  /**
   * Период в поясе сервера (нет в запросе — `defaultPeriod` каталога); длина
   * проверяется до очереди и транзакции. Отчёт без поля `period` (присутствие, шаг 145) — «сейчас»: параметры периода
   * не проверяются, в контекст уходит сегодняшний день, отчёт его не читает.
   */
  private period(type: ReportType, query: ReportQueryDto, now: Date): ResolvedReportPeriod {
    const meta = REPORT_CATALOG[type];
    // Галочка — только у отчётов с периодом в прошлом (ADR-0047, п. 17): «сейчас» архив не задевает.
    if (query.archive && !meta.archivable) {
      throw new AppException('common.validation', undefined, { fieldErrors: { archive: REPORT_ARCHIVE_UNSUPPORTED } });
    }
    if (!hasPeriod(type)) return resolveReportPeriod({ period: 'today' }, now, this.timeZone);
    // Без периода в запросе — умолчание отчёта: табелю — этот месяц (шаг 154).
    const period = resolveReportPeriod({ ...query, period: query.period ?? meta.defaultPeriod }, now, this.timeZone);
    if (reportPeriodDays(period) > meta.maxPeriodDays) {
      const params = { maxDays: meta.maxPeriodDays };
      throw new AppException('reports.periodTooLong', params, {
        fieldErrors: { period: formatErrorMessage('reports.periodTooLong', params) },
      });
    }
    return period;
  }

  private build(
    type: ReportType,
    query: ReportQueryDto,
    period: ResolvedReportPeriod,
    now: Date,
    rowLimit: number,
  ): Promise<ReportResult> {
    const includeArchive = query.archive;
    const eventsSource = eventsSourceSql(includeArchive);
    // Граница — из памяти, до транзакции: перенос месяца посреди отчёта её не сдвинет.
    const archiveBoundary = this.archive.boundary();
    const statementTimeout = Prisma.raw(
      `'${includeArchive ? ARCHIVE_STATEMENT_TIMEOUT_SECONDS : STATEMENT_TIMEOUT_SECONDS}s'`,
    );

    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        await tx.$executeRaw`SET LOCAL statement_timeout = ${statementTimeout}`;
        // Один отчёт за раз (ReportLimiter): дать его сортировкам ограниченный бюджет памяти,
        // чтобы тяжёлый табель не вытеснял приём событий на Orange Pi.
        await tx.$executeRaw`SET LOCAL work_mem = ${Prisma.raw(`'${this.reportWorkMem}'`)};`;

        const departmentIds =
          query.departments && query.includeNested
            ? await this.departments.findSubtreeIdsMany(tx, query.departments)
            : query.departments;
        const subtitle = [
          ...(hasPeriod(type) ? [REPORT_MESSAGES.periodLine(period.from, period.to)] : []),
          ...(await this.scopeLines(tx, query)),
          // Общий подзаголовок — и на экране, и в PDF, и в документе (шаг 143).
          ...(includeArchive ? [REPORT_MESSAGES.subtitleWithArchive] : []),
        ];

        const result = await this.definitions[type].run({
          tx,
          period,
          includeArchive,
          eventsSource,
          archiveBoundary,
          scope: {
            source: eventsSource,
            from: period.fromInstant,
            to: period.toInstant,
            personaIds: query.personas,
            departmentIds,
            territoryIds: query.territories,
            deviceIds: query.devices,
          },
          query,
          timeZone: this.timeZone,
          now,
          rowLimit,
          subtitle,
        });
        const warning = this.archiveWarning(type, includeArchive, archiveBoundary, period);
        return warning ? { ...result, notes: [warning, ...result.notes] } : result;
      },
      {
        timeout: includeArchive ? ARCHIVE_TRANSACTION_TIMEOUT_MS : TRANSACTION_TIMEOUT_MS,
        maxWait: TRANSACTION_MAX_WAIT_MS,
      },
    );
  }

  /**
   * Молча неполного отчёта не бывает (ADR-0047, п. 17): период начинается раньше
   * границы архива, а галочки нет — примечание с границей. Граница — начало месяца
   * по UTC; в поясе восточнее UTC это не полночь, и время показывается
   * («01.03.2023 03:00»): первые часы месяца лежат в архиве («Следствия»).
   */
  private archiveWarning(
    type: ReportType,
    includeArchive: boolean,
    boundary: Date | null,
    period: ResolvedReportPeriod,
  ): ReportNote | null {
    if (!REPORT_CATALOG[type].archivable || includeArchive || boundary === null) return null;
    if (period.fromInstant >= boundary) return null;
    return {
      tone: 'warning',
      text: REPORT_MESSAGES.archiveNotIncluded(archiveBoundaryText(boundary, this.timeZone)),
      kind: 'archiveNotIncluded',
    };
  }

  /**
   * Строки области в подзаголовке — по заданным фильтрам, в порядке запроса.
   * Имя, которого уже нет (удалённая дверь), пропускается; сотрудники и зоны —
   * включая удалённых и скрытых: отчёт бывает за прошлое.
   */
  private async scopeLines(tx: TransactionClient, query: ReportQueryDto): Promise<string[]> {
    const lines: string[] = [];
    const ordered = <K>(ids: readonly K[], names: ReadonlyMap<K, string>) =>
      ids.flatMap((id) => names.get(id) ?? []);

    if (query.departments) {
      const names = ordered(query.departments, await this.departments.findNamesByIds(tx, query.departments));
      if (names.length > 0) lines.push(REPORT_MESSAGES.scope.departments(names, query.includeNested));
    }
    if (query.personas) {
      const found = await this.personas.findNamesByIdsIncludingDeleted(tx, query.personas);
      const names = ordered(query.personas, new Map([...found].map(([id, persona]) => [id, personaFullName(persona)])));
      if (names.length > 0) lines.push(REPORT_MESSAGES.scope.personas(names));
    }
    if (query.territories) {
      const found = await this.territories.findNamesByIdsIncludingDeleted(tx, query.territories);
      const names = ordered(
        query.territories,
        new Map(
          [...found].map(([id, zone]) => [id, zone.deleted ? REPORT_MESSAGES.hiddenTerritory(zone.name) : zone.name]),
        ),
      );
      if (names.length > 0) lines.push(REPORT_MESSAGES.scope.territories(names));
    }
    if (query.devices) {
      const names = ordered(query.devices, await this.devices.findNamesByIds(tx, query.devices));
      if (names.length > 0) lines.push(REPORT_MESSAGES.scope.devices(names));
    }
    return lines;
  }
}

/** «01.03.2023», а если граница в поясе сервера не полночь — «01.03.2023 03:00». */
export function archiveBoundaryText(boundary: Date, timeZone: string): string {
  const date = dateOnlyToDots(zonedDateString(boundary, timeZone));
  const minute = zonedMinuteOfDay(boundary, timeZone);
  return minute === 0 ? date : `${date} ${formatTimeOfDay(minute)}`;
}

/** Отчёт с периодом — в его форме есть поле `period`; без него — снимок «сейчас». */
function hasPeriod(type: ReportType): boolean {
  return (REPORT_CATALOG[type].fields as readonly string[]).includes('period');
}
