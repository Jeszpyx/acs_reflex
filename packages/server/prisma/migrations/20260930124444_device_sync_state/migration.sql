-- CreateTable
CREATE TABLE "device_templates" (
    "device_id" UUID NOT NULL,
    "template_no" INTEGER NOT NULL,
    "access_group_id" UUID,
    "state" TEXT NOT NULL DEFAULT 'active',
    "applied_hash" TEXT,

    CONSTRAINT "device_templates_pkey" PRIMARY KEY ("device_id","template_no")
);

-- CreateTable
CREATE TABLE "device_personas" (
    "device_id" UUID NOT NULL,
    "persona_id" UUID NOT NULL,
    "applied_user_hash" TEXT,
    "applied_cards_hash" TEXT,
    "applied_face_key" TEXT,
    "applied_template_no" INTEGER,
    "error_class" TEXT,
    "error_code" TEXT,
    "error_text" TEXT,
    "error_input_hash" TEXT,
    "retry_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "device_personas_pkey" PRIMARY KEY ("device_id","persona_id")
);

-- CreateIndex
CREATE INDEX "device_templates_access_group_id_idx" ON "device_templates"("access_group_id");

-- CreateIndex
CREATE UNIQUE INDEX "device_templates_device_id_access_group_id_key" ON "device_templates"("device_id", "access_group_id");

-- CreateIndex
CREATE INDEX "device_personas_persona_id_idx" ON "device_personas"("persona_id");

-- AddForeignKey
ALTER TABLE "device_templates" ADD CONSTRAINT "device_templates_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_templates" ADD CONSTRAINT "device_templates_access_group_id_fkey" FOREIGN KEY ("access_group_id") REFERENCES "access_groups"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_personas" ADD CONSTRAINT "device_personas_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_personas" ADD CONSTRAINT "device_personas_persona_id_fkey" FOREIGN KEY ("persona_id") REFERENCES "personas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_personas" ADD CONSTRAINT "device_personas_device_id_applied_template_no_fkey" FOREIGN KEY ("device_id", "applied_template_no") REFERENCES "device_templates"("device_id", "template_no") ON DELETE NO ACTION ON UPDATE CASCADE;

-- Ручная часть (шаг 106): Prisma не описывает CHECK.

-- Номер шаблона — положительный. Диапазон конкретного терминала (device_capabilities)
-- CHECK проверить не может — это другая таблица, а триггеров в проекте нет
-- (AGENTS.md, «Устройства», п. 8); его держит аллокатор.
ALTER TABLE "device_templates" ADD CONSTRAINT "device_templates_template_no_positive" CHECK ("template_no" > 0);
ALTER TABLE "device_templates" ADD CONSTRAINT "device_templates_state" CHECK ("state" IN ('active', 'retiring'));
-- Нет CHECK «active ⇒ группа задана»: удаление группы обнуляет ссылку (SET NULL)
-- у действующей строки, и такой CHECK запретил бы удалять группу. Строку без
-- группы выводит аллокатор в следующем раунде.

-- Подробности ошибки без класса не бывает: иначе исполнитель (шаг 112) не
-- знает, повторять ли. Класс без подробностей — допустим (отказ без кода).
ALTER TABLE "device_personas" ADD CONSTRAINT "device_personas_error_complete" CHECK (
  "error_class" IS NOT NULL OR ("error_code" IS NULL AND "error_text" IS NULL AND "error_input_hash" IS NULL)
);
