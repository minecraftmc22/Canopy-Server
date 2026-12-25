// Canopy-Server/src/db.mjs
// SQLite schema and small database helpers. Node 22 built-in node:sqlite only.

import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Short unique id with a prefix, e.g. newId('u') -> "u_3f9a1c2b7d4e".
 */
export function newId(prefix = 'x') {
    return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

/**
 * Map a raw users row to the public user shape from docs/protocol.md.
 * Never exposes password_hash or ban fields.
 */
export function publicUser(row) {
    if (!row) return null;
    return {
        id: row.id,
        username: row.username,
        nickname: row.nickname,
        avatar: row.avatar || null,
        isAdmin: !!row.is_admin,
        createdAt: row.created_at,
    };
}

/**
 * Run a sync function inside a SQLite transaction. Not re-entrant.
 */
export function transaction(db, fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
        const result = fn();
        db.exec('COMMIT');
        return result;
    } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* ignore rollback errors */ }
        throw error;
    }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    nickname TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    avatar TEXT,
    is_admin INTEGER NOT NULL DEFAULT 0,
    banned_at INTEGER,
    ban_reason TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_login_at INTEGER
);

CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    ip TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

-- Accepted friendships: two rows per pair (user_id -> friend_id and the reverse),
-- so "friends of user X" is simply WHERE user_id = X.
CREATE TABLE IF NOT EXISTS friends (
    user_id TEXT NOT NULL,
    friend_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, friend_id)
);
CREATE INDEX IF NOT EXISTS idx_friends_friend ON friends(friend_id);

CREATE TABLE IF NOT EXISTS friend_requests (
    id TEXT PRIMARY KEY,
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    responded_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_friend_requests_to ON friend_requests(to_id, status);
CREATE INDEX IF NOT EXISTS idx_friend_requests_from ON friend_requests(from_id, status);

CREATE TABLE IF NOT EXISTS user_blocks (
    user_id TEXT NOT NULL,
    blocked_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, blocked_id)
);
CREATE INDEX IF NOT EXISTS idx_user_blocks_blocked ON user_blocks(blocked_id);

CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL,
    title TEXT NOT NULL,
    is_public INTEGER NOT NULL DEFAULT 1,
    host_id TEXT NOT NULL,
    created_by TEXT,
    max_members INTEGER NOT NULL DEFAULT 8,
    allow_member_playback INTEGER NOT NULL DEFAULT 0,
    allow_member_queue INTEGER NOT NULL DEFAULT 1,
    friends_only INTEGER NOT NULL DEFAULT 0,
    require_approval INTEGER NOT NULL DEFAULT 0,
    password_hash TEXT,
    announcement TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    cover TEXT,
    theme_color TEXT NOT NULL DEFAULT '',
    slow_mode_sec INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    closed_at INTEGER,
    closed_by TEXT,
    close_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_rooms_open_code ON rooms(code) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_rooms_host ON rooms(host_id);
CREATE INDEX IF NOT EXISTS idx_rooms_closed ON rooms(closed_at);

CREATE TABLE IF NOT EXISTS room_members (
    room_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    joined_at INTEGER NOT NULL,
    PRIMARY KEY (room_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_room_members_user ON room_members(user_id);

CREATE TABLE IF NOT EXISTS room_member_perms (
    room_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    can_playback INTEGER NOT NULL DEFAULT 0,
    can_queue INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (room_id, user_id)
);

CREATE TABLE IF NOT EXISTS room_mutes (
    room_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    muted_by TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (room_id, user_id)
);

CREATE TABLE IF NOT EXISTS room_bans (
    room_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    banned_by TEXT,
    reason TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (room_id, user_id)
);

CREATE TABLE IF NOT EXISTS room_invites (
    room_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    invited_by TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (room_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_room_invites_user ON room_invites(user_id);

CREATE TABLE IF NOT EXISTS join_requests (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    message TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    responded_at INTEGER,
    responded_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_join_requests_room ON join_requests(room_id, status);
CREATE INDEX IF NOT EXISTS idx_join_requests_user ON join_requests(user_id, status);

CREATE TABLE IF NOT EXISTS room_queue (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    song_key TEXT NOT NULL DEFAULT '',
    song TEXT NOT NULL,
    added_by TEXT,
    added_by_nickname TEXT NOT NULL DEFAULT '',
    added_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_room_queue_room ON room_queue(room_id, position);

CREATE TABLE IF NOT EXISTS room_favorites (
    room_id TEXT NOT NULL,
    song_key TEXT NOT NULL,
    song TEXT NOT NULL,
    added_by TEXT,
    added_by_nickname TEXT NOT NULL DEFAULT '',
    added_at INTEGER NOT NULL,
    PRIMARY KEY (room_id, song_key)
);

CREATE TABLE IF NOT EXISTS room_messages (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    user_id TEXT,
    nickname TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'user',
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_room_messages_room ON room_messages(room_id, created_at);

CREATE TABLE IF NOT EXISTS direct_messages (
    id TEXT PRIMARY KEY,
    sender_id TEXT NOT NULL,
    recipient_id TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    read_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_dm_pair ON direct_messages(sender_id, recipient_id, created_at);
CREATE INDEX IF NOT EXISTS idx_dm_recipient ON direct_messages(recipient_id, read_at);

CREATE TABLE IF NOT EXISTS playlists (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    songs TEXT NOT NULL DEFAULT '[]',
    source_room_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_playlists_user ON playlists(user_id);

CREATE TABLE IF NOT EXISTS listen_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    joined_at INTEGER NOT NULL,
    left_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_listen_user ON listen_sessions(user_id, joined_at);
CREATE INDEX IF NOT EXISTS idx_listen_room ON listen_sessions(room_id, left_at);

CREATE TABLE IF NOT EXISTS room_play_log (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    song_key TEXT NOT NULL DEFAULT '',
    song TEXT NOT NULL,
    played_by TEXT,
    played_by_nickname TEXT NOT NULL DEFAULT '',
    played_at INTEGER NOT NULL,
    ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_play_log_room ON room_play_log(room_id, played_at);

CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS banned_ips (
    id TEXT PRIMARY KEY,
    cidr TEXT NOT NULL,
    reason TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER
);

CREATE TABLE IF NOT EXISTS announcements (
    id TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    disabled_at INTEGER,
    created_by TEXT
);

CREATE TABLE IF NOT EXISTS admin_audit (
    id TEXT PRIMARY KEY,
    admin_id TEXT,
    action TEXT NOT NULL,
    target_type TEXT,
    target_id TEXT,
    detail TEXT,
    ip TEXT,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON admin_audit(created_at);
CREATE INDEX IF NOT EXISTS idx_audit_action ON admin_audit(action);
`;

/**
 * Open (or create) the Canopy SQLite database under dataDir.
 * @param {string} dataDir
 * @returns {{ db: DatabaseSync, path: string, close: () => void }}
 */
export function openDatabase(dataDir) {
    const dir = path.resolve(String(dataDir || './data'));
    fs.mkdirSync(path.join(dir, 'avatars'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'covers'), { recursive: true });
    const dbPath = path.join(dir, 'canopy.sqlite');
    const db = new DatabaseSync(dbPath);
    try {
        db.exec('PRAGMA journal_mode = WAL');
    } catch { /* WAL may be unavailable on some filesystems; continue */ }
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec(SCHEMA);
    // Migration for databases created before rooms.created_by existed.
    try {
        const roomColumns = db.prepare('PRAGMA table_info(rooms)').all().map((column) => column.name);
        if (!roomColumns.includes('created_by')) {
            db.exec('ALTER TABLE rooms ADD COLUMN created_by TEXT');
        }
        db.exec('CREATE INDEX IF NOT EXISTS idx_rooms_created_by ON rooms(created_by)');
    } catch { /* ignore migration errors on read-only/odd databases */ }
    let closed = false;
    const close = () => {
        if (closed) return;
        closed = true;
        try { db.close(); } catch { /* best effort */ }
    };
    return { db, path: dbPath, close };
}
