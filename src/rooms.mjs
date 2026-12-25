// Canopy-Server/src/rooms.mjs
// Rooms, queue, playback anchors, lyrics, playlists, history, chat/DM WS handlers
// and the admin-facing room methods.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
    LIMITS,
    LOOP_MODES,
    PLAYBACK_STATES,
    THEME_COLOR_PATTERN,
    URL_PATTERN,
    DATA_IMAGE_PATTERN,
    DEFAULT_SETTINGS,
    isValidRoomCode,
    normalizeLoopMode,
    validateSong,
    sanitizeSong,
    songKey,
} from './protocol.mjs';
import { newId, publicUser, transaction } from './db.mjs';
import { validateDataImage } from './avatars.mjs';

const THEME_DEFAULT = '#7C9CFF';
const DM_RATE_WINDOW_MS = 60 * 1000;
const DM_RATE_MAX = 60;
const JOIN_RATE_WINDOW_MS = 60 * 1000;
const JOIN_RATE_MAX = 20;
const JOIN_PASSWORD_MAX = 128;
const CHAT_RATE_WINDOW_MS = 60 * 1000;
const CHAT_RATE_MAX = 30;
const CHAT_BURST_WINDOW_MS = 5 * 1000;
const CHAT_BURST_MAX = 5;
const FAVORITE_RATE_WINDOW_MS = 60 * 1000;
const FAVORITE_RATE_MAX = 30;
const FAVORITES_MAX_PER_ROOM = 200;
const LYRICS_RATE_WINDOW_MS = 60 * 1000;
const LYRICS_PUSH_RATE_MAX = 60;
const LYRICS_GET_RATE_MAX = 60;
const LYRICS_MAX_KEYS_PER_ROOM = 6;
const LYRICS_MAX_BYTES_PER_ROOM = 2 * 1024 * 1024;
const ACTIVE_ROOMS_PER_USER_DEFAULT = 5;
const ACTIVE_ROOMS_TOTAL_DEFAULT = 500;
const COVER_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp'];
const MIME_BY_EXT = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
};
const SAFE_FILE_ID = /^[A-Za-z0-9_-]{1,80}$/;

class RoomError extends Error {
    constructor(code, message) {
        super(message || code);
        this.name = 'RoomError';
        this.code = code;
    }
}

function fail(error, message) {
    return message ? { ok: false, error, message } : { ok: false, error };
}

function clampInt(value, min, max, fallback) {
    const number = Number.parseInt(value, 10);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, number));
}

function safeParseJson(text, fallback = null) {
    try { return JSON.parse(text); } catch { return fallback; }
}

function defaultPlayback() {
    return {
        song: null,
        state: 'stopped',
        position: 0,
        duration: 0,
        loopMode: 'off',
        seq: 0,
        at: 0,
        serverTime: 0,
    };
}

function createLimiter(windowMs, max) {
    const buckets = new Map();
    return {
        allow(key) {
            const now = Date.now();
            const bucket = buckets.get(key);
            if (!bucket || now >= bucket.resetAt) {
                buckets.set(key, { count: 1, resetAt: now + windowMs });
                if (buckets.size > 5000) {
                    for (const [bucketKey, item] of buckets) {
                        if (now >= item.resetAt) buckets.delete(bucketKey);
                    }
                }
                return true;
            }
            if (bucket.count >= max) return false;
            bucket.count += 1;
            return true;
        },
        clear() { buckets.clear(); },
    };
}

/**
 * @param {{
 *   db: import('node:sqlite').DatabaseSync,
 *   auth: object,
 *   friends: object,
 *   chat: object,
 *   settings: object,
 *   config: object,
 *   log?: object,
 *   hooks?: object,
 *   hostGraceMs?: number,
 *   maxActiveRoomsPerUser?: number,
 *   maxActiveRoomsTotal?: number,
 * }} deps
 */
export function createRooms({
    db,
    auth,
    friends,
    chat,
    settings,
    config,
    log,
    hooks = {},
    hostGraceMs = LIMITS.HOST_GRACE_MS,
    maxActiveRoomsPerUser = ACTIVE_ROOMS_PER_USER_DEFAULT,
    maxActiveRoomsTotal = ACTIVE_ROOMS_TOTAL_DEFAULT,
}) {
    const dataDir = path.resolve(String(config?.dataDir || './data'));
    const coverDir = path.join(dataDir, 'covers');
    fs.mkdirSync(coverDir, { recursive: true });
    const graceMs = Number.isFinite(Number(hostGraceMs)) && Number(hostGraceMs) >= 0
        ? Number(hostGraceMs)
        : LIMITS.HOST_GRACE_MS;
    const perUserRoomCap = Number.isInteger(maxActiveRoomsPerUser) && maxActiveRoomsPerUser > 0
        ? maxActiveRoomsPerUser
        : ACTIVE_ROOMS_PER_USER_DEFAULT;
    const totalRoomCap = Number.isInteger(maxActiveRoomsTotal) && maxActiveRoomsTotal > 0
        ? maxActiveRoomsTotal
        : ACTIVE_ROOMS_TOTAL_DEFAULT;

    /** @type {Map<string, object>} */
    const runtimes = new Map();
    const joinUserLimiter = createLimiter(JOIN_RATE_WINDOW_MS, JOIN_RATE_MAX);
    const joinIpLimiter = createLimiter(JOIN_RATE_WINDOW_MS, JOIN_RATE_MAX);
    const chatLimiter = createLimiter(CHAT_RATE_WINDOW_MS, CHAT_RATE_MAX);
    const chatBurstLimiter = createLimiter(CHAT_BURST_WINDOW_MS, CHAT_BURST_MAX);
    const favoriteLimiter = createLimiter(FAVORITE_RATE_WINDOW_MS, FAVORITE_RATE_MAX);
    const lyricsPushLimiter = createLimiter(LYRICS_RATE_WINDOW_MS, LYRICS_PUSH_RATE_MAX);
    const lyricsGetLimiter = createLimiter(LYRICS_RATE_WINDOW_MS, LYRICS_GET_RATE_MAX);
    const dmLimiter = createLimiter(DM_RATE_WINDOW_MS, DM_RATE_MAX);
    let tickTimer = null;

    // Close rooms left open by a previous process; they have no live runtime.
    try {
        const stale = db.prepare('SELECT id FROM rooms WHERE closed_at IS NULL').all();
        if (stale.length) {
            const now = Date.now();
            transaction(db, () => {
                for (const room of stale) {
                    db.prepare(
                        "UPDATE rooms SET closed_at = ?, closed_by = NULL, close_reason = 'server-restart', cover = NULL, updated_at = ? WHERE id = ?",
                    ).run(now, now, room.id);
                    db.prepare('UPDATE room_play_log SET ended_at = ? WHERE room_id = ? AND ended_at IS NULL').run(now, room.id);
                    db.prepare('UPDATE listen_sessions SET left_at = ? WHERE room_id = ? AND left_at IS NULL').run(now, room.id);
                    db.prepare("UPDATE join_requests SET status = 'rejected', responded_at = ? WHERE room_id = ? AND status = 'pending'").run(now, room.id);
                    if (SAFE_FILE_ID.test(String(room.id || ''))) {
                        for (const ext of COVER_EXTENSIONS) {
                            try { fs.rmSync(path.join(coverDir, `${room.id}.${ext}`), { force: true }); } catch { /* ignore */ }
                        }
                    }
                }
            });
            log?.info?.(`[canopy] closed ${stale.length} stale room(s) from previous run`);
        }
    } catch (error) {
        log?.warn?.('[canopy] failed to close stale rooms', error);
    }

    // ---------------------------------------------------------------- helpers

    const result = (fn) => {
        try {
            return fn();
        } catch (error) {
            if (error instanceof RoomError) return fail(error.code, error.message);
            throw error;
        }
    };

    const sendUser = (userId, frame) => {
        try { return hooks.sendToUser?.(userId, frame) || 0; } catch { return 0; }
    };
    const sendClient = (client, frame) => {
        try {
            if (hooks.sendToClient) return hooks.sendToClient(client, frame);
            if (client && typeof client.send === 'function') {
                client.send(typeof frame === 'string' ? frame : JSON.stringify(frame));
                return true;
            }
        } catch { /* ignore */ }
        return false;
    };
    const isOnline = (userId) => {
        try { return !!hooks.isOnline?.(userId); } catch { return false; }
    };

    const getRoomRow = (roomId) => {
        if (typeof roomId !== 'string' || !roomId) return undefined;
        return db.prepare('SELECT * FROM rooms WHERE id = ?').get(roomId);
    };

    const countMembers = (roomId) => {
        const row = db.prepare('SELECT COUNT(*) AS count FROM room_members WHERE room_id = ?').get(roomId);
        return Number(row?.count || 0);
    };

    const getMemberIds = (roomId) => db.prepare('SELECT user_id FROM room_members WHERE room_id = ?').all(roomId)
        .map((row) => row.user_id);

    const isMember = (roomId, userId) => !!db.prepare(
        'SELECT 1 AS one FROM room_members WHERE room_id = ? AND user_id = ?',
    ).get(roomId, userId);

    const userNickname = (userId) => {
        const row = auth.getUserRow?.(userId);
        return row?.nickname || '';
    };

    const getCurrentRoomId = (userId) => {
        const row = db.prepare(
            'SELECT m.room_id FROM room_members m JOIN rooms r ON r.id = m.room_id '
            + 'WHERE m.user_id = ? AND r.closed_at IS NULL ORDER BY m.joined_at DESC, m.rowid DESC LIMIT 1',
        ).get(userId);
        return row?.room_id || null;
    };

    const publicRoom = (row) => ({
        id: row.id,
        code: row.code,
        title: row.title,
        isPublic: !!row.is_public,
        hostId: row.host_id,
        memberCount: countMembers(row.id),
        maxMembers: row.max_members,
        allowMemberPlayback: !!row.allow_member_playback,
        allowMemberQueue: !!row.allow_member_queue,
        friendsOnly: !!row.friends_only,
        requireApproval: !!row.require_approval,
        hasPassword: !!row.password_hash,
        announcement: row.announcement || '',
        description: row.description || '',
        cover: row.cover || null,
        themeColor: row.theme_color || THEME_DEFAULT,
        slowModeSec: row.slow_mode_sec || 0,
        createdAt: row.created_at,
    });

    const listMembersForRow = (row) => {
        const rows = db.prepare(
            'SELECT m.user_id, m.joined_at, u.username, u.nickname, u.avatar, '
            + 'CASE WHEN mt.user_id IS NOT NULL THEN 1 ELSE 0 END AS muted, '
            + 'COALESCE(mp.can_playback, 0) AS can_playback, COALESCE(mp.can_queue, 0) AS can_queue '
            + 'FROM room_members m JOIN users u ON u.id = m.user_id '
            + 'LEFT JOIN room_mutes mt ON mt.room_id = m.room_id AND mt.user_id = m.user_id '
            + 'LEFT JOIN room_member_perms mp ON mp.room_id = m.room_id AND mp.user_id = m.user_id '
            + 'WHERE m.room_id = ? ORDER BY m.joined_at ASC, m.user_id ASC',
        ).all(row.id);
        return rows.map((member) => ({
            id: member.user_id,
            username: member.username,
            nickname: member.nickname,
            avatar: member.avatar || null,
            online: isOnline(member.user_id),
            isHost: member.user_id === row.host_id,
            muted: !!member.muted,
            playbackPermission: !!member.can_playback,
            queuePermission: !!member.can_queue,
        }));
    };

    const broadcastRoom = (roomId, frame) => {
        for (const userId of getMemberIds(roomId)) sendUser(userId, frame);
    };

    const broadcastRoomMembers = (roomId) => {
        const row = getRoomRow(roomId);
        if (!row) return [];
        const members = listMembersForRow(row);
        broadcastRoom(roomId, { kind: 'room.members', members });
        return members;
    };

    const refreshMembersForUser = (userId) => {
        try {
            const rows = db.prepare(
                'SELECT r.id FROM rooms r JOIN room_members m ON m.room_id = r.id WHERE m.user_id = ? AND r.closed_at IS NULL',
            ).all(userId);
            for (const row of rows) broadcastRoomMembers(row.id);
        } catch (error) {
            log?.warn?.('[canopy] refreshMembersForUser failed', error);
        }
    };

    // ------------------------------------------------------------- runtime

    const mapQueueRows = (rows) => rows.map((row) => ({
        id: row.id,
        song: safeParseJson(row.song, null),
        addedBy: { id: row.added_by || '', nickname: row.added_by_nickname || '' },
        addedAt: row.added_at,
    })).filter((item) => item.song);

    const loadQueueFromDb = (roomId) => mapQueueRows(
        db.prepare('SELECT * FROM room_queue WHERE room_id = ? ORDER BY position ASC').all(roomId),
    );

    const mapFavoriteRows = (rows) => rows.map((row) => ({
        songKey: row.song_key,
        song: safeParseJson(row.song, null),
        addedBy: { id: row.added_by || '', nickname: row.added_by_nickname || '' },
        addedAt: row.added_at,
    })).filter((item) => item.song);

    const loadFavoritesFromDb = (roomId) => mapFavoriteRows(
        db.prepare('SELECT * FROM room_favorites WHERE room_id = ? ORDER BY added_at ASC, rowid ASC').all(roomId),
    );

    const getRuntime = (roomId) => {
        const existing = runtimes.get(roomId);
        if (existing) return existing;
        const row = getRoomRow(roomId);
        if (!row || row.closed_at) return null;
        const runtime = {
            roomId,
            queue: loadQueueFromDb(roomId),
            favorites: loadFavoritesFromDb(roomId),
            playback: defaultPlayback(),
            lyrics: new Map(),
            lyricsMeta: null,
            lyricsBytes: 0,
            graceTimer: null,
            graceHostId: null,
        };
        runtimes.set(roomId, runtime);
        return runtime;
    };

    const requireRoomForUser = (userId) => {
        const roomId = getCurrentRoomId(userId);
        if (!roomId) throw new RoomError('not-member', 'You are not in a room');
        const row = getRoomRow(roomId);
        if (!row || row.closed_at) throw new RoomError('room-not-found');
        const runtime = getRuntime(roomId);
        if (!runtime) throw new RoomError('room-not-found');
        return { roomId, row, runtime };
    };

    const buildRoomSnapshot = (roomId, viewerId) => {
        const row = getRoomRow(roomId);
        if (!row || row.closed_at) return null;
        const runtime = getRuntime(roomId);
        if (!runtime) return null;
        const now = Date.now();
        const snapshot = {
            room: publicRoom(row),
            members: listMembersForRow(row),
            queue: runtime.queue,
            favorites: runtime.favorites,
            playback: { ...runtime.playback, serverTime: now },
            lyricsMeta: runtime.lyricsMeta,
            messages: chat.listRecentMessages(roomId, LIMITS.SNAPSHOT_MESSAGES),
            serverTime: now,
        };
        if (viewerId === row.host_id) {
            snapshot.joinRequests = listPendingJoinRequests(roomId);
        }
        return snapshot;
    };

    const getRoomSnapshotForUser = (userId) => {
        const roomId = getCurrentRoomId(userId);
        if (!roomId) return null;
        return buildRoomSnapshot(roomId, userId);
    };

    const pushSnapshotToUser = (userId, roomId) => {
        const snapshot = buildRoomSnapshot(roomId, userId);
        if (snapshot) sendUser(userId, { kind: 'room.snapshot', ...snapshot });
    };

    // ------------------------------------------------------------- validation

    const applySensitive = (text) => {
        if (settings && typeof settings.applySensitive === 'function') return settings.applySensitive(text);
        return { blocked: false, text: typeof text === 'string' ? text : String(text ?? ''), matched: false, words: [] };
    };

    const parseTitle = (value) => {
        if (typeof value !== 'string') throw new RoomError('invalid-arguments', 'title must be a string');
        const text = value.trim();
        if (!text || text.length > LIMITS.ROOM_TITLE_MAX) {
            throw new RoomError('invalid-arguments', `title must be 1-${LIMITS.ROOM_TITLE_MAX} characters`);
        }
        const checked = applySensitive(text);
        if (checked.blocked) throw new RoomError('sensitive-word', 'Title contains a blocked word');
        return checked.text;
    };

    const parseOptionalText = (value, max, field) => {
        if (value === undefined || value === null) return '';
        if (typeof value !== 'string') throw new RoomError('invalid-arguments', `${field} must be a string`);
        if (value.length > max) throw new RoomError('invalid-arguments', `${field} must be at most ${max} characters`);
        const checked = applySensitive(value);
        if (checked.blocked) throw new RoomError('sensitive-word', `${field} contains a blocked word`);
        return checked.text;
    };

    const parseBoolField = (value, fallback, field) => {
        if (value === undefined || value === null) return fallback;
        if (typeof value !== 'boolean') throw new RoomError('invalid-arguments', `${field} must be a boolean`);
        return value;
    };

    const parseMaxMembers = (value) => {
        if (!Number.isInteger(value) || value < LIMITS.MAX_MEMBERS_MIN || value > LIMITS.MAX_MEMBERS_MAX) {
            throw new RoomError('invalid-max-members', `maxMembers must be ${LIMITS.MAX_MEMBERS_MIN}-${LIMITS.MAX_MEMBERS_MAX}`);
        }
        return value;
    };

    const parseSlowMode = (value) => {
        if (!Number.isInteger(value) || value < 0 || value > LIMITS.SLOW_MODE_MAX) {
            throw new RoomError('invalid-arguments', `slowModeSec must be 0-${LIMITS.SLOW_MODE_MAX}`);
        }
        return value;
    };

    const parseThemeColor = (value) => {
        if (value === undefined || value === null) return '';
        if (typeof value !== 'string') throw new RoomError('invalid-arguments', 'themeColor must be a string');
        if (value === '') return '';
        if (!THEME_COLOR_PATTERN.test(value)) throw new RoomError('invalid-arguments', 'Invalid themeColor');
        return value;
    };

    const parsePasswordHash = (value) => {
        if (value === undefined || value === null || value === '') return null;
        if (typeof value !== 'string' || value.length < 4 || value.length > 64) {
            throw new RoomError('invalid-arguments', 'password must be 4-64 characters');
        }
        return auth.hashPassword(value);
    };

    const parseCover = (value) => {
        if (value === null || value === undefined || value === '') return { value: null, image: null };
        if (typeof value !== 'string') throw new RoomError('invalid-arguments', 'cover must be a URL, data URL or null');
        if (URL_PATTERN.test(value) && value.length <= 2048) return { value, image: null };
        if (DATA_IMAGE_PATTERN.test(value)) {
            const checked = validateDataImage(value, LIMITS.AVATAR_MAX_BYTES);
            if (!checked.ok) throw new RoomError(checked.error, checked.message);
            return { value, image: checked };
        }
        throw new RoomError('invalid-arguments', 'cover must be an http(s) URL or image data URL');
    };

    const validateAndSanitizeSong = (song) => {
        if (validateSong(song)) throw new RoomError('invalid-song');
        return sanitizeSong(song);
    };

    const parseInitialQueue = (value) => {
        if (value === undefined || value === null) return [];
        if (!Array.isArray(value)) throw new RoomError('invalid-arguments', 'initialQueue must be an array');
        const out = [];
        for (const song of value) {
            if (out.length >= LIMITS.QUEUE_MAX) break;
            if (validateSong(song) !== null) continue;
            out.push(sanitizeSong(song));
        }
        return out;
    };

    const parseQueueSongs = (value) => {
        if (!Array.isArray(value)) throw new RoomError('invalid-arguments', 'songs must be an array');
        if (value.length > LIMITS.QUEUE_MAX) throw new RoomError('queue-full', `Queue limit is ${LIMITS.QUEUE_MAX}`);
        return value.map(validateAndSanitizeSong);
    };

    const parsePlaylistName = (value) => {
        if (typeof value !== 'string') throw new RoomError('invalid-arguments', 'name must be a string');
        const text = value.trim();
        if (!text || text.length > LIMITS.PLAYLIST_NAME_MAX) {
            throw new RoomError('invalid-arguments', `name must be 1-${LIMITS.PLAYLIST_NAME_MAX} characters`);
        }
        const checked = applySensitive(text);
        if (checked.blocked) throw new RoomError('sensitive-word', 'Playlist name contains a blocked word');
        return checked.text;
    };

    const parsePlaylistSongs = (value) => {
        if (value === undefined || value === null) return [];
        if (!Array.isArray(value)) throw new RoomError('invalid-arguments', 'songs must be an array');
        if (value.length > LIMITS.PLAYLIST_SONGS_MAX) {
            throw new RoomError('payload-too-large', `Too many songs (max ${LIMITS.PLAYLIST_SONGS_MAX})`);
        }
        return value.map(validateAndSanitizeSong);
    };

    // ------------------------------------------------------------- queue db

    const persistQueue = (roomId, queue) => {
        transaction(db, () => {
            db.prepare('DELETE FROM room_queue WHERE room_id = ?').run(roomId);
            const stmt = db.prepare(
                'INSERT INTO room_queue (id, room_id, position, song_key, song, added_by, added_by_nickname, added_at) '
                + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            );
            queue.forEach((item, index) => {
                stmt.run(
                    item.id,
                    roomId,
                    index,
                    songKey(item.song),
                    JSON.stringify(item.song),
                    item.addedBy?.id || null,
                    item.addedBy?.nickname || '',
                    item.addedAt,
                );
            });
        });
    };

    // ------------------------------------------------------------- covers

    const removeCoverFiles = (roomId) => {
        if (!SAFE_FILE_ID.test(String(roomId || ''))) return;
        for (const ext of COVER_EXTENSIONS) {
            try { fs.rmSync(path.join(coverDir, `${roomId}.${ext}`), { force: true }); } catch { /* ignore */ }
        }
    };

    const saveCoverFile = (roomId, buffer, ext) => {
        if (!SAFE_FILE_ID.test(String(roomId || ''))) throw new RoomError('invalid-arguments', 'Invalid room id');
        try {
            removeCoverFiles(roomId);
            fs.writeFileSync(path.join(coverDir, `${roomId}.${ext}`), buffer);
        } catch (error) {
            log?.error?.('[canopy] failed to save room cover', error);
            throw new RoomError('invalid-arguments', 'Could not store cover');
        }
    };

    const getCoverFile = (roomId) => {
        if (!SAFE_FILE_ID.test(String(roomId || ''))) return null;
        for (const ext of COVER_EXTENSIONS) {
            try {
                const buffer = fs.readFileSync(path.join(coverDir, `${roomId}.${ext}`));
                return { buffer, contentType: MIME_BY_EXT[ext] };
            } catch { /* try next */ }
        }
        return null;
    };

    const coverUrlFor = (roomId) => `/api/room-covers/${roomId}?v=${Date.now()}`;

    // ------------------------------------------------------------- room code

    const generateRoomCode = () => {
        for (let attempt = 0; attempt < 1000; attempt += 1) {
            const code = String(crypto.randomInt(0, 1000000)).padStart(LIMITS.ROOM_CODE_LENGTH, '0');
            const taken = db.prepare('SELECT 1 AS one FROM rooms WHERE code = ? AND closed_at IS NULL').get(code);
            if (!taken) return code;
        }
        throw new RoomError('forbidden', 'Unable to allocate a room code');
    };

    // ------------------------------------------------------------- room helpers

    const mapJoinRequest = (row) => {
        const user = auth.getUserRow?.(row.user_id);
        return {
            id: row.id,
            roomId: row.room_id,
            userId: row.user_id,
            username: user?.username || '',
            nickname: user?.nickname || '',
            avatar: user?.avatar || null,
            message: row.message || '',
            createdAt: row.created_at,
        };
    };

    const listPendingJoinRequests = (roomId) => db.prepare(
        "SELECT * FROM join_requests WHERE room_id = ? AND status = 'pending' ORDER BY created_at ASC",
    ).all(roomId).map(mapJoinRequest);

    const chooseNewHost = (roomId, excludedUserId) => {
        const rows = db.prepare(
            'SELECT m.user_id FROM room_members m WHERE m.room_id = ? AND m.user_id <> ? ORDER BY m.joined_at ASC, m.user_id ASC',
        ).all(roomId, excludedUserId || '');
        if (!rows.length) return null;
        const onlineRow = rows.find((row) => isOnline(row.user_id));
        return (onlineRow || rows[0]).user_id;
    };

    const clearGraceTimer = (roomId) => {
        const runtime = runtimes.get(roomId);
        if (runtime?.graceTimer) {
            clearTimeout(runtime.graceTimer);
            runtime.graceTimer = null;
        }
        if (runtime) runtime.graceHostId = null;
    };

    const addSystemMessage = (roomId, text, createdAt = Date.now()) => {
        const message = chat.insertRoomMessage({
            roomId,
            userId: null,
            nickname: '',
            kind: 'system',
            text,
            createdAt,
        });
        broadcastRoom(roomId, { kind: 'chat.message', message });
        return message;
    };

    const closeRoom = (roomId, reason, closedBy = null) => {
        const row = getRoomRow(roomId);
        if (!row) return { ok: false, error: 'room-not-found' };
        if (row.closed_at) return { ok: true };
        const now = Date.now();
        const reasonText = String(reason || 'closed').slice(0, 200);
        transaction(db, () => {
            db.prepare('UPDATE rooms SET closed_at = ?, closed_by = ?, close_reason = ?, cover = NULL, updated_at = ? WHERE id = ?')
                .run(now, closedBy ?? null, reasonText, now, roomId);
            db.prepare('UPDATE room_play_log SET ended_at = ? WHERE room_id = ? AND ended_at IS NULL').run(now, roomId);
            db.prepare('UPDATE listen_sessions SET left_at = ? WHERE room_id = ? AND left_at IS NULL').run(now, roomId);
            db.prepare("UPDATE join_requests SET status = 'rejected', responded_at = ? WHERE room_id = ? AND status = 'pending'")
                .run(now, roomId);
            db.prepare('DELETE FROM room_member_perms WHERE room_id = ?').run(roomId);
        });
        removeCoverFiles(roomId);
        const runtime = runtimes.get(roomId);
        if (runtime) {
            if (runtime.graceTimer) {
                clearTimeout(runtime.graceTimer);
                runtime.graceTimer = null;
            }
            runtime.graceHostId = null;
        }
        runtimes.delete(roomId);
        for (const userId of getMemberIds(roomId)) {
            sendUser(userId, { kind: 'room.closed', roomId, reason: reasonText });
        }
        log?.info?.(`[canopy] room closed ${roomId} reason=${reasonText}`);
        return { ok: true };
    };

    const transferHostInternal = (row, newHostId, reason = 'host-transferred') => {
        const now = Date.now();
        db.prepare('UPDATE rooms SET host_id = ?, updated_at = ? WHERE id = ?').run(newHostId, now, row.id);
        db.prepare('DELETE FROM room_member_perms WHERE room_id = ? AND user_id = ?').run(row.id, newHostId);
        clearGraceTimer(row.id);
        const updated = getRoomRow(row.id);
        broadcastRoomMembers(row.id);
        broadcastRoom(row.id, { kind: 'room.updated', room: publicRoom(updated), reason });
        const newNick = userNickname(newHostId);
        if (newNick) addSystemMessage(row.id, `${newNick} 成为新房主`, now);
        ensureHostGraceTimer(row.id);
        return updated;
    };

    const hostOfflineFallback = (row) => {
        const newHostId = chooseNewHost(row.id, row.host_id);
        if (!newHostId) {
            closeRoom(row.id, 'host-left', null);
            return;
        }
        transferHostInternal(row, newHostId, 'host-transferred');
    };

    /**
     * Central host-grace timer management. Only an ONLINE current host clears the
     * timer; an offline host (re)arms it. Changing host re-arms for the new host.
     */
    const ensureHostGraceTimer = (roomId) => {
        const runtime = getRuntime(roomId);
        if (!runtime) {
            clearGraceTimer(roomId);
            return;
        }
        const row = getRoomRow(roomId);
        if (!row || row.closed_at) {
            clearGraceTimer(roomId);
            return;
        }
        if (isOnline(row.host_id)) {
            clearGraceTimer(roomId);
            return;
        }
        if (runtime.graceTimer && runtime.graceHostId === row.host_id) return;
        if (runtime.graceTimer) {
            clearTimeout(runtime.graceTimer);
            runtime.graceTimer = null;
        }
        runtime.graceHostId = row.host_id;
        const armedHostId = row.host_id;
        runtime.graceTimer = setTimeout(() => {
            runtime.graceTimer = null;
            runtime.graceHostId = null;
            try {
                const current = getRoomRow(roomId);
                if (!current || current.closed_at) return;
                if (isOnline(current.host_id)) return;
                if (current.host_id !== armedHostId) {
                    ensureHostGraceTimer(roomId);
                    return;
                }
                hostOfflineFallback(current);
            } catch (error) {
                log?.error?.('[canopy] host grace timer failed', error);
            }
        }, graceMs);
        runtime.graceTimer.unref?.();
    };

    const kickMemberInternal = (roomId, targetUserId, { adminId = null, ban = false, byUserId = null, reason = '' } = {}) => {
        const row = getRoomRow(roomId);
        if (!row) throw new RoomError('room-not-found');
        if (row.closed_at) throw new RoomError('room-closed');
        if (byUserId && row.host_id !== byUserId) throw new RoomError('not-host');
        if (byUserId && targetUserId === byUserId) throw new RoomError('invalid-arguments', 'Cannot kick yourself');
        if (!isMember(roomId, targetUserId)) throw new RoomError('not-member');
        const wasHost = row.host_id === targetUserId;
        const now = Date.now();
        const reasonText = reason || (ban ? 'banned' : 'kicked');
        transaction(db, () => {
            db.prepare('DELETE FROM room_members WHERE room_id = ? AND user_id = ?').run(roomId, targetUserId);
            db.prepare('DELETE FROM room_mutes WHERE room_id = ? AND user_id = ?').run(roomId, targetUserId);
            db.prepare('DELETE FROM room_member_perms WHERE room_id = ? AND user_id = ?').run(roomId, targetUserId);
            db.prepare('UPDATE listen_sessions SET left_at = ? WHERE room_id = ? AND user_id = ? AND left_at IS NULL')
                .run(now, roomId, targetUserId);
            if (ban) {
                db.prepare(
                    'INSERT INTO room_bans (room_id, user_id, banned_by, reason, created_at) VALUES (?, ?, ?, ?, ?) '
                    + 'ON CONFLICT(room_id, user_id) DO UPDATE SET banned_by = excluded.banned_by, reason = excluded.reason, created_at = excluded.created_at',
                ).run(roomId, targetUserId, adminId || byUserId || null, reasonText, now);
            }
        });
        const targetNick = userNickname(targetUserId);
        sendUser(targetUserId, { kind: 'kicked', roomId, reason: reasonText, banned: !!ban });
        if (wasHost) {
            const newHostId = chooseNewHost(roomId, targetUserId);
            if (!newHostId) {
                closeRoom(roomId, 'host-left', adminId || null);
                return { ok: true };
            }
            db.prepare('UPDATE rooms SET host_id = ?, updated_at = ? WHERE id = ?').run(newHostId, now, roomId);
            db.prepare('DELETE FROM room_member_perms WHERE room_id = ? AND user_id = ?').run(roomId, newHostId);
            clearGraceTimer(roomId);
            broadcastRoomMembers(roomId);
            if (targetNick) addSystemMessage(roomId, `${targetNick} 已被移出房间`, now);
            const newNick = userNickname(newHostId);
            if (newNick) addSystemMessage(roomId, `${newNick} 成为新房主`, now);
            broadcastRoom(roomId, { kind: 'room.updated', room: publicRoom(getRoomRow(roomId)), reason: 'host-transferred' });
            ensureHostGraceTimer(roomId);
            return { ok: true };
        }
        broadcastRoomMembers(roomId);
        if (targetNick) addSystemMessage(roomId, `${targetNick} 已被移出房间`, now);
        ensureHostGraceTimer(roomId);
        return { ok: true };
    };

    // ------------------------------------------------------------- lifecycle

    const handleConnect = (userId) => {
        try {
            const rows = db.prepare(
                'SELECT r.id, r.host_id FROM rooms r JOIN room_members m ON m.room_id = r.id WHERE m.user_id = ? AND r.closed_at IS NULL',
            ).all(userId);
            // Only the actual host connecting clears a grace timer.
            for (const row of rows) {
                if (row.host_id === userId) ensureHostGraceTimer(row.id);
            }
            for (const row of rows) broadcastRoomMembers(row.id);
        } catch (error) {
            log?.warn?.('[canopy] handleConnect failed', error);
        }
    };

    const handleDisconnect = (userId, client) => {
        try {
            if (isOnline(userId)) return; // another connection for this user is still open
            const rows = db.prepare(
                'SELECT r.id FROM rooms r JOIN room_members m ON m.room_id = r.id WHERE m.user_id = ? AND r.closed_at IS NULL',
            ).all(userId);
            for (const row of rows) broadcastRoomMembers(row.id);
            const hosted = db.prepare('SELECT id FROM rooms WHERE host_id = ? AND closed_at IS NULL').all(userId);
            for (const room of hosted) ensureHostGraceTimer(room.id);
        } catch (error) {
            log?.warn?.('[canopy] handleDisconnect failed', error);
        }
    };

    const handleUserDeleted = (userId) => {
        try {
            const closedRooms = db.prepare(
                "SELECT id FROM rooms WHERE host_id = ? AND close_reason = 'user-deleted' AND closed_at IS NOT NULL",
            ).all(userId);
            for (const room of closedRooms) {
                const runtime = runtimes.get(room.id);
                if (!runtime) continue; // already closed and broadcast (e.g. via rooms.forceCloseRoom)
                if (runtime.graceTimer) {
                    clearTimeout(runtime.graceTimer);
                    runtime.graceTimer = null;
                }
                runtime.graceHostId = null;
                runtimes.delete(room.id);
                for (const memberId of getMemberIds(room.id)) {
                    sendUser(memberId, { kind: 'room.closed', roomId: room.id, reason: 'host-left' });
                }
            }
            const openRooms = db.prepare('SELECT id FROM rooms WHERE closed_at IS NULL').all();
            for (const room of openRooms) broadcastRoomMembers(room.id);
        } catch (error) {
            log?.warn?.('[canopy] handleUserDeleted failed', error);
        }
    };

    // ------------------------------------------------------------- create/join

    const createRoom = (userId, payload) => result(() => {
        const user = auth.getUserRow?.(userId);
        if (!user) throw new RoomError('not-found');
        if (user.banned_at) throw new RoomError('banned', 'Account is banned');
        const body = payload && typeof payload === 'object' ? payload : {};
        const defaults = settings && typeof settings.get === 'function' ? settings.get() : DEFAULT_SETTINGS;
        const title = parseTitle(body.title);
        const isPublic = parseBoolField(body.isPublic, defaults.defaultIsPublic ?? DEFAULT_SETTINGS.defaultIsPublic, 'isPublic');
        const maxMembers = body.maxMembers === undefined || body.maxMembers === null
            ? (defaults.defaultMaxMembers ?? DEFAULT_SETTINGS.defaultMaxMembers)
            : parseMaxMembers(body.maxMembers);
        const allowMemberPlayback = parseBoolField(
            body.allowMemberPlayback,
            defaults.defaultAllowMemberPlayback ?? DEFAULT_SETTINGS.defaultAllowMemberPlayback,
            'allowMemberPlayback',
        );
        const allowMemberQueue = parseBoolField(
            body.allowMemberQueue,
            defaults.defaultAllowMemberQueue ?? DEFAULT_SETTINGS.defaultAllowMemberQueue,
            'allowMemberQueue',
        );
        const passwordHash = parsePasswordHash(body.password);
        const friendsOnly = parseBoolField(body.friendsOnly, false, 'friendsOnly');
        const requireApproval = parseBoolField(body.requireApproval, false, 'requireApproval');
        const announcement = parseOptionalText(body.announcement, LIMITS.ROOM_ANNOUNCEMENT_MAX, 'announcement');
        const description = parseOptionalText(body.description, LIMITS.ROOM_DESCRIPTION_MAX, 'description');
        const themeColor = parseThemeColor(body.themeColor);
        const slowModeSec = body.slowModeSec === undefined || body.slowModeSec === null
            ? LIMITS.SLOW_MODE_DEFAULT
            : parseSlowMode(body.slowModeSec);
        const initialSongs = parseInitialQueue(body.initialQueue);

        const activeTotal = Number(
            db.prepare('SELECT COUNT(*) AS count FROM rooms WHERE closed_at IS NULL').get()?.count || 0,
        );
        if (activeTotal >= totalRoomCap) {
            throw new RoomError('forbidden', 'Server active room limit reached');
        }
        // Single active room: leave any other open room first (host transfer/close included).
        leaveOtherRoomsInternal(userId, null);
        const activeByUser = Number(
            db.prepare(
                'SELECT COUNT(*) AS count FROM rooms WHERE closed_at IS NULL AND (created_by = ? OR host_id = ?)',
            ).get(userId, userId)?.count || 0,
        );
        if (activeByUser >= perUserRoomCap) {
            throw new RoomError('forbidden', 'Active room limit reached for this user');
        }

        const now = Date.now();
        const roomId = newId('r');
        const code = generateRoomCode();
        const queueItems = initialSongs.map((song) => ({
            id: newId('q'),
            song,
            addedBy: { id: user.id, nickname: user.nickname },
            addedAt: now,
        }));
        transaction(db, () => {
            db.prepare(
                'INSERT INTO rooms (id, code, title, is_public, host_id, created_by, max_members, allow_member_playback, allow_member_queue, '
                + 'friends_only, require_approval, password_hash, announcement, description, cover, theme_color, slow_mode_sec, '
                + 'created_at, updated_at, closed_at, closed_by, close_reason) '
                + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, NULL, NULL)',
            ).run(
                roomId, code, title, isPublic ? 1 : 0, userId, userId, maxMembers,
                allowMemberPlayback ? 1 : 0, allowMemberQueue ? 1 : 0,
                friendsOnly ? 1 : 0, requireApproval ? 1 : 0, passwordHash,
                announcement, description, themeColor, slowModeSec, now, now,
            );
            db.prepare('INSERT OR IGNORE INTO room_members (room_id, user_id, joined_at) VALUES (?, ?, ?)').run(roomId, userId, now);
            const stmt = db.prepare(
                'INSERT INTO room_queue (id, room_id, position, song_key, song, added_by, added_by_nickname, added_at) '
                + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            );
            queueItems.forEach((item, index) => {
                stmt.run(item.id, roomId, index, songKey(item.song), JSON.stringify(item.song), user.id, user.nickname, now);
            });
            db.prepare('INSERT INTO listen_sessions (id, user_id, room_id, joined_at, left_at) VALUES (?, ?, ?, ?, NULL)')
                .run(newId('ls'), userId, roomId, now);
        });
        runtimes.set(roomId, {
            roomId,
            queue: queueItems,
            favorites: [],
            playback: defaultPlayback(),
            lyrics: new Map(),
            lyricsMeta: null,
            lyricsBytes: 0,
            graceTimer: null,
            graceHostId: null,
        });
        const row = getRoomRow(roomId);
        ensureHostGraceTimer(roomId);
        log?.info?.(`[canopy] room created ${roomId} code=${code} host=${userId}`);
        return { ok: true, room: publicRoom(row), roomId, row };
    });

    const joinRoom = (userId, payload, options = {}) => result(() => {
        const user = auth.getUserRow?.(userId);
        if (!user) throw new RoomError('not-found');
        if (user.banned_at) throw new RoomError('banned', 'Account is banned');
        if (!joinUserLimiter.allow(userId)) throw new RoomError('rate-limited', 'Too many join attempts');
        const ip = options && typeof options.ip === 'string' ? options.ip : '';
        if (ip && !joinIpLimiter.allow(ip)) throw new RoomError('rate-limited', 'Too many join attempts');
        const body = payload && typeof payload === 'object' ? payload : {};
        const code = body.code;
        if (typeof code !== 'string' || !isValidRoomCode(code)) {
            throw new RoomError('invalid-arguments', 'code must be a 6-digit room code');
        }
        let row = db.prepare('SELECT * FROM rooms WHERE code = ? AND closed_at IS NULL ORDER BY created_at DESC LIMIT 1').get(code);
        if (!row) {
            const closed = db.prepare('SELECT id FROM rooms WHERE code = ? ORDER BY created_at DESC LIMIT 1').get(code);
            if (closed) throw new RoomError('room-closed');
            throw new RoomError('room-not-found');
        }
        // 2. already a member -> succeed idempotently
        if (isMember(row.id, userId)) {
            getRuntime(row.id);
            return {
                ok: true,
                pending: false,
                alreadyMember: true,
                roomId: row.id,
                snapshot: buildRoomSnapshot(row.id, userId),
            };
        }
        // 3. room ban
        if (db.prepare('SELECT 1 AS one FROM room_bans WHERE room_id = ? AND user_id = ?').get(row.id, userId)) {
            throw new RoomError('room-banned');
        }
        // 4. password
        if (row.password_hash) {
            const password = body.password;
            if (typeof password !== 'string' || password === '') throw new RoomError('password-required');
            if (password.length > JOIN_PASSWORD_MAX) throw new RoomError('wrong-password');
            if (!auth.verifyPassword(password, row.password_hash)) throw new RoomError('wrong-password');
        }
        // 5. friendsOnly
        if (row.friends_only && userId !== row.host_id) {
            const invited = db.prepare('SELECT 1 AS one FROM room_invites WHERE room_id = ? AND user_id = ?').get(row.id, userId);
            if (!invited && !friends.areFriends(userId, row.host_id)) throw new RoomError('friends-only');
        }
        // 6. approval
        if (row.require_approval && userId !== row.host_id) {
            const message = typeof body.message === 'string' ? body.message.trim().slice(0, 200) : '';
            let existing = db.prepare(
                "SELECT * FROM join_requests WHERE room_id = ? AND user_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1",
            ).get(row.id, userId);
            let createdNew = false;
            if (!existing) {
                const id = newId('j');
                const now = Date.now();
                db.prepare(
                    "INSERT INTO join_requests (id, room_id, user_id, message, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)",
                ).run(id, row.id, userId, message, now);
                existing = db.prepare('SELECT * FROM join_requests WHERE id = ?').get(id);
                createdNew = true;
            }
            const request = mapJoinRequest(existing);
            if (createdNew) sendUser(row.host_id, { kind: 'room.joinRequest', request });
            ensureHostGraceTimer(row.id);
            return { ok: true, pending: true, requestId: existing.id, request, roomId: row.id };
        }
        // 7. capacity
        if (countMembers(row.id) >= row.max_members) throw new RoomError('room-full');
        // 8. leave any other open room, then insert membership
        leaveOtherRoomsInternal(userId, row.id);
        const now = Date.now();
        transaction(db, () => {
            db.prepare('INSERT OR IGNORE INTO room_members (room_id, user_id, joined_at) VALUES (?, ?, ?)').run(row.id, userId, now);
            db.prepare('INSERT INTO listen_sessions (id, user_id, room_id, joined_at, left_at) VALUES (?, ?, ?, ?, NULL)')
                .run(newId('ls'), userId, row.id, now);
            db.prepare(
                "UPDATE join_requests SET status = 'accepted', responded_at = ?, responded_by = ? "
                + "WHERE room_id = ? AND user_id = ? AND status = 'pending'",
            ).run(now, row.host_id, row.id, userId);
        });
        getRuntime(row.id);
        broadcastRoomMembers(row.id);
        addSystemMessage(row.id, `${user.nickname} 加入了房间`, now);
        ensureHostGraceTimer(row.id);
        return { ok: true, pending: false, roomId: row.id, snapshot: buildRoomSnapshot(row.id, userId) };
    });

    const respondJoin = (hostId, requestId, accept) => result(() => {
        if (typeof requestId !== 'string' || !requestId) throw new RoomError('invalid-arguments', 'requestId is required');
        if (typeof accept !== 'boolean') throw new RoomError('invalid-arguments', 'accept must be a boolean');
        const reqRow = db.prepare('SELECT * FROM join_requests WHERE id = ?').get(requestId);
        if (!reqRow || reqRow.status !== 'pending') throw new RoomError('not-found', 'Join request not found');
        const row = getRoomRow(reqRow.room_id);
        if (!row) throw new RoomError('room-not-found');
        if (row.closed_at) throw new RoomError('room-closed');
        if (row.host_id !== hostId) throw new RoomError('not-host');
        const applicantId = reqRow.user_id;
        const applicant = auth.getUserRow?.(applicantId);
        if (!applicant) throw new RoomError('not-found');
        const now = Date.now();

        if (!accept) {
            db.prepare("UPDATE join_requests SET status = 'rejected', responded_at = ?, responded_by = ? WHERE id = ?")
                .run(now, hostId, reqRow.id);
            sendUser(applicantId, { kind: 'join.result', ok: false, error: 'forbidden' });
            return { ok: true, rejected: true };
        }

        if (applicant.banned_at) {
            db.prepare("UPDATE join_requests SET status = 'rejected', responded_at = ?, responded_by = ? WHERE id = ?")
                .run(now, hostId, reqRow.id);
            sendUser(applicantId, { kind: 'join.result', ok: false, error: 'banned' });
            throw new RoomError('banned', 'User is banned');
        }
        if (db.prepare('SELECT 1 AS one FROM room_bans WHERE room_id = ? AND user_id = ?').get(row.id, applicantId)) {
            db.prepare("UPDATE join_requests SET status = 'rejected', responded_at = ?, responded_by = ? WHERE id = ?")
                .run(now, hostId, reqRow.id);
            sendUser(applicantId, { kind: 'join.result', ok: false, error: 'room-banned' });
            throw new RoomError('room-banned');
        }
        if (!isMember(row.id, applicantId)) {
            if (countMembers(row.id) >= row.max_members) throw new RoomError('room-full');
            leaveOtherRoomsInternal(applicantId, row.id);
            transaction(db, () => {
                db.prepare('INSERT OR IGNORE INTO room_members (room_id, user_id, joined_at) VALUES (?, ?, ?)').run(row.id, applicantId, now);
                db.prepare('INSERT INTO listen_sessions (id, user_id, room_id, joined_at, left_at) VALUES (?, ?, ?, ?, NULL)')
                    .run(newId('ls'), applicantId, row.id, now);
                db.prepare(
                    "UPDATE join_requests SET status = 'accepted', responded_at = ?, responded_by = ? WHERE id = ?",
                ).run(now, hostId, reqRow.id);
            });
            getRuntime(row.id);
            broadcastRoomMembers(row.id);
            addSystemMessage(row.id, `${applicant.nickname} 加入了房间`, now);
            ensureHostGraceTimer(row.id);
        } else {
            db.prepare("UPDATE join_requests SET status = 'accepted', responded_at = ?, responded_by = ? WHERE id = ?")
                .run(now, hostId, reqRow.id);
            ensureHostGraceTimer(row.id);
        }
        sendUser(applicantId, { kind: 'join.result', ok: true });
        pushSnapshotToUser(applicantId, row.id);
        return { ok: true, accepted: true, roomId: row.id };
    });

    const leaveRoomInternal = (userId, roomIdArg) => {
        const roomId = typeof roomIdArg === 'string' && roomIdArg ? roomIdArg : getCurrentRoomId(userId);
        if (!roomId) throw new RoomError('not-member', 'You are not in a room');
        const row = getRoomRow(roomId);
        if (!row || row.closed_at || !isMember(roomId, userId)) throw new RoomError('not-member');
        const nickname = userNickname(userId);
        const wasHost = row.host_id === userId;
        const now = Date.now();
        transaction(db, () => {
            db.prepare('DELETE FROM room_members WHERE room_id = ? AND user_id = ?').run(roomId, userId);
            db.prepare('DELETE FROM room_mutes WHERE room_id = ? AND user_id = ?').run(roomId, userId);
            db.prepare('DELETE FROM room_member_perms WHERE room_id = ? AND user_id = ?').run(roomId, userId);
            db.prepare('UPDATE listen_sessions SET left_at = ? WHERE room_id = ? AND user_id = ? AND left_at IS NULL')
                .run(now, roomId, userId);
        });
        if (wasHost) {
            const newHostId = chooseNewHost(roomId, userId);
            if (!newHostId) {
                closeRoom(roomId, 'host-left', null);
                sendUser(userId, { kind: 'room.closed', roomId, reason: 'host-left' });
                return { ok: true, roomId, closed: true };
            }
            db.prepare('UPDATE rooms SET host_id = ?, updated_at = ? WHERE id = ?').run(newHostId, now, roomId);
            db.prepare('DELETE FROM room_member_perms WHERE room_id = ? AND user_id = ?').run(roomId, newHostId);
            clearGraceTimer(roomId);
            broadcastRoomMembers(roomId);
            if (nickname) addSystemMessage(roomId, `${nickname} 离开了房间`, now);
            const newNick = userNickname(newHostId);
            if (newNick) addSystemMessage(roomId, `${newNick} 成为新房主`, now);
            broadcastRoom(roomId, {
                kind: 'room.updated',
                room: publicRoom(getRoomRow(roomId)),
                reason: 'host-transferred',
            });
            ensureHostGraceTimer(roomId);
            return { ok: true, roomId };
        }
        broadcastRoomMembers(roomId);
        if (nickname) addSystemMessage(roomId, `${nickname} 离开了房间`, now);
        ensureHostGraceTimer(roomId);
        return { ok: true, roomId };
    };

    const leaveRoom = (userId) => result(() => leaveRoomInternal(userId));

    /** Leave every open room of the user except keepRoomId (single active room policy). */
    const leaveOtherRoomsInternal = (userId, keepRoomId = null) => {
        for (let guard = 0; guard < 20; guard += 1) {
            const row = db.prepare(
                'SELECT m.room_id FROM room_members m JOIN rooms r ON r.id = m.room_id '
                + 'WHERE m.user_id = ? AND r.closed_at IS NULL AND m.room_id <> ? '
                + 'ORDER BY m.joined_at DESC, m.rowid DESC LIMIT 1',
            ).get(userId, keepRoomId || '');
            if (!row) break;
            try {
                leaveRoomInternal(userId, row.room_id);
            } catch (error) {
                if (error instanceof RoomError && error.code === 'not-member') continue;
                throw error;
            }
        }
    };

    // ------------------------------------------------------------- settings

    const updateRoomSettings = (userId, payload) => result(() => {
        const { roomId, row } = requireRoomForUser(userId);
        if (row.host_id !== userId) throw new RoomError('not-host');
        const body = payload && typeof payload === 'object' ? payload : {};
        const updates = {};
        const now = Date.now();

        if ('title' in body) updates.title = parseTitle(body.title);
        if ('maxMembers' in body) updates.max_members = parseMaxMembers(body.maxMembers);
        if ('isPublic' in body) updates.is_public = parseBoolField(body.isPublic, !!row.is_public, 'isPublic') ? 1 : 0;
        if ('allowMemberPlayback' in body) {
            updates.allow_member_playback = parseBoolField(body.allowMemberPlayback, !!row.allow_member_playback, 'allowMemberPlayback') ? 1 : 0;
        }
        if ('allowMemberQueue' in body) {
            updates.allow_member_queue = parseBoolField(body.allowMemberQueue, !!row.allow_member_queue, 'allowMemberQueue') ? 1 : 0;
        }
        if ('friendsOnly' in body) updates.friends_only = parseBoolField(body.friendsOnly, !!row.friends_only, 'friendsOnly') ? 1 : 0;
        if ('requireApproval' in body) {
            updates.require_approval = parseBoolField(body.requireApproval, !!row.require_approval, 'requireApproval') ? 1 : 0;
        }
        if ('password' in body) updates.password_hash = parsePasswordHash(body.password);
        if ('announcement' in body) {
            updates.announcement = parseOptionalText(body.announcement, LIMITS.ROOM_ANNOUNCEMENT_MAX, 'announcement');
        }
        if ('description' in body) {
            updates.description = parseOptionalText(body.description, LIMITS.ROOM_DESCRIPTION_MAX, 'description');
        }
        if ('themeColor' in body) updates.theme_color = parseThemeColor(body.themeColor);
        if ('slowModeSec' in body) {
            updates.slow_mode_sec = body.slowModeSec === null || body.slowModeSec === undefined
                ? LIMITS.SLOW_MODE_DEFAULT
                : parseSlowMode(body.slowModeSec);
        }
        if ('cover' in body) {
            const parsed = parseCover(body.cover);
            if (parsed.image) {
                saveCoverFile(row.id, parsed.image.buffer, parsed.image.ext);
                updates.cover = coverUrlFor(row.id);
            } else if (parsed.value) {
                removeCoverFiles(row.id);
                updates.cover = parsed.value;
            } else {
                removeCoverFiles(row.id);
                updates.cover = null;
            }
        }

        const columns = Object.keys(updates);
        if (columns.length) {
            const setSql = columns.map((column) => `${column} = ?`).join(', ');
            const values = columns.map((column) => updates[column]);
            db.prepare(`UPDATE rooms SET ${setSql}, updated_at = ? WHERE id = ?`).run(...values, now, roomId);
        }
        const updated = getRoomRow(roomId);
        broadcastRoom(roomId, { kind: 'room.updated', room: publicRoom(updated), reason: 'settings' });
        return { ok: true, roomId, room: publicRoom(updated) };
    });

    const transferHost = (userId, targetId) => result(() => {
        const { roomId, row } = requireRoomForUser(userId);
        if (row.host_id !== userId) throw new RoomError('not-host');
        if (typeof targetId !== 'string' || !targetId) throw new RoomError('invalid-arguments', 'userId is required');
        if (targetId === userId) throw new RoomError('invalid-arguments', 'Cannot transfer to yourself');
        if (!isMember(roomId, targetId)) throw new RoomError('not-member');
        transferHostInternal(row, targetId, 'host-transferred');
        return { ok: true };
    });

    const kickByHost = (hostId, targetId, ban) => result(() => {
        const { roomId, row } = requireRoomForUser(hostId);
        if (row.host_id !== hostId) throw new RoomError('not-host');
        if (typeof targetId !== 'string' || !targetId) throw new RoomError('invalid-arguments', 'userId is required');
        if (ban !== undefined && typeof ban !== 'boolean') throw new RoomError('invalid-arguments', 'ban must be a boolean');
        return kickMemberInternal(roomId, targetId, {
            adminId: null,
            ban: !!ban,
            byUserId: hostId,
            reason: ban ? 'banned' : 'kicked',
        });
    });

    const setMuted = (hostId, targetId, muted) => result(() => {
        const { roomId, row } = requireRoomForUser(hostId);
        if (row.host_id !== hostId) throw new RoomError('not-host');
        if (typeof targetId !== 'string' || !targetId) throw new RoomError('invalid-arguments', 'userId is required');
        if (typeof muted !== 'boolean') throw new RoomError('invalid-arguments', 'muted must be a boolean');
        if (targetId === hostId) throw new RoomError('invalid-arguments', 'Cannot mute the host');
        if (!isMember(roomId, targetId)) throw new RoomError('not-member');
        if (muted) {
            db.prepare(
                'INSERT INTO room_mutes (room_id, user_id, muted_by, created_at) VALUES (?, ?, ?, ?) '
                + 'ON CONFLICT(room_id, user_id) DO NOTHING',
            ).run(roomId, targetId, hostId, Date.now());
        } else {
            db.prepare('DELETE FROM room_mutes WHERE room_id = ? AND user_id = ?').run(roomId, targetId);
        }
        broadcastRoomMembers(roomId);
        return { ok: true };
    });

    const setMemberPermissions = (hostId, payload) => result(() => {
        const { roomId, row } = requireRoomForUser(hostId);
        if (row.host_id !== hostId) throw new RoomError('not-host');
        const body = payload && typeof payload === 'object' ? payload : {};
        const targetId = body.userId;
        if (typeof targetId !== 'string' || !targetId) throw new RoomError('invalid-arguments', 'userId is required');
        if (body.playback !== undefined && typeof body.playback !== 'boolean') {
            throw new RoomError('invalid-arguments', 'playback must be a boolean');
        }
        if (body.queue !== undefined && typeof body.queue !== 'boolean') {
            throw new RoomError('invalid-arguments', 'queue must be a boolean');
        }
        if (targetId === hostId) throw new RoomError('invalid-arguments', 'Cannot set permissions for the host');
        if (!isMember(roomId, targetId)) throw new RoomError('not-member');
        const existing = getMemberPermRow(roomId, targetId);
        const canPlayback = body.playback !== undefined ? body.playback : !!existing?.can_playback;
        const canQueue = body.queue !== undefined ? body.queue : !!existing?.can_queue;
        if (!canPlayback && !canQueue) {
            db.prepare('DELETE FROM room_member_perms WHERE room_id = ? AND user_id = ?').run(roomId, targetId);
        } else {
            db.prepare(
                'INSERT INTO room_member_perms (room_id, user_id, can_playback, can_queue, updated_at) VALUES (?, ?, ?, ?, ?) '
                + 'ON CONFLICT(room_id, user_id) DO UPDATE SET can_playback = excluded.can_playback, '
                + 'can_queue = excluded.can_queue, updated_at = excluded.updated_at',
            ).run(roomId, targetId, canPlayback ? 1 : 0, canQueue ? 1 : 0, Date.now());
        }
        broadcastRoomMembers(roomId);
        return { ok: true };
    });

    const inviteUser = (hostId, targetId) => result(() => {
        const { roomId, row } = requireRoomForUser(hostId);
        if (row.host_id !== hostId) throw new RoomError('not-host');
        if (typeof targetId !== 'string' || !targetId) throw new RoomError('invalid-arguments', 'userId is required');
        if (targetId === hostId) throw new RoomError('invalid-arguments', 'Cannot invite yourself');
        const target = auth.getUserRow?.(targetId);
        if (!target) throw new RoomError('not-found', 'User not found');
        if (isMember(roomId, targetId)) throw new RoomError('already-member');
        if (friends.isBlockedEither(hostId, targetId)) throw new RoomError('blocked');
        db.prepare(
            'INSERT INTO room_invites (room_id, user_id, invited_by, created_at) VALUES (?, ?, ?, ?) '
            + 'ON CONFLICT(room_id, user_id) DO UPDATE SET invited_by = excluded.invited_by, created_at = excluded.created_at',
        ).run(roomId, targetId, hostId, Date.now());
        const hostRow = auth.getUserRow?.(hostId);
        sendUser(targetId, {
            kind: 'room.invite',
            from: { id: hostId, nickname: hostRow?.nickname || '' },
            room: {
                id: row.id,
                code: row.code,
                title: row.title,
                hasPassword: !!row.password_hash,
                memberCount: countMembers(roomId),
                maxMembers: row.max_members,
            },
        });
        return { ok: true };
    });

    // ------------------------------------------------------------- queue/favs

    const getMemberPermRow = (roomId, userId) => db.prepare(
        'SELECT can_playback, can_queue FROM room_member_perms WHERE room_id = ? AND user_id = ?',
    ).get(roomId, userId);

    const requireQueuePermission = (row, userId) => {
        if (row.host_id === userId) return;
        if (row.allow_member_queue) return;
        const override = getMemberPermRow(row.id, userId);
        if (override?.can_queue) return;
        throw new RoomError('queue-not-allowed');
    };

    const requirePlaybackPermission = (row, userId) => {
        if (row.host_id === userId) return;
        if (row.allow_member_playback) return;
        const override = getMemberPermRow(row.id, userId);
        if (override?.can_playback) return;
        throw new RoomError('playback-not-allowed');
    };

    const makeQueueItem = (song, user) => ({
        id: newId('q'),
        song,
        addedBy: { id: user.id, nickname: user.nickname },
        addedAt: Date.now(),
    });

    const replaceQueueWithSongs = (userId, runtime, roomId, songs) => {
        const user = auth.getUserRow?.(userId);
        const now = Date.now();
        runtime.queue = songs.map((song) => ({
            id: newId('q'),
            song,
            addedBy: { id: userId, nickname: user?.nickname || '' },
            addedAt: now,
        }));
        persistQueue(roomId, runtime.queue);
        broadcastRoom(roomId, { kind: 'room.queue', queue: runtime.queue });
    };

    const toggleFavorite = (userId, song) => result(() => {
        const { roomId, runtime } = requireRoomForUser(userId);
        if (!favoriteLimiter.allow(userId)) throw new RoomError('rate-limited', 'Too many favorite changes');
        if (validateSong(song)) throw new RoomError('invalid-song');
        const clean = sanitizeSong(song);
        const key = songKey(clean);
        if (!key) throw new RoomError('invalid-song');
        const user = auth.getUserRow?.(userId);
        const existing = db.prepare('SELECT 1 AS one FROM room_favorites WHERE room_id = ? AND song_key = ?').get(roomId, key);
        if (existing) {
            db.prepare('DELETE FROM room_favorites WHERE room_id = ? AND song_key = ?').run(roomId, key);
            runtime.favorites = runtime.favorites.filter((item) => item.songKey !== key);
        } else {
            if (runtime.favorites.length >= FAVORITES_MAX_PER_ROOM) {
                throw new RoomError('forbidden', `Favorites limit is ${FAVORITES_MAX_PER_ROOM}`);
            }
            const now = Date.now();
            const item = {
                songKey: key,
                song: clean,
                addedBy: { id: userId, nickname: user?.nickname || '' },
                addedAt: now,
            };
            db.prepare(
                'INSERT INTO room_favorites (room_id, song_key, song, added_by, added_by_nickname, added_at) VALUES (?, ?, ?, ?, ?, ?)',
            ).run(roomId, key, JSON.stringify(clean), userId, user?.nickname || '', now);
            runtime.favorites.push(item);
        }
        broadcastRoom(roomId, { kind: 'room.favorites', favorites: runtime.favorites });
        return { ok: true, favorited: !existing, favorites: runtime.favorites };
    });

    const queueAdd = (userId, song, position) => result(() => {
        const { roomId, row, runtime } = requireRoomForUser(userId);
        requireQueuePermission(row, userId);
        if (validateSong(song)) throw new RoomError('invalid-song');
        if (position !== undefined && position !== null && position !== 'end' && position !== 'next') {
            throw new RoomError('invalid-arguments', 'position must be "end" or "next"');
        }
        if (runtime.queue.length >= LIMITS.QUEUE_MAX) throw new RoomError('queue-full');
        const user = auth.getUserRow?.(userId);
        const item = makeQueueItem(sanitizeSong(song), user || { id: userId, nickname: '' });
        if (position === 'next') {
            const currentKey = songKey(runtime.playback.song);
            let index = -1;
            if (currentKey) index = runtime.queue.findIndex((entry) => songKey(entry.song) === currentKey);
            if (index >= 0) runtime.queue.splice(index + 1, 0, item);
            else runtime.queue.push(item);
        } else {
            runtime.queue.push(item);
        }
        persistQueue(roomId, runtime.queue);
        broadcastRoom(roomId, { kind: 'room.queue', queue: runtime.queue });
        return { ok: true, item, queue: runtime.queue };
    });

    const queueRemove = (userId, itemId) => result(() => {
        const { roomId, row, runtime } = requireRoomForUser(userId);
        requireQueuePermission(row, userId);
        if (typeof itemId !== 'string' || !itemId) throw new RoomError('invalid-arguments', 'itemId is required');
        const index = runtime.queue.findIndex((item) => item.id === itemId);
        if (index < 0) throw new RoomError('not-found', 'Queue item not found');
        runtime.queue.splice(index, 1);
        persistQueue(roomId, runtime.queue);
        broadcastRoom(roomId, { kind: 'room.queue', queue: runtime.queue });
        return { ok: true };
    });

    const queueMove = (userId, itemId, toIndex) => result(() => {
        const { roomId, row, runtime } = requireRoomForUser(userId);
        requireQueuePermission(row, userId);
        if (typeof itemId !== 'string' || !itemId) throw new RoomError('invalid-arguments', 'itemId is required');
        if (!Number.isInteger(toIndex) || toIndex < 0 || toIndex >= runtime.queue.length) {
            throw new RoomError('invalid-arguments', 'toIndex is out of range');
        }
        const index = runtime.queue.findIndex((item) => item.id === itemId);
        if (index < 0) throw new RoomError('not-found', 'Queue item not found');
        const [item] = runtime.queue.splice(index, 1);
        runtime.queue.splice(toIndex, 0, item);
        persistQueue(roomId, runtime.queue);
        broadcastRoom(roomId, { kind: 'room.queue', queue: runtime.queue });
        return { ok: true };
    });

    const queuePlay = (userId, itemId) => result(() => {
        const { roomId, row, runtime } = requireRoomForUser(userId);
        requirePlaybackPermission(row, userId);
        if (typeof itemId !== 'string' || !itemId) throw new RoomError('invalid-arguments', 'itemId is required');
        if (!runtime.queue.length) throw new RoomError('queue-empty');
        const item = runtime.queue.find((entry) => entry.id === itemId);
        if (!item) throw new RoomError('not-found', 'Queue item not found');
        return { ok: true, hostId: row.host_id, roomId, item };
    });

    const queueReplace = (userId, songs) => result(() => {
        const { roomId, row, runtime } = requireRoomForUser(userId);
        // 房主始终可整队替换；普通成员受 allow_member_queue 控制（模组会把成员 Folia 播放列表的改动同步上来）。
        requireQueuePermission(row, userId);
        const parsed = parseQueueSongs(songs);
        replaceQueueWithSongs(userId, runtime, roomId, parsed);
        return { ok: true };
    });

    const queueApplyPlaylist = (userId, playlistId) => result(() => {
        const { roomId, row, runtime } = requireRoomForUser(userId);
        requireQueuePermission(row, userId);
        if (typeof playlistId !== 'string' || !playlistId) throw new RoomError('invalid-arguments', 'playlistId is required');
        const playlist = db.prepare('SELECT * FROM playlists WHERE id = ?').get(playlistId);
        if (!playlist) throw new RoomError('not-found', 'Playlist not found');
        if (playlist.user_id !== userId) throw new RoomError('forbidden', 'Not your playlist');
        const rawSongs = safeParseJson(playlist.songs, []);
        const songs = [];
        if (Array.isArray(rawSongs)) {
            for (const song of rawSongs) {
                if (songs.length >= LIMITS.QUEUE_MAX) break;
                if (validateSong(song) === null) songs.push(sanitizeSong(song));
            }
        }
        replaceQueueWithSongs(userId, runtime, roomId, songs);
        return { ok: true };
    });

    // ------------------------------------------------------------- playback

    const applyAnchor = (userId, payload) => result(() => {
        const { roomId, row, runtime } = requireRoomForUser(userId);
        if (row.host_id !== userId) throw new RoomError('not-host');
        const body = payload && typeof payload === 'object' ? payload : {};
        let song = null;
        if (body.song !== undefined && body.song !== null) {
            if (validateSong(body.song)) throw new RoomError('invalid-song');
            song = sanitizeSong(body.song);
        }
        if (!PLAYBACK_STATES.includes(body.state)) {
            throw new RoomError('invalid-arguments', 'Invalid playback state');
        }
        const state = body.state;
        let position = typeof body.position === 'number' && Number.isFinite(body.position) && body.position >= 0
            ? body.position
            : 0;
        let duration = 0;
        if (typeof body.duration === 'number' && Number.isFinite(body.duration) && body.duration >= 0) {
            duration = body.duration;
        } else if (song && typeof song.durationMs === 'number' && Number.isFinite(song.durationMs)) {
            duration = song.durationMs / 1000;
        }
        if (duration > 0) position = Math.min(Math.max(position, 0), duration);
        const loopMode = normalizeLoopMode(body.loopMode);
        const prev = runtime.playback;
        const seq = (Number(prev.seq) || 0) + 1;
        const now = Date.now();
        runtime.playback = {
            song,
            state,
            position,
            duration,
            loopMode,
            seq,
            at: now,
            serverTime: now,
        };
        const prevKey = songKey(prev.song);
        const newKey = songKey(song);
        if (prevKey !== newKey) {
            db.prepare('UPDATE room_play_log SET ended_at = ? WHERE room_id = ? AND ended_at IS NULL').run(now, roomId);
            if (newKey) {
                const user = auth.getUserRow?.(userId);
                db.prepare(
                    'INSERT INTO room_play_log (id, room_id, song_key, song, played_by, played_by_nickname, played_at, ended_at) '
                    + 'VALUES (?, ?, ?, ?, ?, ?, ?, NULL)',
                ).run(newId('log'), roomId, newKey, JSON.stringify(song), userId, user?.nickname || '', now);
            }
            const stored = runtime.lyrics.get(newKey);
            if (stored && stored.complete) {
                runtime.lyricsMeta = { songKey: newKey, chunks: stored.chunkCount, bytes: stored.bytes };
                broadcastRoom(roomId, { kind: 'lyrics.updated', ...runtime.lyricsMeta });
            } else {
                runtime.lyricsMeta = null;
            }
        }
        broadcastRoom(roomId, { kind: 'room.playback', playback: { ...runtime.playback, serverTime: now } });
        return { ok: true, playback: runtime.playback };
    });

    const playbackCommand = (userId, payload) => result(() => {
        const { row, runtime, roomId } = requireRoomForUser(userId);
        requirePlaybackPermission(row, userId);
        const body = payload && typeof payload === 'object' ? payload : {};
        const action = body.action;
        const allowed = ['play', 'pause', 'seek', 'next', 'previous', 'loop', 'shuffle'];
        if (!allowed.includes(action)) throw new RoomError('invalid-arguments', 'Invalid playback action');
        const now = Date.now();
        if (action === 'loop') {
            let mode;
            if (body.mode !== undefined) {
                if (!LOOP_MODES.includes(body.mode)) throw new RoomError('invalid-arguments', 'Invalid loop mode');
                mode = body.mode;
            } else {
                const order = ['off', 'all', 'one'];
                const index = order.indexOf(runtime.playback.loopMode);
                mode = order[(index + 1) % order.length];
            }
            runtime.playback.loopMode = mode;
            broadcastRoom(roomId, { kind: 'room.playback', playback: { ...runtime.playback, serverTime: now } });
            if (row.host_id !== userId) {
                sendUser(row.host_id, {
                    kind: 'playback.command',
                    action: 'loop',
                    mode,
                    fromUserId: userId,
                    ...(body.requestId !== undefined ? { requestId: body.requestId } : {}),
                });
            }
            return { ok: true, loopMode: mode };
        }
        const command = { kind: 'playback.command', action, fromUserId: userId };
        if (body.position !== undefined) {
            if (typeof body.position !== 'number' || !Number.isFinite(body.position) || body.position < 0) {
                throw new RoomError('invalid-arguments', 'Invalid position');
            }
            command.position = body.position;
        }
        if (body.mode !== undefined) {
            if (!LOOP_MODES.includes(body.mode)) throw new RoomError('invalid-arguments', 'Invalid loop mode');
            command.mode = body.mode;
        }
        if (body.requestId !== undefined) command.requestId = body.requestId;
        if (row.host_id !== userId) sendUser(row.host_id, command);
        return { ok: true };
    });

    // ------------------------------------------------------------- lyrics

    const sanitizeLyricLine = (line) => {
        if (!line || typeof line !== 'object' || Array.isArray(line)) {
            throw new RoomError('invalid-arguments', 'Invalid lyric line');
        }
        const startTime = line.startTime;
        const endTime = line.endTime;
        if (typeof startTime !== 'number' || !Number.isFinite(startTime)) {
            throw new RoomError('invalid-arguments', 'Invalid line startTime');
        }
        if (typeof endTime !== 'number' || !Number.isFinite(endTime)) {
            throw new RoomError('invalid-arguments', 'Invalid line endTime');
        }
        if (typeof line.fullText !== 'string') throw new RoomError('invalid-arguments', 'Invalid line fullText');
        let translation = '';
        if (line.translation !== undefined && line.translation !== null) {
            if (typeof line.translation !== 'string') throw new RoomError('invalid-arguments', 'Invalid translation');
            translation = line.translation;
        }
        const wordsIn = line.words === undefined || line.words === null ? [] : line.words;
        if (!Array.isArray(wordsIn)) throw new RoomError('invalid-arguments', 'Invalid words');
        const words = wordsIn.map((word) => {
            if (!word || typeof word !== 'object' || Array.isArray(word)) {
                throw new RoomError('invalid-arguments', 'Invalid word');
            }
            if (typeof word.text !== 'string') throw new RoomError('invalid-arguments', 'Invalid word text');
            if (typeof word.startTime !== 'number' || !Number.isFinite(word.startTime)) {
                throw new RoomError('invalid-arguments', 'Invalid word startTime');
            }
            if (typeof word.endTime !== 'number' || !Number.isFinite(word.endTime)) {
                throw new RoomError('invalid-arguments', 'Invalid word endTime');
            }
            return { text: word.text, startTime: word.startTime, endTime: word.endTime };
        });
        return { startTime, endTime, fullText: line.fullText, translation, words };
    };

    const recalcLyricsBytes = (runtime) => {
        let total = 0;
        for (const entry of runtime.lyrics.values()) total += Number(entry.usedBytes || 0);
        runtime.lyricsBytes = total;
        return total;
    };

    const dropLyricsEntry = (runtime, key) => {
        if (!runtime.lyrics.has(key)) return;
        runtime.lyrics.delete(key);
        if (runtime.lyricsMeta && runtime.lyricsMeta.songKey === key) runtime.lyricsMeta = null;
        recalcLyricsBytes(runtime);
    };

    /** Evict oldest entries (never the just-touched key) until the room fits caps. */
    const enforceLyricsCaps = (runtime, protectedKey) => {
        while (runtime.lyrics.size > LYRICS_MAX_KEYS_PER_ROOM) {
            let victim = null;
            for (const key of runtime.lyrics.keys()) {
                if (key !== protectedKey) { victim = key; break; }
            }
            if (victim === null) {
                const first = runtime.lyrics.keys().next();
                victim = first.done ? null : first.value;
            }
            if (victim === null) break;
            dropLyricsEntry(runtime, victim);
        }
        let total = recalcLyricsBytes(runtime);
        while (total > LYRICS_MAX_BYTES_PER_ROOM) {
            let victim = null;
            for (const key of runtime.lyrics.keys()) {
                if (key !== protectedKey) { victim = key; break; }
            }
            if (victim === null) {
                const protectedEntry = runtime.lyrics.get(protectedKey);
                if (protectedEntry && Number(protectedEntry.usedBytes || 0) > LYRICS_MAX_BYTES_PER_ROOM) {
                    dropLyricsEntry(runtime, protectedKey);
                    throw new RoomError('payload-too-large', 'Lyrics storage limit exceeded');
                }
                break;
            }
            dropLyricsEntry(runtime, victim);
            total = runtime.lyricsBytes;
        }
    };

    const lyricsPush = (userId, payload) => result(() => {
        const { roomId, row, runtime } = requireRoomForUser(userId);
        if (row.host_id !== userId) throw new RoomError('not-host');
        if (!lyricsPushLimiter.allow(userId)) throw new RoomError('rate-limited', 'Too many lyrics uploads');
        const body = payload && typeof payload === 'object' ? payload : {};
        const key = body.songKey;
        if (typeof key !== 'string' || !key || key.length > 200) throw new RoomError('invalid-arguments', 'songKey is required');
        const chunkCount = body.chunkCount;
        const chunkIndex = body.chunkIndex;
        if (!Number.isInteger(chunkCount) || chunkCount < 1 || chunkCount > LIMITS.LYRICS_MAX_CHUNKS) {
            throw new RoomError('invalid-arguments', 'Invalid chunkCount');
        }
        if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= chunkCount) {
            throw new RoomError('invalid-arguments', 'Invalid chunkIndex');
        }
        if (!Array.isArray(body.lines)) throw new RoomError('invalid-arguments', 'lines must be an array');
        const lines = body.lines.map(sanitizeLyricLine);
        const chunkBytes = Buffer.byteLength(JSON.stringify(lines), 'utf8');
        if (chunkBytes > LIMITS.LYRICS_CHUNK_BYTES) {
            throw new RoomError('payload-too-large', 'Lyrics chunk exceeds size limit');
        }

        const existing = runtime.lyrics.get(key);
        const sameEntry = existing && existing.chunkCount === chunkCount ? existing : null;
        let totalLines = lines.length;
        if (sameEntry) {
            for (let index = 0; index < sameEntry.chunkCount; index += 1) {
                if (index !== chunkIndex && Array.isArray(sameEntry.chunks[index])) {
                    totalLines += sameEntry.chunks[index].length;
                }
            }
        }
        if (totalLines > LIMITS.LYRICS_MAX_LINES) {
            if (sameEntry) dropLyricsEntry(runtime, key);
            throw new RoomError('payload-too-large', 'Too many lyric lines');
        }

        let entry;
        if (sameEntry) {
            entry = sameEntry;
            runtime.lyrics.delete(key);
            runtime.lyrics.set(key, entry);
        } else {
            if (existing) runtime.lyrics.delete(key);
            entry = {
                chunkCount,
                chunks: new Array(chunkCount).fill(null),
                chunkSizes: new Array(chunkCount).fill(0),
                complete: false,
                bytes: 0,
                usedBytes: 0,
            };
            runtime.lyrics.set(key, entry);
        }
        entry.complete = false;
        entry.bytes = 0;
        entry.chunks[chunkIndex] = lines;
        entry.chunkSizes[chunkIndex] = chunkBytes;
        let used = 0;
        for (const size of entry.chunkSizes) used += size;
        entry.usedBytes = used;

        if (entry.chunks.every((chunk) => Array.isArray(chunk))) {
            const merged = [];
            for (const chunk of entry.chunks) for (const line of chunk) merged.push(line);
            if (merged.length > LIMITS.LYRICS_MAX_LINES) {
                runtime.lyrics.delete(key);
                if (runtime.lyricsMeta?.songKey === key) runtime.lyricsMeta = null;
                recalcLyricsBytes(runtime);
                throw new RoomError('payload-too-large', 'Too many lyric lines');
            }
            entry.complete = true;
            entry.bytes = Buffer.byteLength(JSON.stringify(merged), 'utf8');
            entry.usedBytes = entry.bytes;
        }
        enforceLyricsCaps(runtime, key);
        if (entry.complete) {
            if (songKey(runtime.playback.song) === key) {
                runtime.lyricsMeta = { songKey: key, chunks: chunkCount, bytes: entry.bytes };
            }
            broadcastRoom(roomId, { kind: 'lyrics.updated', songKey: key, chunks: chunkCount, bytes: entry.bytes });
        }
        return { ok: true, complete: entry.complete };
    });

    const lyricsGet = (userId, songKeyValue) => result(() => {
        if (typeof songKeyValue !== 'string' || !songKeyValue) {
            throw new RoomError('invalid-arguments', 'songKey is required');
        }
        const { runtime } = requireRoomForUser(userId);
        if (!lyricsGetLimiter.allow(userId)) throw new RoomError('rate-limited', 'Too many lyrics requests');
        const entry = runtime.lyrics.get(songKeyValue);
        if (!entry || !entry.complete) throw new RoomError('lyrics-not-found');
        return {
            ok: true,
            songKey: songKeyValue,
            chunkCount: entry.chunkCount,
            chunks: entry.chunks,
        };
    });

    // ------------------------------------------------------------- chat/dm

    const sendChat = (userId, payload) => result(() => {
        const { roomId, row } = requireRoomForUser(userId);
        const user = auth.getUserRow?.(userId);
        if (!user) throw new RoomError('not-found');
        const body = payload && typeof payload === 'object' ? payload : {};
        if (typeof body.text !== 'string') throw new RoomError('invalid-arguments', 'text is required');
        let text = body.text.trim();
        if (!text || text.length > LIMITS.CHAT_MAX) {
            throw new RoomError('invalid-arguments', `text must be 1-${LIMITS.CHAT_MAX} characters`);
        }
        if (!chatBurstLimiter.allow(userId) || !chatLimiter.allow(userId)) {
            throw new RoomError('rate-limited', 'Too many chat messages');
        }
        if (db.prepare('SELECT 1 AS one FROM room_mutes WHERE room_id = ? AND user_id = ?').get(roomId, userId)) {
            throw new RoomError('muted');
        }
        if (row.host_id !== userId && row.slow_mode_sec > 0) {
            const last = db.prepare(
                "SELECT MAX(created_at) AS last FROM room_messages WHERE room_id = ? AND user_id = ? AND kind = 'user'",
            ).get(roomId, userId);
            if (last?.last && Date.now() - last.last < row.slow_mode_sec * 1000) {
                throw new RoomError('slow-mode', `Slow mode: wait ${row.slow_mode_sec} seconds`);
            }
        }
        const checked = applySensitive(text);
        if (checked.blocked) throw new RoomError('sensitive-word');
        text = checked.text;
        const message = chat.insertRoomMessage({
            roomId,
            userId,
            nickname: user.nickname,
            kind: 'user',
            text,
            createdAt: Date.now(),
        });
        broadcastRoom(roomId, { kind: 'chat.message', message });
        return { ok: true, message };
    });

    const sendDm = (userId, payload) => result(() => {
        const body = payload && typeof payload === 'object' ? payload : {};
        const toUserId = body.toUserId;
        if (typeof toUserId !== 'string' || !toUserId) throw new RoomError('invalid-arguments', 'toUserId is required');
        if (toUserId === userId) throw new RoomError('dm-not-allowed');
        const target = auth.getUserRow?.(toUserId);
        if (!target) throw new RoomError('not-found', 'User not found');
        if (friends.isBlockedEither(userId, toUserId)) throw new RoomError('blocked');
        const allowed = friends.areFriends(userId, toUserId) || friends.sharesOpenRoom(userId, toUserId);
        if (!allowed) throw new RoomError('dm-not-allowed');
        if (!dmLimiter.allow(userId)) throw new RoomError('rate-limited', 'Too many messages');
        if (typeof body.text !== 'string') throw new RoomError('invalid-arguments', 'text is required');
        let text = body.text.trim();
        if (!text || text.length > LIMITS.DM_MAX) {
            throw new RoomError('invalid-arguments', `text must be 1-${LIMITS.DM_MAX} characters`);
        }
        const checked = applySensitive(text);
        if (checked.blocked) throw new RoomError('sensitive-word');
        text = checked.text;
        const message = chat.insertDirectMessage({
            senderId: userId,
            recipientId: toUserId,
            text,
            createdAt: Date.now(),
        });
        sendUser(toUserId, { kind: 'dm.message', message });
        sendUser(userId, { kind: 'dm.message', message });
        sendUser(toUserId, { kind: 'dm.unread', unread: chat.unreadBySender(toUserId) });
        return { ok: true, message };
    });

    const dmHistory = (userId, payload) => result(() => {
        const body = payload && typeof payload === 'object' ? payload : {};
        const withUserId = body.withUserId;
        if (typeof withUserId !== 'string' || !withUserId) {
            throw new RoomError('invalid-arguments', 'withUserId is required');
        }
        if (withUserId !== userId && !auth.getUserRow?.(withUserId)) {
            throw new RoomError('not-found', 'User not found');
        }
        let limit = LIMITS.DM_HISTORY_LIMIT;
        if (body.limit !== undefined && body.limit !== null) {
            const parsed = Number(body.limit);
            if (!Number.isInteger(parsed) || parsed < 1) throw new RoomError('invalid-arguments', 'Invalid limit');
            limit = Math.min(LIMITS.DM_HISTORY_LIMIT, parsed);
        }
        const messages = withUserId === userId ? [] : chat.listDirectMessages(userId, withUserId, limit);
        return { ok: true, withUserId, messages };
    });

    const dmRead = (userId, payload) => result(() => {
        const body = payload && typeof payload === 'object' ? payload : {};
        const fromUserId = body.fromUserId;
        if (typeof fromUserId !== 'string' || !fromUserId) {
            throw new RoomError('invalid-arguments', 'fromUserId is required');
        }
        const count = chat.markDirectMessagesRead(userId, fromUserId);
        sendUser(userId, { kind: 'dm.unread', unread: chat.unreadBySender(userId) });
        return { ok: true, count };
    });

    // ------------------------------------------------------------- WS dispatch

    const handleWs = (client, msg) => {
        const userId = client.user.id;
        const requestId = msg && msg.requestId !== undefined ? msg.requestId : undefined;
        const sendError = (error, message) => {
            const frame = { kind: 'error', error };
            if (message) frame.message = message;
            if (requestId !== undefined) frame.requestId = requestId;
            sendClient(client, frame);
        };
        const run = (fn) => {
            const r = fn();
            if (r && r.ok === false) sendError(r.error, r.message);
            return r;
        };
        try {
            switch (msg.type) {
                case 'room.create': {
                    const r = createRoom(userId, msg);
                    if (!r.ok) return sendError(r.error, r.message);
                    const snapshot = buildRoomSnapshot(r.roomId, userId);
                    if (snapshot) sendClient(client, { kind: 'room.snapshot', ...snapshot });
                    broadcastRoomMembers(r.roomId);
                    return;
                }
                case 'room.join': {
                    const r = joinRoom(userId, msg, { ip: client.meta?.ip || '' });
                    if (!r.ok) return sendError(r.error, r.message);
                    if (r.pending) {
                        sendClient(client, { kind: 'join.pending', requestId: r.requestId });
                        return;
                    }
                    if (r.snapshot) sendClient(client, { kind: 'room.snapshot', ...r.snapshot });
                    return;
                }
                case 'room.leave': {
                    run(() => leaveRoom(userId));
                    return;
                }
                case 'room.settings': {
                    run(() => updateRoomSettings(userId, msg));
                    return;
                }
                case 'room.transferHost': {
                    run(() => transferHost(userId, msg.userId));
                    return;
                }
                case 'room.kick': {
                    run(() => kickByHost(userId, msg.userId, msg.ban));
                    return;
                }
                case 'room.mute': {
                    run(() => setMuted(userId, msg.userId, msg.muted));
                    return;
                }
                case 'room.permissions': {
                    run(() => setMemberPermissions(userId, msg));
                    return;
                }
                case 'room.invite': {
                    run(() => inviteUser(userId, msg.userId));
                    return;
                }
                case 'join.respond': {
                    run(() => respondJoin(userId, msg.requestId, msg.accept));
                    return;
                }
                case 'room.favorite.toggle': {
                    run(() => toggleFavorite(userId, msg.song));
                    return;
                }
                case 'queue.add': {
                    run(() => queueAdd(userId, msg.song, msg.position));
                    return;
                }
                case 'queue.remove': {
                    run(() => queueRemove(userId, msg.itemId));
                    return;
                }
                case 'queue.move': {
                    run(() => queueMove(userId, msg.itemId, msg.toIndex));
                    return;
                }
                case 'queue.play': {
                    const r = queuePlay(userId, msg.itemId);
                    if (!r.ok) return sendError(r.error, r.message);
                    const command = { kind: 'playback.command', action: 'playQueue', itemId: msg.itemId, fromUserId: userId };
                    if (requestId !== undefined) command.requestId = requestId;
                    sendUser(r.hostId, command);
                    return;
                }
                case 'queue.replace': {
                    run(() => queueReplace(userId, msg.songs));
                    return;
                }
                case 'queue.applyPlaylist': {
                    run(() => queueApplyPlaylist(userId, msg.playlistId));
                    return;
                }
                case 'playback.command': {
                    run(() => playbackCommand(userId, msg));
                    return;
                }
                case 'playback.anchor': {
                    run(() => applyAnchor(userId, msg));
                    return;
                }
                case 'lyrics.push': {
                    run(() => lyricsPush(userId, msg));
                    return;
                }
                case 'lyrics.get': {
                    const r = lyricsGet(userId, msg.songKey);
                    if (!r.ok) return sendError(r.error, r.message);
                    for (let index = 0; index < r.chunkCount; index += 1) {
                        sendClient(client, {
                            kind: 'lyrics.chunk',
                            songKey: r.songKey,
                            chunkIndex: index,
                            chunkCount: r.chunkCount,
                            lines: r.chunks[index],
                        });
                    }
                    return;
                }
                case 'chat.send': {
                    run(() => sendChat(userId, msg));
                    return;
                }
                case 'dm.send': {
                    run(() => sendDm(userId, msg));
                    return;
                }
                case 'dm.history': {
                    const r = dmHistory(userId, msg);
                    if (!r.ok) return sendError(r.error, r.message);
                    sendClient(client, { kind: 'dm.history', withUserId: r.withUserId, messages: r.messages });
                    return;
                }
                case 'dm.read': {
                    run(() => dmRead(userId, msg));
                    return;
                }
                default:
                    sendError('invalid-arguments', 'Unknown message type');
            }
        } catch (error) {
            log?.error?.('[canopy] ws room handler failed', error);
            sendError('invalid-arguments', 'Internal error');
        }
    };

    // ------------------------------------------------------------- HTTP helpers

    const roomInfoByCode = (code) => {
        if (typeof code !== 'string' || !code) {
            return fail('invalid-arguments', 'code is required');
        }
        if (!isValidRoomCode(code)) return fail('room-not-found', 'Room not found');
        let row = db.prepare('SELECT * FROM rooms WHERE code = ? AND closed_at IS NULL ORDER BY created_at DESC LIMIT 1').get(code);
        let closed = false;
        if (!row) {
            row = db.prepare('SELECT * FROM rooms WHERE code = ? ORDER BY created_at DESC LIMIT 1').get(code);
            if (row) closed = true;
        }
        if (!row) return fail('room-not-found', 'Room not found');
        const host = auth.getUserRow?.(row.host_id);
        return {
            ok: true,
            room: {
                code: row.code,
                title: row.title,
                host: { id: row.host_id, nickname: host?.nickname || '' },
                memberCount: countMembers(row.id),
                maxMembers: row.max_members,
                hasPassword: !!row.password_hash,
                friendsOnly: !!row.friends_only,
                requireApproval: !!row.require_approval,
                announcement: row.announcement || '',
                description: row.description || '',
                cover: row.cover || null,
                themeColor: row.theme_color || THEME_DEFAULT,
                isPublic: !!row.is_public,
                closed,
            },
        };
    };

    const listPublicRooms = () => {
        const rows = db.prepare(
            'SELECT r.*, u.nickname AS host_nickname FROM rooms r LEFT JOIN users u ON u.id = r.host_id '
            + 'WHERE r.closed_at IS NULL AND r.is_public = 1 ORDER BY r.created_at DESC LIMIT 200',
        ).all();
        return rows.map((row) => {
            const runtime = runtimes.get(row.id);
            const playback = runtime?.playback;
            const playing = !!playback && playback.state === 'playing' && !!playback.song;
            return {
                id: row.id,
                code: row.code,
                title: row.title,
                host: { id: row.host_id, nickname: row.host_nickname || '' },
                memberCount: countMembers(row.id),
                maxMembers: row.max_members,
                isPlaying: playing,
                song: playing ? { title: playback.song.title, artist: playback.song.artist } : null,
                hasPassword: !!row.password_hash,
                friendsOnly: !!row.friends_only,
                requireApproval: !!row.require_approval,
                themeColor: row.theme_color || THEME_DEFAULT,
                cover: row.cover || null,
                createdAt: row.created_at,
            };
        });
    };

    const listRoomHistory = (userId) => {
        // listen_sessions keeps every join, including rooms the user later left.
        const rows = db.prepare(
            'SELECT r.*, (SELECT COUNT(*) FROM room_members rm WHERE rm.room_id = r.id) AS member_count, '
            + 'u.nickname AS host_nickname, MAX(s.joined_at) AS last_joined_at '
            + 'FROM listen_sessions s JOIN rooms r ON r.id = s.room_id '
            + 'LEFT JOIN users u ON u.id = r.host_id '
            + 'WHERE s.user_id = ? GROUP BY r.id ORDER BY last_joined_at DESC LIMIT 50',
        ).all(userId);
        return rows.map((row) => ({
            id: row.id,
            code: row.code,
            title: row.title,
            closedAt: row.closed_at ?? null,
            host: { id: row.host_id, nickname: row.host_nickname || '' },
            memberCount: Number(row.member_count || 0),
            maxMembers: row.max_members,
            lastJoinedAt: row.last_joined_at,
        }));
    };

    const getUserHistory = (userId, limit = 50) => {
        const count = clampInt(limit, 1, 200, 50);
        const sessions = db.prepare(
            'SELECT s.id, s.room_id, s.joined_at, s.left_at, r.title AS room_title '
            + 'FROM listen_sessions s LEFT JOIN rooms r ON r.id = s.room_id '
            + 'WHERE s.user_id = ? ORDER BY s.joined_at DESC LIMIT ?',
        ).all(userId, count);
        const played = db.prepare(
            'SELECT p.*, r.title AS room_title FROM room_play_log p LEFT JOIN rooms r ON r.id = p.room_id '
            + 'WHERE EXISTS (SELECT 1 FROM listen_sessions s WHERE s.room_id = p.room_id AND s.user_id = ? '
            + 'AND p.played_at >= s.joined_at AND (s.left_at IS NULL OR p.played_at <= s.left_at)) '
            + 'ORDER BY p.played_at DESC LIMIT ?',
        ).all(userId, count);
        return {
            sessions: sessions.map((row) => ({
                id: row.id,
                roomId: row.room_id,
                roomTitle: row.room_title || '',
                joinedAt: row.joined_at,
                leftAt: row.left_at ?? null,
            })),
            played: played.map((row) => ({
                id: row.id,
                roomId: row.room_id,
                roomTitle: row.room_title || '',
                song: safeParseJson(row.song, null),
                playedBy: { id: row.played_by || '', nickname: row.played_by_nickname || '' },
                playedAt: row.played_at,
            })),
        };
    };

    const uploadRoomCover = (userId, roomId, dataUrl) => result(() => {
        if (typeof roomId !== 'string' || !roomId) throw new RoomError('invalid-arguments', 'roomId is required');
        const row = getRoomRow(roomId);
        if (!row) throw new RoomError('room-not-found');
        if (row.closed_at) throw new RoomError('room-closed');
        if (row.host_id !== userId) throw new RoomError('not-host');
        if (typeof dataUrl !== 'string') throw new RoomError('invalid-arguments', 'dataUrl is required');
        const checked = validateDataImage(dataUrl, LIMITS.AVATAR_MAX_BYTES);
        if (!checked.ok) throw new RoomError(checked.error, checked.message);
        saveCoverFile(row.id, checked.buffer, checked.ext);
        const coverUrl = coverUrlFor(row.id);
        db.prepare('UPDATE rooms SET cover = ?, updated_at = ? WHERE id = ?').run(coverUrl, Date.now(), row.id);
        const updated = getRoomRow(row.id);
        broadcastRoom(row.id, { kind: 'room.updated', room: publicRoom(updated), reason: 'cover' });
        return { ok: true, cover: coverUrl, room: publicRoom(updated) };
    });

    // ------------------------------------------------------------- playlists

    const mapPlaylist = (row) => ({
        id: row.id,
        name: row.name,
        songs: Array.isArray(safeParseJson(row.songs, [])) ? safeParseJson(row.songs, []) : [],
        sourceRoomId: row.source_room_id || null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    });

    const listPlaylists = (userId) => db.prepare(
        'SELECT * FROM playlists WHERE user_id = ? ORDER BY updated_at DESC, created_at DESC',
    ).all(userId).map(mapPlaylist);

    const createPlaylist = (userId, payload) => result(() => {
        const body = payload && typeof payload === 'object' ? payload : {};
        const name = parsePlaylistName(body.name);
        const songs = parsePlaylistSongs(body.songs);
        let sourceRoomId = null;
        if (body.sourceRoomId !== undefined && body.sourceRoomId !== null && body.sourceRoomId !== '') {
            if (typeof body.sourceRoomId !== 'string' || body.sourceRoomId.length > 80) {
                throw new RoomError('invalid-arguments', 'Invalid sourceRoomId');
            }
            sourceRoomId = body.sourceRoomId;
        }
        const countRow = db.prepare('SELECT COUNT(*) AS count FROM playlists WHERE user_id = ?').get(userId);
        if (Number(countRow?.count || 0) >= LIMITS.PLAYLISTS_MAX_PER_USER) {
            throw new RoomError('forbidden', 'Playlist limit reached');
        }
        const now = Date.now();
        const id = newId('p');
        db.prepare(
            'INSERT INTO playlists (id, user_id, name, songs, source_room_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).run(id, userId, name, JSON.stringify(songs), sourceRoomId, now, now);
        const row = db.prepare('SELECT * FROM playlists WHERE id = ?').get(id);
        return { ok: true, playlist: mapPlaylist(row) };
    });

    const updatePlaylist = (userId, playlistId, payload) => result(() => {
        const row = db.prepare('SELECT * FROM playlists WHERE id = ?').get(playlistId);
        if (!row) throw new RoomError('not-found', 'Playlist not found');
        if (row.user_id !== userId) throw new RoomError('forbidden', 'Not your playlist');
        const body = payload && typeof payload === 'object' ? payload : {};
        let name = row.name;
        let songsJson = row.songs;
        if ('name' in body) name = parsePlaylistName(body.name);
        if ('songs' in body) songsJson = JSON.stringify(parsePlaylistSongs(body.songs));
        db.prepare('UPDATE playlists SET name = ?, songs = ?, updated_at = ? WHERE id = ?').run(name, songsJson, Date.now(), playlistId);
        return { ok: true, playlist: mapPlaylist(db.prepare('SELECT * FROM playlists WHERE id = ?').get(playlistId)) };
    });

    const deletePlaylist = (userId, playlistId) => result(() => {
        const row = db.prepare('SELECT * FROM playlists WHERE id = ?').get(playlistId);
        if (!row) throw new RoomError('not-found', 'Playlist not found');
        if (row.user_id !== userId) throw new RoomError('forbidden', 'Not your playlist');
        db.prepare('DELETE FROM playlists WHERE id = ?').run(playlistId);
        return { ok: true };
    });

    // ------------------------------------------------------------- admin

    const listRooms = ({ status = 'active', query = '' } = {}) => {
        const where = [];
        const params = [];
        if (status === 'active') where.push('r.closed_at IS NULL');
        else if (status === 'closed') where.push('r.closed_at IS NOT NULL');
        if (typeof query === 'string' && query.trim()) {
            const like = `%${query.trim().replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
            where.push(
                "(r.title LIKE ? ESCAPE '\\' OR r.code LIKE ? ESCAPE '\\' OR r.id = ? "
                + "OR u.username LIKE ? ESCAPE '\\' OR u.nickname LIKE ? ESCAPE '\\')",
            );
            params.push(like, like, query.trim(), like, like);
        }
        const sql = 'SELECT r.*, u.nickname AS host_nickname, u.username AS host_username, '
            + '(SELECT COUNT(*) FROM room_members rm WHERE rm.room_id = r.id) AS member_count '
            + 'FROM rooms r LEFT JOIN users u ON u.id = r.host_id '
            + (where.length ? `WHERE ${where.join(' AND ')} ` : '')
            + 'ORDER BY r.created_at DESC LIMIT 500';
        return db.prepare(sql).all(...params).map((row) => {
            const room = publicRoom(row);
            room.memberCount = Number(row.member_count || 0);
            const playback = runtimes.get(row.id)?.playback;
            return {
                ...room,
                host: {
                    id: row.host_id,
                    nickname: row.host_nickname || '',
                    username: row.host_username || '',
                },
                closedAt: row.closed_at ?? null,
                closedBy: row.closed_by ?? null,
                closeReason: row.close_reason ?? null,
                status: row.closed_at ? 'closed' : 'active',
                isPlaying: !!playback && playback.state === 'playing' && !!playback.song,
            };
        });
    };

    const getRoomDetail = (roomId) => {
        const row = getRoomRow(roomId);
        if (!row) return null;
        const runtime = row.closed_at ? null : getRuntime(row.id);
        const room = publicRoom(row);
        const hostRow = auth.getUserRow?.(row.host_id);
        const messages = db.prepare(
            'SELECT * FROM room_messages WHERE room_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?',
        ).all(roomId, LIMITS.MESSAGES_KEEP).map(chat.mapRoomMessage);
        return {
            room: {
                ...room,
                host: {
                    id: row.host_id,
                    nickname: hostRow?.nickname || '',
                    username: hostRow?.username || '',
                },
                closedAt: row.closed_at ?? null,
                closedBy: row.closed_by ?? null,
                closeReason: row.close_reason ?? null,
                status: row.closed_at ? 'closed' : 'active',
            },
            members: listMembersForRow(row),
            queue: runtime ? runtime.queue : loadQueueFromDb(roomId),
            favorites: runtime ? runtime.favorites : loadFavoritesFromDb(roomId),
            playback: runtime ? { ...runtime.playback, serverTime: Date.now() } : defaultPlayback(),
            messages,
        };
    };

    const forceCloseRoom = (roomId, { adminId = null, reason = '' } = {}) => {
        const row = getRoomRow(roomId);
        if (!row) return fail('room-not-found');
        if (row.closed_at) return { ok: true };
        const reasonText = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 200) : 'admin-closed';
        closeRoom(roomId, reasonText, adminId || null);
        return { ok: true };
    };

    const kickMember = (roomId, userId, { adminId = null, ban = false } = {}) => result(
        () => kickMemberInternal(roomId, userId, {
            adminId,
            ban: !!ban,
            byUserId: null,
            reason: ban ? 'banned' : 'kicked',
        }),
    );

    const clearChat = (roomId, { adminId = null } = {}) => {
        const row = getRoomRow(roomId);
        if (!row) return fail('room-not-found');
        const cleared = chat.clearRoomMessages(roomId);
        if (!row.closed_at) broadcastRoom(roomId, { kind: 'chat.clear', roomId });
        return { ok: true, cleared };
    };

    const setMaxMembers = (roomId, maxMembers, { adminId = null } = {}) => {
        const row = getRoomRow(roomId);
        if (!row) return fail('room-not-found');
        if (!Number.isInteger(maxMembers) || maxMembers < LIMITS.MAX_MEMBERS_MIN || maxMembers > LIMITS.MAX_MEMBERS_MAX) {
            return fail('invalid-max-members', `maxMembers must be ${LIMITS.MAX_MEMBERS_MIN}-${LIMITS.MAX_MEMBERS_MAX}`);
        }
        db.prepare('UPDATE rooms SET max_members = ?, updated_at = ? WHERE id = ?').run(maxMembers, Date.now(), roomId);
        const updated = getRoomRow(roomId);
        if (!row.closed_at) {
            broadcastRoom(roomId, { kind: 'room.updated', room: publicRoom(updated), reason: 'settings' });
        }
        return { ok: true, room: publicRoom(updated) };
    };

    /**
     * Admin support: remove a user from every open room. Cleans their queue and
     * favorite entries in all active rooms, handles hosted rooms via transfer/close,
     * clears memberships/mutes/listen sessions and broadcasts the resulting state.
     */
    const removeUserFromRooms = (userId, { reason = 'admin-remove', adminId = null } = {}) => result(() => {
        if (typeof userId !== 'string' || !userId) throw new RoomError('invalid-arguments', 'userId is required');
        const now = Date.now();
        const openRooms = db.prepare('SELECT * FROM rooms WHERE closed_at IS NULL').all();
        let cleanedRooms = 0;
        for (const row of openRooms) {
            const runtime = getRuntime(row.id);
            if (!runtime) continue;
            let changed = false;
            const nextQueue = runtime.queue.filter((item) => item.addedBy?.id !== userId);
            if (nextQueue.length !== runtime.queue.length) {
                runtime.queue = nextQueue;
                persistQueue(row.id, runtime.queue);
                broadcastRoom(row.id, { kind: 'room.queue', queue: runtime.queue });
                changed = true;
            }
            const nextFavorites = runtime.favorites.filter((item) => item.addedBy?.id !== userId);
            if (nextFavorites.length !== runtime.favorites.length) {
                runtime.favorites = nextFavorites;
                db.prepare('DELETE FROM room_favorites WHERE room_id = ? AND added_by = ?').run(row.id, userId);
                broadcastRoom(row.id, { kind: 'room.favorites', favorites: runtime.favorites });
                changed = true;
            }
            if (changed) cleanedRooms += 1;
        }

        db.prepare(
            "UPDATE join_requests SET status = 'rejected', responded_at = ?, responded_by = ? WHERE user_id = ? AND status = 'pending'",
        ).run(now, adminId || null, userId);

        const memberRooms = db.prepare(
            'SELECT r.* FROM rooms r JOIN room_members m ON m.room_id = r.id '
            + 'WHERE m.user_id = ? AND r.closed_at IS NULL ORDER BY m.joined_at ASC',
        ).all(userId);
        let removedFrom = 0;
        for (const row of memberRooms) {
            const wasHost = row.host_id === userId;
            transaction(db, () => {
                db.prepare('DELETE FROM room_members WHERE room_id = ? AND user_id = ?').run(row.id, userId);
                db.prepare('DELETE FROM room_mutes WHERE room_id = ? AND user_id = ?').run(row.id, userId);
                db.prepare('DELETE FROM room_member_perms WHERE room_id = ? AND user_id = ?').run(row.id, userId);
                db.prepare('UPDATE listen_sessions SET left_at = ? WHERE room_id = ? AND user_id = ? AND left_at IS NULL')
                    .run(now, row.id, userId);
            });
            removedFrom += 1;
            if (wasHost) {
                const newHostId = chooseNewHost(row.id, userId);
                if (!newHostId) {
                    closeRoom(row.id, 'host-left', adminId || null);
                    continue;
                }
                db.prepare('UPDATE rooms SET host_id = ?, updated_at = ? WHERE id = ?').run(newHostId, now, row.id);
                db.prepare('DELETE FROM room_member_perms WHERE room_id = ? AND user_id = ?').run(row.id, newHostId);
                const updated = getRoomRow(row.id);
                broadcastRoomMembers(row.id);
                broadcastRoom(row.id, {
                    kind: 'room.updated',
                    room: publicRoom(updated),
                    reason: 'host-transferred',
                });
                ensureHostGraceTimer(row.id);
            } else {
                broadcastRoomMembers(row.id);
                ensureHostGraceTimer(row.id);
            }
        }
        return { ok: true, removedFrom, cleanedRooms };
    });

    // ------------------------------------------------------------- ticks

    const tick = () => {
        const now = Date.now();
        for (const [roomId, runtime] of runtimes) {
            const playback = runtime.playback;
            if (!playback || playback.state !== 'playing' || !playback.song) continue;
            const row = getRoomRow(roomId);
            if (!row || row.closed_at) continue;
            let position = playback.position + (now - playback.at) / 1000;
            if (playback.duration > 0) position = Math.min(playback.duration, Math.max(0, position));
            else position = Math.max(0, position);
            broadcastRoom(roomId, {
                kind: 'room.tick',
                seq: playback.seq,
                state: 'playing',
                position,
                duration: playback.duration,
                loopMode: playback.loopMode,
                serverTime: now,
            });
        }
    };

    const startTick = () => {
        if (tickTimer) return;
        tickTimer = setInterval(() => {
            try { tick(); } catch (error) { log?.error?.('[canopy] room tick failed', error); }
        }, LIMITS.TICK_MS);
        tickTimer.unref?.();
    };

    const stopTick = () => {
        if (tickTimer) {
            clearInterval(tickTimer);
            tickTimer = null;
        }
    };

    return {
        // runtime / read helpers
        getRoomRow,
        getCurrentRoomId,
        getRuntime,
        getMemberIds,
        buildRoomSnapshot,
        getRoomSnapshotForUser,
        pushSnapshotToUser,
        publicRoom,
        broadcastRoomMembers,
        refreshMembersForUser,
        // lifecycle
        handleConnect,
        handleDisconnect,
        handleUserDeleted,
        startTick,
        stopTick,
        shutdown: () => {
            stopTick();
            for (const runtime of runtimes.values()) {
                if (runtime.graceTimer) {
                    clearTimeout(runtime.graceTimer);
                    runtime.graceTimer = null;
                }
                runtime.graceHostId = null;
            }
        },
        // WS / internal actions
        createRoom,
        joinRoom,
        leaveRoom,
        handleWs,
        // HTTP helpers
        roomInfoByCode,
        listPublicRooms,
        listRoomHistory,
        getUserHistory,
        uploadRoomCover,
        getCoverFile,
        listPlaylists,
        createPlaylist,
        updatePlaylist,
        deletePlaylist,
        // admin
        listRooms,
        getRoomDetail,
        forceCloseRoom,
        kickMember,
        clearChat,
        setMaxMembers,
        removeUserFromRooms,
        getStats: () => ({
            activeRooms: Number(db.prepare('SELECT COUNT(*) AS count FROM rooms WHERE closed_at IS NULL').get()?.count || 0),
            playingRooms: [...runtimes.values()].filter((runtime) => runtime.playback?.state === 'playing' && runtime.playback?.song).length,
        }),
    };
}

export { publicUser };
