import { Injectable } from '@nestjs/common';
import type { PersonaPin } from '../../../../generated/prisma/client';
import type { PrismaLike } from '../../../database/transaction.types';
import type { EncryptedPin } from './pin-cipher';

/** Единственный slot пин-кода — CHECK (slot = 1) в миграции persona_pins. */
const PIN_SLOT = 1;

/**
 * Пин-коды сотрудников (шаг 67). Один на сотрудника (slot = 1 + unique) и
 * уникальность пина (unique по lookup_hmac) держит БД.
 *
 * Сюда никогда не приходит сам пин — только шифртекст, отпечаток ключа и
 * HMAC. Иначе при ошибке Prisma аргументы запроса с пином могли бы оказаться
 * в логе (запрет №6 в AGENTS.md).
 */
@Injectable()
export class PersonaPinsRepository {
  async findByLookup(db: PrismaLike, lookupHmac: string): Promise<PersonaPin | null> {
    return db.personaPin.findUnique({ where: { lookupHmac } });
  }

  /** Установить или заменить пин сотрудника; `setAt` — момент текущей установки. */
  async upsert(db: PrismaLike, personaId: string, encrypted: EncryptedPin, lookupHmac: string): Promise<void> {
    const data = {
      cipherNonce: new Uint8Array(encrypted.nonce),
      cipherText: new Uint8Array(encrypted.ciphertext),
      cipherTag: new Uint8Array(encrypted.tag),
      keyId: encrypted.keyId,
      lookupHmac,
      setAt: new Date(),
    };
    await db.personaPin.upsert({
      where: { personaId_slot: { personaId, slot: PIN_SLOT } },
      create: { personaId, slot: PIN_SLOT, ...data },
      update: data,
    });
  }

  /** Удаляет пин сотрудника; `true`, если он был. */
  async deleteForPersona(db: PrismaLike, personaId: string): Promise<boolean> {
    const { count } = await db.personaPin.deleteMany({ where: { personaId } });
    return count > 0;
  }

  /**
   * У кого из сотрудников есть пин (удаление пачкой, шаг 76). Только
   * personaId: шифртекст для отзыва не нужен, а незачем читать — незачем и держать в памяти.
   */
  async findPersonaIdsWithPin(db: PrismaLike, personaIds: readonly string[]): Promise<string[]> {
    const rows = await db.personaPin.findMany({
      where: { personaId: { in: [...personaIds] } },
      select: { personaId: true },
      orderBy: { personaId: 'asc' },
    });
    return rows.map((row) => row.personaId);
  }

  async deleteForPersonas(db: PrismaLike, personaIds: readonly string[]): Promise<void> {
    await db.personaPin.deleteMany({ where: { personaId: { in: [...personaIds] } } });
  }

  /**
   * Шифртексты пинов этих сотрудников — для выгрузки на терминал (шаг 115,
   * `TerminalPins`). Только шифртекст: расшифровывает вызывающий, в момент
   * отправки. Сотрудник без пина в ответе отсутствует.
   */
  async findEncryptedByPersonaIds(db: PrismaLike, personaIds: readonly string[]): Promise<Map<string, EncryptedPin>> {
    if (personaIds.length === 0) return new Map();
    const rows = await db.personaPin.findMany({
      where: { personaId: { in: [...new Set(personaIds)] } },
      select: { personaId: true, cipherNonce: true, cipherText: true, cipherTag: true, keyId: true },
    });
    return new Map(
      rows.map((row) => [
        row.personaId,
        { nonce: row.cipherNonce, ciphertext: row.cipherText, tag: row.cipherTag, keyId: row.keyId },
      ]),
    );
  }

  /** Сколько пинов зашифровано не текущим ключом — проверка при старте (PinKeyCheckService). */
  async countWithOtherKey(db: PrismaLike, keyId: string): Promise<number> {
    return db.personaPin.count({ where: { keyId: { not: keyId } } });
  }
}
