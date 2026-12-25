// Canopy-Server/src/protocol.mjs
// Shared protocol contract for Canopy-Server. Mirrored by
// mods/Just-Enough-Setting/together/protocol.cjs — keep both in sync.

export const SERVER_VERSION = '1.0.0';
export const PROTOCOL_VERSION = 1;

export const LIMITS = Object.freeze({
    DEFAULT_PORT: 8787,
    USERNAME_MIN: 3,
    USERNAME_MAX: 20,
    PASSWORD_MIN: 8,
    PASSWORD_MAX: 128,
    NICKNAME_MAX: 32,
    AVATAR_MAX_BYTES: 262144,
    ROOM_CODE_LENGTH: 6,
    ROOM_TITLE_MAX: 60,
    ROOM_ANNOUNCEMENT_MAX: 500,
    ROOM_DESCRIPTION_MAX: 200,
    MAX_MEMBERS_DEFAULT: 8,
    MAX_MEMBERS_MIN: 2,
    MAX_MEMBERS_MAX: 50,
    SLOW_MODE_DEFAULT: 0,
    SLOW_MODE_MAX: 60,
    QUEUE_MAX: 200,
    CHAT_MAX: 500,
    DM_MAX: 500,
    MESSAGES_KEEP: 200,
    SNAPSHOT_MESSAGES: 50,
    DM_HISTORY_LIMIT: 100,
    LYRICS_CHUNK_BYTES: 49152,
    LYRICS_MAX_CHUNKS: 20,
    LYRICS_MAX_LINES: 2000,
    HOST_GRACE_MS: 60000,
    TICK_MS: 1000,
    TOKEN_TTL_MS: 30 * 24 * 60 * 60 * 1000,
    WS_MAX_FRAME: 1024 * 1024,
    PLAYLIST_NAME_MAX: 60,
    PLAYLISTS_MAX_PER_USER: 100,
    PLAYLIST_SONGS_MAX: 200,
    ANNOUNCEMENT_MAX: 500,
    HTTP_BODY_LIMIT: 32 * 1024,
    HTTP_BODY_LIMIT_LARGE: 400 * 1024,
    RATE_WINDOW_MS: 60 * 1000,
});

export const USERNAME_PATTERN = /^[a-zA-Z0-9_]{3,20}$/;
export const THEME_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;
export const ROOM_CODE_PATTERN = /^\d{6}$/;
export const URL_PATTERN = /^https?:\/\/\S+$/i;
export const DATA_IMAGE_PATTERN = /^data:image\/(png|jpeg|webp);base64,/i;

export const LOOP_MODES = Object.freeze(['off', 'all', 'one']);
export const PLAYBACK_STATES = Object.freeze(['playing', 'paused', 'stopped']);
export const SENSITIVE_ACTIONS = Object.freeze(['block', 'mask']);

export const ERROR_CODES = Object.freeze([
    'unauthorized', 'invalid-credentials', 'weak-password', 'invalid-username',
    'username-taken', 'registration-closed', 'banned', 'ip-banned', 'rate-limited',
    'invalid-password', 'not-found', 'forbidden', 'not-member', 'not-host', 'disabled',
    'invalid-arguments', 'invalid-max-members', 'payload-too-large', 'sensitive-word',
    'room-not-found', 'room-closed', 'room-full', 'room-banned', 'password-required',
    'wrong-password', 'friends-only', 'approval-required', 'already-member', 'muted',
    'slow-mode', 'blocked', 'dm-not-allowed', 'queue-full', 'invalid-song', 'queue-empty',
    'playback-not-allowed', 'queue-not-allowed', 'lyrics-not-found', 'not-admin',
    'ip-not-allowed', 'admin-protected',
]);

/** Server -> client WS frame kinds. */
export const SERVER_KINDS = Object.freeze([
    'hello', 'room.snapshot', 'room.updated', 'room.members', 'room.joinRequest',
    'join.pending', 'join.result', 'room.queue', 'room.playback', 'room.tick',
    'room.favorites', 'lyrics.updated', 'lyrics.chunk', 'chat.message', 'chat.clear',
    'dm.message', 'dm.history', 'dm.unread', 'friend.request', 'friend.updated',
    'blocks.updated', 'room.invite', 'room.closed', 'kicked', 'announce',
    'account.banned', 'force.logout', 'pong', 'error', 'playback.command',
]);

/** Client -> server WS frame types. */
export const CLIENT_TYPES = Object.freeze([
    'room.create', 'room.join', 'room.leave', 'room.settings', 'room.transferHost',
    'room.kick', 'room.mute', 'room.invite', 'room.permissions', 'join.respond', 'room.favorite.toggle',
    'queue.add', 'queue.remove', 'queue.move', 'queue.play', 'queue.replace',
    'queue.applyPlaylist', 'playback.command', 'playback.anchor', 'lyrics.push',
    'lyrics.get', 'chat.send', 'dm.send', 'dm.history', 'dm.read', 'ping',
]);

export const AUDIT_ACTIONS = Object.freeze([
    'user.ban', 'user.unban', 'user.force_logout', 'user.reset_password', 'user.delete',
    'user.set_admin', 'user.unset_admin', 'room.force_close', 'room.kick', 'room.ban',
    'room.clear_chat', 'room.set_max_members', 'message.delete', 'dm.delete',
    'avatar.delete', 'announcement.create', 'announcement.disable', 'config.update',
    'ip.ban', 'ip.unban', 'sensitive.update', 'backup.create',
]);

export const DEFAULT_SETTINGS = Object.freeze({
    registrationOpen: true,
    defaultMaxMembers: LIMITS.MAX_MEMBERS_DEFAULT,
    defaultAllowMemberPlayback: false,
    defaultAllowMemberQueue: true,
    defaultIsPublic: true,
    sensitiveWords: [],
});

export const DEFAULT_PLAYBACK = Object.freeze({
    song: null,
    state: 'stopped',
    position: 0,
    duration: 0,
    loopMode: 'off',
    seq: 0,
    at: 0,
    serverTime: 0,
});

export const isValidUsername = (value) => typeof value === 'string' && USERNAME_PATTERN.test(value);

export const isValidPassword = (value) => typeof value === 'string'
    && value.length >= LIMITS.PASSWORD_MIN && value.length <= LIMITS.PASSWORD_MAX;

export const isValidRoomCode = (value) => typeof value === 'string' && ROOM_CODE_PATTERN.test(value);

export const normalizeLoopMode = (value) => (LOOP_MODES.includes(value) ? value : 'off');

export const songKey = (song) => (song && song.source && song.id ? `${song.source}:${song.id}` : '');

/**
 * Validate a canonical song object (returns null when valid, otherwise an error code).
 * Mirrors validateSong in together/protocol.cjs.
 */
export function validateSong(song) {
    if (!song || typeof song !== 'object' || Array.isArray(song)) return 'invalid-song';
    if (typeof song.source !== 'string' || !song.source.trim() || song.source.length > 64) return 'invalid-song';
    if (typeof song.id !== 'string' || !song.id.trim() || song.id.length > 128) return 'invalid-song';
    if (typeof song.title !== 'string' || song.title.length > 200) return 'invalid-song';
    if (typeof song.artist !== 'string' || song.artist.length > 200) return 'invalid-song';
    if (song.album !== undefined && song.album !== null && (typeof song.album !== 'string' || song.album.length > 200)) return 'invalid-song';
    if (song.durationMs !== undefined && song.durationMs !== null) {
        if (typeof song.durationMs !== 'number' || !Number.isFinite(song.durationMs) || song.durationMs < 0) return 'invalid-song';
    }
    if (song.coverUrl !== undefined && song.coverUrl !== null) {
        if (typeof song.coverUrl !== 'string' || song.coverUrl.length > 2048 || !URL_PATTERN.test(song.coverUrl)) return 'invalid-song';
    }
    return null;
}

/** Copy only the canonical fields (drops extra fields from callers). */
export function sanitizeSong(song) {
    return {
        source: String(song.source),
        id: String(song.id),
        title: String(song.title ?? ''),
        artist: String(song.artist ?? ''),
        album: typeof song.album === 'string' ? song.album : '',
        durationMs: typeof song.durationMs === 'number' && Number.isFinite(song.durationMs) ? song.durationMs : null,
        coverUrl: typeof song.coverUrl === 'string' && URL_PATTERN.test(song.coverUrl) ? song.coverUrl : null,
    };
}

export const errorBody = (error, message) => (message ? { ok: false, error, message } : { ok: false, error });
