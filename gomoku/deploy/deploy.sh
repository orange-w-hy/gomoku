#!/usr/bin/env bash
# 一键把五子棋部署到你自己服务器的脚本（在本地 Mac 上执行）
#
# 用法示例：
#   ./deploy/deploy.sh --host 1.2.3.4 --user root
#   ./deploy/deploy.sh --host 1.2.3.4 --user ubuntu --domain gomoku.example.com
#   ./deploy/deploy.sh --host 1.2.3.4 --user ubuntu --ssh-port 2222 --remote-path /srv/gomoku --port 9000 --no-nginx
#
# 做的事：
#   1. rsync 代码到服务器（排除 node_modules / screenshots / 本地运行时目录）
#   2. 服务器上 npm install --omit=dev
#   3. 写 systemd 单元并启动（开机自启）
#   4. 可选：写 Nginx 反代（转发 WebSocket）+ reload，并提示 certbot 上 HTTPS
set -euo pipefail

HOST=""
USER_NAME=""
SSH_PORT=22
REMOTE_PATH="/opt/gomoku"
PORT=8787
DOMAIN=""
WITH_NGINX=1
SERVICE_NAME="gomoku"
KEEP_BACKUPS="${KEEP_BACKUPS:-3}"

usage() {
  awk 'NR>1 && /^#/ {sub(/^# ?/, ""); print; next} NR>1 && !/^#/ {exit}' "$0"
  echo
  echo "可选参数：--ssh-port 22  --remote-path /opt/gomoku  --port 8787  --domain 域名  --no-nginx"
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --host) HOST="$2"; shift 2 ;;
    --user) USER_NAME="$2"; shift 2 ;;
    --ssh-port) SSH_PORT="$2"; shift 2 ;;
    --remote-path) REMOTE_PATH="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --domain) DOMAIN="$2"; shift 2 ;;
    --no-nginx) WITH_NGINX=0; shift ;;
    -h|--help) usage ;;
    *) echo "未知参数: $1"; usage ;;
  esac
done

[ -n "$HOST" ] || { echo "缺少 --host"; usage; }
[ -n "$USER_NAME" ] || { echo "缺少 --user"; usage; }

LOCAL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
SSH_CTL="/tmp/gomoku-deploy-%r@%h-%p"
SSH_OPTS=(-p "$SSH_PORT" -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15 \
  -o ControlMaster=auto -o ControlPath="$SSH_CTL" -o ControlPersist=180)
RSYNC_SSH="ssh -p ${SSH_PORT} -o ControlMaster=auto -o ControlPath=${SSH_CTL} -o ControlPersist=180"
TARGET="${USER_NAME}@${HOST}"
trap 'ssh -o ControlPath="$SSH_CTL" -O exit "$TARGET" >/dev/null 2>&1 || true' EXIT

echo "▶ 目标：${TARGET}:${SSH_PORT}  →  ${REMOTE_PATH}  (端口 ${PORT})"

echo "▶ 1/5 检查服务器环境（node ≥ 18）"
ssh "${SSH_OPTS[@]}" "$TARGET" 'bash -s' <<'EOF'
set -e
if ! command -v node >/dev/null 2>&1; then
  echo "❌ 服务器没有 Node.js。请先安装 Node 18+："
  echo "   curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt-get install -y nodejs"
  exit 1
fi
major=$(node -v | sed 's/v\([0-9]*\).*/\1/')
if [ "$major" -lt 18 ]; then
  echo "❌ Node 版本过低：$(node -v)，需要 ≥ 18"
  exit 1
fi
echo "   node $(node -v) / npm $(npm -v 2>/dev/null || echo '缺失')"
EOF

echo "▶ 2/5 备份旧版本并同步代码"
# 覆盖前先把服务器上的旧代码打包备份，方便回滚（保留最近 KEEP_BACKUPS 份）
ssh "${SSH_OPTS[@]}" "$TARGET" "set -e
  mkdir -p '${REMOTE_PATH}'
  if [ -f '${REMOTE_PATH}/server/index.js' ]; then
    STAMP=\$(date +%Y%m%d-%H%M%S)
    BACKUP_DIR='${REMOTE_PATH}-backup-\${STAMP}'
    mkdir -p \"\$BACKUP_DIR\"
    tar -C '${REMOTE_PATH}' -czf \"\$BACKUP_DIR/code.tar.gz\" \
      --exclude=node_modules --exclude=.run --exclude='*.log' . 2>/dev/null
    echo \"   已备份旧代码到 \$BACKUP_DIR/code.tar.gz\"
    ls -1d '${REMOTE_PATH}-backup-'* 2>/dev/null | sort | head -n -${KEEP_BACKUPS} | xargs -r rm -rf
  else
    echo '   首次部署，无需备份'
  fi"
rsync -az --delete \
  --exclude 'node_modules' \
  --exclude '.run' \
  --exclude 'screenshots' \
  --exclude '.git' \
  --exclude '*.log' \
  --exclude '.DS_Store' \
  -e "$RSYNC_SSH" \
  "${LOCAL_DIR}/" "${TARGET}:${REMOTE_PATH}/"

echo "▶ 3/5 安装依赖"
ssh "${SSH_OPTS[@]}" "$TARGET" "cd '${REMOTE_PATH}' && npm install --omit=dev --no-audit --no-fund 2>&1 | tail -3"

echo "▶ 4/5 配置 systemd 服务"
SUDO=""
if [ "$(ssh "${SSH_OPTS[@]}" "$TARGET" 'id -u')" != "0" ]; then
  if ! ssh "${SSH_OPTS[@]}" "$TARGET" 'sudo -n true 2>/dev/null'; then
    echo "❌ 需要 root 或免密 sudo 权限来安装 systemd 服务"
    exit 1
  fi
  SUDO="sudo"
fi

ssh "${SSH_OPTS[@]}" "$TARGET" "${SUDO} tee /etc/systemd/system/${SERVICE_NAME}.service > /dev/null" <<EOF
[Unit]
Description=Gomoku online (五子棋在线对战)
After=network.target

[Service]
Type=simple
WorkingDirectory=${REMOTE_PATH}
Environment=PORT=${PORT}
Environment=HOST=127.0.0.1
Environment=PUBLIC_URL=${DOMAIN:+https://$DOMAIN}
Environment=HEARTBEAT_MS=25000
Environment=DISCONNECT_FORFEIT_MS=120000
ExecStart=/usr/bin/env node server/index.js
Restart=always
RestartSec=2
User=${USER_NAME}

[Install]
WantedBy=multi-user.target
EOF

ssh "${SSH_OPTS[@]}" "$TARGET" "${SUDO} systemctl daemon-reload && ${SUDO} systemctl enable --now ${SERVICE_NAME} && sleep 1 && ${SUDO} systemctl --no-pager --lines=5 status ${SERVICE_NAME} | head -12"

echo "▶ 5/5 健康检查（服务器本机 127.0.0.1:${PORT}）"
ssh "${SSH_OPTS[@]}" "$TARGET" "curl -fsS --max-time 5 http://127.0.0.1:${PORT}/healthz || (echo '❌ 服务未启动，查看日志：sudo journalctl -u ${SERVICE_NAME} -n 50'; exit 1)"

if [ "$WITH_NGINX" = "1" ]; then
  if ! ssh "${SSH_OPTS[@]}" "$TARGET" 'command -v nginx >/dev/null 2>&1'; then
    echo "⚠️ 服务器没有 Nginx，跳过反代。直接用 http://${HOST}:${PORT} 访问（需在安全组放行 TCP ${PORT}）"
    WITH_NGINX=0
  else
    if [ -n "$DOMAIN" ]; then
      SERVER_NAME="$DOMAIN"
      LISTEN_LINE="    listen 80;"
      CONF_NAME="${SERVICE_NAME}-${DOMAIN}.conf"
      echo "▶ 配置 Nginx 反代 ${DOMAIN}（含 WebSocket 升级头）"
    else
      SERVER_NAME="_"
      LISTEN_LINE="    listen 80 default_server;"
      CONF_NAME="${SERVICE_NAME}-ip.conf"
      echo "▶ 配置 Nginx 反代（IP 直连 80 端口，含 WebSocket 升级头）"
      ssh "${SSH_OPTS[@]}" "$TARGET" "${SUDO} sh -c '[ -e /etc/nginx/sites-enabled/default ] && mv /etc/nginx/sites-enabled/default /etc/nginx/sites-enabled/default.bak-gomoku' || true"
      echo "   已备份并停用 /etc/nginx/sites-enabled/default（还原：mv 回原名后 reload nginx）"
    fi

    ssh "${SSH_OPTS[@]}" "$TARGET" "${SUDO} tee /etc/nginx/conf.d/${CONF_NAME} > /dev/null" <<EOF
server {
${LISTEN_LINE}
    server_name ${SERVER_NAME};

    client_max_body_size 4m;

    location / {
        proxy_pass http://127.0.0.1:${PORT};
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        proxy_buffering off;
    }
}
EOF
    ssh "${SSH_OPTS[@]}" "$TARGET" "${SUDO} nginx -t && ${SUDO} systemctl reload nginx"
    if [ -n "$DOMAIN" ]; then
      echo "✅ Nginx 已生效。上 HTTPS："
      echo "   ssh -p ${SSH_PORT} ${TARGET} 'sudo apt-get install -y certbot python3-certbot-nginx && sudo certbot --nginx -d ${DOMAIN}'"
    fi
  fi
fi

cat <<EOF

================ 部署完成 ================
服务：systemd ${SERVICE_NAME}（开机自启，崩溃自动重启）
日志：ssh -p ${SSH_PORT} ${TARGET} 'sudo journalctl -u ${SERVICE_NAME} -f'
访问：${DOMAIN:+https://${DOMAIN}}${DOMAIN:-http://${HOST}/}

回滚到上一版（万一新版有问题）：
  ssh -p ${SSH_PORT} ${TARGET} 'ls -1d ${REMOTE_PATH}-backup-* | tail -1'
  # 然后把该目录里的 code.tar.gz 解回 ${REMOTE_PATH}，再 sudo systemctl restart ${SERVICE_NAME}
  # 例：tar -C ${REMOTE_PATH} -xzf ${REMOTE_PATH}-backup-<时间戳>/code.tar.gz && sudo systemctl restart ${SERVICE_NAME}

稳定性自检（在你本机跑，会真的建房间、走子、重连、判超时）：
  WS_URL=${DOMAIN:+wss://${DOMAIN}/ws}${DOMAIN:-ws://${HOST}/ws} node scripts/e2e.mjs
  BASE_URL=${DOMAIN:+https://${DOMAIN}}${DOMAIN:-http://${HOST}/} node scripts/ui-test.mjs
==========================================
EOF

if [ "$WITH_NGINX" = "0" ]; then
  echo "提示：直接用 IP:端口 访问时，记得在防火墙/安全组放行 TCP ${PORT}。"
fi
