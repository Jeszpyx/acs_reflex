import { Injectable } from '@nestjs/common';
import type { PlacementDirection, PlacementForMovement } from '@reflex/shared';
import type { DeviceEventCursor, Prisma } from '../../../../generated/prisma/client';
import type { PrismaLike } from '../../../database/transaction.types';

/** The cursor as ingestion expects to find it — every move is conditional on it. */
export type CursorPosition = { epoch: number; lastSerialNo: bigint };

/**
 * A terminal event as ingestion writes it: no `type` (ADR-0023, п. 1) and
 * the fields CHECK events_kind requires of such a row.
 */
export type TerminalEventRow = Prisma.EventCreateManyInput & {
  type?: null;
  deviceId: string;
  serialNo: bigint;
  deviceNameSnapshot: string;
  major: number;
  minor: number;
  receivedAt: Date;
  /** Direction by the door's placement (ADR-0025, п. 5); both null — none. */
  fromTerritoryId: number | null;
  toTerritoryId: number | null;
};

/**
 * «Card not registered» (0x5/0x09): the terminal read a card it does not know —
 * the fallback of the card capture (step 124; stage2 plan, «Снятие фото и карты
 * терминалом»).
 */
const UNKNOWN_CARD = { major: 0x5, minor: 0x09 } as const;

/**
 * `device_event_cursors` and the terminal events in the journal `events`
 * (step 100; ADR-0016, ADR-0023).
 *
 * The journal is written by INSERT only (AGENTS.md, «Устройства», п. 6):
 * there is no method here that could change or delete a row.
 *
 * Cursor moves are conditional updates on the position the caller read
 * (`false` — someone moved it meanwhile: a replacement began a new epoch).
 * Ingestion of a device runs one at a time in this process, so a miss is
 * rare, and the page transaction is rolled back with its rows.
 *
 * Methods take `PrismaLike` first: the transaction belongs to the caller
 * (docs/PATTERNS.md, «Транзакции и аудит»).
 */
@Injectable()
export class DeviceEventsRepository {
  async findCursor(db: PrismaLike, deviceId: string): Promise<DeviceEventCursor | null> {
    return db.deviceEventCursor.findUnique({ where: { deviceId } });
  }

  /**
   * The first cursor of an adopted device: after the terminal's latest event,
   * history is not loaded (stage2 plan, «Принятие устройства»). `false` — a
   * cursor already exists.
   */
  async createCursor(db: PrismaLike, deviceId: string, lastSerialNo: bigint): Promise<boolean> {
    const { count } = await db.deviceEventCursor.createMany({ data: [{ deviceId, lastSerialNo }], skipDuplicates: true });
    return count === 1;
  }

  /**
   * Принятие «Оставить сотрудников системы» известного терминала (шаг 221,
   * ADR-0044, п. 14): курсор продолжает с последнего удаления — проходы, пока
   * терминала не было в системе, дочитает обычный приём. `catchUpUntil` —
   * последнее событие терминала при принятии: до него проходы засчитываются
   * сотруднику только при совпавшем ФИО, а сброшенный журнал до него не
   * читается (`beginResetEpoch`). `false` — курсор уже есть (эпоху открыл
   * карантин замены), он не трогается.
   */
  async continueCursor(
    db: PrismaLike,
    deviceId: string,
    from: { lastSerialNo: bigint; lastEventAt: Date | null; catchUpUntil: bigint },
  ): Promise<boolean> {
    const { count } = await db.deviceEventCursor.createMany({
      data: [
        {
          deviceId,
          epoch: 1,
          lastSerialNo: from.lastSerialNo,
          lastEventAt: from.lastEventAt,
          resumeFrom: null,
          catchUpUntilSerialNo: from.catchUpUntil,
        },
      ],
      skipDuplicates: true,
    });
    return count === 1;
  }

  async moveCursor(
    db: PrismaLike,
    deviceId: string,
    expected: CursorPosition,
    next: { lastSerialNo: bigint; lastEventAt?: Date; catchUpDone?: boolean },
  ): Promise<boolean> {
    const { count } = await db.deviceEventCursor.updateMany({
      where: { deviceId, epoch: expected.epoch, lastSerialNo: expected.lastSerialNo },
      data: {
        lastSerialNo: next.lastSerialNo,
        ...(next.lastEventAt && { lastEventAt: next.lastEventAt }),
        resumeFrom: null,
        ...(next.catchUpDone && { catchUpUntilSerialNo: null }),
      },
    });
    return count === 1;
  }

  /**
   * The terminal's log was reset: numbering starts over in a new epoch. During
   * the catch-up of a known terminal (step 221) — at its border, not at 0: the
   * reset happened while the terminal was out of the system, whatever its log
   * holds up to the adoption may be another site's, nothing of it is loaded.
   */
  async beginResetEpoch(db: PrismaLike, deviceId: string, expected: CursorPosition, startAt = 0n): Promise<boolean> {
    const { count } = await db.deviceEventCursor.updateMany({
      where: { deviceId, epoch: expected.epoch, lastSerialNo: expected.lastSerialNo },
      data: { epoch: { increment: 1 }, lastSerialNo: startAt, resumeFrom: null, catchUpUntilSerialNo: null },
    });
    return count === 1;
  }

  /**
   * Another terminal answers for the device (quarantine, step 94): its
   * numbering says nothing about the old one's. A new epoch that resumes by
   * TIME from `detectedAt` — passages on the new terminal before the
   * operator confirms it are not lost (stage2 plan, «Подтверждённая замена»).
   * Written in the quarantine's own transaction. A device never read yet gets
   * its first cursor this way.
   */
  async beginReplacementEpoch(db: PrismaLike, deviceId: string, detectedAt: Date): Promise<void> {
    await db.deviceEventCursor.upsert({
      where: { deviceId },
      create: { deviceId, resumeFrom: detectedAt },
      update: { epoch: { increment: 1 }, lastSerialNo: 0n, resumeFrom: detectedAt, catchUpUntilSerialNo: null },
    });
  }

  /**
   * The door's placement as it is now (ADR-0025, п. 4): one row of `devices`,
   * read once per page. `null` — the device is gone.
   */
  async findPlacement(db: PrismaLike, deviceId: string): Promise<PlacementForMovement | null> {
    const row = await db.device.findUnique({
      where: { id: deviceId },
      select: { territoryId: true, outerTerritoryId: true, terminalDirection: true, buttonDirection: true },
    });
    if (row === null) return null;
    // CHECK devices_placement keeps the directions to 'in' / 'out'.
    return {
      territoryId: row.territoryId,
      outerTerritoryId: row.outerTerritoryId,
      terminalDirection: row.terminalDirection as PlacementDirection | null,
      buttonDirection: row.buttonDirection as PlacementDirection | null,
    };
  }

  /**
   * Rows already there (the same page read twice) are skipped by the unique
   * key (device_id, occurred_at, serial_no) — ADR-0023, п. 4.
   */
  async insertEvents(db: PrismaLike, rows: readonly TerminalEventRow[]): Promise<number> {
    if (rows.length === 0) return 0;
    const { count } = await db.event.createMany({ data: [...rows], skipDuplicates: true });
    return count;
  }

  /**
   * Late events of a month already in the archive (step 234, ADR-0047, п. 13):
   * into `events_archive`, still INSERT only, deduplicated by the same unique
   * key. The archive has no id default — the ids come from the `events`
   * sequence, so `(occurred_at, id)` stays one numbering for the journal with
   * its archive (the feed reads through both, step 237). A duplicate skipped
   * leaves a gap in the numbers, as in `events`.
   */
  async insertArchivedEvents(db: PrismaLike, rows: readonly TerminalEventRow[]): Promise<number> {
    if (rows.length === 0) return 0;
    const ids = await db.$queryRaw<Array<{ id: bigint }>>`
      SELECT nextval(pg_get_serial_sequence(current_schema() || '.events', 'id')) AS id
      FROM generate_series(1, ${rows.length}::int)
    `;
    const data = rows.map((row, i) => ({ ...row, id: ids[i]!.id }));
    const { count } = await db.eventArchive.createMany({ data, skipDuplicates: true });
    return count;
  }

  /**
   * Refusals of unknown cards since `occurredSince`, newest first (step 124).
   * Bounded by the partition key and the primary key; one card presented many
   * times is many rows — the caller keeps the newest.
   */
  async findRecentUnknownCards(
    db: PrismaLike,
    window: { readonly occurredSince: Date; readonly limit: number },
  ): Promise<Array<{ cardNo: string; deviceId: string; deviceNameSnapshot: string; occurredAt: Date }>> {
    const rows = await db.event.findMany({
      where: { occurredAt: { gte: window.occurredSince }, type: null, ...UNKNOWN_CARD, cardNo: { not: null } },
      select: { cardNo: true, deviceId: true, deviceNameSnapshot: true, occurredAt: true },
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      take: window.limit,
    });
    // A terminal event always has its device and snapshot (CHECK events_kind); the card — by the filter.
    return rows.map((row) => ({
      cardNo: row.cardNo!,
      deviceId: row.deviceId!,
      deviceNameSnapshot: row.deviceNameSnapshot!,
      occurredAt: row.occurredAt,
    }));
  }
}
