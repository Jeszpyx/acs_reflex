#!/usr/bin/env bash
#
# Фабричная активация устройства.
#
# Запускается НА УСТРОЙСТВЕ после записи эталонного образа на карту.
# Создаёт секреты устройства и базу, читает отпечаток оборудования,
# запрашивает ключ у машины вендора и записывает лицензию в базу —
# заказчик получает готовое устройство, наклейку с кодом настройки и
# паспорт изделия.
#
#   sudo REFLEX_VENDOR_TOKEN=<токен участка> ./provision.sh \
#     --vendor-host 192.168.1.10:9000 --timezone Europe/Moscow --customer "ООО Ромашка"
#
# Токен участка печатает vendor-server.ts при запуске. Из переменной, а не
# аргументом: аргументы видны в списке процессов и остаются в истории команд.
# Можно и файлом (--vendor-token-file) или ввести по запросу.
#
# Что делает (аудит 2026-10 — помечено *):
#   * имя устройства и его идентичность: machine-id и ключи SSH у клонов
#     эталонного образа одинаковы — здесь они создаются заново;
#   - часовой пояс; ключ пин-кодов;
#   * база: суперпользователь — в /etc/reflex/postgres.env (root 600),
#     приложение ходит своей ролью reflex_app без прав суперпользователя;
#   * сертификат HTTPS с именем устройства, именем .local и IP-адресами;
#   - лицензия от машины вендора (* по токену участка) и код настройки;
#   * ключ резервных копий и ночной таймер копий;
#   * паспорт изделия — итоговый блок со всем, что нужно передать заказчику.
#
# Повторный запуск безопасен: существующие секреты, сертификат, база и
# лицензия не пересоздаются — новый PIN_MASTER_KEY сделал бы сохранённые
# пин-коды нерасшифровываемыми, новый ключ копий — старые копии бесполезными.
#
set -euo pipefail

# shellcheck source=../lib/common.sh
source "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/../lib/common.sh"

if [[ $EUID -ne 0 ]]; then
  echo "Запустите через sudo" >&2
  exit 1
fi

VENDOR_HOST=""
VENDOR_TOKEN="${REFLEX_VENDOR_TOKEN:-}"
VENDOR_TOKEN_FILE=""
CUSTOMER=""
NOTE=""
TIMEZONE=""
HOST_NAME=""
BACKUP_DIR_ARG=""
TLS_DIR=/etc/reflex/tls
IDENTITY_MARK=/etc/reflex/.identity

while [[ $# -gt 0 ]]; do
  case "$1" in
    --vendor-host)       VENDOR_HOST="$2";       shift 2 ;;
    --vendor-token-file) VENDOR_TOKEN_FILE="$2"; shift 2 ;;
    --customer)          CUSTOMER="$2";          shift 2 ;;
    --note)              NOTE="$2";              shift 2 ;;
    --timezone)          TIMEZONE="$2";          shift 2 ;;
    --hostname)          HOST_NAME="$2";         shift 2 ;;
    --backup-dir)        BACKUP_DIR_ARG="$2";    shift 2 ;;
    *) echo "Неизвестный аргумент: $1" >&2; exit 1 ;;
  esac
done

# Пояс объекта обязателен, а не «по умолчанию»: от него зависит «сегодня»
# в сроках доступа сотрудников (шаг 57) и время журнала проходов.
if [[ -z "$TIMEZONE" ]]; then
  echo "Укажите --timezone — часовой пояс объекта, например Europe/Moscow" >&2
  exit 1
fi
if ! timedatectl list-timezones | grep -qxF "$TIMEZONE"; then
  echo "Неизвестный часовой пояс: $TIMEZONE (список: timedatectl list-timezones)" >&2
  exit 1
fi
if [[ -n "$HOST_NAME" && ! "$HOST_NAME" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]]; then
  echo "Имя устройства — латиница в нижнем регистре, цифры и дефис: $HOST_NAME" >&2
  exit 1
fi

cd "$APP_DIR"

if [[ ! -f .env ]]; then
  echo "ОШИБКА: нет $APP_DIR/.env — устройство собрано не из эталонного образа (build-image.sh)." >&2
  exit 1
fi

# Первый физический сетевой интерфейс: его MAC — в отпечатке и в имени устройства.
first_mac() {
  local path iface candidate
  for path in /sys/class/net/*; do
    iface=$(basename "$path")
    [[ "$iface" =~ ^(lo|docker|veth|br-|virbr|tun|tap|wg) ]] && continue
    candidate=$(cat "$path/address" 2>/dev/null || echo "")
    if [[ -n "$candidate" && "$candidate" != "00:00:00:00:00:00" ]]; then
      echo "$candidate"
      return
    fi
  done
}
MAC=$(first_mac)

echo "== Имя и идентичность устройства =="
if [[ -z "$HOST_NAME" ]]; then
  current=$(hostname -s)
  if [[ "$current" =~ ^reflex-[0-9a-f]{6}$ ]]; then
    HOST_NAME="$current"
  else
    # По MAC: у каждого устройства своё и видно на наклейке платы.
    HOST_NAME="reflex-$(tr -d ':' <<< "${MAC:-000000}" | tail -c 7)"
  fi
fi
if [[ "$(hostname -s)" != "$HOST_NAME" ]]; then
  hostnamectl set-hostname "$HOST_NAME"
  sed -i "/^127\.0\.1\.1[[:space:]]/d" /etc/hosts
  echo "127.0.1.1 $HOST_NAME" >> /etc/hosts
fi
echo "  имя: $HOST_NAME (в сети заказчика — также $HOST_NAME.local)"
# Клоны одного образа делят machine-id (журнал, DHCP-идентификатор) и ключи
# SSH (подмена устройства при обслуживании незаметна). Меняются один раз —
# метка привязана к machine-id, с которым это сделано.
if [[ "$(cat "$IDENTITY_MARK" 2>/dev/null || true)" != "$(cat /etc/machine-id)" ]]; then
  rm -f /etc/machine-id /var/lib/dbus/machine-id
  systemd-machine-id-setup > /dev/null
  rm -f /etc/ssh/ssh_host_*
  ssh-keygen -A > /dev/null
  systemctl restart ssh 2>/dev/null || systemctl restart sshd 2>/dev/null || true
  install -d -m 755 "$(dirname "$IDENTITY_MARK")"
  cat /etc/machine-id > "$IDENTITY_MARK"
  echo "  machine-id и ключи SSH созданы заново"
else
  echo "  machine-id и ключи SSH уже свои — не меняются"
fi

echo
echo "== Часовой пояс =="
timedatectl set-timezone "$TIMEZONE"
timedatectl set-ntp true || true
echo "  $TIMEZONE"

echo
echo "== Секреты устройства =="
# Свои на каждом устройстве: в эталонном образе их нет. Существующие не
# трогаются — см. шапку.
if [[ -z "$(env_get PIN_MASTER_KEY)" ]]; then
  env_set PIN_MASTER_KEY "$(openssl rand -base64 32)"
  echo "  ключ пин-кодов создан"
else
  echo "  ключ пин-кодов уже есть — не меняется"
fi
# Устройство, подготовленное до аудита: суперпользователь был в .env.
ensure_postgres_env
[[ -f "$POSTGRES_ENV" ]] || install -m 600 deploy/postgres.env "$POSTGRES_ENV"
chmod 600 "$POSTGRES_ENV"
if [[ -z "$(env_get POSTGRES_PASSWORD "$POSTGRES_ENV")" ]]; then
  # hex: без экранирования в URL и env-файлах.
  env_set POSTGRES_PASSWORD "$(openssl rand -hex 24)" "$POSTGRES_ENV"
  echo "  пароль суперпользователя базы создан ($POSTGRES_ENV)"
else
  echo "  пароль суперпользователя базы уже есть — не меняется"
fi
chown "root:$APP_USER" .env
chmod 640 .env

echo
echo "== Сертификат HTTPS =="
# Самоподписанный, свой на устройстве: закрытый ключ из эталонного образа
# был бы общим для всей партии. ECDSA P-256 — рукопожатие дешевле RSA на ARM.
# В сертификате — имя, имя .local и текущие IPv4: браузер сверяет адрес из
# строки с ним. Адрес сменился (DHCP) — сертификат пересоздаётся повторным
# запуском; заказчик может заменить пару файлов своим сертификатом.
san="DNS:$HOST_NAME,DNS:$HOST_NAME.local"
for ip in $(hostname -I 2>/dev/null || true); do
  [[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] && [[ "$ip" != 172.17.* ]] && san="$san,IP:$ip"
done
current_san=$(openssl x509 -in "$TLS_DIR/cert.pem" -noout -ext subjectAltName 2>/dev/null | tail -n 1 | tr -d ' ' || true)
expected_san=$(sed -e 's/IP:/IPAddress:/g' <<< "$san")
if [[ ! -f "$TLS_DIR/cert.pem" || "$current_san" != "$expected_san" ]]; then
  install -d -m 755 "$TLS_DIR"
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
    -days 3650 -subj "/CN=$HOST_NAME" -addext "subjectAltName=$san" \
    -keyout "$TLS_DIR/key.pem" -out "$TLS_DIR/cert.pem" 2>/dev/null
  chmod 600 "$TLS_DIR/key.pem"
  echo "  создан: $san"
else
  echo "  уже есть, имена и адреса те же — не меняется"
fi

echo
echo "== База данных =="
# Профиль памяти — этой платы, а не той, на которой собран образ (ADR-0039).
apply_memory_profile ""
compose up -d --wait --wait-timeout 120 || {
  echo "ОШИБКА: база не поднялась (docker compose logs postgres)." >&2
  exit 1
}
# Роль приложения и владение схемой; DATABASE_URL — с этой ролью.
ensure_db_app_role
(cd packages/server && runuser -u "$APP_USER" -- /usr/local/bin/bunx --bun prisma migrate deploy)
finish_config_layout
DB_NAME=$(pg_env POSTGRES_DB)

echo
echo "== Лицензия =="
SETUP_CODE=""
existing_license=$(psql_super "$DB_NAME" -tA -c "SELECT license_id FROM licenses WHERE id = 1")

run_app() {
  runuser -u "$APP_USER" -- /usr/local/bin/bun "$@"
}

if [[ -n "$existing_license" ]]; then
  echo "  уже записана: $existing_license — машина вендора не нужна"
  # Код настройки хранится только хэшем — выпускается новый, пока
  # администратор не создан; прежний перестаёт действовать.
  if output=$(run_app packages/server/src/modules/license/cli/setup-code.ts 2>&1); then
    SETUP_CODE=$(grep -E '^SETUP_CODE=' <<< "$output" | cut -d= -f2-)
    echo "  новый код настройки выпущен (прежний не действует)"
  else
    echo "  код настройки не выпущен: $output"
  fi
else
  if [[ -z "$VENDOR_HOST" ]]; then
    echo "Укажите --vendor-host (адрес машины, выпускающей ключи)" >&2
    exit 1
  fi
  [[ -n "$VENDOR_TOKEN_FILE" ]] && VENDOR_TOKEN=$(tr -d '[:space:]' < "$VENDOR_TOKEN_FILE")
  if [[ -z "$VENDOR_TOKEN" && -t 0 ]]; then
    read -r -s -p "Токен сборочного участка (печатает vendor-server.ts): " VENDOR_TOKEN
    echo
  fi
  [[ -n "$VENDOR_TOKEN" ]] || { echo "Нужен токен участка: REFLEX_VENDOR_TOKEN или --vendor-token-file" >&2; exit 1; }

  echo "  чтение отпечатка оборудования"

  # Возвращает содержимое первого доступного файла из списка.
  read_first() {
    local path
    for path in "$@"; do
      if [[ -r "$path" ]]; then
        tr -d '\0' < "$path" | tr -d '\n' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//'
        return
      fi
    done
    echo ""
  }

  CPU_SERIAL=$(read_first \
    /proc/device-tree/serial-number \
    /sys/firmware/devicetree/base/serial-number \
    /sys/class/dmi/id/product_uuid)

  SD_CID=$(read_first \
    /sys/block/mmcblk0/device/cid \
    /sys/block/mmcblk1/device/cid \
    /sys/block/mmcblk2/device/cid)

  HWID="${CPU_SERIAL}|${MAC}|${SD_CID}"

  echo "  Процессор: ${CPU_SERIAL:-(недоступен)}"
  echo "  MAC:       ${MAC:-(недоступен)}"
  echo "  SD-карта:  ${SD_CID:-(недоступна)}"

  # Лицензия требует совпадения минимум двух компонентов из трёх,
  # поэтому при двух недоступных активация заведомо бессмысленна.
  MISSING=0
  [[ -z "$CPU_SERIAL" ]] && MISSING=$((MISSING + 1))
  [[ -z "$MAC" ]] && MISSING=$((MISSING + 1))
  [[ -z "$SD_CID" ]] && MISSING=$((MISSING + 1))

  if [[ $MISSING -gt 1 ]]; then
    echo "ОШИБКА: недоступно более одного компонента отпечатка." >&2
    echo "Лицензия не подтвердится даже на этом же устройстве." >&2
    exit 1
  fi

  echo "  запрос ключа у $VENDOR_HOST"
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT

  # Тело запроса собирается через bun: ручное экранирование кавычек
  # и кириллицы в shell — источник трудноуловимых ошибок. Файлом, а не
  # аргументом -d: кодировка не зависит от локали оболочки.
  HWID="$HWID" CUSTOMER="$CUSTOMER" NOTE="$NOTE" bun -e '
    const { HWID, CUSTOMER, NOTE } = process.env;
    process.stdout.write(JSON.stringify({ hwid: HWID, customer: CUSTOMER || null, note: NOTE || null }));
  ' > "$work/request.json"
  # Заголовок с токеном — тоже файлом: аргументы curl видны в списке процессов.
  (umask 077; printf 'Authorization: Bearer %s\n' "$VENDOR_TOKEN" > "$work/auth.header")

  RESPONSE=$(curl -sS -X POST "http://${VENDOR_HOST}/issue" \
    -H 'content-type: application/json; charset=utf-8' \
    -H "@$work/auth.header" \
    -w '\n%{http_code}' \
    --data-binary "@$work/request.json") || {
      echo "ОШИБКА: машина вендора недоступна ($VENDOR_HOST)." >&2
      exit 1
    }
  status=$(tail -n 1 <<< "$RESPONSE")
  RESPONSE=$(sed '$d' <<< "$RESPONSE")
  if [[ "$status" == 401 ]]; then
    echo "ОШИБКА: машина вендора отклонила токен участка — сверьте с выводом vendor-server.ts." >&2
    exit 1
  fi
  if [[ "$status" != 200 ]]; then
    echo "ОШИБКА: машина вендора отказала в выпуске ключа ($status): $RESPONSE" >&2
    exit 1
  fi

  LICENSE_KEY=$(RESPONSE="$RESPONSE" bun -e '
    try {
      const key = JSON.parse(process.env.RESPONSE).key;
      if (typeof key === "string") process.stdout.write(key);
    } catch {}
  ')
  if [[ -z "$LICENSE_KEY" ]]; then
    echo "ОШИБКА: в ответе нет ключа." >&2
    exit 1
  fi
  echo "  ключ получен"

  output=$(run_app packages/server/src/modules/license/cli/install-license.ts --key "$LICENSE_KEY")
  grep -vE '^SETUP_CODE=' <<< "$output" | sed 's/^/  /'
  SETUP_CODE=$(grep -E '^SETUP_CODE=' <<< "$output" | cut -d= -f2-)
fi

echo
echo "== Резервные копии =="
BACKUP_KEY_NEW=no
ensure_backup_key && BACKUP_KEY_NEW=yes
[[ -f /etc/reflex/backup.conf ]] || install -m 644 deploy/backup/backup.conf /etc/reflex/backup.conf
if [[ -n "$BACKUP_DIR_ARG" ]]; then
  env_set BACKUP_DIR "$BACKUP_DIR_ARG" /etc/reflex/backup.conf
fi
backup_dir=$(env_get BACKUP_DIR /etc/reflex/backup.conf)
echo "  каталог копий: ${backup_dir:-не задан — задайте BACKUP_DIR в /etc/reflex/backup.conf}"

echo
echo "== Запуск =="
# Сети терминалов могли сузить после сборки образа — обновить SIP и SADP.
allow_device_firewall
install_system_files "$APP_DIR"
nginx -t
systemctl enable --now nginx reflex-server reflex-backup.timer reflex-healthcheck.timer
if wait_healthy; then
  echo "  сервер отвечает"
else
  echo "  ВНИМАНИЕ: сервер не ответил за 2 минуты — journalctl -u reflex-server" >&2
fi

ips=$(hostname -I 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' | grep -v '^172\.17\.' | tr '\n' ' ' || true)

echo
echo "================ ПАСПОРТ ИЗДЕЛИЯ ================"
echo "Устройство:        $HOST_NAME"
echo "Версия ПО:         $(version_of "$APP_DIR")"
echo "Лицензия:          $(psql_super "$DB_NAME" -tA -c "SELECT license_id FROM licenses WHERE id = 1")"
echo "Адрес интерфейса:  https://$HOST_NAME.local/  ${ips:+(сейчас также: $(for ip in $ips; do printf 'https://%s/ ' "$ip"; done))}"
echo "Отпечаток сертификата (браузер предупредит о самоподписанном — сверить):"
echo "  $(openssl x509 -in "$TLS_DIR/cert.pem" -noout -fingerprint -sha256 | cut -d= -f2)"
if [[ -n "$SETUP_CODE" ]]; then
  echo "Код настройки:     $SETUP_CODE"
  echo "  — на наклейку корпуса: без него не создать главного администратора."
fi
if [[ "$BACKUP_KEY_NEW" == yes ]]; then
  echo "Ключ резервных копий (без него копии не расшифровать — хранить вне устройства):"
  echo "  $(cat "$BACKUP_KEY_FILE")"
else
  echo "Ключ резервных копий: прежний ($BACKUP_KEY_FILE) — в паспорте первой подготовки."
fi
echo "================================================="
echo
echo "Порт 80 закрыт. При первом входе заказчик вводит код настройки и создаёт администратора."
