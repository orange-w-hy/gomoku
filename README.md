# 五子棋 v4.1 · 本地双人 / 人机对战 / 在线房间

> 零构建前端 + Node.js / WebSocket 单进程服务端。落子、轮次、禁手、计时、超时全部由服务端判定（本地与人机在浏览器内用同一份规则）。

三种玩法：

| 玩法 | 需要什么 | 谁能玩 |
| --- | --- | --- |
| 本地双人 | 纯静态文件 | 打开网页就能玩 |
| 人机对战（5 档难度） | 纯静态文件 | 打开网页就能玩 |
| **在线房间（联机）** | **Node 服务端（`node server/index.js`）** | 双方各自打开同一个网址 |

> 🌐 **在线试玩（GitHub Pages）**：<https://orange-w-hy.github.io/gomoku/>
> 源码仓库：<https://github.com/orange-w-hy/gomoku> · 许可证：[MIT](LICENSE)
>
> 上面这个 Pages 地址是**静态版**（本地双人 + 人机 + 三套主题都能玩）；「在线房间」联机需要 Node 服务端，谁想联机就按 [第 2 节](#2-在线联机怎么部署给别人玩) 部署一个，再把新地址发给朋友。
>
> 界面有三套主题（浅色 / 深色 / **樱色·小樱主题**），v4 主打的樱色主题特色与配图见 [第 4 节](#4-主题小樱主题v4-特色)。
> 重要：在线联机**必须有人部署 Node 服务端**；只放到 GitHub Pages 这类静态托管时，页面会自动检测到没有服务端，把「在线房间」入口置灰并提示去看部署说明，本地双人和人机照常可玩。

---

## 1. 本地跑起来

```bash
cd gomoku
npm install          # 运行时只有 ws 一个依赖
node server/index.js # 或 npm start / ./start.sh
# 打开 http://127.0.0.1:8787
```

只想要静态版（本地 + 人机，无在线）：

```bash
npm run build:static   # 生成 dist/（public/* + shared/）
# 把 dist/ 丢到任何静态托管（GitHub Pages / Vercel / Netlify / 对象存储）即可
# 本地预览：npx serve dist
```

---

## 2. 在线联机怎么部署（给别人玩）

只要让 `node server/index.js` 在公网跑起来即可，没有数据库、没有其他外部服务。下面任选一种。

### 方案 A：Render 免费 Web Service（最省事，推荐给没有服务器的人）

1. 把代码推到 GitHub 仓库（不要提交 `node_modules/`）。
2. 打开 <https://render.com> → **New → Web Service** → 连接这个 GitHub 仓库。
3. 填写：
   - Runtime：**Node**
   - Build Command：`npm install --omit=dev`
   - Start Command：`node server/index.js`
   - Instance Type：Free（或付费）
   - Health Check Path：`/healthz`
4. Create Web Service，等 1~2 分钟，得到一个 `https://xxx.onrender.com` 地址。
5. 把这个地址发给朋友 → 首页进「在线房间」→ 创建房间 → 复制邀请链接发过去 → 双方点「准备」自动开局。

> 当前仓库自带的静态演示站（GitHub Pages）是 <https://orange-w-hy.github.io/gomoku/>，只能本地双人 + 人机；在线联机的地址要等你按本节部署好之后才有。

注意：

- **只能 1 个实例**（房间状态在进程内存里，多实例会让两个人连到不同进程）。
- 免费实例**闲置约 15 分钟会休眠**，下次打开要等几十秒冷启动；休眠会清空进行中的房间。
- Render 自动给 HTTPS，前端会自动用 `wss://`，不用改代码。
- 不需要设置 `PORT`，平台会自动注入，代码已读取。

### 方案 B：自己的服务器（VPS / 云主机）

在**本地已克隆的项目目录**里执行一键脚本（需服务器是 Ubuntu/Debian、root 或有 sudo、已装 Node ≥ 18 与 Nginx；脚本不会替你装 Node）：

```bash
# 有域名 + Nginx 反代（脚本会写好 WebSocket 升级头）
./deploy/deploy.sh --host <服务器IP> --user root --domain gomoku.example.com

# 没域名、用 IP 的 80 端口访问（脚本会备份并停用 Nginx 默认站点）
./deploy/deploy.sh --host <服务器IP> --user root
```

脚本流程：检查 Node → 备份旧代码 → rsync 同步 → `npm install --omit=dev` → 写 systemd（开机自启、崩溃重启）→ 健康检查 → 配 Nginx 并 reload。之后再上 HTTPS：

```bash
ssh root@<服务器IP> 'apt-get install -y certbot python3-certbot-nginx && certbot --nginx -d gomoku.example.com'
```

不想用脚本的手动版（Nginx 必须带 `Upgrade`/`Connection` 头，否则联机会断）：

```ini
# /etc/systemd/system/gomoku.service
[Unit]
Description=Gomoku online
After=network.target
[Service]
WorkingDirectory=/opt/gomoku
Environment=PORT=8787
Environment=HOST=127.0.0.1
ExecStart=/usr/bin/env node server/index.js
Restart=always
[Install]
WantedBy=multi-user.target
```

```nginx
server {
    listen 80;
    server_name gomoku.example.com;
    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        proxy_buffering off;
    }
}
```

```bash
cd /opt/gomoku && npm install --omit=dev
sudo systemctl daemon-reload && sudo systemctl enable --now gomoku
curl http://127.0.0.1:8787/healthz
```

### 方案 C：Docker / 其他平台

```bash
# Docker（容器只绑本机 8787，前面放 Nginx/Caddy 做 HTTPS）
docker compose -f deploy/docker-compose.yml up -d --build
# 或直接：docker build -t gomoku . && docker run -d -p 8787:8787 gomoku
```

- **Railway**：New Project → Deploy from GitHub repo → 自动识别 Node → Start Command 填 `node server/index.js` → Generate Domain。
- **Fly.io**：仓库里有 `Dockerfile`，`fly launch` 后 `fly scale count 1`。
- 任何支持「Node 进程 + WebSocket + 环境变量 PORT」的平台都能跑，规则同上：**单实例**。

### 部署完自检

```bash
curl https://<你的地址>/healthz
WS_URL=wss://<你的地址>/ws node scripts/e2e.mjs     # 建房/落子/重连/超时/禁手/观战 全链路
BASE_URL=https://<你的地址> node scripts/ui-test.mjs # 浏览器全流程（需要本机 Chrome）
```

### 在线联机常见问题

| 现象 | 原因 / 处理 |
| --- | --- |
| 页面能开，但显示「尚未部署服务端」 | 只部署了静态文件。需要按上面方案 A/B/C 跑 `node server/index.js`（同域名反代到 `/` 和 `/ws`） |
| 双方都点准备后没反应 | 服务端进程还是旧版本代码，重启：`systemctl restart gomoku`（或平台 Redeploy） |
| 对手操作不同步 | Nginx 漏了 `Upgrade`/`Connection` 头或 `proxy_buffering off` |
| 重启后房间没了 | 正常：房态在内存里，重启/休眠会清空，玩家需重新开房 |
| 两个人连上却不是同一局 | 开了多实例/多副本，改成单实例 |
| 手机打不开 / 连不上 | 用 HTTPS 域名访问；`ws://` 在部分移动浏览器下会被限制 |

---

## 3. 只部署静态版（GitHub Pages，永久免费）

适合「不需要联机，只要别人能打开下本地双人 / 人机」：

1. 推到 GitHub，仓库 **Settings → Pages → Build and deployment → Source 选 GitHub Actions**。
2. 仓库已带 `.github/workflows/pages.yml`：每次 push `main` 自动执行 `node scripts/build-static.mjs`（把 `public/` 拷到 `dist/`，再把 `shared/` 拷到 `dist/shared/`）并发布 `dist/`。
3. 等 Actions 跑完，访问 **<https://orange-w-hy.github.io/gomoku/>**（别人的仓库就是 `https://<用户名>.github.io/<仓库名>/`）。
4. 页面启动时会请求 `/api/stats`；静态站没有这个接口，于是自动进入「静态模式」：顶部提示「本地双人、人机可玩；在线联机需部署 Node 服务端」，「在线房间」卡片变虚线禁用，点击只会展开部署说明。

Vercel / Netlify：Build Command 填 `node scripts/build-static.mjs`，Output Directory 填 `dist`；不需要任何环境变量。

> 说明：静态版用的是相对路径（`./js/…`、`../shared/…`、`./assets/…`），所以在 `/仓库名/` 这种子路径下也能正常加载；带服务端时行为不变。

---

## 4. 主题：小樱主题（v4 特色）

首页右上角的主题按钮在 **浅色 → 深色 → 樱色** 之间循环，选择存在浏览器 localStorage 里。其中的「樱色」（小樱主题）是 v4 的主打：

| 特色 | 说明 |
| --- | --- |
| **头像棋子** | 黑棋 = 紫色猫头，白棋 = 黄色熊头；Canvas 圆形裁剪绘制，落子、悬停/触摸预览、复盘棋盘、玩家卡、房间座位的小棋子全部同步 |
| **粉色壁纸** | 全屏固定背景，按高度铺满并**靠右对齐**，小樱完整露在右侧；上层叠一道横向柔白渐变，保证文字可读 |
| **樱色棋盘** | 浅粉棋盘 + 玫红网格线 + 粉色外框，最后一手用玫红标记，胜利连线偏豆绿 |
| **界面配色** | 玫红强调色 `#d8587e`，面板半透明磨砂（`backdrop-filter`）；页面底色从壁纸边缘取色，左侧看不出接缝 |
| **响应式** | 手机竖屏时壁纸自动铺满整屏、人物落在底部；棋盘仍按视口宽高自适应，两段式落子照常可用 |
| **零额外依赖** | 只多 3 个静态文件（约 280KB）：`public/assets/stone-cat.png`、`stone-bear.png`、`sakura-bg.jpg`，Canvas 直接绘制，无第三方库 |

**对局页（桌面）**

![小樱主题对局页](screenshots/31-v4-game.png)

| 首页 | 手机端 |
| --- | --- |
| ![小樱主题首页](screenshots/30-v4-home.png) | ![小樱主题手机端](screenshots/32-v4-mobile.png) |

> 另外两套主题：**浅色**（纸感背景 + 木框棋盘）、**深色**（午夜蓝 + 苔绿 + 琥珀）。三套主题只换 CSS 变量与棋子绘制方式，功能完全一致。

---

## 5. 功能清单

### 玩法与规则

| 功能 | 说明 |
| --- | --- |
| 棋盘 | 默认 15×15，可选 9×9 / 13×13 / 19×19 |
| 胜负 | 横竖斜五连获胜；棋盘下满平局 |
| 禁手（可选） | RIF 连珠黑棋禁手：长连（6 子及以上）、四四、三三；白棋无禁手，长连算胜；黑棋恰好五连时「五连优先」。递归排除假禁手点，极端棋形可能与人工裁判有差异 |
| 其它开关 | 允许悔棋、允许和棋申请、允许观战、房间密码、选边方式（房主指定 / 先到先选 / 随机） |

### 人机对战（本地 AI，5 档）

所有等级共用同一套「能赢就赢 / 挡五 / 挡双威胁 / 安全过滤」判断，差别在搜索深度、候选宽度与**故意走次优棋的概率**，所以高等级一定不比低等级弱。

| 等级 | 搜索 | 失误率 |
| --- | --- | --- |
| 入门 | 一步 | 62% |
| 简单 | 一步 | 34% |
| 普通 | 两步 | 14% |
| 困难 | 两步（更宽） | 3% |
| 大师 | 四步 + 时间预算 | 0% |

AI 执黑时同样受禁手限制；悔棋会连 AI 那一手一起撤回到你落子前。

### 时间设置

每方总时长（3/5/10/15/30/60 分钟或自定义 1~120 分钟，可不限时）、每步限时（15~120 秒）、每步加秒（+3~+15 秒）。计时以服务端时钟为准，刷新/切后台/断线不暂停；超时自动判负并写明原因。

### 在线房间

- 流程：首页 → 在线房间设置页 → 创建/加入 → **房间等待页**（房号、邀请链接、两个座位、准备 / 修改规则 / 解散）→ 双方都准备后**自动进入棋盘**。
- 6 位房号 + 邀请链接 `https://地址/?room=CODE`；房主可改规则（改后需重新准备）、解散；双方同意再来一局时自动交换黑白。
- 状态机：`waiting → ready → playing → finished`；满员拒绝第三人；观战最多 20 人。
- 断线重连：token 存 localStorage，刷新/短断线自动回座恢复棋局；掉线 120 秒判负，等待阶段断线 90 秒释放座位。

### 对局过程

悔棋申请（需对手同意，撤销到申请方落子前，时间不返还）、和棋申请、认输、重新对局；完整落子记录；结算弹窗（胜方 / 原因 / 手数 / 耗时）；**复盘**（逐手前进后退、进度条、自动播放、点选任意一手、手数编号、获胜连线高亮）。

### 界面

- 三套主题（右上角循环）：**浅色**纸感 + 木框棋盘、**深色**午夜蓝 + 苔绿、**樱色（小樱主题）**粉色壁纸 + 猫/熊头像棋子，详见第 4 节。
- Canvas 棋盘：悬停虚影（常驻）、禁手点红叉、最后一手标记、胜利连线。
- 手机：棋盘按视口宽高自适应不溢出；**两段式落子**——第一次点只出半透明预览并提示坐标，再点同一交叉点才真正落子。
- 音效开关、落子提示开关、响应式布局。

### 数据与隐私

只保存昵称与对局临时状态，无需注册；房间密码只存服务端 scrypt 加盐哈希；房间结束/过期自动清理（等待 30 分钟、结束 30 分钟、空房 10 分钟）。

---

## 6. 目录结构与架构

```
gomoku/
├── server/index.js     # HTTP 静态服务 + WebSocket 协议 + 定时任务
├── server/rooms.js     # 房间状态机、座位/选边、密码、悔棋/和棋/重开、清理
├── server/game.js      # 单局：棋盘、回合、计时、落子校验、结算
├── shared/rules.js     # 前后端共用规则（胜负、禁手、规则清洗）
├── shared/ai.js        # 人机引擎（仅前端使用）
├── public/             # index.html / style.css / js/* / assets/*
├── scripts/            # e2e.mjs、ui-test.mjs、build-static.mjs
├── tests/              # rules.test.mjs、rooms.test.mjs
├── deploy/             # deploy.sh、docker-compose.yml、部署说明
├── .github/workflows/  # pages.yml：静态版自动发布
├── Dockerfile
└── package.json
```

- 后端：Node ≥ 18，`ws` 为唯一依赖；接口 `GET /healthz`、`GET /api/stats`、`WS /ws`。
- 前端：原生 ES Module + Canvas，无构建步骤、无框架。
- 通信：客户端发指令（`create/join/ready/move/undoRequest/...`），服务端广播完整房间快照 `snapshot`；落子只发坐标，合法性全在服务端判断；5 秒 120 条消息限流。

---

## 7. 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | 监听端口（PaaS 自动注入） |
| `HOST` | `0.0.0.0` | 监听地址 |
| `PUBLIC_URL` | 空 | 对外网址，仅用于日志与 `/api/stats` 展示 |
| `HEARTBEAT_MS` | `25000` | WebSocket 心跳间隔（毫秒） |
| `DISCONNECT_FORFEIT_MS` | `120000` | 对局中断线多久判负（毫秒） |
| `WAITING_RELEASE_MS` | `90000` | 等待阶段断线多久释放座位（毫秒） |

`.env.example` 是模板；项目不会自动读取 `.env` 文件，请在启动命令前设置环境变量或用平台的环境变量面板。

---

## 8. 测试

```bash
npm test                          # 规则 11 项 + 房间/计时 16 项
node scripts/e2e.mjs              # 真实 WS 双客户端端到端（本地服务需在跑）
WS_URL=wss://<host>/ws node scripts/e2e.mjs
node scripts/ui-test.mjs          # 无头 Chrome 浏览器全流程（需本机 Chrome + playwright-core）
BASE_URL=https://<host> node scripts/ui-test.mjs
```

---

## 9. 许可证

本项目采用 **MIT License**，详见仓库根目录的 [LICENSE](LICENSE)。可以自由使用、修改、分发和商用，保留版权声明即可。

## 10. 已知限制

1. 房间状态在内存中：单实例运行；重启或平台休眠后房间丢失。
2. 房间仅靠 6 位房号 + 可选密码保护，链接长期有效直到进程重启或过期清理。
3. 禁手判定为工程实现（递归深度 2），极端嵌套棋形可能与人工裁判不一致。
4. 观战只读，无聊天；无账号、无战绩持久化、无排行榜。
5. AI 为启发式引擎，非穷举求解器；大师级单步最多约 1.3 秒预算。
6. 人机对战完全在浏览器内，刷新会丢失当前人机对局。
7. 樱花主题的壁纸/头像素材来自需求方提供；如公开再分发请确认素材授权。

---

## 11. 更新记录

**v4.1（当前）**

- 前端资源改用相对路径，支持部署在子路径（GitHub Pages 等）。
- 启动时探测 `/api/stats`：没有 Node 服务端时自动进入静态模式，在线房间入口置灰并引导查看部署说明；不再无意义地重连 WebSocket。
- 新增 `npm run build:static`（`scripts/build-static.mjs`）和 `.github/workflows/pages.yml`，push 到 `main` 即自动发布静态版到 GitHub Pages。
- README 重写：补充在线联机部署（Render / 自有服务器 / Docker / 其他 PaaS）、静态托管、常见问题与自检命令；新增「主题：小樱主题」专题与三张配图。

**v4**

- 新增「樱色」主题：熊/猫头像棋子 + 粉色壁纸（人物在右侧露出）。
- 修复棋盘被 `fit-content` 包裹反向压小的问题。

**v3 / v3.1**

- 页面流程改为「模式列表 → 设置页 → 房间等待页 → 棋盘」；在线双准备自动开局、等待页可改规则。
- 新增复盘、手机两段式落子、人机 5 档、悬停常驻虚影、三套主题；修复移动端无法落子。
- 首页模式卡片加小棋盘插画、悬停动效、实时开房数；深色改为午夜蓝 + 苔绿。

**v1 / v2**

- 本地双人、在线房间、禁手、计时、悔棋/和棋/认输、断线重连、公网部署；人机对战与移动端修复。
