# Canopy Server protocol contract (v1.0.0)

This document is the single source of truth shared by Canopy-Server (`src/protocol.mjs`)
and the JES together client (`mods/Just-Enough-Setting/together/protocol.cjs`).
Do not change field names, message kinds, error codes or limits in one side only.
If a change is truly necessary, update both copies (and this document) together.

## Versions

- Canopy-Server: `1.0.0`
- JES mod: `1.9.0`
- folia-remote Android/iOS: `1.11.0`

## Limits and constants

| Name | Value |
| --- | --- |
| `DEFAULT_PORT` | 8787 |
| `USERNAME_PATTERN` | `/^[a-zA-Z0-9_]{3,20}$/` |
| `PASSWORD_MIN` | 8 |
| `PASSWORD_MAX` | 128 |
| `NICKNAME_MAX` | 32 |
| `AVATAR_MAX_BYTES` | 262144 (256 KB) |
| `ROOM_CODE_LENGTH` | 6 (digits) |
| `ROOM_TITLE_MAX` | 60 |
| `ROOM_ANNOUNCEMENT_MAX` | 500 |
| `ROOM_DESCRIPTION_MAX` | 200 |
| `MAX_MEMBERS_DEFAULT` | 8 |
| `MAX_MEMBERS_MIN` | 2 |
| `MAX_MEMBERS_MAX` | 50 |
| `SLOW_MODE_DEFAULT` | 0 |
| `SLOW_MODE_MAX` | 60 (seconds) |
| `QUEUE_MAX` | 200 |
| `CHAT_MAX` | 500 |
| `DM_MAX` | 500 |
| `MESSAGES_KEEP` | 200 (DB per room) |
| `SNAPSHOT_MESSAGES` | 50 |
| `DM_HISTORY_LIMIT` | 100 |
| `LYRICS_CHUNK_BYTES` | 49152 (48 KB serialized JSON per chunk) |
| `LYRICS_MAX_CHUNKS` | 20 |
| `LYRICS_MAX_LINES` | 2000 |
| `HOST_GRACE_MS` | 60000 |
| `TICK_MS` | 1000 |
| `TOKEN_TTL_MS` | 30 days |
| `WS_MAX_FRAME` | 1048576 (1 MB) |
| `PLAYLIST_NAME_MAX` | 60 |
| `PLAYLISTS_MAX_PER_USER` | 100 |
| `PLAYLIST_SONGS_MAX` | 200 |
| `ANNOUNCEMENT_MAX` | 500 |

`room.code`: 6 digits, unique among open rooms, regenerated on collision.
`songKey(song)` = `${song.source}:${song.id}`.

## Canonical song

```json
{
  "source": "netease",
  "id": "123456",
  "title": "Song title",
  "artist": "Artist A / Artist B",
  "album": "Album",
  "durationMs": 210000,
  "coverUrl": "https://..."
}
```

- `source`: non-empty string, 1..64 chars.
- `id`: non-empty string, 1..128 chars.
- `title`, `artist`: strings, max 200 chars (artist may be `''`).
- `album`: string, max 200 chars (may be `''`).
- `durationMs`: finite number >= 0, or `null`.
- `coverUrl`: `http(s)://` URL or `null`.
- Songs with missing/empty `source` or `id` are invalid — local/stage songs must not be
  added to a room queue.

`SongKey` is `songKey(song)`. Favorites/lyrics/history key on it.

## Playback

`playback` (anchor) shape:

```json
{
  "song": { ...canonical song... } | null,
  "state": "playing" | "paused" | "stopped",
  "position": 12.34,
  "duration": 210.0,
  "loopMode": "off" | "all" | "one",
  "seq": 7,
  "at": 1760000000000,
  "serverTime": 1760000000000
}
```

- Host pushes `playback.anchor`; the server assigns `at = serverTime = Date.now()`
  and increments `seq` (per room).
- While `state === "playing"` and `song !== null`, the server broadcasts
  `room.tick` every `TICK_MS`:

```json
{ "kind": "room.tick", "seq": 7, "state": "playing", "position": 13.34,
  "duration": 210.0, "loopMode": "off", "serverTime": 1760000001000 }
```

  `position = anchor.position + (serverTime - anchor.at) / 1000`, clamped to
  `[0, duration]` when `duration > 0`.
- Song changes from the host create a `room_play_log` entry (closing the previous one).

## Lyrics wire DTO

`lines` is an array of:

```json
{
  "startTime": 0.0,
  "endTime": 4.2,
  "fullText": "Hello world",
  "translation": "",
  "words": [{ "text": "Hello ", "startTime": 0.0, "endTime": 1.0 }]
}
```

`translation` may be `''`. `words` may be `[]`. Word `text` should be aligned so
`words.map(w => w.text).join('') === fullText` (see `alignWordsToLine`).

Host uploads in chunks (each chunk is an array of lines whose serialized JSON is
<= `LYRICS_CHUNK_BYTES`):

- C→S `lyrics.push { songKey, chunkIndex, chunkCount, lines }` (host only).
- Server accumulates per room+songKey; when all chunks are present it stores the
  concatenated lines and broadcasts `lyrics.updated { songKey, chunks, bytes }`.
- C→S `lyrics.get { songKey }` → server sends `chunkCount` frames of
  `lyrics.chunk { songKey, chunkIndex, chunkCount, lines }`; if absent it sends
  `error { error: "lyrics-not-found" }`.
- `room.snapshot` includes `lyricsMeta: { songKey, chunks, bytes } | null`.

## Rooms

Public `room` shape (never contains password/hash):

```json
{
  "id": "r_...",
  "code": "123456",
  "title": "Room title",
  "isPublic": true,
  "hostId": "u_...",
  "memberCount": 3,
  "maxMembers": 8,
  "allowMemberPlayback": false,
  "allowMemberQueue": true,
  "friendsOnly": false,
  "requireApproval": false,
  "hasPassword": false,
  "announcement": "",
  "description": "",
  "cover": null,
  "themeColor": "#7C9CFF",
  "slowModeSec": 0,
  "createdAt": 1760000000000
}
```

- `members`: `[{ id, username, nickname, avatar, online, isHost, muted, playbackPermission, queuePermission }]`
  (`playbackPermission` / `queuePermission` are per-member overrides granted by the host, default false)
- `queue` item: `{ id, song, addedBy: { id, nickname }, addedAt }`
- `favorites` item: `{ songKey, song, addedBy: { id, nickname }, addedAt }`
- `chat message`: `{ id, roomId, userId, nickname, kind: "user" | "system", text, createdAt, deletedAt? }`
- `dm message`: `{ id, senderId, recipientId, text, createdAt, readAt }`
- `join request`: `{ id, roomId, userId, username, nickname, avatar, message, createdAt }`
- `invite`: `{ kind: "room.invite", from: { id, nickname }, room: { id, code, title, hasPassword, memberCount, maxMembers } }`
- `announcement`: `{ id, text, createdAt }`

Join checks order (both HTTP `/api/rooms/join` and WS `room.join`):
1. user not banned; room exists and open.
2. already a member → succeed idempotently (send snapshot).
3. `room_bans` → `room-banned`.
4. password: missing → `password-required`; wrong → `wrong-password`.
5. `friendsOnly`: must be a friend of the host OR have a `room_invites` row.
6. `requireApproval` (and not host): create/exists a pending `join_requests` row,
   notify host with `room.joinRequest`, reply to requester with
   `join.pending { requestId }`. On approve: re-check bans/limits, insert membership.
7. capacity: `currentMembers >= max_members` → `room-full`.
8. insert into `room_members` + `listen_sessions`; send `room.snapshot` to joiner,
   broadcast `room.members` and a system `chat.message` (`xxx 加入了房间`).

Room settings validation:
- `maxMembers` integer 2..50 else `invalid-max-members`.
- `themeColor`: `^#[0-9a-fA-F]{6}$` or empty.
- `cover`: URL (`http(s)://`) or a `data:image/(png|jpeg|webp);base64,...` upload (<= 256KB) that the
  server stores as a file; `room.cover` is always a short URL (an `http(s)://` URL or
  `/api/room-covers/<roomId>?v=<timestamp>`), never a data URL.
- `password`: `''`/null clears; otherwise 4..64 chars (scrypt hash).
- `slowModeSec`: integer 0..60.
- `announcement` <= 500, `description` <= 200, `title` 1..60.

Host lifecycle:
- Host explicitly leaves → transfer to earliest-joined member (online preferred),
  else close room (`room.closed { reason: "host-left" }`).
- Host has no open WS → start `HOST_GRACE_MS` timer; if still offline when it fires,
  transfer/close as above. Reconnect cancels the timer. The timer is armed whenever
  a room is created, joined or handed to a host who is offline (including HTTP-created
  rooms and admin/ban removals); a non-host member connecting never cancels it.
- On server restart all rooms still marked open are closed with
  `close_reason: "server-restart"`; pending join requests are rejected (rooms/accounts
  persist on disk, playback runtime state does not).
- Admin force close broadcasts `room.closed { reason }` and clears memory state;
  DB rows keep `closed_at/closed_by/close_reason`.

Permissions:
- Host always allowed.
- `allowMemberPlayback`: controls `playback.command` (play/pause/seek/next/previous/
  loop/shuffle) and `queue.play` for every member by default.
- `allowMemberQueue`: controls `queue.add/remove/move/replace/applyPlaylist` for every
  member by default.
- Per-member overrides (host grants/revokes with `room.permissions`): a member with
  `playbackPermission: true` may control playback and `queue.play` even when
  `allowMemberPlayback` is off; a member with `queuePermission: true` may edit the queue
  (`add/remove/move/replace/applyPlaylist`) even when `allowMemberQueue` is off. Overrides
  are additive (they never remove permissions granted by the room-wide switches) and are
  cleared when the member leaves / is kicked / banned / deleted.
- Members can always: chat (subject to mute/slow mode/sensitive words), toggle
  favorites, view room, read favorites/lyrics, send DM (subject to rules).
- `room.settings`, `room.transferHost`, `room.kick`, `room.mute`, `room.invite`,
  `join.respond` are host-only.

## Error codes

`ok:false` HTTP responses / `error` WS frames use these strings:

- auth: `unauthorized`, `invalid-credentials`, `weak-password`, `invalid-username`,
  `username-taken`, `registration-closed`, `banned`, `ip-banned`, `rate-limited`,
  `invalid-password`
- generic: `not-found`, `forbidden`, `not-member`, `not-host`, `disabled`,
  `invalid-arguments`, `invalid-max-members`, `payload-too-large`, `sensitive-word`
- room: `room-not-found`, `room-closed`, `room-full`, `room-banned`, `password-required`,
  `wrong-password`, `friends-only`, `approval-required`, `already-member`
- chat/dm: `muted`, `slow-mode`, `blocked`, `dm-not-allowed`
- queue: `queue-full`, `invalid-song`, `queue-empty`
- playback: `playback-not-allowed`, `queue-not-allowed`
- lyrics: `lyrics-not-found`
- admin: `not-admin`, `ip-not-allowed`, `admin-protected`

## HTTP API (Canopy-Server)

All JSON responses are `{ "ok": true, ... }` or `{ "ok": false, "error": "<code>", "message"?: string }`.
Auth: `Authorization: Bearer <token>` or `?token=<token>`. Body limit default 32KB
(avatars/covers 400KB); `Cache-Control: no-store`.

### Public

- `GET /api/health` → `{ ok:true, service:"canopy", version:"1.0.0", serverTime }`
- `GET /join` → HTML landing page (accepts `#code` / `?code=`; shows room info)
- `GET /api/rooms/info?code=123456` → `{ ok:true, room:{ code,title,host:{id,nickname},memberCount,maxMembers,hasPassword,friendsOnly,requireApproval,announcement,description,cover,themeColor,isPublic,closed:false } }`
- `POST /api/register { username, password, nickname? }` → `{ ok:true, token, user }`
- `POST /api/login { username, password }` → `{ ok:true, token, user }`
- `GET /api/rooms/:id/cover` / `GET /api/room-covers/:roomId` → uploaded room cover image bytes
- `GET /api/avatars/:userId` → image bytes (`image/png|jpeg|webp`), 404 if none.
- `GET /api/agreement` → `{ ok:true, userAgreement:{zh,en}, privacyPolicy:{zh,en}, disclaimer:{zh,en}, updatedAt:{ userAgreement:<ms>, privacyPolicy:<ms>, disclaimer:<ms> } }` (legacy alias `agreement` = userAgreement) — the server's three policy documents (public, no auth); admins edit them via `PATCH /api/admin/config { userAgreement?:{zh?,en?}, privacyPolicy?:{zh?,en?}, disclaimer?:{zh?,en?} }`.

### Authenticated

- `POST /api/logout` → `{ ok:true }` (revokes caller token)
- `GET /api/me` → `{ ok:true, user }`
- `PATCH /api/me { nickname? }` → `{ ok:true, user }`
- `POST /api/me/avatar { dataUrl }` → `{ ok:true, user }`
- `DELETE /api/me/avatar` → `{ ok:true, user }`
- `POST /api/me/password { oldPassword, newPassword }` → `{ ok:true }`
- `GET /api/friends` → `{ ok:true, friends:[{ id, username, nickname, avatar, online, createdAt }], requests:{ incoming:[{ id, user, createdAt }], outgoing:[{ id, user, createdAt }] } }`
- `POST /api/friends/request { username }` → `{ ok:true }`
- `POST /api/friends/respond { requesterId, accept }` → `{ ok:true }`
- `DELETE /api/friends/:userId` → `{ ok:true }`
- `GET /api/blocks` → `{ ok:true, blocks:[{ id, username, nickname, avatar, createdAt }] }`
- `POST /api/blocks { userId }` → `{ ok:true }`
- `DELETE /api/blocks/:userId` → `{ ok:true }`
- `GET /api/rooms/public` → `{ ok:true, rooms:[{ id, code, title, host:{id,nickname}, memberCount, maxMembers, isPlaying, song:{title,artist}|null, hasPassword, friendsOnly, requireApproval, themeColor, cover, createdAt }] }`
- `GET /api/rooms/history` → `{ ok:true, rooms:[{ id, code, title, closedAt, host:{id,nickname}, memberCount, maxMembers, lastJoinedAt }] }`
- `GET /api/rooms/info?code=` (public; same as above)
- `POST /api/rooms { title, isPublic?, maxMembers?, allowMemberPlayback?, allowMemberQueue?, password?, friendsOnly?, requireApproval?, announcement?, description?, themeColor?, slowModeSec?, initialQueue?: Song[] }` → `{ ok:true, room }`
- `POST /api/rooms/join { code, password?, message? }` → `{ ok:true, roomId, pending:false }` or `{ ok:true, pending:true, requestId }`
- `POST /api/rooms/:id/cover { dataUrl }` → `{ ok:true, cover }` (host only)
- `GET /api/playlists` → `{ ok:true, playlists:[{ id, name, songs, sourceRoomId, createdAt, updatedAt }] }`
- `POST /api/playlists { name, songs, sourceRoomId? }` → `{ ok:true, playlist }`
- `PATCH /api/playlists/:id { name?, songs? }` → `{ ok:true, playlist }`
- `DELETE /api/playlists/:id` → `{ ok:true }`
- `GET /api/history?limit=50` → `{ ok:true, sessions:[{ id, roomId, roomTitle, joinedAt, leftAt }], played:[{ id, roomId, roomTitle, song, playedBy:{id,nickname}, playedAt }] }`

User object: `{ id, username, nickname, avatar, isAdmin, createdAt }`.

### WebSocket `/ws?token=<token>`

Server→client frames have `kind`; client→server frames have `type`.
Frame size max 1 MB; JSON only; malformed JSON → `error { error:"invalid-arguments" }`.

#### Server → Client

- `hello { user, friends, friendRequests:{incoming,outgoing}, blocks:[userId], roomsHistory:[room], room: RoomSnapshot|null, announcement, unread:{ dm:number }, serverTime }`
- `room.snapshot { room, members, queue, favorites, playback, lyricsMeta, messages, joinRequests?, serverTime }`
  (`joinRequests` only for host; `messages` recent <= SNAPSHOT_MESSAGES non-deleted)
- `room.updated { room, reason? }`
- `room.members { members }`
- `room.joinRequest { request }` (to host)
- `join.pending { requestId }` / `join.result { ok, error? }` (to requester)
- `room.queue { queue }`
- `room.playback { playback }` (anchor with serverTime)
- `room.tick { seq, state, position, duration, loopMode, serverTime }`
- `playback.command { action, itemId?, position?, mode?, fromUserId, requestId? }` (only sent to the host)
- `room.favorites { favorites }`
- `lyrics.updated { songKey, chunks, bytes }`
- `lyrics.chunk { songKey, chunkIndex, chunkCount, lines }`
- `chat.message { message }` / `chat.clear { roomId }`
- `dm.message { message }`
- `dm.history { withUserId, messages:[dm message] }`
- `dm.unread { unread:{ [userId]: number } }`
- `friend.request { from:{id,username,nickname,avatar} }`
- `friend.updated { friends, friendRequests:{incoming,outgoing} }`
- `blocks.updated { blocks:[userId] }`
- `room.invite { from:{id,nickname}, room:{id,code,title,hasPassword,memberCount,maxMembers} }`
- `room.closed { roomId, reason }`
- `kicked { roomId, reason, banned:boolean }`
- `announce { announcement:{id,text,createdAt}|null }`
- `account.banned { reason? }`
- `force.logout { reason? }`
- `pong { t, serverTime }`
- `error { error, message?, requestId? }`

#### Client → Server

- `room.create { title, isPublic?, maxMembers?, allowMemberPlayback?, allowMemberQueue?, password?, friendsOnly?, requireApproval?, announcement?, description?, themeColor?, slowModeSec?, initialQueue?, requestId? }`
  → server sends `room.snapshot` and broadcasts `room.members`; error via `error`.
- `room.join { code, password?, message?, requestId? }` → snapshot / `join.pending` / `join.result` / `error`.
- `room.leave { requestId? }` → leaves; host transfer/close; sends `room.closed`/`room.members`.
- `room.settings { allowMemberPlayback?, allowMemberQueue?, maxMembers?, title?, isPublic?, password?, friendsOnly?, requireApproval?, announcement?, description?, cover?, themeColor?, slowModeSec?, requestId? }` (host only)
- `room.transferHost { userId, requestId? }`
- `room.kick { userId, ban?, requestId? }`
- `room.mute { userId, muted, requestId? }`
- `room.permissions { userId, playback?, queue?, requestId? }` (host only; sets a member's per-member overrides, each boolean optional; broadcasts `room.members`)
- `room.invite { userId, requestId? }` (host only; adds `room_invites`, pushes `room.invite` to friend)
- `join.respond { requestId, accept }` (host only)
- `room.favorite.toggle { song, requestId? }` → broadcast `room.favorites`; error `invalid-song` if invalid.
- `queue.add { song, position?: "end"|"next", requestId? }`
  (`next` inserts after current playing queue item if found, else at end; if queue empty index 0)
- `queue.remove { itemId, requestId? }`
- `queue.move { itemId, toIndex, requestId? }` (`toIndex` is final 0-based index)
- `queue.play { itemId, requestId? }` → server forwards `playback.command { action:"playQueue", itemId }` to host.
- `queue.replace { songs, requestId? }` (host or member with `allow_member_queue`; replaces whole room queue, validates each song, max `QUEUE_MAX`; clients use it to sync local Folia playlist edits and room queue mirrors)
- `queue.applyPlaylist { playlistId, requestId? }` → replaces room queue with playlist songs (permission as queue edit).
- `playback.command { action:"play"|"pause"|"seek"|"next"|"previous"|"loop"|"shuffle", position?, mode?, requestId? }`
  - For host-originated commands the host executes locally itself; members send this to server.
  - Server checks permission; for `loop` updates room `loopMode`; forwards to host as `playback.command` with `fromUserId` and `requestId`.
- `playback.anchor { song, state, position, duration, loopMode, requestId? }` (host only)
- `lyrics.push { songKey, chunkIndex, chunkCount, lines }` (host only)
- `lyrics.get { songKey, requestId? }`
- `chat.send { text, requestId? }` (checks member, mute, slow mode, sensitive words)
- `dm.send { toUserId, text, requestId? }`
- `dm.history { withUserId, limit?, requestId? }`
- `dm.read { fromUserId, requestId? }`
- `ping { t }` → `pong { t, serverTime }`

DM allowed if: sender != recipient, neither blocks the other, and they are friends
or currently share an open room. Sensitive words and rate limits apply.

## Admin API (Canopy-Server)

`GET /admin` serves the built-in single page. All `/api/admin/*` require Bearer
token of an `is_admin` user and (when `CANOPY_ADMIN_IPS` is set) an allowed source IP.
Every mutation writes an `admin_audit` row.

- First-run setup (public, only while no accounts exist yet):
  `GET /api/admin/setup` → `{ ok:true, needed:boolean, totalUsers, adminsConfigured:[names] }`;
  `POST /api/admin/setup { username, password, nickname? }` → `{ ok:true, token, user }`
  (creates the first admin account + logs in; when `CANOPY_ADMINS` is set the username must be one of
  its entries; once any user exists it returns 403 `forbidden`). The `/admin` page shows this setup
  screen automatically on first open.
- `GET /api/admin/stats` → `{ ok:true, stats:{ onlineUsers, connections, activeRooms, totalRooms, totalUsers, messages24h, dm24h }, serverTime, version }`
- `GET /api/admin/users?query=&page=&limit=` → `{ ok:true, users:[...], total }`
- `GET /api/admin/users/:id` → `{ ok:true, user, friendsCount, roomsCount, historyCount }`
- `POST /api/admin/users/:id/ban { reason? }` / `POST .../unban` / `POST .../force-logout`
- `POST /api/admin/users/:id/reset-password` → `{ ok:true, password }` (one-time temp password)
- `DELETE /api/admin/users/:id`
- `POST /api/admin/users/:id/admin { isAdmin }` (cannot demote last admin or `CANOPY_ADMINS` account)
- `GET /api/admin/rooms?status=active|closed&query=` → `{ ok:true, rooms:[...] }`
- `GET /api/admin/rooms/:id` → `{ ok:true, room, members, queue, favorites, playback, messages }`
- `POST /api/admin/rooms/:id/close { reason? }`
- `POST /api/admin/rooms/:id/kick { userId, ban? }`
- `POST /api/admin/rooms/:id/clear-chat`
- `PATCH /api/admin/rooms/:id { maxMembers? }`
- `GET /api/admin/messages?type=chat|dm|all&query=&roomId=&userId=&limit=`
- `DELETE /api/admin/messages/:id?type=chat|dm`
- `GET /api/admin/avatars` (users with avatars) / `DELETE /api/admin/avatars/:userId`
- `GET /api/admin/announcements` / `POST /api/admin/announcement { text, expiresAt? }` / `POST /api/admin/announcement/disable`
- `GET /api/admin/config` / `PATCH /api/admin/config { registrationOpen?, defaultMaxMembers?, defaultAllowMemberPlayback?, defaultAllowMemberQueue?, defaultIsPublic?, userAgreement?: {zh?, en?}, privacyPolicy?: {zh?, en?}, disclaimer?: {zh?, en?}, sensitiveWords?: [{ word, action:"block"|"mask" }] }`
- `GET /api/admin/logs?limit=100`
- `GET /api/admin/audit?limit=&action=&adminId=`
- `GET /api/admin/ips` / `POST /api/admin/ips { cidr, reason?, expiresAt? }` / `DELETE /api/admin/ips/:id`
- `POST /api/admin/backup` → `{ ok:true, name, size, createdAt }`; `GET /api/admin/backups`; `GET /api/admin/backups/:name`
- `GET /api/admin/export?type=users|rooms|messages|audit|listen&format=json|csv`

Audit actions: `user.ban`, `user.unban`, `user.force_logout`, `user.reset_password`,
`user.delete`, `user.set_admin`, `user.unset_admin`, `room.force_close`, `room.kick`,
`room.ban`, `room.clear_chat`, `room.set_max_members`, `message.delete`, `dm.delete`,
`avatar.delete`, `announcement.create`, `announcement.disable`, `config.update`,
`ip.ban`, `ip.unban`, `sensitive.update`, `backup.create`.

Admin bootstrap: registered usernames matching `CANOPY_ADMINS` are reserved (registration
returns `admin-protected` unless that account already exists and is promoted on startup).
Create/promote the operator account with `node src/server.mjs create-admin <username>`
(password from stdin or `CANOPY_NEW_ADMIN_PASSWORD`), then log in on `/admin`.

A message deleted by an admin is broadcast as a full `chat.message` whose `message` has
`deletedAt` set, so clients replace/remove it (clients must not append it as a new message).

## JES mod main ↔ renderer contract

The main process `together/client.cjs` owns the Canopy-Server connection and the
authoritative snapshot cache. RPC names must match `/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/`.

### Main RPC (`api.rpc.handle` in index.cjs)

- Session: `together.status`, `together.setServer { url }`, `together.register`,
  `together.login`, `together.logout`, `together.updateProfile`, `together.uploadAvatar`,
  `together.clearAvatar`, `together.changePassword`
- Friends/blocks: `together.friends.request`, `together.friends.respond`,
  `together.friends.remove`, `together.blocks.add`, `together.blocks.remove`
- Rooms: `together.rooms.public`, `together.rooms.history`, `together.rooms.create`,
  `together.rooms.join`, `together.rooms.leave`, `together.rooms.settings`,
  `together.rooms.transferHost`, `together.rooms.kick`, `together.rooms.mute`,
  `together.rooms.invite`, `together.rooms.permissions`, `together.rooms.respondJoin`, `together.rooms.uploadCover`
- Queue: `together.queue.add`, `together.queue.remove`, `together.queue.move`,
  `together.queue.play`, `together.queue.replace`, `together.queue.applyPlaylist`
- Favorites/lyrics: `together.favorites.toggle`, `together.lyrics.get`
- Chat/DM: `together.chat.send`, `together.chat.clear?` (admin-induced only via event),
  `together.dm.send`, `together.dm.history`, `together.dm.read`
- Playlists/history: `together.playlists.list`, `together.playlists.create`,
  `together.playlists.update`, `together.playlists.delete`, `together.history`
- Agreement: `together.agreement` → `{ ok:true, userAgreement:{zh,en}, privacyPolicy:{zh,en}, disclaimer:{zh,en}, updatedAt:{userAgreement,privacyPolicy,disclaimer}, source:'server'|'default' }` (legacy alias `agreement` = userAgreement)
- Consent gate: `together.consent.get` → `{ ok:true, consent:<stored|null>, server:<policies snapshot> }`;
  `together.consent.accept { userAgreementUpdatedAt, privacyPolicyUpdatedAt, disclaimerUpdatedAt }` → `{ ok:true, consent }`
  (persisted per server URL in storage key `together.consent.v1`); `together.consent.revoke` → `{ ok:true }`.
  The mod gates the whole「一起听」pane behind agreeing to all three documents; a stored record is
  stale when any current `updatedAt` (server-sourced) differs from the stored one.
- Settings: `together.settings.autoRejoin { enabled }`, `together.settings.offset { seconds }`,
  `together.settings.sound { enabled }`
- From renderer bridge to main: `together.playback.anchor { song, state, position, duration, loopMode }`,
  `together.lyrics.push { songKey, chunkIndex, chunkCount, lines }` (chunk <= 48KB),
  `together.execResult { requestId, ok, error? }`

### Main → renderer events (`api.rpc.send('together.event', payload)`)

Payload `{ type, ... }`:

- `status` — full UI snapshot (same shape as `together.status` result)
- `session` — auth state changed (login/logout/banned/force logout)
- `room` — `room.snapshot`-like state (`{ room, members, queue, favorites, playback, lyricsMeta, messages, joinRequests? }`) or `null`
- `room.updated`, `room.members`, `room.queue`, `room.playback`, `room.favorites`, `lyrics.updated`, `chat.message`, `chat.clear`, `dm.message`, `dm.history`, `dm.unread`, `friend.updated`, `room.invite`, `room.closed`, `kicked`, `announce`
- `notify` — user-facing event for notification center: `{ kind: "friend_request"|"room_invite"|"song_changed"|"room_closed"|"kicked"|"announce"|"dm"|"join_request"|"join_approved"|"join_rejected"|"host_transfer"|"match_failed", text?, data? }`
- `command` — execution request for renderer bridge: `{ requestId, command: { action:"play"|"pause"|"seek"|"next"|"previous"|"loop"|"shuffle"|"playQueue"|"playSong", itemId?, position?, mode?, song? }, fromUserId? }`
- `match` — `{ songKey, status:"searching"|"matched"|"unmatched"|"manual", provider?, source?, title?, artist? }`

### Main status snapshot (`together.status` / `status` event)

```json
{
  "available": true,
  "serverUrl": "https://canopy.example.com",
  "defaultServerUrl": "https://canopy.example.com",
  "loggedIn": true,
  "user": { "id": "...", "username": "...", "nickname": "...", "avatar": "...", "isAdmin": false },
  "friends": [],
  "friendRequests": { "incoming": [], "outgoing": [] },
  "blocks": [],
  "roomsHistory": [],
  "announcement": null,
  "unread": { "dm": 0 },
  "room": null,
  "connection": { "state": "connected|connecting|disconnected", "reconnectCount": 0, "lastConnectedAt": 0 },
  "settings": { "autoRejoin": true, "offsetSeconds": 0, "soundEnabled": true },
  "lastError": ""
}
```

### Renderer bridge public methods (for ui/together-section.mjs)

`createTogetherBridge({ folium, log })` returns:

- `start()`, `stop()`, `dispose()`, `subscribe(listener)`, `getSnapshot()`
- `searchSongs(query, providerId?)` → Promise<{ searchId, providers, results:[{index,title,artist,album,coverUrl,song}], error }>
- `addSearchResult({ searchId, index, position })`
- `importCurrentQueue()` → Promise<{ songs, skipped, total }> (reads Folia queue, converts to canonical online songs)
- `applyRoomQueueToFolia()` → Promise<{ total, resolved, failed:[{song,reason}] }>
- `getManualSearch(query)` → Promise results for the current room song; `setManualMatch(searchId, index)`
- `getLyrics()` → `{ songKey, lines, source:"room"|"local"|"none" }`
- `getDiagnostics()` → `{ role, driftMs, rttMs, match:{songKey,status,provider,title,artist}, reconnectCount, offsetSeconds }`
- `setOffset(seconds)` / `getOffset()`

## JES LAN remote protocol extensions (phone App)

Existing `remote/` protocol keeps working; new kinds broadcast to paired phones:

- Server→phone:
  - `together.room { active, room, members, queue, favorites, playback, canControl, canEditQueue, messages, lyricsMeta }`
    (sent on change and on new phone connection; `active:false` when PC is not in a room)
  - `together.playback { playback, tick? }` (`room.playback` anchor or `room.tick`)
  - `together.queue { queue }`
  - `together.favorites { favorites }`
  - `together.chat { message }` / `together.chatHistory { messages }` / `together.chatClear {}`
  - `together.lyrics { songKey, lines }` (chunked lines array; phone reassembles by songKey)
  - `together.search { searchId, query, providers, results:[{i,t,a,r,c}], error }`
  - `together.error { error, message?, requestId? }`
- Phone→PC commands (existing remote command WS / `/api/command` `{type}`):
  - `together.join { code, password?, message? }`
  - `together.create { title, isPublic?, maxMembers? }`
  - `together.leave`
  - `together.chat { text }`
  - `together.search { query, providerId? }`
  - `together.queueAdd { searchId, index, position:"end"|"next" }`
  - `together.queueRemove { itemId }` / `together.queueMove { itemId, toIndex }` / `together.queuePlay { itemId }`
  - `together.favorite { song }` / `together.unfavorite { songKey }` / `together.like` (toggle current)
  - `together.playback { action:"play"|"pause"|"seek"|"next"|"previous"|"loop"|"shuffle", position?, mode? }`
  - `together.lyricsGet { songKey }`
  - `together.rooms` (request public room list? optional; phone can use `together.publicRooms` kind)
- Server→phone additionally: `together.publicRooms { rooms }` (response to `together.rooms`).
