-- CreateTable
CREATE TABLE "persona_changes" (
    "id" BIGSERIAL NOT NULL,
    "persona_id" UUID NOT NULL,
    "occurred_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "type" TEXT NOT NULL,
    "actor_user_id" UUID,
    "actor_name_snapshot" TEXT,
    "actor_login_snapshot" TEXT,
    "identifier_value" TEXT,
    "last_name_before" TEXT,
    "last_name_after" TEXT,
    "first_name_before" TEXT,
    "first_name_after" TEXT,
    "middle_name_before" TEXT,
    "middle_name_after" TEXT,
    "personnel_number_before" TEXT,
    "personnel_number_after" TEXT,
    "department_before" TEXT,
    "department_after" TEXT,
    "position_before" TEXT,
    "position_after" TEXT,
    "access_group_before" TEXT,
    "access_group_after" TEXT,
    "phone_before" TEXT,
    "phone_after" TEXT,
    "note_before" TEXT,
    "note_after" TEXT,
    "valid_from_before" DATE,
    "valid_from_after" DATE,
    "valid_until_before" DATE,
    "valid_until_after" DATE,

    CONSTRAINT "persona_changes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "persona_changes_persona_id_id_idx" ON "persona_changes"("persona_id", "id" DESC);

-- AddForeignKey
ALTER TABLE "persona_changes" ADD CONSTRAINT "persona_changes_persona_id_fkey" FOREIGN KEY ("persona_id") REFERENCES "personas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "persona_changes" ADD CONSTRAINT "persona_changes_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Пин-код не попадает в историю ни в каком виде (запрет №6 в AGENTS.md):
-- у записей о пине значения нет и быть не может.
ALTER TABLE "persona_changes" ADD CONSTRAINT "persona_changes_pin_without_value"
  CHECK ("type" NOT IN ('persona.pinSet', 'persona.pinCleared') OR "identifier_value" IS NULL);

-- Запись о карте или автономере без номера бесполезна: по ней не понять, что выдали.
ALTER TABLE "persona_changes" ADD CONSTRAINT "persona_changes_identifier_has_value"
  CHECK ("type" NOT IN ('persona.cardAssigned', 'persona.cardRevoked', 'persona.plateAssigned', 'persona.plateRevoked')
         OR "identifier_value" IS NOT NULL);
