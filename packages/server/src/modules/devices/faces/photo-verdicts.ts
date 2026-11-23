import { Inject, Injectable, Logger } from '@nestjs/common';
import { UI_MESSAGES, faceRejectReasonOf, isFaceDiscardReason, personaFullName } from '@reflex/shared';
import { DomainEventsService } from '../../../common/events/domain-events.service';
import { OUTBOX_POKER, type OutboxPoker } from '../../../common/events/outbox-poker';
import { withDomainEvents } from '../../../common/events/with-domain-events';
import { PrismaService } from '../../../database/prisma.service';
import type { PrismaLike } from '../../../database/transaction.types';
import { AuditWriter } from '../../audit/audit.writer';
import { PersonaHistoryWriter } from '../../personas/history/persona-history.writer';
import { PersonasRepository } from '../../personas/personas.repository';
import { PersonaPhotosRepository } from '../../personas/photo/persona-photos.repository';
import { PhotoFiles } from '../../personas/photo/photo-files';

/** A face the terminal wrote: the photo it was made of. */
export type AcceptedFace = { readonly personaId: string; readonly sha256: string };

/** A face the terminal refused (class a on `FDSetUp`): the photo, and the terminal's code. */
export type RejectedFace = { readonly personaId: string; readonly sha256: string; readonly code: string | null };

/**
 * More plain refusals than this in one round are not believed: a terminal
 * that suddenly finds no face on dozens of photos is more likely broken (a
 * firmware fault, a face library in a bad state, our own request) than shown
 * dozens of bad photos — and a deletion cannot be undone. Such a round only
 * marks the photos; the operator sees them under «Фото: не подходит».
 */
export const MASS_DISCARD_LIMIT = 20;

/**
 * What the terminals said about a photo — written by the sync, never by the
 * operator: the verdict is the terminal's, the system only keeps it.
 *
 * - Accepted — in the executor's own transaction of the applied state: one
 *   UPDATE at most per photo (only `unchecked` turns), and no journal entry —
 *   a photo that fits is what is expected, an entry per photo of a first fill
 *   would be thousands of writes to the SD card saying nothing.
 * - Refused plainly (`FACE_DISCARD_REASONS`: no face, a face too small or
 *   blurred) — the photo is deleted: it is of no use for passing by face, and
 *   «rejected wins» (ADR-0019, п. 67) would keep it off every terminal anyway.
 *   The reason stays in `persona_photo_discards` for the card, the journal
 *   gets `persona.photoDiscarded`; the deletion is a change of the person, so
 *   the sync removes the face from the terminals that took it.
 * - Refused otherwise (code not recognised, «unreadable», «too large» — about
 *   the file we prepare and send ourselves), by a person in the bin, or in a
 *   round with too many refusals — only marked `rejected` with
 *   `persona.photoRejected`: the fault may be ours, the photo is kept.
 *
 * Both after the round, in a transaction of their own through
 * `withDomainEvents` (they write the journal). Once per file: the same photo
 * refused again (another terminal, a retry) is already marked or gone —
 * nothing is written a second time. A plain refusal of an already marked
 * photo deletes it.
 */
@Injectable()
export class PhotoVerdicts {
  private readonly logger = new Logger(PhotoVerdicts.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly photos: PersonaPhotosRepository,
    private readonly files: PhotoFiles,
    private readonly personas: PersonasRepository,
    private readonly audit: AuditWriter,
    private readonly history: PersonaHistoryWriter,
    private readonly domainEvents: DomainEventsService,
    @Inject(OUTBOX_POKER) private readonly outbox: OutboxPoker,
  ) {}

  /** Inside the caller's transaction — the one recording the faces as applied. */
  async accept(db: PrismaLike, faces: readonly AcceptedFace[], at: Date = new Date()): Promise<void> {
    for (const face of faces) await this.photos.markAccepted(db, face.personaId, face.sha256, at);
  }

  /**
   * After the round, out of the device's lane.
   *
   * @returns how many photos were marked or deleted now — the entries written.
   */
  async reject(device: { readonly id: string; readonly name: string }, faces: readonly RejectedFace[]): Promise<number> {
    if (faces.length === 0) return 0;
    const at = new Date();
    const plain = faces.filter((face) => isFaceDiscardReason(faceRejectReasonOf(face.code))).length;
    const mayDiscard = plain <= MASS_DISCARD_LIMIT;
    if (!mayDiscard) {
      this.logger.warn(`Device ${device.id} refused ${plain} photos in one round — not deleting, marking only`);
    }

    const { written, released } = await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
      let written = 0;
      const released: string[] = [];
      for (const face of faces) {
        const reason = faceRejectReasonOf(face.code);
        const rejection = { reason, code: face.code, deviceId: device.id, deviceName: device.name, at };
        // Active only: a person in the bin may come back (step 78) — with the photo.
        const persona = await this.personas.findById(tx, face.personaId);
        const discard = persona !== null && mayDiscard && isFaceDiscardReason(reason);
        const changed = discard
          ? await this.photos.discard(tx, face.personaId, face.sha256, { ...rejection, reason })
          : await this.photos.markRejected(tx, face.personaId, face.sha256, rejection);
        if (!changed || persona === null) continue;
        if (discard) released.push(face.sha256);

        const type = discard ? 'persona.photoDiscarded' : 'persona.photoRejected';
        const fio = personaFullName(persona);
        await this.audit.write(tx, {
          type,
          actor: null,
          target: { persona: { id: persona.id, fio }, device: { id: device.id, name: device.name } },
          params: { fio, name: device.name, reason: UI_MESSAGES.photoCheck.reasons[reason] },
        });
        await this.history.write(tx, { personaId: persona.id, type, actor: null });
        written += 1;
      }
      return { result: { written, released } };
    });

    for (const sha256 of new Set(released)) await this.files.release(sha256);
    // Ids and counts only (AGENTS.md, «Устройства», п. 1): no names, no bodies.
    if (written > 0) {
      this.logger.log(`Device ${device.id} refused ${written} photo(s): ${released.length} deleted, the rest marked`);
    }
    return written;
  }
}
