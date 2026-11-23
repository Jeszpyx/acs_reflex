#!/usr/bin/env bash
#
# Сборка эталонного образа устройства.
#
# Запускается ОДИН РАЗ на одном устройстве. Результат снимается
# как образ карты и клонируется на остальные — так все устройства
# партии получают одинаковые версии всего.
#
#   sudo REFLEX_LICENSE_PUBLIC_KEY=<base64> \
#        REFLEX_RELEASE_PUBLIC_KEY_FILE=release-public.pem \
#        REFLEX_PACKAGE=/mnt/usb/reflex-1.2.0.tar.gz ./build-image.sh
#
# Код — подписанный пакет выпуска (deploy/release/build-release.sh,
# REFLEX_PACKAGE; рядом .sha256 и .sig) или, для опытных партий, git
# (REFLEX_REPO) со сборкой на месте.
#
# ВАЖНО: активацию здесь НЕ выполнять. Лицензия привязана к конкретному
# оборудованию, и в клонированном образе она была бы недействительной.
# Активация — отдельный шаг provision.sh на каждом устройстве.
#
# Секретов в образе нет: ключ пин-кодов, пароли базы, ключ TLS и ключ
# резервных копий создаёт provision.sh на каждом устройстве. Поэтому база
# здесь не создаётся (её пароль стал бы общим для партии), а сервер и nginx
# не запускаются — их включает provision.sh, когда секреты на месте.
#
# Права (аудит 2026-10): код принадлежит root — сервер (пользователь reflex)
# не может его подменить; ему доступны на запись только data/. В группе docker
# пользователя нет: доступ к docker — это root. Базу поднимает systemd от
# root (ExecStartPre=+ в юните).
#
set -euo pipefail

# shellcheck source=../lib/common.sh
source "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/../lib/common.sh"

if [[ $EUID -ne 0 ]]; then
  echo "Запустите через sudo" >&2
  exit 1
fi

BUN_VERSION=1.4.2
REPO_URL="${REFLEX_REPO:-}"
PACKAGE="${REFLEX_PACKAGE:-}"
# Публичный ключ вендора (keygen.ts) — один на партию, не секрет.
LICENSE_PUBLIC_KEY="${REFLEX_LICENSE_PUBLIC_KEY:-}"
# Открытый ключ выпусков: им reflex-update.sh проверяет пакеты обновления.
RELEASE_PUBLIC_KEY_FILE="${REFLEX_RELEASE_PUBLIC_KEY_FILE:-}"
# Ключи SSH обслуживания (authorized_keys). Если заданы — вход по паролю
# закрывается.
SSH_AUTHORIZED_KEYS="${REFLEX_SSH_AUTHORIZED_KEYS:-}"
SSH_USER="${REFLEX_SSH_USER:-${SUDO_USER:-}}"

if [[ -z "$LICENSE_PUBLIC_KEY" ]]; then
  echo "Задайте REFLEX_LICENSE_PUBLIC_KEY — публичный ключ лицензий (вывод keygen.ts)" >&2
  exit 1
fi
if [[ ! -f "$RELEASE_PUBLIC_KEY_FILE" ]]; then
  echo "Задайте REFLEX_RELEASE_PUBLIC_KEY_FILE — открытый ключ выпусков (deploy/release/build-release.sh)" >&2
  exit 1
fi
if [[ -z "$PACKAGE" && -z "$REPO_URL" && ! -f "$APP_DIR/packages/server/src/main.ts" ]]; then
  echo "Задайте REFLEX_PACKAGE (пакет выпуска) или REFLEX_REPO, либо положите код в $APP_DIR" >&2
  exit 1
fi
# Сборка на месте (bun install + vite) требует ~1,5 ГБ: на плате с 1 ГБ она
# упадёт по памяти посреди установки (ADR-0039) — только пакет выпуска.
if [[ -z "$PACKAGE" && ! -f "$APP_DIR/REVISION" ]] && (( $(mem_total_mb) < 1536 )); then
  echo "На плате $(mem_total_mb) МиБ памяти — сборки на месте не хватит. Соберите пакет выпуска" >&2
  echo "(deploy/release/build-release.sh, на ПК — с --docker) и задайте REFLEX_PACKAGE" >&2
  exit 1
fi

echo "== 1. Система =="
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get upgrade -y
# Новое ядро встаёт на место работающего, а модули работающего удаляются
# (Armbian): Docker без перезагрузки не загрузит overlay и nf_tables.
if [[ ! -d "/lib/modules/$(uname -r)" ]]; then
  echo "Обновлено ядро — перезагрузите устройство (reboot) и запустите build-image.sh снова" >&2
  exit 1
fi
# Фото (превью, лицо для терминала) делает встроенный в Bun Bun.Image —
# отдельной утилиты не нужно (ADR-0010).
# nginx — единственная точка входа извне (deploy/nginx/nginx.conf);
# openssl — сертификат TLS, ключи, подпись пакетов; gnupg — шифрование копий.
# unattended-upgrades — исправления безопасности ОС без участия людей;
# systemd-timesyncd — время: от него зависят журнал проходов, сроки доступа,
# расписания терминалов и проверка лицензии.
apt-get install -y curl git unzip ca-certificates ufw nginx openssl gnupg \
  unattended-upgrades systemd-timesyncd
# fake-hwclock: у платы нет часов с батарейкой — до синхронизации время
# начинается с последнего сохранённого, а не с 1970 года. Есть не во всех
# дистрибутивах.
apt-get install -y fake-hwclock || echo "  fake-hwclock недоступен — пропущен"

# Подкачка — сжатая в памяти (zram), а не файлом на SD: на платах с 1–2 ГБ она
# переживает пики (PDF большого отчёта, разбор фото), не изнашивая карту
# (ADR-0039). Armbian настраивает zram сам; файл подкачки Raspberry Pi OS
# (dphys-swapfile) выключается — это запись на SD.
if systemctl list-unit-files dphys-swapfile.service &>/dev/null; then
  dphys-swapfile swapoff 2>/dev/null || true
  systemctl disable --now dphys-swapfile.service 2>/dev/null || true
fi
if [[ -f /etc/default/armbian-zram-config ]]; then
  echo "  zram — настроен Armbian"
else
  apt-get install -y zram-tools
  cat > /etc/default/zramswap <<'CONF'
# СКУД «Рефлекс» (build-image.sh, ADR-0039): подкачка сжатием в памяти.
ALGO=zstd
PERCENT=50
PRIORITY=100
CONF
  systemctl enable zramswap.service
  systemctl restart zramswap.service || echo "  zramswap не запустился — проверьте ядро (модуль zram)"
fi

cat > /etc/apt/apt.conf.d/20auto-upgrades <<'CONF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
CONF
timedatectl set-ntp true

echo
echo "== 2. SSH =="
install -d -m 755 /etc/ssh/sshd_config.d
{
  echo "# СКУД «Рефлекс» (build-image.sh): вход только для обслуживания."
  echo "PermitRootLogin no"
  echo "MaxAuthTries 3"
  echo "LoginGraceTime 30"
  echo "X11Forwarding no"
  if [[ -n "$SSH_AUTHORIZED_KEYS" ]]; then
    echo "PasswordAuthentication no"
    echo "KbdInteractiveAuthentication no"
  fi
} > /etc/ssh/sshd_config.d/10-reflex.conf
if [[ -n "$SSH_AUTHORIZED_KEYS" ]]; then
  [[ -n "$SSH_USER" ]] || { echo "Задайте REFLEX_SSH_USER — пользователя обслуживания" >&2; exit 1; }
  ssh_home=$(getent passwd "$SSH_USER" | cut -d: -f6)
  install -d -m 700 -o "$SSH_USER" -g "$SSH_USER" "$ssh_home/.ssh"
  install -m 600 -o "$SSH_USER" -g "$SSH_USER" "$SSH_AUTHORIZED_KEYS" "$ssh_home/.ssh/authorized_keys"
  echo "  вход по ключу ($SSH_USER), пароль закрыт"
else
  echo "  ВНИМАНИЕ: REFLEX_SSH_AUTHORIZED_KEYS не задан — вход по паролю остаётся. Смените пароль пользователя по умолчанию."
fi
sshd -t
systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true

echo
echo "== 3. Docker (для PostgreSQL) =="
if ! command -v docker &>/dev/null; then
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable docker

echo
echo "== 4. Пользователь приложения =="
# Отдельный непривилегированный пользователь: сервер не должен
# работать от root, но ему нужен доступ к /proc и /sys для отпечатка
# (эти файлы читаются всеми).
if ! id "$APP_USER" &>/dev/null; then
  useradd --system --create-home --shell /usr/sbin/nologin "$APP_USER"
fi
# Образы до аудита 2026-10 добавляли его в группу docker — это права root.
gpasswd -d "$APP_USER" docker 2>/dev/null || true

echo
echo "== 5. Bun $BUN_VERSION =="
# Версия зафиксирована, как и зависимости (AGENTS.md): без версии установщик
# поставил бы последнюю, и партии разъехались бы.
if [[ "$(/usr/local/bin/bun --version 2>/dev/null || true)" != "$BUN_VERSION" ]]; then
  curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash -s "bun-v$BUN_VERSION"
fi
[[ "$(/usr/local/bin/bun --version)" == "$BUN_VERSION" ]] || { echo "Bun не той версии" >&2; exit 1; }
ln -sf /usr/local/bin/bun /usr/local/bin/bunx

echo
echo "== 6. Ключи вендора =="
install -d -m 755 /etc/reflex
install -m 644 "$RELEASE_PUBLIC_KEY_FILE" /etc/reflex/release-public.pem
openssl pkey -pubin -in /etc/reflex/release-public.pem -noout || { echo "Ключ выпусков не читается" >&2; exit 1; }

echo
echo "== 7. Код приложения =="
if [[ -n "$PACKAGE" ]]; then
  [[ -f "$PACKAGE.sha256" && -f "$PACKAGE.sig" ]] || { echo "Рядом с пакетом нужны .sha256 и .sig" >&2; exit 1; }
  openssl pkeyutl -verify -pubin -inkey /etc/reflex/release-public.pem -rawin \
    -in "$PACKAGE.sha256" -sigfile "$PACKAGE.sig" > /dev/null 2>&1 \
    || { echo "Подпись пакета не сходится" >&2; exit 1; }
  (cd "$(dirname "$PACKAGE")" && sha256sum -c --quiet "$(basename "$PACKAGE").sha256")
  mkdir -p "$APP_DIR"
  tar -xzf "$PACKAGE" -C "$APP_DIR" --strip-components=1
elif [[ -n "$REPO_URL" ]]; then
  git clone --depth 1 "$REPO_URL" "$APP_DIR"
fi
cd "$APP_DIR"

if [[ ! -f REVISION ]]; then
  echo
  echo "== 8. Зависимости и сборка =="
  # Не пакет выпуска — собрать на месте, как build-release.sh: один раз
  # здесь, а не на каждом устройстве, иначе версии разъедутся.
  /usr/local/bin/bun install --frozen-lockfile
  /usr/local/bin/bun run build
  (cd packages/server && /usr/local/bin/bunx --bun prisma generate)
  # Для работы dev-зависимости не нужны: меньше места и меньше уязвимого кода.
  rm -rf node_modules packages/*/node_modules
  /usr/local/bin/bun install --frozen-lockfile --production
fi

echo
echo "== 9. Конфигурация и каталоги данных =="
# Код — root, сервер его только читает.
chown -R root:root "$APP_DIR"
# .env без секретов: их впишет provision.sh. root:reflex 640 — сервер читает,
# но не меняет; nginx (www-data) не читает.
if [[ ! -f .env ]]; then
  sed "s|^LICENSE_PUBLIC_KEY=.*|LICENSE_PUBLIC_KEY=$LICENSE_PUBLIC_KEY|" deploy/production.env > .env
fi
chown "root:$APP_USER" .env
chmod 640 .env
# Суперпользователь базы — отдельно, только root (deploy/postgres.env).
[[ -f "$POSTGRES_ENV" ]] || install -m 600 deploy/postgres.env "$POSTGRES_ENV"
[[ -f /etc/reflex/backup.conf ]] || install -m 644 deploy/backup/backup.conf /etc/reflex/backup.conf
# data/ обязан существовать: это ReadWritePaths юнита (иначе systemd не
# запустит сервис). Фото отдаёт nginx — каталогу нужен проход для www-data.
install -d -o "$APP_USER" -g "$APP_USER" -m 755 data data/photos data/passage-photos
install -d -o "$APP_USER" -g "$APP_USER" -m 700 data/report-originals

echo
echo "== 10. База данных =="
# Только образ: базу создаёт provision.sh вместе с её паролем. Пароль здесь
# лишь для разбора docker-compose.yml, контейнер не запускается.
POSTGRES_PASSWORD=unused compose pull

echo
echo "== 11. Системные файлы: юниты, nginx, журнал =="
install_system_files "$APP_DIR"
# Сайт default из пакета слушает 80-й порт; наш nginx.conf его не подключает,
# но и лежать ему незачем.
rm -f /etc/nginx/sites-enabled/default
systemctl restart systemd-journald
# Сертификата ещё нет (provision.sh) — nginx не запустился бы. Сервер и
# копии без секретов падали бы по кругу — их включает provision.sh.
systemctl disable --now nginx
systemctl disable reflex-server reflex-backup.timer 2>/dev/null || true
# Проверка состояния пропускает неактивный сервер — её можно включить сразу.
systemctl enable reflex-healthcheck.timer

echo
echo "== 12. Фаервол =="
# Снаружи открыт один рабочий порт — 443: интерфейс, API и SSE идут через
# nginx. Сервер (3000) и Postgres (5432) слушают только 127.0.0.1; Postgres
# к тому же опубликован Docker'ом, который ufw обходит, — поэтому привязка
# к 127.0.0.1 в docker-compose.yml, а не правило здесь.
#
# ISAPI и поток событий — исходящие: сервер сам подключается к терминалам.
# Входящий UDP нужен для ответов поиска (SADP, шаг 222), регистрации/звонка
# SIP-станции (5060, шаг 213) и RTP вызова (40000–40099, шаг 216) — SIP и RTP
# только из сетей терминалов, не из любой сети.
ufw --force reset
ufw default deny incoming
ufw default allow outgoing
# SSH — для обслуживания; limit отсекает перебор паролей (6 попыток за 30 с).
ufw limit 22/tcp comment 'SSH (обслуживание)'
ufw allow 443/tcp comment 'веб-интерфейс, API (HTTPS)'
# SADP (UDP с 37020 на 32768–60999), SIP и RTP вызова (из сетей терминалов).
# После reset правил ещё нет — функция добавит их. Повтор на плате их не плодит.
allow_device_firewall
ufw --force enable

echo
echo "================================================"
echo "Эталонный образ готов: версия $(version_of "$APP_DIR")."
echo
echo "Дальше:"
echo "  1. Выключите устройство (сервер не запущен — он стартует после provision.sh)"
echo "  2. Снимите образ карты:"
echo "       dd if=/dev/mmcblk0 of=reflex-v1.img bs=4M status=progress"
echo
echo "Активацию НЕ выполняйте: она делается на каждом устройстве"
echo "отдельно через provision.sh. Он же сменит machine-id и ключи SSH,"
echo "одинаковые сейчас у всех клонов."
echo "================================================"
