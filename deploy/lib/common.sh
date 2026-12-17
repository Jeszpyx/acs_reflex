# shellcheck shell=bash
#
# Общее для скриптов устройства: provision, резервные копии, обновление,
# проверка состояния. Подключение:
#
#   source "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/../lib/common.sh"
#
# Конфигурация устройства — два файла (аудит 2026-10):
#
#   /opt/reflex/.env          настройки приложения, root:reflex 640: DATABASE_URL
#                             с ролью приложения (не суперпользователь),
#                             PIN_MASTER_KEY, LICENSE_PUBLIC_KEY…
#   /etc/reflex/postgres.env  суперпользователь базы, root 600: только Docker и
#                             скрипты обслуживания. Приложение его не читает —
#                             иначе отдельная роль ничего бы не защищала.
#
# Переменные REFLEX_* — для проверки скриптов вне устройства.

APP_DIR="${REFLEX_DIR:-/opt/reflex}"
POSTGRES_ENV="${REFLEX_POSTGRES_ENV:-/etc/reflex/postgres.env}"
# shellcheck disable=SC2034  # используются подключившими скриптами
APP_USER="${REFLEX_USER:-reflex}"
# Роль приложения в базе: владелец таблиц, без прав суперпользователя.
# shellcheck disable=SC2034
DB_APP_ROLE=reflex_app

# Значение переменной из env-файла; по умолчанию — из .env приложения.
env_get() {
  local file="${2:-$APP_DIR/.env}"
  [[ -f "$file" ]] || return 0
  grep -E "^$1=" "$file" | head -n 1 | cut -d= -f2- || true
}

# Записать переменную в env-файл. Значения здесь — base64, hex и URL без «|» и «&».
env_set() {
  local file="${3:-$APP_DIR/.env}"
  if grep -qE "^$1=" "$file" 2>/dev/null; then
    sed -i "s|^$1=.*|$1=$2|" "$file"
  else
    printf '%s=%s\n' "$1" "$2" >> "$file"
  fi
}

# Переменная базы: из postgres.env, у старых устройств — ещё из .env.
pg_env() {
  local value
  value=$(env_get "$1" "$POSTGRES_ENV")
  [[ -n "$value" ]] || value=$(env_get "$1")
  printf '%s' "$value"
}

# Профиль памяти платы (ADR-0039): настройки базы для docker-compose.pi.yml;
# с --server ещё переменные сервера (EnvironmentFile юнита) и его MemoryHigh/Max.
PG_MEMORY_CONF="${REFLEX_PG_MEMORY_CONF:-/etc/reflex/postgres-memory/memory.conf}"
SERVER_MEMORY_ENV="${REFLEX_SERVER_MEMORY_ENV:-/run/reflex/memory.env}"
BUN="${REFLEX_BUN:-/usr/local/bin/bun}"

apply_memory_profile() {
  local before after
  local args=(--postgres-conf "$PG_MEMORY_CONF")
  [[ "${1:-}" == --server ]] && args+=(--server-env "$SERVER_MEMORY_ENV" --systemd-unit reflex-server.service)
  [[ -n "${REFLEX_MEMTOTAL_MB:-}" ]] && args+=(--total-mb "$REFLEX_MEMTOTAL_MB")
  before=$(cat "$PG_MEMORY_CONF" 2>/dev/null || true)
  (cd "$APP_DIR" && "$BUN" packages/server/src/common/memory-profile/cli/apply-memory-profile.ts "${args[@]}")
  after=$(cat "$PG_MEMORY_CONF")
  # Карту переставили в плату с другим объёмом памяти или файла ещё не было
  # (первый запуск после обновления): база, поднятая Docker, работает со старыми
  # shared_buffers — они меняются только перезапуском.
  if [[ "$before" != "$after" ]] && [[ -n "$(compose ps -q --status running postgres)" ]]; then
    echo "  профиль памяти сменился — перезапуск базы"
    compose restart postgres
  fi
}

# docker compose устройства: база с настройками Pi, переменные — из postgres.env.
compose() {
  if [[ -n "${REFLEX_COMPOSE:-}" ]]; then
    "$REFLEX_COMPOSE" "$@"
    return
  fi
  # Без файла профиля база поднялась бы с настройками для 2 ГБ.
  [[ -f "$PG_MEMORY_CONF" ]] || apply_memory_profile ""
  (cd "$APP_DIR" && docker compose --env-file "$POSTGRES_ENV" \
    -f docker-compose.yml -f deploy/postgres/docker-compose.pi.yml "$@")
}

# systemctl; в проверке скриптов вне устройства — заглушка.
sysctl_() {
  "${REFLEX_SYSTEMCTL:-systemctl}" "$@"
}

# Объём памяти платы, МиБ (MemTotal); REFLEX_MEMTOTAL_MB — для проверки вне устройства.
mem_total_mb() {
  if [[ -n "${REFLEX_MEMTOTAL_MB:-}" ]]; then
    echo "$REFLEX_MEMTOTAL_MB"
    return
  fi
  awk '/^MemTotal:/ { print int($2 / 1024) }' /proc/meminfo
}

# Версия из каталога приложения (packages/server/package.json).
version_of() {
  grep -m 1 '"version"' "$1/packages/server/package.json" | sed -E 's/.*"version": *"([^"]+)".*/\1/'
}

# Ждёт ответа health до 2 минут; 0 — сервер ответил 200.
wait_healthy() {
  [[ -n "${REFLEX_SKIP_HEALTH:-}" ]] && return 0
  local url="${REFLEX_HEALTH_URL:-http://127.0.0.1:3000/api/health}" code
  for _ in $(seq 1 60); do
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$url" || true)
    [[ "$code" == 200 ]] && return 0
    sleep 2
  done
  return 1
}

# Системные файлы версии: юниты systemd, nginx, journald. Путь /opt/reflex в
# них подставляется под APP_DIR. После — daemon-reload; nginx перечитывает сам вызывающий.
install_system_files() {
  local from="$1" unit
  [[ -n "${REFLEX_SKIP_SYSTEM_FILES:-}" ]] && return 0
  sed "s|/opt/reflex|$APP_DIR|g" "$from/deploy/nginx/nginx.conf" > /etc/nginx/nginx.conf
  cp "$from/deploy/nginx/reflex-proxy.conf" /etc/nginx/reflex-proxy.conf
  install -d /etc/systemd/journald.conf.d
  cp "$from/deploy/journald/reflex.conf" /etc/systemd/journald.conf.d/reflex.conf
  for unit in reflex-server.service reflex-backup.service reflex-backup.timer reflex-healthcheck.service reflex-healthcheck.timer; do
    sed "s|/opt/reflex|$APP_DIR|g" "$from/deploy/systemd/$unit" > "/etc/systemd/system/$unit"
  done
  sysctl_ daemon-reload
}

# psql суперпользователем через локальный сокет контейнера; база — $1.
psql_super() {
  local database="$1"
  shift
  compose exec -T postgres psql -U "$(pg_env POSTGRES_USER)" -d "$database" -v ON_ERROR_STOP=1 -q "$@"
}

# SQL: передать роли $1 схему public и все её объекты — таблицы (и партиции
# журнала), представления, последовательности без владельца-столбца, типы.
# Анонимный блок, а не функция в базе: в базе функций нет (AGENTS.md).
transfer_ownership_sql() {
  local role="$1"
  cat <<SQL
ALTER SCHEMA public OWNER TO "$role";
DO \$\$
DECLARE r record;
BEGIN
  FOR r IN SELECT c.oid::regclass AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND pg_get_userbyid(c.relowner) <> '$role' LOOP
    EXECUTE format('ALTER TABLE %s OWNER TO %I', r.name, '$role');
  END LOOP;
  FOR r IN SELECT c.oid::regclass AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind = 'S' AND pg_get_userbyid(c.relowner) <> '$role' LOOP
    EXECUTE format('ALTER SEQUENCE %s OWNER TO %I', r.name, '$role');
  END LOOP;
  FOR r IN SELECT c.oid::regclass AS name, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind IN ('v', 'm') AND pg_get_userbyid(c.relowner) <> '$role' LOOP
    EXECUTE format('ALTER %s %s OWNER TO %I', CASE r.relkind WHEN 'v' THEN 'VIEW' ELSE 'MATERIALIZED VIEW' END, r.name, '$role');
  END LOOP;
  FOR r IN SELECT t.oid::regtype AS name FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
           WHERE n.nspname = 'public' AND t.typtype IN ('e', 'd') AND pg_get_userbyid(t.typowner) <> '$role' LOOP
    EXECUTE format('ALTER TYPE %s OWNER TO %I', r.name, '$role');
  END LOOP;
END
\$\$;
SQL
}

# Устройства, подготовленные до аудита 2026-10: суперпользователь базы был в
# .env приложения. Переносит его в postgres.env (root 600). Из .env он уходит
# отдельно — finish_config_layout, когда новая версия уже работает: откат на
# старую версию должен найти его на прежнем месте.
ensure_postgres_env() {
  [[ -f "$POSTGRES_ENV" ]] && return 0
  local password
  password=$(env_get POSTGRES_PASSWORD)
  [[ -n "$password" ]] || return 0
  install -d -m 755 "$(dirname "$POSTGRES_ENV")"
  (
    umask 077
    {
      echo "POSTGRES_USER=$(env_get POSTGRES_USER)"
      echo "POSTGRES_DB=$(env_get POSTGRES_DB)"
      echo "POSTGRES_PORT=$(env_get POSTGRES_PORT)"
      echo "POSTGRES_PASSWORD=$password"
    } > "$POSTGRES_ENV"
  )
  echo "  суперпользователь базы перенесён в $POSTGRES_ENV"
}

# Роль приложения (аудит 2026-10): создаёт её, отдаёт ей базу и все объекты
# схемы и переводит DATABASE_URL приложения на неё. Суперпользователь остаётся
# для обслуживания — в postgres.env. Повторный вызов ничего не меняет.
ensure_db_app_role() {
  local database port current password
  database=$(pg_env POSTGRES_DB)
  port=$(pg_env POSTGRES_PORT)
  current=$(env_get DATABASE_URL | sed -nE 's#^postgres(ql)?://([^:]+):.*#\2#p')
  password=$(env_get DATABASE_URL | sed -nE 's#^postgres(ql)?://[^:]+:([^@]+)@.*#\2#p')
  # hex: в DATABASE_URL без экранирования.
  [[ "$current" == "$DB_APP_ROLE" && -n "$password" ]] || password=$(openssl rand -hex 24)

  psql_super postgres \
    -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '$DB_APP_ROLE') THEN CREATE ROLE $DB_APP_ROLE LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION; END IF; END \$\$" \
    -c "ALTER ROLE $DB_APP_ROLE WITH LOGIN NOSUPERUSER PASSWORD '$password'" \
    -c "ALTER DATABASE \"$database\" OWNER TO $DB_APP_ROLE"
  transfer_ownership_sql "$DB_APP_ROLE" | psql_super "$database"

  env_set DATABASE_URL "postgresql://$DB_APP_ROLE:$password@127.0.0.1:${port:-5432}/$database?schema=public"
  env_set DB_APP_USER "$DB_APP_ROLE"
}

# После перехода на роль приложения пароль суперпользователя в .env не нужен
# и не должен быть доступен приложению.
finish_config_layout() {
  [[ -f "$POSTGRES_ENV" ]] || return 0
  [[ "$(env_get DB_APP_USER)" == "$DB_APP_ROLE" ]] || return 0
  sed -i '/^POSTGRES_PASSWORD=/d; /^COMPOSE_FILE=/d' "$APP_DIR/.env"
}

# Ключ шифрования резервных копий: создаётся один раз и печатается для
# паспорта изделия. Без него копия бесполезна — он должен жить вне устройства.
BACKUP_KEY_FILE="${REFLEX_BACKUP_KEY:-/etc/reflex/backup.key}"
ensure_backup_key() {
  [[ -f "$BACKUP_KEY_FILE" ]] && return 1
  install -d -m 755 "$(dirname "$BACKUP_KEY_FILE")"
  (umask 077; openssl rand -base64 32 > "$BACKUP_KEY_FILE")
  return 0
}

# Входящий UDP терминалов: ответы поиска SADP (шаг 222), SIP (шаг 213) и RTP
# вызова (шаг 216). Повторный вызов не добавляет то же правило. SIP и RTP —
# только из сетей DEVICE_ALLOWED_NETWORKS, не «from any»: диапазон RTP лежит
# внутри временных портов, куда уже пускаются ответы SADP. Порт SIP —
# INTERCOM_SIP_PORT, иначе 5060. RTP — INTERCOM_RTP_PORTS, иначе 40000-40099.
# 0 — порт выбирает ОС (тесты), правило заранее не поставить.
# SIP и RTP открываются, только если в .env INTERCOM_ENABLED=true (ADR-0052): выключенная
# домофония портов не слушает, и открывать их незачем. Открытые раньше правила не снимаются.
# Нет ufw или REFLEX_SKIP_FIREWALL — ничего не делает (сборка не на плате).
allow_device_firewall() {
  [[ -n "${REFLEX_SKIP_FIREWALL:-}" ]] && return 0
  command -v ufw >/dev/null 2>&1 || return 0
  local status nets net port rtp rtp_ufw
  status=$(ufw status 2>/dev/null || true)
  if ! grep -q '37020' <<< "$status"; then
    ufw allow proto udp from any port 37020 to any port 32768:60999 comment 'поиск терминалов (SADP), ответы'
  fi
  [[ "$(env_get INTERCOM_ENABLED)" == true ]] || return 0
  port=$(env_get INTERCOM_SIP_PORT)
  [[ -n "$port" ]] || port=5060
  rtp=$(env_get INTERCOM_RTP_PORTS)
  [[ -n "$rtp" ]] || rtp='40000-40099'
  rtp_ufw=${rtp//-/:}
  nets=$(env_get DEVICE_ALLOWED_NETWORKS)
  [[ -n "$nets" ]] || nets='10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7'
  local IFS=','
  for net in $nets; do
    net=$(printf '%s' "$net" | tr -d '[:space:]')
    [[ -n "$net" ]] || continue
    if [[ "$port" != 0 ]] && ! grep -F "$net" <<< "$status" | grep -q "$port"; then
      ufw allow proto udp from "$net" to any port "$port" comment 'SIP-станция терминалов'
    fi
    if [[ "$rtp" != 0 ]] && ! grep -F "$net" <<< "$status" | grep -q "$rtp_ufw"; then
      ufw allow proto udp from "$net" to any port "$rtp_ufw" comment 'RTP вызова домофона'
    fi
  done
}

# Откат на версию до аудита 2026-10: её юнит и docker compose берут базу из
# .env (POSTGRES_*, COMPOSE_FILE), а не из postgres.env.
restore_legacy_env() {
  [[ -f "$APP_DIR/deploy/lib/common.sh" ]] && return 0
  [[ -f "$POSTGRES_ENV" ]] || return 0
  local var
  for var in POSTGRES_USER POSTGRES_DB POSTGRES_PORT POSTGRES_PASSWORD; do
    env_set "$var" "$(env_get "$var" "$POSTGRES_ENV")"
  done
  env_set COMPOSE_FILE "docker-compose.yml:deploy/postgres/docker-compose.pi.yml"
}
