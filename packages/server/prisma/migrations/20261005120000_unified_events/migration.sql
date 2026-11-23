-- Единый журнал событий (ADR-0023): журнал аудита events и журнал терминала
-- access_events становятся одной партиционированной таблицей events.
--
-- Написана руками: Prisma не умеет PARTITION BY (ADR-0008). Следующая миграция
-- по events — тоже только --create-only с ручной правкой.
--
-- access_events преобразуется на месте, а не копируется: в ней основной объём,
-- и копия означала бы вдвое больше записи на SD. Записи аудита (их на порядки
-- меньше) переносятся через промежуточную таблицу. Ни одна строка журнала не
-- удаляется (запрет №4 в AGENTS.md).

-- 1. Очередь SSE ссылается на старые cuid событий — её записи живут минуты, и
--    переводить ссылки незачем. Курсор очистки встаёт на наибольший номер:
--    клиент, переподключившийся после обновления с прежним Last-Event-ID,
--    получит sse.resyncRequired и перечитает экраны, а не будет ждать пропущенного.
INSERT INTO "event_outbox_cursor" ("id", "last_purged_id")
SELECT 1, COALESCE(MAX("id"), 0) FROM "event_outbox"
ON CONFLICT ("id") DO UPDATE
    SET "last_purged_id" = GREATEST("event_outbox_cursor"."last_purged_id", EXCLUDED."last_purged_id");
DELETE FROM "event_outbox";
-- Таблица уже пуста — выражение USING ни к одной строке не применяется.
ALTER TABLE "event_outbox" ALTER COLUMN "event_id" TYPE BIGINT USING 0;

-- 2. Записи аудита — в сторону, старая events — целиком с партициями: её имена
--    (events, events_ГГГГ_ММ и их индексы) нужны новой таблице.
CREATE TABLE "events_audit_staging" AS SELECT * FROM "events";
DROP TABLE "events";

-- 3. access_events → events, партиции access_events_ГГГГ_ММ → events_ГГГГ_ММ.
--    Родитель ищется по имени и current_schema(), а не через regclass (ADR-0008).
ALTER TABLE "access_events" RENAME TO "events";
DO $$
DECLARE
    part record;
BEGIN
    FOR part IN
        SELECT c.relname
        FROM pg_inherits i
        JOIN pg_class c ON c.oid = i.inhrelid
        JOIN pg_class p ON p.oid = i.inhparent
        JOIN pg_namespace n ON n.oid = p.relnamespace
        WHERE p.relname = 'events' AND n.nspname = current_schema()
    LOOP
        EXECUTE format('ALTER TABLE %I RENAME TO %I', part.relname, 'events' || substr(part.relname, length('access_events') + 1));
    END LOOP;
END $$;

-- Прежние индексы удаляются, новые создаются ниже на родителе: Postgres назовёт
-- индексы партиций по их новым именам — так же, как у партиций, которые
-- создаст EventsPartitionService.
ALTER TABLE "events" DROP CONSTRAINT "access_events_pkey";
DROP INDEX "access_events_occurred_at_idx";
DROP INDEX "access_events_persona_id_occurred_at_idx";
-- Переименование ограничения на родителе переименовывает его и у партиций.
ALTER TABLE "events" RENAME CONSTRAINT "access_events_direction" TO "events_direction";
-- Postgres 18 хранит NOT NULL именованным ограничением с именем таблицы на
-- момент создания; у колонок, которые остаются NOT NULL, имя приводится к
-- новому (тестовая схема, снятая с этой, назвала бы его уже по events).
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'access_events_occurred_at_not_null' AND conrelid = (
            SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE c.relname = 'events' AND n.nspname = current_schema()
        )
    ) THEN
        ALTER TABLE "events" RENAME CONSTRAINT "access_events_occurred_at_not_null" TO "events_occurred_at_not_null";
    END IF;
END $$;

-- 4. Колонки события терминала, которых у записи аудита нет, — без NOT NULL
--    (инвариант вида строки — CHECK events_kind ниже). Колонки аудита
--    добавляются без значения по умолчанию: это только запись в каталог.
ALTER TABLE "events"
    ALTER COLUMN "device_id" DROP NOT NULL,
    ALTER COLUMN "serial_no" DROP NOT NULL,
    ALTER COLUMN "device_name_snapshot" DROP NOT NULL,
    ALTER COLUMN "major" DROP NOT NULL,
    ALTER COLUMN "minor" DROP NOT NULL,
    ALTER COLUMN "received_at" DROP NOT NULL,
    ALTER COLUMN "occurred_at" SET DEFAULT CURRENT_TIMESTAMP,
    ADD COLUMN "type" TEXT,
    ADD COLUMN "persona_name_snapshot" TEXT,
    ADD COLUMN "department_name_snapshot" TEXT,
    ADD COLUMN "actor_user_id" UUID,
    ADD COLUMN "actor_name_snapshot" TEXT,
    ADD COLUMN "actor_login_snapshot" TEXT,
    ADD COLUMN "ip_address" TEXT,
    ADD COLUMN "user_agent" TEXT,
    ADD COLUMN "user_id" UUID,
    ADD COLUMN "user_login_snapshot" TEXT,
    ADD COLUMN "access_group_id" UUID,
    ADD COLUMN "access_group_name_snapshot" TEXT,
    ADD COLUMN "schedule_id" UUID,
    ADD COLUMN "schedule_name_snapshot" TEXT,
    ADD COLUMN "summary" TEXT,
    ADD COLUMN "affected_count" INTEGER,
    ADD COLUMN "entity_id" TEXT,
    ADD COLUMN "entity_type" TEXT;

-- 5. Порядковый номер строки (ADR-0023, п. 3). Значение по умолчанию из
--    последовательности переписывает таблицу один раз — единственная полная
--    запись данных в этой миграции.
CREATE SEQUENCE "events_id_seq" AS BIGINT;
ALTER TABLE "events" ADD COLUMN "id" BIGINT NOT NULL DEFAULT nextval('events_id_seq');
ALTER SEQUENCE "events_id_seq" OWNED BY "events"."id";

-- 6. Ключи и индексы (ADR-0023, п. 4–5). Индексы на родителе — Postgres создаёт
--    их на каждой партиции сам.
-- PK (occurred_at, id) — он же индекс ленты: ORDER BY occurred_at DESC, id DESC.
ALTER TABLE "events" ADD CONSTRAINT "events_pkey" PRIMARY KEY ("occurred_at", "id");
-- Дедупликация повторно прочитанной страницы терминала и «события устройства».
-- У записей аудита serial_no IS NULL — уникальность их не касается.
CREATE UNIQUE INDEX "events_device_id_occurred_at_serial_no_key" ON "events"("device_id", "occurred_at", "serial_no");
-- История сотрудника: проходы и записи аудита о нём. Частичный — события
-- двери и чужие люди без сотрудника в индекс не попадают (меньше записи на SD).
CREATE INDEX "events_persona_id_occurred_at_id_idx" ON "events"("persona_id", "occurred_at" DESC, "id" DESC) WHERE "persona_id" IS NOT NULL;
-- Фильтры по действиям — только записи аудита: строк терминала не касаются.
CREATE INDEX "events_type_occurred_at_idx" ON "events"("type", "occurred_at" DESC) WHERE "type" IS NOT NULL;
CREATE INDEX "events_actor_user_id_occurred_at_idx" ON "events"("actor_user_id", "occurred_at" DESC) WHERE "actor_user_id" IS NOT NULL;

-- 7. Строка — либо событие терминала (type IS NULL), либо запись аудита.
ALTER TABLE "events" ADD CONSTRAINT "events_kind" CHECK (
    (
        "type" IS NULL
        AND "device_id" IS NOT NULL
        AND "serial_no" IS NOT NULL
        AND "major" IS NOT NULL
        AND "minor" IS NOT NULL
        AND "received_at" IS NOT NULL
        AND "device_name_snapshot" IS NOT NULL
        AND "summary" IS NULL
    )
    OR (
        "type" IS NOT NULL
        AND "summary" IS NOT NULL
        AND "serial_no" IS NULL
        AND "major" IS NULL
        AND "minor" IS NULL
    )
);

-- 8. Партиции под месяцы записей аудита: журнал аудита старше журнала
--    терминала, его месяцев у access_events могло не быть. Плюс текущий и два
--    следующих месяца — стартовое состояние, дальше их ведёт сервис. Месяц — по
--    UTC явно (occurred_at хранит UTC, пояс сессии Postgres может быть поясом объекта).
DO $$
DECLARE
    month_start date;
BEGIN
    FOR month_start IN
        SELECT DISTINCT date_trunc('month', "occurred_at")::date FROM "events_audit_staging"
        UNION
        SELECT (date_trunc('month', now() AT TIME ZONE 'UTC') + (i || ' months')::interval)::date FROM generate_series(0, 2) AS i
    LOOP
        EXECUTE format(
            'CREATE TABLE IF NOT EXISTS %I PARTITION OF "events" FOR VALUES FROM (%L) TO (%L)',
            'events_' || to_char(month_start, 'YYYY_MM'),
            month_start,
            (month_start + INTERVAL '1 month')::date
        );
    END LOOP;
END $$;

-- 9. Записи аудита обратно — с новыми номерами, в порядке времени.
INSERT INTO "events" (
    "occurred_at", "type", "actor_user_id", "actor_name_snapshot", "actor_login_snapshot",
    "ip_address", "user_agent", "persona_id", "persona_name_snapshot", "device_id",
    "device_name_snapshot", "user_id", "user_login_snapshot", "department_id",
    "department_name_snapshot", "access_group_id", "access_group_name_snapshot",
    "schedule_id", "schedule_name_snapshot", "summary", "affected_count", "entity_id", "entity_type"
)
SELECT
    "occurred_at", "type", "actor_user_id", "actor_name_snapshot", "actor_login_snapshot",
    "ip_address", "user_agent", "persona_id", "persona_name_snapshot", "device_id",
    "device_name_snapshot", "user_id", "user_login_snapshot", "department_id",
    "department_name_snapshot", "access_group_id", "access_group_name_snapshot",
    "schedule_id", "schedule_name_snapshot", "summary", "affected_count", "entity_id", "entity_type"
FROM "events_audit_staging"
ORDER BY "occurred_at", "id";

DROP TABLE "events_audit_staging";

-- 10. Одно право на журнал (ADR-0023, п. 8): кто видел проходы, видит журнал.
INSERT INTO "user_permissions" ("user_id", "permission")
SELECT "user_id", 'journal.view' FROM "user_permissions" WHERE "permission" = 'accessEvents.view'
ON CONFLICT DO NOTHING;
DELETE FROM "user_permissions" WHERE "permission" = 'accessEvents.view';
