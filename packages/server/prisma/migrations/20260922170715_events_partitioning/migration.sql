-- Партиционирование `events` по occurred_at (шаг 42, ADR-0008).
--
-- Postgres не позволяет "ALTER TABLE ... PARTITION BY" на существующей
-- таблице — только пересоздать. Порядок ниже безопасен и на непустой
-- таблице: старые данные переименовываются, а не удаляются, и переносятся
-- обратно после того, как для всех присутствующих в них месяцев созданы
-- партиции (иначе INSERT/COPY в дату без партиции упадёт).
--
-- Ротация после этой миграции — DROP PARTITION, а не DELETE (запрет №4
-- в AGENTS.md на UPDATE/DELETE по events из кода приложения не нарушается:
-- сама эта миграция не удаляет ни одной строки). См. ADR-0008 за полным
-- обоснованием и тем, что учитывать при следующей миграции по events.

-- 1. FK от event_outbox на events снимается насовсем, не временно.
--    Postgres реализует FK на партиционированного родителя как отдельный
--    constraint на КАЖДОЙ партиции; DROP TABLE партиции с таким FK
--    падает ("other objects depend on it"), а DROP ... CASCADE не умеет
--    снять зависимость только с одной партиции — сносит constraint
--    целиком. Это несовместимо с ротацией через DROP PARTITION (суть
--    шага 42), поэтому связь становится "мягкой": eventId/occurredAt
--    остаются обычными колонками с индексом, без REFERENCES. Ссылочная
--    целостность не теряется на практике — обе таблицы пишет одна и та
--    же транзакция (AuditWriter.write, шаг 35), осиротевшего eventId
--    взяться неоткуда. См. ADR-0008.
ALTER TABLE "event_outbox" DROP CONSTRAINT "event_outbox_event_id_event_occurred_at_fkey";

-- 2. Старая таблица уходит в сторону вместе со своими индексами/FK.
--    RENAME TABLE не переименовывает constraint'ы и индексы — новой
--    таблице ниже нужны те же имена (events_pkey и т.д.), поэтому старые
--    объекты переименовываются явно, а не просто отбрасываются вместе
--    с events_old в конце: до этого момента имена были бы заняты.
ALTER TABLE "events" RENAME TO "events_old";
ALTER TABLE "events_old" RENAME CONSTRAINT "events_pkey" TO "events_old_pkey";
ALTER TABLE "events_old" RENAME CONSTRAINT "events_actor_user_id_fkey" TO "events_old_actor_user_id_fkey";
ALTER TABLE "events_old" RENAME CONSTRAINT "events_device_id_fkey" TO "events_old_device_id_fkey";
ALTER TABLE "events_old" RENAME CONSTRAINT "events_user_id_fkey" TO "events_old_user_id_fkey";
ALTER TABLE "events_old" RENAME CONSTRAINT "events_department_id_fkey" TO "events_old_department_id_fkey";
ALTER TABLE "events_old" RENAME CONSTRAINT "events_access_group_id_fkey" TO "events_old_access_group_id_fkey";
ALTER TABLE "events_old" RENAME CONSTRAINT "events_schedule_id_fkey" TO "events_old_schedule_id_fkey";
ALTER INDEX "events_occurred_at_idx" RENAME TO "events_old_occurred_at_idx";
ALTER INDEX "events_type_idx" RENAME TO "events_old_type_idx";
ALTER INDEX "events_persona_id_idx" RENAME TO "events_old_persona_id_idx";
ALTER INDEX "events_actor_user_id_idx" RENAME TO "events_old_actor_user_id_idx";

-- 3. Новая партиционированная таблица. Структура столбцов, PK и индексы —
--    один в один с events_old (см. миграцию 20260922002146_events).
CREATE TABLE "events" (
    "id" TEXT NOT NULL,
    "occurred_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "type" TEXT NOT NULL,
    "actor_user_id" UUID,
    "actor_name_snapshot" TEXT,
    "actor_login_snapshot" TEXT,
    "ip_address" TEXT,
    "user_agent" TEXT,
    "persona_id" UUID,
    "persona_name_snapshot" TEXT,
    "device_id" UUID,
    "device_name_snapshot" TEXT,
    "user_id" UUID,
    "user_login_snapshot" TEXT,
    "department_id" UUID,
    "department_name_snapshot" TEXT,
    "access_group_id" UUID,
    "access_group_name_snapshot" TEXT,
    "schedule_id" UUID,
    "schedule_name_snapshot" TEXT,
    "summary" TEXT NOT NULL,
    "affected_count" INTEGER,
    "entity_id" TEXT,
    "entity_type" TEXT,

    CONSTRAINT "events_pkey" PRIMARY KEY ("id","occurred_at")
) PARTITION BY RANGE ("occurred_at");

-- CreateIndex (переносятся на партиционированную таблицу как есть —
-- Postgres создаёт соответствующий индекс на каждой партиции автоматически)
CREATE INDEX "events_occurred_at_idx" ON "events"("occurred_at" DESC);
CREATE INDEX "events_type_idx" ON "events"("type");
CREATE INDEX "events_persona_id_idx" ON "events"("persona_id");
CREATE INDEX "events_actor_user_id_idx" ON "events"("actor_user_id");

-- AddForeignKey (те же самые, что были у events_old)
ALTER TABLE "events" ADD CONSTRAINT "events_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "events" ADD CONSTRAINT "events_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "events" ADD CONSTRAINT "events_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "events" ADD CONSTRAINT "events_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "events" ADD CONSTRAINT "events_access_group_id_fkey" FOREIGN KEY ("access_group_id") REFERENCES "access_groups"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "events" ADD CONSTRAINT "events_schedule_id_fkey" FOREIGN KEY ("schedule_id") REFERENCES "schedules"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 4. Партиции для месяцев, уже присутствующих в events_old (если данные
--    есть — на этапе разработки, скорее всего, нет, но миграция обязана
--    быть корректной и на непустой таблице). DO-блок перебирает реально
--    встретившиеся месяцы, а не гадает диапазон заранее.
DO $$
DECLARE
    month_start date;
BEGIN
    FOR month_start IN
        SELECT DISTINCT date_trunc('month', "occurred_at")::date
        FROM "events_old"
        ORDER BY 1
    LOOP
        EXECUTE format(
            'CREATE TABLE IF NOT EXISTS %I PARTITION OF "events" FOR VALUES FROM (%L) TO (%L)',
            'events_' || to_char(month_start, 'YYYY_MM'),
            month_start,
            (month_start + INTERVAL '1 month')::date
        );
    END LOOP;
END $$;

-- 5. Партиции на текущий и следующие два месяца — заранее, чтобы вставка
--    события в полночь первого числа не упала из-за отсутствия партиции
--    (см. примечание в задании шага 42). EventsPartitionService (код)
--    поддерживает этот запас и дальше; здесь — только стартовое состояние.
DO $$
DECLARE
    month_start date := date_trunc('month', now())::date;
    i int;
BEGIN
    FOR i IN 0..2 LOOP
        EXECUTE format(
            'CREATE TABLE IF NOT EXISTS %I PARTITION OF "events" FOR VALUES FROM (%L) TO (%L)',
            'events_' || to_char(month_start + (i || ' months')::interval, 'YYYY_MM'),
            (month_start + (i || ' months')::interval)::date,
            (month_start + ((i + 1) || ' months')::interval)::date
        );
    END LOOP;
END $$;

-- 6. Перенос данных — теперь, когда партиции под все встретившиеся месяцы есть.
INSERT INTO "events" SELECT * FROM "events_old";

-- event_outbox не получает FK обратно (см. п.1) — только индекс на паре
-- колонок, который у неё уже есть с шага 33 (event_outbox_event_id_event_occurred_at_idx).

DROP TABLE "events_old";
