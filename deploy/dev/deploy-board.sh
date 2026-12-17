#!/usr/bin/env bash
#
# Плата одной командой — стенд разработки или изделие для заказчика. Ставит СКУД на
# плату с голым Debian/Armbian по SSH или обновляет уже поставленную. Гайд —
# docs/BOARDS.md.
#
#   bun run board root@192.168.0.50              # стенд: пакет из рабочей копии
#   bun run board                                # стенд: та же плата, что в прошлый раз
#   bun run board -- --skip-build                # стенд: последний собранный пакет
#   bun run board:factory root@192.168.0.60 --customer "ООО Ромашка" [--note "счёт 142"]
#                                                # изделие: последний выпуск (bun run release)
#
# Ещё: --timezone Asia/Yekaterinburg (по умолчанию Europe/Moscow), --ssh-port 2222,
# --version 1.2.0 (изделие: не последний выпуск), --hostname reflex-office.
#
# Запуск — на ПК (Git Bash на Windows или Linux) из корня репозитория. Нужны Docker
# (сборка под arm64), bun, ssh, openssl. На плате — 64-битный Debian/Armbian
# (aarch64), пользователь root или с sudo.
#
# Что делает:
#   1. ключи вендора в licenses/private/ (в .gitignore): лицензий, выпусков, токен
#      выдачи ключей — создаёт, если их нет;
#   2. вход по SSH-ключу этого ПК (пароль платы — один раз); вошли root — заводит
#      пользователя обслуживания reflexadmin: установка закрывает вход root по SSH;
#   3. проверяет плату и чинит, что можно: DNS у статического адреса, часы (NTP);
#      битую или поддельную карту — останавливается;
#   4. обновляет ОС платы, при новом ядре перезагружает её;
#   5. пакет: стенд — из рабочей копии (build-release.sh --worktree --docker),
#      изделие — подписанный выпуск из dist-release/;
#   6. лицензия — vendor-server.ts на этом ПК через обратный туннель SSH (наружу на
#      ПК ничего не открывается);
#   7. на плате (deploy/dev/board-install.sh): с нуля — build-image.sh и
#      provision.sh, дальше — reflex-update.sh. Вход по SSH после установки —
#      только по ключу; у изделия пароль root (консоль) заменяется случайным.
#
# Вывод с платы — ещё и в licenses/private/boards/<плата>.log: паспорт изделия
# (код настройки, ключ копий, пароль root изделия).
set -euo pipefail

TARGET=""
TIMEZONE="Europe/Moscow"
SKIP_BUILD=false
SSH_PORT=22
RELEASE_MODE=false
RELEASE_VERSION=""
CUSTOMER=""
NOTE=""
HOST_NAME=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --timezone) TIMEZONE="$2"; shift 2 ;;
    --skip-build) SKIP_BUILD=true; shift ;;
    --ssh-port) SSH_PORT="$2"; shift 2 ;;
    --release) RELEASE_MODE=true; shift ;;
    --version) RELEASE_VERSION="$2"; shift 2 ;;
    --customer) CUSTOMER="$2"; shift 2 ;;
    --note) NOTE="$2"; shift 2 ;;
    --hostname) HOST_NAME="$2"; shift 2 ;;
    -*) echo "Неизвестный аргумент: $1" >&2; exit 2 ;;
    *) TARGET="$1"; shift ;;
  esac
done

ROOT=$(git rev-parse --show-toplevel)
cd "$ROOT"
KEYS="$ROOT/licenses/private"
BOARDS="$KEYS/boards"
LAST_TARGET="$BOARDS/last-dev-target"
RELEASE_KEY="$KEYS/release-private.pem"
RELEASE_PUBLIC="$KEYS/release-public.pem"
TOKEN_FILE="$KEYS/vendor-token"
VENDOR_KEY="$KEYS/vendor-private.pem"
# Порт выдачи ключей — один и тот же на ПК и (через туннель) на плате, только loopback.
VENDOR_PORT=19000
SSH_KEY="$HOME/.ssh/id_ed25519"
SSH_OPTS=(-o ConnectTimeout=10 -o ServerAliveInterval=30 -o Port="$SSH_PORT" -i "$SSH_KEY")
# Не /tmp: в Debian 13 это tmpfs, пакет на 130 МБ лёг бы в память платы с 1 ГБ.
REMOTE_STAGE=/var/tmp/reflex-deploy
SERVICE_USER=reflexadmin

step() { printf '\n\033[1m== %s ==\033[0m\n' "$1"; }
die() { echo "ОШИБКА: $1" >&2; exit 1; }
# Фаервол установленной платы пускает не больше 6 SSH-подключений за 30 с с
# адреса (build-image.sh, ufw limit): чаще — подключение молча висит до таймаута.
# Одно общее подключение (ControlMaster) ssh из Git for Windows не умеет —
# подключения разносятся во времени, не чаще раза в 8 с (6 с — шестое подключение
# ложится ровно на границу окна в 30 с и режется).
# Время — в файле: часть вызовов идёт из подоболочек (read < <(remote …)).
PACE_FILE=$(mktemp)
trap 'rm -f "$PACE_FILE"' EXIT
pace() {
  local last wait
  last=$(cat "$PACE_FILE" 2>/dev/null)
  wait=$(( ${last:-0} + 8 - $(date +%s) ))
  if (( wait > 0 )); then sleep "$wait"; fi
  date +%s > "$PACE_FILE"
}
sshp() { pace; ssh "${SSH_OPTS[@]}" "$@"; }
scpp() { pace; scp "${SSH_OPTS[@]}" "$@"; }
remote() { sshp "$TARGET" "$@"; }
# С терминалом: sudo может спросить пароль.
remote_tty() { sshp -tt "$TARGET" "$@"; }

if [[ -z "$TARGET" && "$RELEASE_MODE" == false && -f "$LAST_TARGET" ]]; then
  TARGET=$(cat "$LAST_TARGET")
  echo "Плата из прошлого запуска: $TARGET"
fi
[[ -n "$TARGET" ]] || die "укажите плату: bun run board root@адрес (см. docs/BOARDS.md)"
if [[ "$RELEASE_MODE" == true ]]; then
  [[ -n "$CUSTOMER" ]] || die "изделию нужен заказчик: --customer \"ООО Ромашка\" — он попадёт в реестр лицензий"
  [[ "$SKIP_BUILD" == false ]] || die "--skip-build — только для стенда: изделие ставится из выпуска"
fi

step "Проверка ПК"
for tool in git bun docker ssh scp ssh-keygen openssl tar curl; do
  command -v "$tool" &>/dev/null || die "нет $tool"
done
[[ "$RELEASE_MODE" == true ]] || docker info &>/dev/null || die "Docker не отвечает — запустите Docker Desktop"

step "Ключи вендора (licenses/private/)"
mkdir -p "$BOARDS"
if [[ ! -f "$VENDOR_KEY" ]]; then
  bun packages/server/src/modules/license/cli/keygen.ts > /dev/null
  echo "  создан ключ лицензий"
fi
LICENSE_PUBLIC_KEY=$(bun -e "
  const { createPublicKey } = require('node:crypto');
  const pem = require('node:fs').readFileSync(process.argv[1], 'utf8');
  process.stdout.write(createPublicKey(pem).export({ type: 'spki', format: 'der' }).toString('base64'));
" "$VENDOR_KEY")
if [[ ! -f "$RELEASE_KEY" ]]; then
  (umask 077; openssl genpkey -algorithm ed25519 -out "$RELEASE_KEY" 2>/dev/null)
  echo "  создан ключ выпусков"
fi
openssl pkey -in "$RELEASE_KEY" -pubout -out "$RELEASE_PUBLIC" 2>/dev/null
if [[ ! -f "$TOKEN_FILE" ]]; then
  (umask 077; openssl rand -hex 24 > "$TOKEN_FILE")
  echo "  создан токен выдачи ключей"
fi
echo "  готово"

# Пакет — до платы: если выпуска нет, незачем трогать плату.
if [[ "$RELEASE_MODE" == true ]]; then
  if [[ -z "$RELEASE_VERSION" ]]; then
PACKAGE=$(
      find dist-release -maxdepth 1 -type f -name 'reflex-*.tar.gz' ! -name '*-dev.*' \
        -printf '%T@ %p\n' 2>/dev/null | sort -nr | sed -n '1s/^[^ ]* //p'
    )
    [[ -n "$PACKAGE" ]] || die "в dist-release/ нет выпуска — сначала bun run release"
  else
    PACKAGE="dist-release/reflex-$RELEASE_VERSION.tar.gz"
    [[ -f "$PACKAGE" ]] || die "нет $PACKAGE — bun run release $RELEASE_VERSION"
  fi
  VERSION=$(basename "$PACKAGE" .tar.gz)
  VERSION=${VERSION#reflex-}
  openssl pkeyutl -verify -pubin -inkey "$RELEASE_PUBLIC" -rawin -in "$PACKAGE.sha256" -sigfile "$PACKAGE.sig" &>/dev/null \
    || die "подпись $PACKAGE не сходится с ключом выпусков licenses/private/"
  echo "  выпуск $VERSION, подпись верна"
fi

step "SSH: $TARGET"
if [[ ! -f "$SSH_KEY" ]]; then
  ssh-keygen -q -t ed25519 -N "" -C "reflex@$(hostname)" -f "$SSH_KEY"
  echo "  создан ключ $SSH_KEY"
fi
if ! sshp -o BatchMode=yes -o StrictHostKeyChecking=accept-new "$TARGET" true 2>/dev/null; then
  echo "  входа по ключу нет — введите пароль пользователя платы (один раз):"
  ssh -o ConnectTimeout=10 -o Port="$SSH_PORT" -o StrictHostKeyChecking=accept-new "$TARGET" \
    'umask 077 && mkdir -p ~/.ssh && cat >> ~/.ssh/authorized_keys' < "$SSH_KEY.pub" \
    || die "не удалось войти на плату. Плату перепрошили — у неё новый ключ хоста: ssh-keygen -R ${TARGET#*@}"
  sshp -o BatchMode=yes "$TARGET" true || die "вход по ключу так и не заработал"
fi
read -r arch mem_mb os_id remote_user has_sudo < <(remote \
  '. /etc/os-release; echo "$(uname -m) $(awk "/^MemTotal:/ {print int(\$2/1024)}" /proc/meminfo) $ID $(id -un) $(command -v sudo >/dev/null && echo yes || echo no)"')
echo "  $os_id, $arch, $mem_mb МиБ, пользователь $remote_user"
[[ "$arch" == aarch64 ]] || die "плата не 64-битная ($arch): Bun на ней не работает"
[[ "$os_id" == debian || "$os_id" == ubuntu ]] || echo "  ВНИМАНИЕ: $os_id — скрипты установки проверялись на Debian"
if [[ "$remote_user" == root ]]; then
  SUDO=""
elif [[ "$has_sudo" == yes ]]; then
  SUDO="sudo"
else
  die "на плате нет sudo — войдите как root или поставьте sudo (su -c 'apt-get install -y sudo && usermod -aG sudo $remote_user')"
fi

step "Плата: карта, сеть, часы"
# До установки, а не посреди неё: первая плата стенда упала на середине обновления
# ядра (поддельная SD-карта «250 ГБ», ext4 ушла в read-only).
read -r root_ro fs_errors card < <(remote \
  'echo "$(findmnt -no OPTIONS / | grep -qE "(^|,)(ro|emergency_ro)(,|$)" && echo yes || echo no) $(dmesg 2>/dev/null | grep -c "EXT4-fs error") $(cat /sys/block/mmcblk*/device/name 2>/dev/null | head -n 1 | grep . || echo -)"')
[[ "$root_ro" == no ]] || die "корневая файловая система платы — только чтение: карта выдаёт ошибки. Замените карту (проверьте H2testw) и перепрошейте"
[[ "$fs_errors" == 0 ]] || die "в журнале ядра платы ошибки ext4 ($fs_errors) — карта повреждена или поддельная. Замените карту (проверьте H2testw) и перепрошейте"
echo "  носитель: $card, ошибок нет"

# Armbian со статическим адресом из мастера первой загрузки — без DNS: ни пакетов,
# ни NTP. Отдельный файл netplan с DNS (шлюз и 8.8.8.8) для интерфейса маршрута
# по умолчанию: netplan объединяет файлы, свой файл заказчика не правится.
if ! remote 'getent hosts deb.debian.org >/dev/null'; then
  echo "  DNS не работает — добавляю шлюз и 8.8.8.8 (/etc/netplan/90-reflex-dns.yaml)"
  remote 'cat > /var/tmp/reflex-dns.sh' <<'SCRIPT'
set -e
read -r gateway iface < <(ip -4 route show default | awk '{print $3, $5; exit}')
[ -n "$gateway" ] && [ -d /etc/netplan ] || exit 1
umask 077
cat > /etc/netplan/90-reflex-dns.yaml <<YAML
# СКУД «Рефлекс» (deploy-board.sh): у статического адреса не было DNS.
network:
  version: 2
  ethernets:
    $iface:
      nameservers:
        addresses: [$gateway, 8.8.8.8]
YAML
netplan apply
sleep 3
SCRIPT
  remote_tty "$SUDO bash /var/tmp/reflex-dns.sh; rm -f /var/tmp/reflex-dns.sh" || true
  remote 'getent hosts deb.debian.org >/dev/null' \
    || die "плата не находит deb.debian.org — нет DNS. Добавьте nameservers в /etc/netplan/*.yaml (или включите DHCP) и netplan apply"
  echo "  DNS работает"
fi

drift=$(( $(date +%s) - $(remote 'date +%s') ))
if (( ${drift#-} >= 300 )); then
  echo "  часы платы расходятся с ПК на $(( ${drift#-} / 60 )) мин — включаю NTP"
  remote_tty "$SUDO bash -c 'timedatectl set-ntp true; systemctl restart systemd-timesyncd; for i in \$(seq 1 30); do [ \"\$(timedatectl show -p NTPSynchronized --value)\" = yes ] && exit 0; sleep 2; done; exit 1'" \
    || die "часы платы не синхронизировались за минуту: доступен ли NTP (UDP 123) из сети платы?"
  echo "  часы синхронизированы"
fi

if [[ "$remote_user" == root ]]; then
  step "Пользователь обслуживания $SERVICE_USER"
  # build-image.sh закрывает вход root по SSH (PermitRootLogin no): плата, на
  # которую зашли root, после установки осталась бы без входа. Дальше — свой
  # пользователь с ключом этого ПК и sudo без пароля: вход только по ключу (пароля
  # у него нет), то же, что вход root по ключу.
  remote "set -e
    command -v sudo >/dev/null || apt-get install -y -qq sudo >/dev/null
    id -u $SERVICE_USER >/dev/null 2>&1 || useradd -m -s /bin/bash -G sudo $SERVICE_USER
    install -d -m 700 -o $SERVICE_USER -g $SERVICE_USER /home/$SERVICE_USER/.ssh
    install -m 600 -o $SERVICE_USER -g $SERVICE_USER /root/.ssh/authorized_keys /home/$SERVICE_USER/.ssh/authorized_keys
    echo '$SERVICE_USER ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/90-$SERVICE_USER
    chmod 440 /etc/sudoers.d/90-$SERVICE_USER"
  TARGET="$SERVICE_USER@${TARGET#*@}"
  SUDO="sudo"
  sshp -o BatchMode=yes "$TARGET" sudo -n true || die "пользователь $SERVICE_USER не заработал"
  echo "  дальше — $TARGET (ключ этого ПК, sudo)"
fi
SSH_USER=${TARGET%@*}

step "Обновление ОС платы"
# До build-image.sh и с перезагрузкой: Armbian ставит новое ядро на место
# работающего и удаляет модули работающего — без перезагрузки Docker не загрузит
# overlay и nf_tables и не запустится (так упала вторая установка стенда).
remote_tty "$SUDO env DEBIAN_FRONTEND=noninteractive sh -c 'apt-get update -qq && apt-get -y -qq full-upgrade >/dev/null'"
if remote '[ -d "/lib/modules/$(uname -r)" ] && [ ! -f /var/run/reboot-required ]'; then
  echo "  перезагрузка не нужна"
else
  echo "  новое ядро — перезагрузка платы"
  remote_tty "$SUDO systemctl reboot" || true
  sleep 15
  for _ in $(seq 1 40); do
    sshp -o BatchMode=yes -o ConnectTimeout=5 "$TARGET" true 2>/dev/null && break
    sleep 5
  done
  sshp -o BatchMode=yes "$TARGET" true 2>/dev/null || die "плата не вернулась после перезагрузки за 3,5 мин"
  echo "  плата снова на связи: $(remote uname -r)"
fi

if [[ "$RELEASE_MODE" == true ]]; then
  : # пакет выбран выше
elif [[ "$SKIP_BUILD" == true ]]; then
  step "Пакет: последний собранный"
  PACKAGE=$(ls -t dist-release/reflex-0.0.0-dev.*.tar.gz 2>/dev/null | head -n 1 || true)
  [[ -n "$PACKAGE" ]] || die "в dist-release/ нет пакета стенда — запустите без --skip-build"
  VERSION=$(basename "$PACKAGE" .tar.gz)
  VERSION=${VERSION#reflex-}
else
  VERSION="0.0.0-dev.$(date +%Y%m%d.%H%M%S)"
  step "Пакет $VERSION из рабочей копии (Docker, arm64 — несколько минут)"
  ./deploy/release/build-release.sh "$VERSION" --key "$RELEASE_KEY" --worktree --docker
  PACKAGE="dist-release/reflex-$VERSION.tar.gz"
fi

step "Копирование на плату"
remote "rm -rf $REMOTE_STAGE && mkdir -p $REMOTE_STAGE && chmod 700 $REMOTE_STAGE"
scpp -q "$PACKAGE" "$PACKAGE.sha256" "$PACKAGE.sig" "$RELEASE_PUBLIC" "$TOKEN_FILE" \
  "$SSH_KEY.pub" deploy/dev/board-install.sh "$TARGET:$REMOTE_STAGE/"

step "Выдача ключей лицензий (на ПК, 127.0.0.1:$VENDOR_PORT)"
bun packages/server/src/modules/license/cli/vendor-server.ts \
  --host 127.0.0.1 --port "$VENDOR_PORT" --token-file "$TOKEN_FILE" > /dev/null &
vendor_pid=$!
trap 'kill "$vendor_pid" 2>/dev/null || true; rm -f "$PACE_FILE"' EXIT
for _ in $(seq 1 20); do
  curl -s "http://127.0.0.1:$VENDOR_PORT/health" &>/dev/null && break
  sleep 0.5
done
curl -s "http://127.0.0.1:$VENDOR_PORT/health" &>/dev/null || die "vendor-server.ts не запустился (порт $VENDOR_PORT занят?)"

board=${TARGET#*@}
LOG="$BOARDS/$board.log"
[[ "$RELEASE_MODE" == true ]] && LOG="$BOARDS/$board-$(date +%Y%m%d-%H%M%S).log"
if [[ "$RELEASE_MODE" == true ]]; then
  customer_args=(--customer "$CUSTOMER" --note "${NOTE:-bun run board:factory}")
else
  customer_args=(--customer "Тестовый стенд" --note "bun run board $VERSION")
fi
[[ -z "$HOST_NAME" ]] || customer_args+=(--hostname "$HOST_NAME")
step "Установка на плате"
# -R: плата ходит на 127.0.0.1:19000 → выдача ключей на ПК. Аргументы — в
# кавычках printf %q: заказчик с пробелами и кавычками доходит до платы целым.
remote_command=$(printf '%q ' $SUDO bash "$REMOTE_STAGE/board-install.sh" \
  --stage "$REMOTE_STAGE" --version "$VERSION" --license-public-key "$LICENSE_PUBLIC_KEY" \
  --vendor-host "127.0.0.1:$VENDOR_PORT" --timezone "$TIMEZONE" --ssh-user "$SSH_USER" "${customer_args[@]}")
if ! sshp -tt -o ExitOnForwardFailure=yes -R "$VENDOR_PORT:127.0.0.1:$VENDOR_PORT" "$TARGET" \
  "$remote_command" | tee -a "$LOG"; then
  die "установка на плате не удалась — вывод выше и в $LOG"
fi

# provision.sh при первой установке создаёт плате свои ключи хоста SSH
# (идентичность клона): следующий запуск упёрся бы в «host key has changed».
# Только что прошла сессия с прежним ключом — новый принимается сразу.
if ! sshp -o BatchMode=yes "$TARGET" true 2>/dev/null; then
  if [[ "$SSH_PORT" == 22 ]]; then ssh-keygen -R "$board" >/dev/null 2>&1; else ssh-keygen -R "[$board]:$SSH_PORT" >/dev/null 2>&1; fi
  sshp -o BatchMode=yes -o StrictHostKeyChecking=accept-new "$TARGET" true 2>/dev/null \
    && echo "  provision.sh сменил ключ хоста платы — новый записан в known_hosts"
fi

if [[ "$RELEASE_MODE" == true ]]; then
  # Пароль root из образа (Armbian — 1234) знает любой: он открывал бы консоль
  # платы. По SSH root не входит (build-image.sh), а этот — для монитора с клавиатурой.
  root_password=$(openssl rand -base64 18 | tr -d '/+=' | cut -c1-20)
  printf 'root:%s\n' "$root_password" | remote "sudo chpasswd"
  echo "  Пароль root (вход с монитора и клавиатуры): $root_password" | tee -a "$LOG"
else
  echo "$TARGET" > "$LAST_TARGET"
fi

step "Готово"
echo "  Интерфейс: https://$board/  (сертификат самоподписанный — браузер предупредит)"
echo "  Паспорт изделия (код настройки, ключ копий) — выше и в $LOG"
if [[ "$RELEASE_MODE" == true ]]; then
  echo "  Обновить это изделие: bun run board:factory $TARGET --customer \"$CUSTOMER\" (после bun run release)"
else
  echo "  Обновить после правок: bun run board"
fi
