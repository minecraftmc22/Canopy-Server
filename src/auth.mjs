// Canopy-Server/src/auth.mjs
// Accounts, scrypt password hashing, bearer sessions and rate limiting.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
    LIMITS,
    isValidUsername,
    isValidPassword,
} from './protocol.mjs';
import { newId, publicUser } from './db.mjs';

const SCRYPT_SALT_BYTES = 16;
const SCRYPT_KEY_BYTES = 64;
const TOKEN_BYTES = 32;
const DEFAULT_RATE_WINDOW_MS = LIMITS.RATE_WINDOW_MS;
const REGISTER_RATE_MAX = 10;
const LOGIN_RATE_MAX = 10;

export function hashPassword(password) {
    const salt = crypto.randomBytes(SCRYPT_SALT_BYTES);
    const key = crypto.scryptSync(String(password), salt, SCRYPT_KEY_BYTES);
    return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

export function verifyPassword(password, stored) {
    if (typeof password !== 'string' || typeof stored !== 'string') return false;
    if (password.length > LIMITS.PASSWORD_MAX) return false;
    const parts = stored.split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    let salt;
    let expected;
    try {
        salt = Buffer.from(parts[1], 'hex');
        expected = Buffer.from(parts[2], 'hex');
    } catch {
        return false;
    }
    if (!salt.length || !expected.length) return false;
    let derived;
    try {
        derived = crypto.scryptSync(password, salt, expected.length);
    } catch {
        return false;
    }
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
}

function hashToken(token) {
    return crypto.createHash('sha256').update(token).digest('hex');
}

function createRateLimiter({ windowMs = DEFAULT_RATE_WINDOW_MS, max = 10 } = {}) {
    const buckets = new Map();
    return {
        allow(key) {
            const now = Date.now();
            for (const [bucketKey, bucket] of buckets) {
                if (now >= bucket.resetAt) buckets.delete(bucketKey);
            }
            let bucket = buckets.get(key);
            if (!bucket) {
                bucket = { count: 0, resetAt: now + windowMs };
                buckets.set(key, bucket);
            }
            if (bucket.count >= max) return false;
            bucket.count += 1;
            return true;
        },
        clear() { buckets.clear(); },
    };
}

function generateTempPassword(length = 12) {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
    let out = '';
    for (let i = 0; i < length; i += 1) {
        out += alphabet[crypto.randomInt(0, alphabet.length)];
    }
    return out;
}

/**
 * @param {{ db: import('node:sqlite').DatabaseSync, config: object, log?: object,
 *           hooks?: object, settings?: object }} deps
 */
export function createAuth({ db, config, log, hooks, settings }) {
    const registerLimiter = createRateLimiter({ windowMs: DEFAULT_RATE_WINDOW_MS, max: REGISTER_RATE_MAX });
    const loginLimiter = createRateLimiter({ windowMs: DEFAULT_RATE_WINDOW_MS, max: LOGIN_RATE_MAX });
    let dummyHash = null;

    const adminSet = () => new Set((config?.admins || []).map((name) => String(name).toLowerCase()));
    const isConfiguredAdmin = (username) => adminSet().has(String(username || '').toLowerCase());

    const checkSensitive = (text) => {
        if (!settings || typeof settings.applySensitive !== 'function') {
            return { blocked: false, text: typeof text === 'string' ? text : String(text ?? '') };
        }
        const result = settings.applySensitive(text);
        if (result.blocked) return { blocked: true, text: result.text };
        return { blocked: false, text: result.text };
    };

    const fail = (error, message) => (message ? { ok: false, error, message } : { ok: false, error });

    const getUserRow = (userId) => {
        if (typeof userId !== 'string' || !userId) return undefined;
        return db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    };

    const getUser = (userId) => publicUser(getUserRow(userId));

    const pruneSessions = (now = Date.now()) => {
        try {
            db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
        } catch { /* ignore */ }
    };

    const createSession = (userId, ip) => {
        const token = crypto.randomBytes(TOKEN_BYTES).toString('hex');
        const tokenHash = hashToken(token);
        const now = Date.now();
        pruneSessions(now);
        db.prepare(
            'INSERT INTO sessions (token_hash, user_id, created_at, expires_at, ip) VALUES (?, ?, ?, ?, ?)',
        ).run(tokenHash, userId, now, now + LIMITS.TOKEN_TTL_MS, ip || null);
        return { token, tokenHash };
    };

    /**
     * Validate a bearer token and return the session user (checking expiry and ban state).
     */
    const authenticate = (token, ip) => {
        if (typeof token !== 'string' || !token || token.length > 256) {
            return { ok: false, error: 'unauthorized', status: 401 };
        }
        const tokenHash = hashToken(token);
        const row = db.prepare(
            'SELECT s.token_hash, s.expires_at, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?',
        ).get(tokenHash);
        if (!row) return { ok: false, error: 'unauthorized', status: 401 };
        const now = Date.now();
        if (row.expires_at <= now) {
            try { db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash); } catch { /* ignore */ }
            return { ok: false, error: 'unauthorized', status: 401 };
        }
        if (row.banned_at) {
            return { ok: false, error: 'banned', status: 403, message: row.ban_reason || undefined };
        }
        return { ok: true, token, tokenHash, user: publicUser(row) };
    };

    /** Documented helper: returns the public user or null. */
    const verifyToken = (token, ip) => {
        const result = authenticate(token, ip);
        return result.ok ? result.user : null;
    };

    const register = (payload, ip) => {
        const ipKey = String(ip || 'unknown');
        if (!registerLimiter.allow(ipKey)) return fail('rate-limited', 'Too many registration attempts');
        const body = payload && typeof payload === 'object' ? payload : {};
        const { username, password } = body;

        if (typeof username !== 'string' || !isValidUsername(username)) {
            return fail('invalid-username', 'Username must be 3-20 characters (letters, digits, underscore)');
        }
        if (typeof password !== 'string' || !isValidPassword(password)) {
            return fail('weak-password', `Password must be ${LIMITS.PASSWORD_MIN}-${LIMITS.PASSWORD_MAX} characters`);
        }
        let nickname = username;
        if (body.nickname !== undefined && body.nickname !== null && body.nickname !== '') {
            if (typeof body.nickname !== 'string') return fail('invalid-arguments', 'Invalid nickname');
            nickname = body.nickname.trim();
            if (!nickname) nickname = username;
            if (nickname.length > LIMITS.NICKNAME_MAX) {
                return fail('invalid-arguments', `Nickname must be at most ${LIMITS.NICKNAME_MAX} characters`);
            }
        }
        const checked = checkSensitive(nickname);
        if (checked.blocked) return fail('sensitive-word', 'Nickname contains a blocked word');
        nickname = checked.text;

        const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
        if (existing) return fail('username-taken', 'Username is already taken');
        // Configured admin names are reserved so nobody can register them first.
        if (isConfiguredAdmin(username)) {
            return fail('admin-protected', 'This username is reserved for a configured admin');
        }

        const current = settings && typeof settings.get === 'function' ? settings.get() : null;
        if (current && current.registrationOpen === false) {
            return fail('registration-closed', 'Registration is closed');
        }

        const isAdmin = isConfiguredAdmin(username) ? 1 : 0;
        const passwordHash = hashPassword(password);
        const now = Date.now();
        const userId = newId('u');
        try {
            db.prepare(
                'INSERT INTO users (id, username, nickname, password_hash, avatar, is_admin, created_at, updated_at, last_login_at) '
                + 'VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)',
            ).run(userId, username, nickname, passwordHash, isAdmin, now, now, now);
        } catch (error) {
            if (String(error?.message || '').toLowerCase().includes('unique')) {
                return fail('username-taken', 'Username is already taken');
            }
            throw error;
        }
        const { token } = createSession(userId, ip);
        const user = publicUser(getUserRow(userId));
        log?.info?.(`[canopy] registered user ${user.id} username=${user.username}`);
        return { ok: true, token, user };
    };

    const login = (payload, ip) => {
        const ipKey = String(ip || 'unknown');
        if (!loginLimiter.allow(ipKey)) return fail('rate-limited', 'Too many login attempts');
        const body = payload && typeof payload === 'object' ? payload : {};
        const { username, password } = body;
        if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
            return fail('invalid-credentials', 'Invalid username or password');
        }
        if (password.length > LIMITS.PASSWORD_MAX) {
            return fail('invalid-credentials', 'Invalid username or password');
        }
        const row = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
        if (!row) {
            // Spend comparable time when the account does not exist.
            if (!dummyHash) dummyHash = hashPassword('canopy-dummy-password-value');
            verifyPassword(password, dummyHash);
            return fail('invalid-credentials', 'Invalid username or password');
        }
        if (!verifyPassword(password, row.password_hash)) {
            return fail('invalid-credentials', 'Invalid username or password');
        }
        if (row.banned_at) {
            return fail('banned', row.ban_reason || 'Account is banned');
        }
        let isAdmin = row.is_admin;
        if (!isAdmin && isConfiguredAdmin(row.username)) {
            isAdmin = 1;
            db.prepare('UPDATE users SET is_admin = 1, updated_at = ? WHERE id = ?').run(Date.now(), row.id);
        }
        const now = Date.now();
        db.prepare('UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?').run(now, now, row.id);
        const { token } = createSession(row.id, ip);
        const user = publicUser(getUserRow(row.id));
        log?.info?.(`[canopy] login user ${user.id} username=${user.username}`);
        return { ok: true, token, user };
    };

    const logout = (token) => {
        let tokenHash = null;
        if (typeof token === 'string' && token) {
            tokenHash = hashToken(token);
            try { db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash); } catch { /* ignore */ }
        }
        return { ok: true, tokenHash };
    };

    const updateProfile = (userId, patch = {}) => {
        const row = getUserRow(userId);
        if (!row) return fail('not-found');
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
            return fail('invalid-arguments');
        }
        if ('nickname' in patch) {
            if (typeof patch.nickname !== 'string') return fail('invalid-arguments', 'Invalid nickname');
            let nickname = patch.nickname.trim();
            if (!nickname || nickname.length > LIMITS.NICKNAME_MAX) {
                return fail('invalid-arguments', `Nickname must be 1-${LIMITS.NICKNAME_MAX} characters`);
            }
            const checked = checkSensitive(nickname);
            if (checked.blocked) return fail('sensitive-word', 'Nickname contains a blocked word');
            nickname = checked.text;
            db.prepare('UPDATE users SET nickname = ?, updated_at = ? WHERE id = ?').run(nickname, Date.now(), userId);
        }
        return { ok: true, user: publicUser(getUserRow(userId)) };
    };

    const setPassword = (userId, password, options = {}) => {
        if (options && options.hashOnly) {
            return hashPassword(password);
        }
        const row = getUserRow(userId);
        if (!row) return fail('not-found');
        if (typeof password !== 'string' || !isValidPassword(password)) {
            return fail('weak-password', `Password must be ${LIMITS.PASSWORD_MIN}-${LIMITS.PASSWORD_MAX} characters`);
        }
        const passwordHash = hashPassword(password);
        db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(passwordHash, Date.now(), userId);
        return { ok: true };
    };

    const changePassword = (userId, oldPassword, nextPassword, options = {}) => {
        const row = getUserRow(userId);
        if (!row) return fail('not-found');
        if (typeof oldPassword !== 'string' || oldPassword.length > LIMITS.PASSWORD_MAX
            || !verifyPassword(oldPassword, row.password_hash)) {
            return fail('invalid-password', 'Current password is incorrect');
        }
        if (typeof nextPassword !== 'string' || !isValidPassword(nextPassword)) {
            return fail('weak-password', `Password must be ${LIMITS.PASSWORD_MIN}-${LIMITS.PASSWORD_MAX} characters`);
        }
        const passwordHash = hashPassword(nextPassword);
        db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(passwordHash, Date.now(), userId);
        const keepTokenHash = typeof options?.keepTokenHash === 'string' && options.keepTokenHash
            ? options.keepTokenHash
            : null;
        let revoked = 0;
        try {
            const result = keepTokenHash
                ? db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(userId, keepTokenHash)
                : db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
            revoked = Number(result?.changes || 0);
        } catch (error) {
            log?.warn?.('[canopy] failed to revoke sessions after password change', error);
        }
        return { ok: true, revoked };
    };

    const escapeLike = (text) => String(text).replace(/[\\%_]/g, (ch) => `\\${ch}`);

    const listUsers = (query = '') => {
        const search = typeof query === 'string' ? query.trim() : '';
        let rows;
        if (search) {
            const like = `%${escapeLike(search)}%`;
            rows = db.prepare(
                "SELECT * FROM users WHERE username LIKE ? ESCAPE '\\' OR nickname LIKE ? ESCAPE '\\' OR id = ? "
                + 'ORDER BY created_at ASC',
            ).all(like, like, search);
        } else {
            rows = db.prepare('SELECT * FROM users ORDER BY created_at ASC').all();
        }
        return rows.map((row) => ({
            ...publicUser(row),
            bannedAt: row.banned_at ?? null,
            banReason: row.ban_reason ?? null,
            banned: !!row.banned_at,
            lastLoginAt: row.last_login_at ?? null,
        }));
    };

    const removeAvatarFiles = (userId) => {
        const dataDir = path.resolve(String(config?.dataDir || './data'));
        if (!/^[A-Za-z0-9_-]{1,80}$/.test(String(userId || ''))) return;
        for (const ext of ['png', 'jpg', 'jpeg', 'webp']) {
            try { fs.rmSync(path.join(dataDir, 'avatars', `${userId}.${ext}`), { force: true }); } catch { /* ignore */ }
        }
    };

    const removeCoverFiles = (roomId) => {
        const dataDir = path.resolve(String(config?.dataDir || './data'));
        if (!/^[A-Za-z0-9_-]{1,80}$/.test(String(roomId || ''))) return;
        for (const ext of ['png', 'jpg', 'jpeg', 'webp']) {
            try { fs.rmSync(path.join(dataDir, 'covers', `${roomId}.${ext}`), { force: true }); } catch { /* ignore */ }
        }
    };

    const deleteUser = (userId) => {
        const row = getUserRow(userId);
        if (!row) return fail('not-found');
        const now = Date.now();
        try {
            // Close rooms the deleted user hosts.
            const hosted = db.prepare('SELECT id FROM rooms WHERE host_id = ? AND closed_at IS NULL').all(userId);
            for (const room of hosted) {
                db.prepare(
                    "UPDATE rooms SET closed_at = ?, closed_by = NULL, close_reason = 'user-deleted', cover = NULL, updated_at = ? WHERE id = ?",
                ).run(now, now, room.id);
                db.prepare('UPDATE room_play_log SET ended_at = ? WHERE room_id = ? AND ended_at IS NULL').run(now, room.id);
                db.prepare('UPDATE listen_sessions SET left_at = ? WHERE room_id = ? AND left_at IS NULL').run(now, room.id);
                removeCoverFiles(room.id);
            }
            db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
            db.prepare('DELETE FROM friends WHERE user_id = ? OR friend_id = ?').run(userId, userId);
            db.prepare('DELETE FROM friend_requests WHERE from_id = ? OR to_id = ?').run(userId, userId);
            db.prepare('DELETE FROM user_blocks WHERE user_id = ? OR blocked_id = ?').run(userId, userId);
            db.prepare('DELETE FROM room_members WHERE user_id = ?').run(userId);
            db.prepare('DELETE FROM room_mutes WHERE user_id = ? OR muted_by = ?').run(userId, userId);
            db.prepare('DELETE FROM room_bans WHERE user_id = ?').run(userId);
            db.prepare('DELETE FROM room_invites WHERE user_id = ? OR invited_by = ?').run(userId, userId);
            db.prepare('DELETE FROM join_requests WHERE user_id = ?').run(userId);
            db.prepare('DELETE FROM playlists WHERE user_id = ?').run(userId);
            db.prepare('DELETE FROM listen_sessions WHERE user_id = ?').run(userId);
            db.prepare('DELETE FROM users WHERE id = ?').run(userId);
        } catch (error) {
            log?.error?.('[canopy] failed to delete user data', error);
            return fail('invalid-arguments', 'Failed to delete user');
        }
        removeAvatarFiles(userId);
        try { hooks?.onUserDeleted?.(userId); } catch (error) { log?.warn?.('[canopy] onUserDeleted hook failed', error); }
        try { hooks?.disconnectUser?.(userId, { kind: 'force.logout', reason: 'account-deleted' }); } catch { /* ignore */ }
        log?.info?.(`[canopy] deleted user ${userId}`);
        return { ok: true };
    };

    const revokeAllSessions = (userId) => {
        const result = db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
        return { ok: true, count: Number(result?.changes || 0) };
    };

    const resetPassword = (userId) => {
        const row = getUserRow(userId);
        if (!row) return fail('not-found');
        const password = generateTempPassword(12);
        const passwordHash = hashPassword(password);
        db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(passwordHash, Date.now(), userId);
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
        log?.info?.(`[canopy] password reset for user ${userId}`);
        return { ok: true, password };
    };

    /** Promote every existing user whose username is listed in config.admins. */
    const ensureAdmins = () => {
        const names = adminSet();
        if (!names.size) return 0;
        const rows = db.prepare('SELECT id, username, is_admin FROM users WHERE is_admin = 0').all();
        let changed = 0;
        for (const row of rows) {
            if (isConfiguredAdmin(row.username)) {
                db.prepare('UPDATE users SET is_admin = 1, updated_at = ? WHERE id = ?').run(Date.now(), row.id);
                changed += 1;
            }
        }
        if (changed) log?.info?.(`[canopy] promoted ${changed} configured admin account(s)`);
        return changed;
    };

    /**
     * Local bootstrap helper used by `node src/server.mjs create-admin <username>`
     * and tests: create an admin account, or promote/reset an existing one.
     * Bypasses registrationOpen and rate limits; never logs the password.
     */
    const createAdminAccount = (username, password, options = {}) => {
        if (typeof username !== 'string' || !isValidUsername(username)) {
            return fail('invalid-username', 'Username must be 3-20 characters (letters, digits, underscore)');
        }
        if (typeof password !== 'string' || !isValidPassword(password)) {
            return fail('weak-password', `Password must be ${LIMITS.PASSWORD_MIN}-${LIMITS.PASSWORD_MAX} characters`);
        }
        let nickname = username;
        if (options && typeof options.nickname === 'string' && options.nickname.trim()) {
            nickname = options.nickname.trim();
            if (nickname.length > LIMITS.NICKNAME_MAX) {
                return fail('invalid-arguments', `Nickname must be at most ${LIMITS.NICKNAME_MAX} characters`);
            }
            const checked = checkSensitive(nickname);
            if (checked.blocked) return fail('sensitive-word', 'Nickname contains a blocked word');
            nickname = checked.text;
        }
        const existing = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
        const passwordHash = hashPassword(password);
        const now = Date.now();
        if (existing) {
            db.prepare('UPDATE users SET password_hash = ?, is_admin = 1, updated_at = ? WHERE id = ?')
                .run(passwordHash, now, existing.id);
            const user = publicUser(getUserRow(existing.id));
            log?.info?.(`[canopy] admin account promoted ${user.id} username=${user.username}`);
            return { ok: true, created: false, user };
        }
        const userId = newId('u');
        try {
            db.prepare(
                'INSERT INTO users (id, username, nickname, password_hash, avatar, is_admin, created_at, updated_at, last_login_at) '
                + 'VALUES (?, ?, ?, ?, NULL, 1, ?, ?, NULL)',
            ).run(userId, username, nickname, passwordHash, now, now);
        } catch (error) {
            if (String(error?.message || '').toLowerCase().includes('unique')) {
                return fail('username-taken', 'Username is already taken');
            }
            throw error;
        }
        const user = publicUser(getUserRow(userId));
        log?.info?.(`[canopy] admin account created ${user.id} username=${user.username}`);
        return { ok: true, created: true, user };
    };

    return {
        hashPassword,
        verifyPassword,
        register,
        login,
        logout,
        authenticate,
        verifyToken,
        getUser,
        getUserRow,
        updateProfile,
        setPassword,
        changePassword,
        listUsers,
        deleteUser,
        revokeAllSessions,
        resetPassword,
        ensureAdmins,
        createAdminAccount,
        resetRateLimits: () => {
            registerLimiter.clear();
            loginLimiter.clear();
        },
    };
}

export { publicUser };
