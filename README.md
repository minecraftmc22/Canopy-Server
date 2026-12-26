# Canopy-Server

Canopy-Server 是 JES（Folia 模组 [`Just-Enough-Setting`](https://github.com/minecraftmc22/folia-major)）「一起听」功能的自托管服务端：
为一起听提供账号、好友、房间、共享队列、播放同步、歌词、聊天与私聊、歌单与历史记录，并内置一个管理面板。

服务端只使用 Node.js 内置模块（`node:http`、手写 WebSocket、`node:sqlite`），**没有任何 npm 依赖**，下载即可运行。

## 功能

- **账号**：注册、登录、退出、个人资料（昵称 / 头像）修改、修改密码；登录状态使用 Bearer token（默认有效 30 天，可撤销）。
- **好友与黑名单**：好友申请 / 接受 / 删除，拉黑 / 解除拉黑。
- **房间**：6 位数字房间码、公开或私有、房间密码、仅好友加入、入房审批、最大人数（2–50）、房间公告 / 描述 / 封面 / 主题色、慢速模式。
- **房主机制**：房主可以修改房间设置、转让房主、踢人 / 封禁、静音、邀请好友，也可以**单独给某个成员授予播放控制 / 队列编辑权限**（`room.permissions`，叠加在「允许成员控制播放 / 编辑队列」两个房间开关之上，成员离开或被踢即清除）；房主离线超过宽限期（默认 60 秒，`CANOPY_HOST_GRACE_MS` 可调）或主动离开时自动移交或关闭房间。每个用户同时只能在一个开放房间里。
- **共享队列与播放同步**：添加（末尾 / 下一首）、删除、移动、播放、整队替换、应用个人歌单；房主推送播放锚点，服务端按秒广播进度 tick；支持房间收藏。
- **歌词**：房主分片上传歌词，房间成员按歌曲分片获取。
- **聊天与私聊**：房间聊天（快照、禁言、慢速模式、敏感词屏蔽 / 打码）、好友或同房间成员之间的私聊、历史记录、未读与已读。
- **歌单与历史**：个人歌单增删改查、一起播放历史、房间历史、加入过的房间记录。
- **管理面板**（`/admin`）：概览统计、用户 / 房间 / 消息管理、封禁 / 强制下线 / 重置密码、公告、敏感词与默认配置、IP 封禁、备份、数据导出、审计日志与运行日志。
- **公开落地页**（`/join`）：按房间码展示房间信息，方便分享。

> Canopy-Server **不中转音频**：它只同步歌曲元数据、队列、播放进度锚点、歌词和文字消息；音频仍由各客户端从音乐平台直接获取，服务端不保存也不转发音频流。

## 环境要求

- **Node.js >= 22.13.0**（依赖内置的 `node:sqlite`）。
- 无其他依赖，不需要 `npm install`。
- 若要使用 Docker，需要 Docker 与 Docker Compose（可选）。

## 下载与安装（GitHub Releases）

打 `v*` tag（或手动触发 `Release packages` workflow）后，GitHub Release 会附带以下构建产物（工作流会校验 `package.json` 版本与 tag 一致）：

| 平台 | 产物 | 说明 |
| --- | --- | --- |
| Windows 安装包 | `canopy-server-<版本>-win-setup.exe` | Inno Setup 安装包，自带 Node.js 22 运行时；默认创建桌面快捷方式（可在任务里取消）+ 开始菜单里的「Canopy Server」与「Canopy Server 管理面板」快捷方式，数据默认在 `%LOCALAPPDATA%\CanopyServer` |
| Windows 便携版 | `canopy-server-<版本>-win-portable.zip` | 解压后双击 `scripts\start.bat`；自带 `runtime\node.exe` |
| Ubuntu / Debian | `canopy-server_<版本>_amd64.deb` | `sudo dpkg -i` 安装；自带 Node.js 22 运行时与 systemd 服务 `canopy-server`（`/opt/canopy-server`、配置 `/etc/default/canopy-server`、数据 `/var/lib/canopy-server`） |
| Linux 便携版 | `canopy-server-<版本>-linux-x64-portable.tar.gz` | 解压后 `./scripts/start.sh`；自带 `runtime/node` |
| 校验 | `SHA256SUMS.txt` | 以上文件的 SHA-256 |

安装包 / 便携版都保留在源码树里可以直接用的启动脚本：

- **Windows**：`scripts\start.bat`（优先用自带的 `runtime\node.exe`，找不到时用系统 PATH 里的 `node`）；`CANOPY_DATA_DIR` 未设置时默认 `%LOCALAPPDATA%\CanopyServer`。
- **Linux**：`scripts/start.sh`（优先 `runtime/node/bin/node`，否则系统 `node`）；`CANOPY_DATA_DIR` 未设置时默认程序目录下的 `data/`。

deb 安装后常用命令：

```bash
sudo nano /etc/default/canopy-server          # 填 CANOPY_ADMINS 等
sudo -u canopy CANOPY_DATA_DIR=/var/lib/canopy-server \
  /opt/canopy-server/runtime/node/bin/node /opt/canopy-server/src/server.mjs create-admin admin
sudo systemctl restart canopy-server
systemctl status canopy-server
# 桌面环境里可用 `canopy-server-admin` 或应用菜单「Canopy Server 管理面板」直接打开 /admin
```

## 快速开始（本地）

```bash
# 在 Canopy-Server 目录下
CANOPY_ADMINS=admin node src/server.mjs

# 另开一个终端，创建管理员账号（密码经 CANOPY_NEW_ADMIN_PASSWORD 传入或由 stdin 读取，不会写入日志）
CANOPY_NEW_ADMIN_PASSWORD=adminpassword node src/server.mjs create-admin admin
```

Windows PowerShell：

```powershell
$env:CANOPY_ADMINS = 'admin'; node src/server.mjs
$env:CANOPY_NEW_ADMIN_PASSWORD = 'adminpassword'; node src/server.mjs create-admin admin
```

默认监听 `0.0.0.0:8787`，数据写在当前目录的 `data/` 下。健康检查：

```bash
curl http://127.0.0.1:8787/api/health
# {"ok":true,"service":"canopy","version":"1.0.4","serverTime":...}
```

**首次打开管理面板**（`http://127.0.0.1:8787/admin`）时，如果服务器里还没有任何账号，页面会直接进入**初始化界面**：填写管理员用户名 / 昵称 / 密码创建第一个管理员并自动登录（配置了 `CANOPY_ADMINS` 时用户名需是列表之一）。一旦已有普通用户，网页初始化会自动关闭（防抢注），此时只能用 `create-admin` 命令创建管理员。

`CANOPY_ADMINS` 里列出的用户名是**保留名**：公开注册接口（`/api/register`）会以 `admin-protected` 拒绝这些用户名（大小写不敏感），因此管理员账号需用上面的 `create-admin` 命令创建，或在首次打开管理面板时用初始化界面创建（或由已有管理员在管理面板里授予）。如果库里已存在同名普通账号，服务端会在**启动时或该账号登录时**自动把它提升为管理员。之后打开 `http://127.0.0.1:8787/admin` 进入管理面板。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `CANOPY_PORT` | `8787` | HTTP / WebSocket 监听端口。 |
| `CANOPY_DATA_DIR` | 本地运行 `./data`；Docker 镜像与 Compose 中为 `/data` | 数据目录，存放 SQLite 数据库、头像、封面与备份。 |
| `CANOPY_PUBLIC_URL` | 未设置 | 对外访问地址，例如 `https://canopy.example.com`（反向代理后的公网地址）。 |
| `CANOPY_ADMINS` | 空 | 逗号分隔的用户名列表。这些用户名被保留（公开注册返回 `admin-protected`），需用 `create-admin` 命令创建；已存在的同名账号会在启动或登录时自动提升为管理员，且不能在管理接口里被降级。 |
| `CANOPY_ADMIN_IPS` | 空 | 逗号分隔的 IP 或 CIDR 列表（如 `127.0.0.1/32,10.0.0.0/8,2001:db8::/32`，支持 IPv4 与 IPv6）。设置后，只有来源 IP 匹配的管理员才能访问 `/api/admin/*`；留空表示不限制。 |
| `CANOPY_TRUST_PROXY` | 关闭 | 设为 `1` 或 `true` 时信任反向代理提供的 `X-Forwarded-For`，使 IP 封禁、管理员 IP 白名单和限流看到真实客户端 IP。取值为该头的**最右一项**（最靠近服务端的代理追加的才是真实客户端 IP，左侧条目来自客户端、不可信），因此代理应写入 `$remote_addr` 而不是追加转发链。仅部署在可信反向代理后面时开启。 |
| `CANOPY_HOST_GRACE_MS` | `60000` | 房主离线后的宽限期（毫秒）：超时后房间自动移交剩余成员或关闭。`0` 表示立即移交 / 关闭。 |
| `CANOPY_MAX_ACTIVE_ROOMS_PER_USER` | `5` | 单个用户同时可持有的开放房间数上限；实际策略是“单活跃房间”（创建 / 加入新房间会先自动离开上一个房间），此值为额外保险。 |
| `CANOPY_MAX_ACTIVE_ROOMS` | `500` | 全服同时开放的房间总数上限，达到后拒绝新建房间。 |

## Docker 与 docker-compose

### 直接使用 Docker Hub 镜像

镜像由 GitHub Actions 自动构建并推送到 [`minecraftmc22/canopy-server`](https://hub.docker.com/r/minecraftmc22/canopy-server)（`linux/amd64` 与 `linux/arm64`）：

```bash
docker run -d --name canopy-server   -p 8787:8787   -v canopy-data:/data   -e CANOPY_ADMINS=admin   minecraftmc22/canopy-server:latest
```

- 标签：`main` 分支推送更新 `latest` 与 `edge`；打 `vX.Y.Z` tag 更新 `X.Y.Z`、`X.Y`、`latest`（多架构镜像）。
- 容器内以 uid `1000`（`node`）运行，数据目录 `/data`；用上面命名卷最省事（若挂宿主机目录，参考下面的权限提示）。
- 创建管理员：`docker exec canopy-server sh -c 'CANOPY_NEW_ADMIN_PASSWORD=... node src/server.mjs create-admin admin'`，随后打开 `http://<主机>:8787/admin`。

### 使用 Compose（本地构建）

使用 Compose（推荐）：

```bash
mkdir -p data
docker compose up -d --build
docker compose logs -f
```

`docker-compose.yml` 将主机 `./data` 挂载到容器的 `/data`，并映射 `8787:8787`；需要管理员时，取消其中 `CANOPY_ADMINS` 等环境变量的注释并用 `create-admin` 创建账号（密码经 `CANOPY_NEW_ADMIN_PASSWORD` 或 stdin 传入）：

```bash
docker compose exec canopy-server sh -c 'CANOPY_NEW_ADMIN_PASSWORD=adminpassword node src/server.mjs create-admin admin'
```

容器以非 root 用户 `node` 运行，内置健康检查访问 `/api/health`。

不想用 Compose 时可直接 `docker build` / `docker run`：

```bash
docker build -t canopy-server .
docker run -d --name canopy-server \
  -p 8787:8787 \
  -v "$(pwd)/data:/data" \
  -e CANOPY_ADMINS=admin \
  canopy-server
```

> **Linux 主机权限提示**：容器内进程以 uid `1000`（`node` 用户）运行。若 `./data` 由 Docker 以 root 身份自动创建，服务可能无法写入；先执行 `mkdir -p data && sudo chown -R 1000:1000 data`，或改用命名卷。

## 数据持久化与备份

运行时数据全部位于 `CANOPY_DATA_DIR`（Docker 中为 `/data`）：

```text
data/
├── canopy.sqlite    SQLite 主库（WAL 模式，可能同时存在 -wal / -shm 文件）
├── avatars/         用户头像文件
├── covers/          房间封面文件
└── backups/         通过管理接口生成的数据库备份
```

- **备份**：在管理面板（或调用 `POST /api/admin/backup`）创建备份，文件写入 `<CANOPY_DATA_DIR>/backups/`，可通过 `GET /api/admin/backups` 列出并下载。
- **手动备份**：先停止服务（或使用上述备份接口），再复制整个数据目录；不要在服务运行时只拷贝 `canopy.sqlite` 而忽略 `-wal` 文件。
- **恢复**：停止服务，用备份替换数据目录中的对应文件，再启动服务。
- Docker 部署时只要保留宿主机 `./data` 目录（或数据卷），重建 / 升级容器不会丢失数据。
- **房间封面以短 URL 下发**：上传的封面图片存放在 `covers/`，房间对象与公开列表中的 `cover` 是 `/api/room-covers/<roomId>?v=<时间戳>` 形式的相对路径（公开可访问），不再出现内联 data URL。

## 反向代理与 TLS（`wss://`）

生产环境建议放在 Nginx / Caddy 等反向代理后面，启用 HTTPS。JES 客户端的 WebSocket 地址是 `/ws?token=...`，代理必须转发 Upgrade 头；Nginx 示例：

```nginx
server {
    listen 443 ssl http2;
    server_name canopy.example.com;

    ssl_certificate     /etc/letsencrypt/live/canopy.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/canopy.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        # 服务端开启 CANOPY_TRUST_PROXY 后只认 X-Forwarded-For 的最右一项；
        # 直接写 $remote_addr，避免客户端自带的伪造条目污染真实 IP。
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 300s;
    }
}
```

同时在服务端设置：

```bash
CANOPY_PUBLIC_URL=https://canopy.example.com
CANOPY_TRUST_PROXY=1
```

客户端在配置服务器地址时填写 `https://canopy.example.com`（WebSocket 会自动使用 `wss://`；不带协议的地址也默认按 HTTPS）。从 JES 1.9.5 起（1.9.4 的安全修复随 1.9.5 一起发布），客户端只接受 HTTPS / WSS：非本机地址填 `http://` 会被直接拒绝，登录密码、token 与聊天内容不会再经明文传输；API 请求也不跟随跳到别的地址或降级成明文的跳转（同源的跳转照常），所以反向代理不要把 `/api/*` 跳转到别处，客户端填的应当是最终地址。明文 `http://` 只保留给本机回环地址（`127.0.0.1` / `localhost` / `::1`）作调试用途，所以局域网或公网部署必须像上面这样配好 TLS（临时调试也可以用 SSH 端口转发，把远端服务映射成本机的 `127.0.0.1`）。

## 管理面板（`/admin`）

- 管理员来源：
    1. 把用户名加入 `CANOPY_ADMINS` 环境变量。该用户名随即被保留（公开注册返回 `admin-protected`），用 `node src/server.mjs create-admin <用户名>` 创建账号；库里已存在的同名账号会在启动或登录时自动提升为管理员（`isAdmin: true`）。
    2. 由已有管理员在管理面板里把其他用户设为管理员（`POST /api/admin/users/:id/admin { isAdmin: true }`）。
- 访问 `http(s)://<你的地址>/admin`，使用管理员账号登录后即可使用内置单页管理面板；`/api/admin/*` 接口要求管理员账号的 Bearer token。
- 若设置了 `CANOPY_ADMIN_IPS`，管理接口只接受白名单内来源 IP 的请求，否则返回 `ip-not-allowed`。
- 安全保护：不能把最后一个管理员或 `CANOPY_ADMINS` 中的账号降级（返回 `admin-protected`）；所有管理写操作都会记录到审计日志。
- 面板功能包括：统计概览、用户搜索 / 详情 / 封禁 / 解封 / 强制下线 / 重置密码 / 删除、房间列表 / 详情 / 强制关闭 / 踢人 / 清空聊天 / 调整最大人数、消息搜索与删除、头像管理、全局公告、默认配置与敏感词、IP 封禁规则（CIDR）、数据库备份与下载、JSON / CSV 导出、审计日志与运行日志。

## 客户端与协议

- 协议（HTTP API、WebSocket 帧、错误码、限制常量与数据结构）以 [`docs/protocol.md`](docs/protocol.md) 为准；服务端常量定义在 `src/protocol.mjs`，JES 模组侧的镜像为 `mods/Just-Enough-Setting/together/protocol.cjs`，两边必须保持一致。
- JES 客户端在「一起听」中把服务器地址设为你的 Canopy-Server 地址（如 `https://canopy.example.com`；本机调试可用 `http://127.0.0.1:8787`，非本机地址必须是 HTTPS / WSS）即可注册 / 登录并开房间。
- 主要入口：
    - HTTP API：`/api/*`（JSON，认证使用 `Authorization: Bearer <token>` 或 `?token=`）
    - WebSocket：`/ws?token=<token>`
    - 落地页：`/join`、管理面板：`/admin`、健康检查：`/api/health`

## 安全说明

- 密码使用 scrypt 加盐哈希存储；接口与用户对象从不返回密码哈希，房间对象不含房间密码 / 哈希。
- token 默认 30 天有效；退出登录、封禁、强制下线会使 token 失效（退出登录会同时断开该 token 的 WebSocket）。管理员可重置密码并生成一次性临时密码；修改密码会撤销其他会话、保留当前会话。
- `/api/admin/*` 要求管理员身份；可用 `CANOPY_ADMIN_IPS` 做 IP / CIDR 白名单（IPv4 与 IPv6 均支持）；每次管理写操作写入审计日志。
- 内置登录 / 注册限流（各 10 次 / 分钟）；房间加入 20 次 / 分钟（按用户与 IP）；聊天 30 条 / 分钟且 5 秒内最多 5 条；歌词推送 / 获取各 60 次 / 分钟；房间收藏每房间最多 200 条、切换 30 次 / 分钟。支持全局 IP / CIDR 封禁（IPv4 与 IPv6，封禁即时断开来自该 IP 的现有连接），敏感词可配置为屏蔽（block）或打码（mask，多条规则重叠时合并、block 优先）。
- 一个用户同时只能在一个开放房间里（创建 / 加入新房间会自动离开上一个，仅剩房主的房间随之关闭）；房主离线超过 `CANOPY_HOST_GRACE_MS` 后房间自动移交或关闭。
- 请求体、WebSocket 帧、头像与封面大小都有上限；HTTP 响应带 `Cache-Control: no-store`。
- 服务端只保存账号、房间、队列、歌词、聊天、歌单等文本 / 元数据，不接收也不转发音频流。
- 公网部署请务必使用 HTTPS / WSS（见上文反向代理示例），并定期备份数据目录。

## 测试

需要 Node.js >= 22.13.0，测试使用内置 `node:test`，无第三方依赖：

```bash
npm test
# 等价于
node --test test/*.test.mjs
```

测试会为每个用例创建独立的临时数据目录并以随机端口启动服务，覆盖账号、好友、房间、队列与播放同步、聊天与私聊、管理面板与持久化等 `docs/protocol.md` 中的契约。CI 配置见 [`.github/workflows/ci.yml`](.github/workflows/ci.yml)（Ubuntu + Node 22，运行测试并构建 Docker 镜像）。

## 目录结构

```text
.
├── src/                  服务端源码（server.mjs 入口，protocol.mjs 共享协议常量）
├── docs/                 protocol.md（协议契约）与 architecture.md（内部模块边界）
├── test/                 node:test 测试与 WebSocket / HTTP 测试辅助
├── Dockerfile
├── docker-compose.yml
├── LICENSE
└── package.json
```

## 许可证

[AGPL-3.0](LICENSE)
