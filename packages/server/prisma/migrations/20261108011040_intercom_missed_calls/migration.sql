-- Пропущенные вызовы домофона (шаг 217, ADR-0042, п. 6). Код приложения строки только добавляет
-- (AGENTS.md, запрет 4). Снимок звонящего — файл на диске, не в базе.

-- CreateTable
CREATE TABLE "intercom_missed_calls" (
    "id" UUID NOT NULL,
    "occurred_at" TIMESTAMP(3) NOT NULL,
    "device_id" UUID,
    "device_name_snapshot" TEXT NOT NULL,
    "number_id" UUID,
    "number_snapshot" VARCHAR(4) NOT NULL,
    "number_name_snapshot" TEXT NOT NULL,
    "origin" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "ring_seconds" SMALLINT NOT NULL,
    "has_snapshot" BOOLEAN NOT NULL,

    CONSTRAINT "intercom_missed_calls_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "intercom_missed_call_recipients" (
    "missed_call_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,

    CONSTRAINT "intercom_missed_call_recipients_pkey" PRIMARY KEY ("missed_call_id","user_id")
);

-- CreateIndex
CREATE INDEX "intercom_missed_calls_occurred_at_idx" ON "intercom_missed_calls"("occurred_at");

-- CreateIndex
CREATE INDEX "intercom_missed_calls_device_id_idx" ON "intercom_missed_calls"("device_id");

-- CreateIndex
CREATE INDEX "intercom_missed_calls_number_id_idx" ON "intercom_missed_calls"("number_id");

-- CreateIndex
CREATE INDEX "intercom_missed_call_recipients_user_id_idx" ON "intercom_missed_call_recipients"("user_id");

-- AddForeignKey
ALTER TABLE "intercom_missed_calls" ADD CONSTRAINT "intercom_missed_calls_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "intercom_missed_calls" ADD CONSTRAINT "intercom_missed_calls_number_id_fkey" FOREIGN KEY ("number_id") REFERENCES "intercom_numbers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "intercom_missed_call_recipients" ADD CONSTRAINT "intercom_missed_call_recipients_missed_call_id_fkey" FOREIGN KEY ("missed_call_id") REFERENCES "intercom_missed_calls"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "intercom_missed_call_recipients" ADD CONSTRAINT "intercom_missed_call_recipients_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "intercom_missed_calls"
  ADD CONSTRAINT "intercom_missed_calls_origin" CHECK (origin IN ('sip', 'center'));

-- INTERCOM_CALL_MISS_REASONS (shared/intercom/calls.ts).
ALTER TABLE "intercom_missed_calls"
  ADD CONSTRAINT "intercom_missed_calls_reason" CHECK (reason IN ('noAnswer', 'unavailable', 'allDeclined', 'cancelled'));

ALTER TABLE "intercom_missed_calls"
  ADD CONSTRAINT "intercom_missed_calls_ring_seconds" CHECK (ring_seconds >= 0);

-- Пусто — у «Центра» не было номера; иначе номер справочника (1–4 цифры без ведущего нуля).
ALTER TABLE "intercom_missed_calls"
  ADD CONSTRAINT "intercom_missed_calls_number_snapshot" CHECK (number_snapshot = '' OR number_snapshot ~ '^[1-9][0-9]{0,3}$');
