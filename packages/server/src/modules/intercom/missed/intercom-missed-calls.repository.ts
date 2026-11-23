import { Injectable } from '@nestjs/common';
import type { IntercomCallMissReason, IntercomCallOrigin } from '@reflex/shared';
import type { PrismaLike } from '../../../database/transaction.types';

export interface NewMissedCall {
  id: string;
  occurredAt: Date;
  deviceId: string;
  deviceName: string;
  /** `null` — у «Центра» не было номера. */
  numberId: string | null;
  number: string;
  numberName: string;
  origin: IntercomCallOrigin;
  reason: IntercomCallMissReason;
  ringSeconds: number;
  hasSnapshot: boolean;
  recipientIds: readonly string[];
}

export interface StoredMissedCall {
  id: string;
  occurredAt: Date;
  deviceId: string | null;
  deviceNameSnapshot: string;
  numberId: string | null;
  numberSnapshot: string;
  numberNameSnapshot: string;
  origin: string;
  reason: string;
  ringSeconds: number;
  hasSnapshot: boolean;
}

const SELECT = {
  id: true,
  occurredAt: true,
  deviceId: true,
  deviceNameSnapshot: true,
  numberId: true,
  numberSnapshot: true,
  numberNameSnapshot: true,
  origin: true,
  reason: true,
  ringSeconds: true,
  hasSnapshot: true,
} as const;

/** Пропущенные вызовы (шаг 217). Только INSERT и чтение (AGENTS.md, запрет 4). */
@Injectable()
export class IntercomMissedCallsRepository {
  /**
   * Звать внутри транзакции аудита. Устройство, номер или учётная запись могли
   * исчезнуть, пока вызов звонил: ссылка на них не пишется, снимки имён остаются —
   * иначе FK уронил бы и запись журнала.
   */
  async insert(tx: PrismaLike, call: NewMissedCall): Promise<void> {
    const [device, number, users] = await Promise.all([
      tx.device.findUnique({ where: { id: call.deviceId }, select: { id: true } }),
      call.numberId ? tx.intercomNumber.findUnique({ where: { id: call.numberId }, select: { id: true } }) : null,
      call.recipientIds.length > 0
        ? tx.user.findMany({ where: { id: { in: [...call.recipientIds] } }, select: { id: true } })
        : [],
    ]);
    await tx.intercomMissedCall.create({
      data: {
        id: call.id,
        occurredAt: call.occurredAt,
        deviceId: device?.id ?? null,
        deviceNameSnapshot: call.deviceName,
        numberId: number?.id ?? null,
        numberSnapshot: call.number,
        numberNameSnapshot: call.numberName,
        origin: call.origin,
        reason: call.reason,
        ringSeconds: call.ringSeconds,
        hasSnapshot: call.hasSnapshot,
      },
    });
    if (users.length > 0) {
      await tx.intercomMissedCallRecipient.createMany({
        data: users.map((user) => ({ missedCallId: call.id, userId: user.id })),
      });
    }
  }

  /** Новые сверху. `userId` — только где он адресат; `null` — все (администратор). */
  list(db: PrismaLike, options: { userId: string | null; since: Date; limit: number }): Promise<StoredMissedCall[]> {
    return db.intercomMissedCall.findMany({
      where: {
        occurredAt: { gte: options.since },
        ...(options.userId === null ? {} : { recipients: { some: { userId: options.userId } } }),
      },
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      take: options.limit,
      select: SELECT,
    });
  }

  /** Строка и адресат ли пользователь — для снимка. */
  async findForUser(db: PrismaLike, id: string, userId: string): Promise<{ call: StoredMissedCall; recipient: boolean } | null> {
    const row = await db.intercomMissedCall.findUnique({
      where: { id },
      select: { ...SELECT, recipients: { where: { userId }, select: { userId: true } } },
    });
    if (!row) return null;
    const { recipients, ...call } = row;
    return { call, recipient: recipients.length > 0 };
  }

  /** Со снимком — для ссылок журнала: одна выборка на страницу. */
  findWithSnapshot(db: PrismaLike, ids: readonly string[]): Promise<Array<{ id: string; occurredAt: Date }>> {
    if (ids.length === 0) return Promise.resolve([]);
    return db.intercomMissedCall.findMany({
      where: { id: { in: [...ids] }, hasSnapshot: true },
      select: { id: true, occurredAt: true },
    });
  }
}
