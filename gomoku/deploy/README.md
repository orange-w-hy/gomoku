# 部署到自己的服务器

> 当前那个 `trycloudflare.com` 链接只是**把服务跑在你本机 Mac 上、用临时隧道透传**，不是服务器。Mac 休眠、Wi-Fi 切换、隧道进程退出，链接就废了 —— 这就是"两个人对战总是网络不好"的主要原因。要稳定，把服务放到你自己的服务器上。

## 先别踩这个坑：脚本在哪儿、在哪台机器跑

```
➜ cd gomoku                        # ❌ 家目录下没有这个文件夹
zsh: no such file or directory
➜ ./deploy/deploy.sh --host ...    # ❌ 当前目录不对，自然也找不到脚本
```

- 本项目在 DSH 工作区：`/Users/wuhanhanhanyu/Documents/deepseek-harness/default-workspace/gomoku`
- 部署脚本要在**你自己的 Mac 上**运行（它通过 SSH 去操作服务器），**不是**贴到服务器终端里跑
- 用绝对路径最稳：

```bash
cd "/Users/wuhanhanhanyu/Documents/deepseek-harness/default-workspace/gomoku"
./deploy/deploy.sh --host 116.62.86.229 --user root
```

嫌路径长可以建个软链（一次性）：

```bash
ln -s "/Users/wuhanhanhanyu/Documents/deepseek-harness/default-workspace/gomoku" ~/gomoku
cd ~/gomoku && ./deploy/deploy.sh --host 116.62.86.229 --user root
```

脚本已开启 SSH 连接复用（ControlMaster），**root 密码只会提示一次**；想完全免密就把 `deploy/.keys/gomoku_deploy.pub` 追加到服务器 `~/.ssh/authorized_keys`，然后用 `-i` 指定私钥即可。

## 更新/重新部署（覆盖旧版本吗？）

**会覆盖代码，不会覆盖环境。** 再跑一次同样的命令即可，脚本是幂等的：

```bash
cd "/Users/wuhanhanhanyu/Documents/deepseek-harness/default-workspace/gomoku"
# 用你上次完全相同的参数（--host/--user，以及 --domain 或 --no-nginx）
./deploy/deploy.sh --host 116.62.86.229 --user root
```

| 内容 | 重新部署时的行为 |
| --- | --- |
| 代码（server/public/shared/deploy） | **覆盖**。`rsync --delete`，服务器上被删掉的文件也会同步删除 |
| `node_modules` | 保留，然后 `npm install --omit=dev` 增量更新依赖 |
| systemd 单元 `/etc/systemd/system/gomoku.service` | 重写为相同内容并 `restart` |
| Nginx 站点配置 | 重写为相同内容并 `nginx -t && reload` |
| 房间与对局（内存） | **丢失**。服务重启瞬间正在下的棋会断，玩家需重新开房（页面会提示重连失败） |
| 服务器上的其它服务/站点 | 不动（IP 模式下只备份并停用过的 Ubuntu 默认站点，不会反复操作） |

> 建议挑没人对局的时候更新，或提前跟对手说一声；重启耗时约 1~2 秒。

### 自动备份与回滚

新版部署前，脚本会把服务器上的旧代码打包到 `/opt/gomoku-backup-<时间戳>/code.tar.gz`（默认保留最近 3 份，可用 `KEEP_BACKUPS=5` 调整）。

回滚：

```bash
ssh root@116.62.86.229 'ls -1d /opt/gomoku-backup-*'     # 看有哪些备份
ssh root@116.62.86.229                                    # 登录后执行：
#   cd /opt/gomoku
#   tar -xzf /opt/gomoku-backup-20261207-163000/code.tar.gz
#   sudo systemctl restart gomoku
#   curl -fsS http://127.0.0.1:8787/healthz
```

### 如果你上次是手动部署的（没用脚本）

```bash
# 本地
cd "/Users/wuhanhanhanyu/Documents/deepseek-harness/default-workspace/gomoku"
rsync -az --delete --exclude node_modules --exclude screenshots --exclude .git \
  ./ root@116.62.86.229:/opt/gomoku/

# 服务器
cd /opt/gomoku && npm install --omit=dev
sudo systemctl restart gomoku     # 服务名以你当时创建的为准：systemctl list-units | grep -i gomoku
curl -fsS http://127.0.0.1:8787/healthz
```

### 部署后自检（本地跑，走公网）

```bash
curl https://你的域名/healthz            # 或 http://116.62.86.229/healthz
WS_URL=wss://你的域名/ws node scripts/e2e.mjs
BASE_URL=https://你的域名 node scripts/ui-test.mjs
```

## 方案对比

| 方案 | 稳定性 | 适用 |
| --- | --- | --- |
| 本机 + cloudflared 临时隧道 | 差（进程/休眠即断，无 SLA） | 临时演示、自己两台设备试试 |
| **自己的服务器（systemd + Nginx + HTTPS）** | 好（开机自启、崩溃自启、独立公网 IP） | 长期使用、发给朋友玩 |
| Docker Compose | 好 | 已有 Docker 环境 |
| Render / Railway 等平台 | 中（免费实例会休眠） | 不想碰服务器 |

---

## 阿里云 ECS（Ubuntu 22.04）实测路径

这台机器：`116.62.86.229`，2C8G，Ubuntu 22.04，**22/80 端口已开放，Nginx 已装，443 未开，8787 未放行**。

因此推荐：**应用只监听 127.0.0.1:8787，Nginx 独占 80 反代**，不用改安全组，直接 `http://116.62.86.229/` 访问。

```bash
# 在本地 gomoku/ 目录执行（无域名 → 自动写 listen 80 default_server 的站点）
./deploy/deploy.sh --host 116.62.86.229 --user root

# 之后有域名了，再加站点并上 HTTPS
./deploy/deploy.sh --host 116.62.86.229 --user root --domain gomoku.example.com
```

脚本在 IP 模式下会：备份并停用 `/etc/nginx/sites-enabled/default`（Ubuntu 自带欢迎页，否则抢 `default_server`），写入 `conf.d/gomoku-ip.conf`，`nginx -t` 通过后 reload。想还原：

```bash
sudo mv /etc/nginx/sites-enabled/default.bak-gomoku /etc/nginx/sites-enabled/default
sudo rm -f /etc/nginx/conf.d/gomoku-ip.conf
sudo nginx -t && sudo systemctl reload nginx
```

**阿里云安全组**：
- 已开的 22/80 不用动；
- 想用 `http://IP:8787` 直连，才需要放行 TCP 8787（不推荐，走 80 反代更好）；
- 以后上 HTTPS 需要放行 443，并把域名 A 记录解析到 `116.62.86.229`。

**没有域名怎么办**：先用 `http://116.62.86.229/` 玩；浏览器对纯 IP 站点不会弹"不安全"以外的问题，WebSocket 走 `ws://` 正常。想上 HTTPS 必须有域名（IP 证书基本申请不到）。

## 一条命令部署（在本地 Mac 的 `gomoku/` 目录执行）

```bash
# 最小：只跑服务，用 IP:8787 访问（记得放行安全组/防火墙 TCP 8787）
./deploy/deploy.sh --host 1.2.3.4 --user root --no-nginx

# 推荐：服务器上已有 Nginx，用域名 + 自动写好反代
./deploy/deploy.sh --host 1.2.3.4 --user ubuntu --domain gomoku.yourdomain.com

# 非 22 端口 / 自定义目录与端口
./deploy/deploy.sh --host 1.2.3.4 --user deploy --ssh-port 2222 \
  --remote-path /srv/gomoku --port 9000 --domain gomoku.yourdomain.com
```

脚本会依次完成：

1. 检查服务器 Node ≥ 18（没有会给出安装命令，不会瞎装）。
2. `rsync` 同步代码（排除 `node_modules`、截图、本地运行目录）。
3. 服务器上 `npm install --omit=dev`（只装 `ws`）。
4. 写 `/etc/systemd/system/gomoku.service`，`enable --now`，并做健康检查。
5. 有 `--domain` 时写 Nginx 反代（含 `Upgrade`/`Connection`，WebSocket 必需）并 reload。

### 上 HTTPS

```bash
ssh -p 22 ubuntu@1.2.3.4
sudo apt-get install -y certbot python3-certbot-nginx
sudo certbot --nginx -d gomoku.yourdomain.com
```

证书配好后浏览器走 `https://`，前端会自动用 `wss://`，不需要改代码。

---

## 手动部署（不想用脚本）

```bash
# 服务器上
sudo mkdir -p /opt/gomoku && sudo chown $USER /opt/gomoku
# 本地
rsync -az --exclude node_modules --exclude screenshots ./ user@host:/opt/gomoku/
# 服务器上
cd /opt/gomoku && npm install --omit=dev
```

`/etc/systemd/system/gomoku.service`：

```ini
[Unit]
Description=Gomoku online
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/gomoku
Environment=PORT=8787
Environment=HOST=127.0.0.1
Environment=PUBLIC_URL=https://gomoku.yourdomain.com
Environment=HEARTBEAT_MS=25000
Environment=DISCONNECT_FORFEIT_MS=120000
ExecStart=/usr/bin/env node server/index.js
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now gomoku
sudo systemctl status gomoku
curl http://127.0.0.1:8787/healthz
```

Nginx（`/etc/nginx/conf.d/gomoku.conf`）：

```nginx
server {
    listen 80;
    server_name gomoku.yourdomain.com;
    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        proxy_buffering off;      # 关键：别缓冲 WebSocket
    }
}
```

---

## Docker

```bash
PUBLIC_URL=https://gomoku.yourdomain.com \
  docker compose -f deploy/docker-compose.yml up -d --build
docker compose -f deploy/docker-compose.yml logs -f
```

容器只监听 `127.0.0.1:8787`，前面照旧放 Nginx/Caddy 做 HTTPS。

---

## 部署完必须做的三件自检

```bash
# 1) 服务活着
curl https://gomoku.yourdomain.com/healthz

# 2) 真实联机链路（建房/落子/重连/超时/禁手/观战，全走公网 WebSocket）
WS_URL=wss://gomoku.yourdomain.com/ws node scripts/e2e.mjs

# 3) 浏览器端完整流程（会生成截图）
BASE_URL=https://gomoku.yourdomain.com node scripts/ui-test.mjs
```

两条测试都通过，说明"落子、同步、重连、计时"在公网上是通的。

---

## 排查"网络不好"的顺序

1. **先看页面右上角状态徽标**：`在线 / 连接中 / 重连中`。徽标变成"重连中"，说明是链路问题，不是游戏逻辑问题。
2. **`sudo journalctl -u gomoku -f`** 看服务端是否重启、OOM、连接被 kill。
3. **`curl -w '%{time_total}\n' https://域名/healthz` 连跑 20 次**，看延迟抖动；超过 1s 要查服务器线路。
4. **Nginx 必须带 `Upgrade`/`Connection` 头**，否则 WebSocket 会被降级/掐断（脚本已写好，手写容易漏）。
5. **不要开多个实例**：房间在进程内存里，多副本会导致两个玩家连到不同进程，表现为"对手操作不显示"。用 `docker compose` 时别 `scale`。
6. 客户端 45 秒收不到任何消息会自动重建连接并 `resume`；服务端 25 秒心跳一次。若你看到频繁重连，多半是链路质量或 Nginx 超时配置。

---

## 常见问题

**Q：服务器在国内，朋友在国外，会不会很卡？**
落子消息只有几十字节，正常跨境延迟 150~300ms 也够用；卡通常来自服务器线路差或丢包，换条线路/加个 CDN（注意 CDN 要支持 WebSocket）即可。

**Q：能不能挂 Cloudflare CDN？**
可以，但要在 Cloudflare 里开启 WebSocket（默认支持），并注意 100 秒空闲超时——我们的心跳是 15~25 秒，不会触发。

**Q：服务重启，正在下的棋怎么办？**
房态在内存，重启即丢。页面会提示重连失败，玩家重新开房即可。需要真正持久化，得接 Redis/数据库（当前版本未实现）。
