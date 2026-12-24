# Internal module contracts and parallel ownership

`docs/protocol.md` is the external contract. This file fixes internal boundaries so
parallel workstreams can proceed without editing the same files.

## Canopy-Server files and ownership

| Workstream | Owned files |
| --- | --- |
| A — core server | `src/server.mjs`, `src/http.mjs`, `src/ws.mjs`, `src/auth.mjs`, `src/db.mjs`, `src/friends.mjs`, `src/rooms.mjs`, `src/chat.mjs`, `src/avatars.mjs`, `src/config.mjs` |
| B — admin | `src/admin.mjs`, `src/audit.mjs`, `src/admin-page.mjs` |
| I — packaging/tests/docs | `Dockerfile`, `docker-compose.yml`, `.github/workflows/ci.yml`, `README.md`, `test/*.test.mjs`, `LICENSE` |

`src/protocol.mjs`, `package.json`, `docs/*` are frozen Phase-0 files (main agent
edits them). Ask the main agent if a contract change is required.

### Module interfaces (A implements, B consumes)

- `config.mjs`
  - `loadConfig(env = process.env)` → `{ port, dataDir, publicUrl, admins: string[], adminIps: string[], trustProxy: boolean }`
  - `createSettings({ db, config, log })` → `{ get(), update(patch) -> config, applySensitive(text) -> { blocked, text, matched } }`
    - `get()` returns `{ registrationOpen, defaultMaxMembers, defaultAllowMemberPlayback, defaultAllowMemberQueue, defaultIsPublic, sensitiveWords: [{word, action}] }`.
    - Stored in `settings` table as JSON under key `server_config`.
- `db.mjs`
  - `openDatabase(dataDir)` → `{ db, path, close() }` where `db` is a Node `DatabaseSync` (WAL enabled, all tables in `docs/protocol.md` created with `CREATE TABLE IF NOT EXISTS`).
  - `newId(prefix)` → short unique id (`u_...`, `r_...`, `m_...`, `p_...`, `q_...`, `j_...`, `d_...`, `a_...`).
- `audit.mjs` (B)
  - `createAudit({ db })` → `{ log({ adminId, action, targetType, targetId, detail, ip }), list({ limit=100, action, adminId }) }`
- `rooms.mjs` (A)
  - Exposes for admin:
    - `listRooms({ status?: 'active'|'closed'|'all', query?: string })` → array of room summaries
    - `getRoomDetail(roomId)` → `{ room, members, queue, favorites, playback, messages }` or null
    - `forceCloseRoom(roomId, { adminId, reason })` → `{ ok, error? }` (broadcasts `room.closed`)
    - `kickMember(roomId, userId, { adminId, ban })` → `{ ok, error? }`
    - `clearChat(roomId, { adminId })` → `{ ok }` (broadcasts `chat.clear`)
    - `setMaxMembers(roomId, maxMembers, { adminId })` → `{ ok, error? }`
    - `updateRoomCover(roomId, cover)` etc. as needed by HTTP.
- `auth.mjs` (A)
  - `createAuth({ db, config, log, hooks })` → `{ register(payload, ip), login(payload, ip), verifyToken(token, ip), logout(token), getUser(id), updateProfile(userId, patch), setPassword(userId, password, { hashOnly? }), changePassword(userId, old, next), listUsers(query), deleteUser(userId) }`
  - `hooks` from server: `{ sendToUser(userId, frame), disconnectUser(userId, frame?), broadcastAll(frame) }`
- `admin.mjs` (B)
  - `createAdmin({ db, auth, rooms, settings, config, audit, hooks, log })` returns `{ route(request) }`
    - `request` = `{ method, pathname, query, body, rawBody, headers, ip, token, user }`
    - `route()` returns `null` when pathname is not under `/admin` or `/api/admin`, otherwise `{ status, headers?, body }` (body is object → JSON, string/Buffer → sent as-is).
    - Admin auth: `/admin` returns HTML without token; `/api/admin/*` checks `token` → valid user with `isAdmin` and IP whitelist. Use `auth.verifyToken(token, ip)` for lookup; `config.adminIps` is the whitelist.
    - `hooks` provided by server: `{ sendToUser(userId, frame), broadcastAll(frame), disconnectUser(userId, frame?), getOnlineStats() -> { onlineUsers, connections }, getRecentLogs(limit) -> string[], updateSensitiveConfig? (settings handles) }`.
- `server.mjs` (A) wires everything: creates DB, config, settings, audit (`createAudit`), auth, rooms, friends, chat, avatars, ws hub, creates `admin` via `createAdmin(...)` (try/catch emit warning if missing), serves routes, delegates `/admin` + `/api/admin/*` to `admin.route()`. Exports `createServer(options)` for tests: `{ start(port?) -> { port, url }, stop(), db, ... }`; when run directly (`import.meta.url` main), starts from `process.env`.

### Test conventions (I)

- Node built-in `node:test` + `node:assert/strict`. Import `createServer` from `../src/server.mjs`.
- Always `port: 0`, temp data dir via `fs.mkdtempSync(path.join(os.tmpdir(), 'canopy-test-'))`.
- Set env in options (e.g. `admins: ['admin']`, `adminIps: []`, `registrationOpen: true`) rather than mutating process.env where possible.
- WS client for tests can be a small hand-written helper in `test/helpers.mjs` (test files are owned by I).

## Mod files and ownership

| Workstream | Owned files |
| --- | --- |
| C — mod main process | `together/ws-client.cjs`, `together/client.cjs`, `together/protocol.cjs`, `together/config.cjs`, `index.cjs` |
| D — mod renderer bridge | `lib/together-bridge.mjs`, `lib/together-match.mjs`, `lib/together-wire.mjs`, `client.mjs` |
| E — mod UI | `ui/together-section.mjs`, `ui/panel.mjs`, `lib/i18n.mjs`, `README.md`, `mod.json`, `lib/config.mjs` |
| F — mod checks | `dev/folium/mod-checks/just-enough-setting.together.mjs`, root `package.json` |
| J — phone relay | `remote/server.cjs`, `lib/remote-bridge.mjs` |
| G — Android | `folia-remote` Android files |
| H — iOS | `folia-remote` iOS files |

Frozen Phase-0 files: `together/protocol.cjs`, `together/config.cjs`, `Canopy-Server/docs/*`.
Do not edit another workstream's files. If you need a change in a shared/frozen file,
report it to the main agent instead of editing.

### Notes for C/D/E/F/J integration

- `together/client.cjs` (C) registers all `together.*` RPC handlers in `index.cjs` and
  emits `together.event` via `api.rpc.send` (see `docs/protocol.md`).
- `lib/together-bridge.mjs` (D) calls `folium.rpc.call('together.*')` for server
  operations and listens to `folium.rpc.on('together.event', handler)` set up in
  `client.mjs`. It exports the public bridge API in `docs/protocol.md`.
- `ui/together-section.mjs` (E) receives `{ folium, t, toast, bridge }` from
  `ui/panel.mjs`; createPanelMount creates/keeps the bridge via the passed factory or
  imports `createTogetherBridge` from `../lib/together-bridge.mjs` (D). To keep files
  independent: `ui/panel.mjs` imports `createTogetherBridge` from D and passes it into
  `createTogetherSection({ folium, t, toast, bridge })`; `client.mjs` also creates a
  bridge for event wiring — panel/bridge must be shared (singleton) to avoid double
  subscriptions. Use a module-level singleton accessor exported by D:
  `getTogetherBridge({ folium, log })` returns and starts one shared instance.
  `client.mjs` calls `getTogetherBridge({ folium, log: folium.log })`; panel calls the
  same. Cleanup: `client.mjs` dispose calls `disposeTogetherBridge()`.
- Phone relay (J): `index.cjs` (C) exposes/creates `together` client and `remote`
  server. Provide a callback option `onTogetherChanged(frame)` / call
  `remote.ingest(...)`? To avoid C/J coupling on `index.cjs`: J owns `lib/remote-bridge.mjs`
  and `remote/server.cjs`. C's `index.cjs` will, after creating `together` client,
  call `remote.attachTogether?.(together)` if `remote/server.cjs` exports a setter
  `attachTogether(together)` (J defines it). `lib/remote-bridge.mjs` (J) handles phone
  commands by calling `folium.rpc.call('together.*')` and doing omni search locally
  (like existing `searchOnline`). For pushing room state to phones, `together/client.cjs`
  (C) can invoke `remote.ingest('together.room', payload)` via a callback passed from
  `index.cjs`: `index.cjs` creates remote first, then together with
  `onRemoteFrame: (kind, payload) => remote?.ingest(kind, payload)`. J ensures
  `remote/server.cjs` caches/broadcasts `together.*` kinds and replays latest to new
  phone connections. Document the exact names in your code comments.
