// Canopy-Server/src/avatars.mjs
// Avatar image validation, storage under data/avatars/, and serving helpers.

import fs from 'node:fs';
import path from 'node:path';
import { DATA_IMAGE_PATTERN, LIMITS } from './protocol.mjs';
import { publicUser } from './db.mjs';

const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp'];
const MIME_BY_EXT = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
};

function hasPngMagic(buf) {
    return buf.length >= 8
        && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
        && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a;
}

function hasJpegMagic(buf) {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

function hasWebpMagic(buf) {
    return buf.length >= 12
        && buf.subarray(0, 4).toString('latin1') === 'RIFF'
        && buf.subarray(8, 12).toString('latin1') === 'WEBP';
}

/**
 * Validate a data:image/(png|jpeg|webp);base64,... URL.
 * @param {unknown} dataUrl
 * @param {number} [maxBytes]
 * @returns {{ ok: true, buffer: Buffer, ext: string, mime: string }
 *   | { ok: false, error: string, message?: string }}
 */
export function validateDataImage(dataUrl, maxBytes = LIMITS.AVATAR_MAX_BYTES) {
    if (typeof dataUrl !== 'string') {
        return { ok: false, error: 'invalid-arguments', message: 'dataUrl must be a string' };
    }
    if (dataUrl.length > Math.ceil(maxBytes * 4 / 3) + 128) {
        return { ok: false, error: 'payload-too-large', message: 'Image exceeds size limit' };
    }
    const match = DATA_IMAGE_PATTERN.exec(dataUrl);
    if (!match) {
        return { ok: false, error: 'invalid-arguments', message: 'Unsupported image data URL' };
    }
    const kind = match[1].toLowerCase();
    const base64 = dataUrl.slice(match[0].length);
    if (!base64) {
        return { ok: false, error: 'invalid-arguments', message: 'Empty image payload' };
    }
    let buffer;
    try {
        buffer = Buffer.from(base64, 'base64');
    } catch {
        return { ok: false, error: 'invalid-arguments', message: 'Invalid base64 payload' };
    }
    if (!buffer.length) {
        return { ok: false, error: 'invalid-arguments', message: 'Invalid base64 payload' };
    }
    if (buffer.length > maxBytes) {
        return { ok: false, error: 'payload-too-large', message: 'Image exceeds size limit' };
    }
    if (kind === 'png' && hasPngMagic(buffer)) {
        return { ok: true, buffer, ext: 'png', mime: 'image/png' };
    }
    if (kind === 'jpeg' && hasJpegMagic(buffer)) {
        return { ok: true, buffer, ext: 'jpg', mime: 'image/jpeg' };
    }
    if (kind === 'webp' && hasWebpMagic(buffer)) {
        return { ok: true, buffer, ext: 'webp', mime: 'image/webp' };
    }
    return { ok: false, error: 'invalid-arguments', message: 'Image content does not match its type' };
}

/**
 * @param {{ db: import('node:sqlite').DatabaseSync, config: object, log?: object }} deps
 */
export function createAvatars({ db, config, log }) {
    const dataDir = path.resolve(String(config?.dataDir || './data'));
    const avatarDir = path.join(dataDir, 'avatars');
    fs.mkdirSync(avatarDir, { recursive: true });

    const userRow = (userId) => db.prepare('SELECT * FROM users WHERE id = ?').get(userId);

    const removeFiles = (userId) => {
        if (!SAFE_ID.test(String(userId || ''))) return;
        for (const ext of EXTENSIONS) {
            const file = path.join(avatarDir, `${userId}.${ext}`);
            try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
        }
    };

    const setAvatar = (userId, dataUrl) => {
        const row = userRow(userId);
        if (!row) return { ok: false, error: 'not-found' };
        const checked = validateDataImage(dataUrl, LIMITS.AVATAR_MAX_BYTES);
        if (!checked.ok) return checked;
        try {
            removeFiles(userId);
            const target = path.join(avatarDir, `${userId}.${checked.ext}`);
            fs.writeFileSync(target, checked.buffer);
        } catch (error) {
            log?.error?.('[canopy] failed to write avatar file', error);
            return { ok: false, error: 'invalid-arguments', message: 'Could not store avatar' };
        }
        const now = Date.now();
        const url = `/api/avatars/${userId}?v=${now}`;
        db.prepare('UPDATE users SET avatar = ?, updated_at = ? WHERE id = ?').run(url, now, userId);
        return { ok: true, user: publicUser(userRow(userId)), avatar: url };
    };

    const clearAvatar = (userId) => {
        const row = userRow(userId);
        if (!row) return { ok: false, error: 'not-found' };
        removeFiles(userId);
        db.prepare('UPDATE users SET avatar = NULL, updated_at = ? WHERE id = ?').run(Date.now(), userId);
        return { ok: true, user: publicUser(userRow(userId)) };
    };

    const getAvatarFile = (userId) => {
        if (!SAFE_ID.test(String(userId || ''))) return null;
        const row = userRow(userId);
        if (!row || !row.avatar) return null;
        for (const ext of EXTENSIONS) {
            const file = path.join(avatarDir, `${userId}.${ext}`);
            try {
                const buffer = fs.readFileSync(file);
                return { buffer, contentType: MIME_BY_EXT[ext] };
            } catch { /* try next extension */ }
        }
        return null;
    };

    const listAvatars = () => db.prepare(
        "SELECT id, username, nickname, avatar, created_at FROM users WHERE avatar IS NOT NULL ORDER BY created_at ASC",
    ).all().map((row) => ({
        userId: row.id,
        username: row.username,
        nickname: row.nickname,
        avatar: row.avatar,
        createdAt: row.created_at,
    }));

    const deleteAvatar = (userId) => clearAvatar(userId);

    return {
        setAvatar,
        clearAvatar,
        deleteAvatar,
        getAvatarFile,
        listAvatars,
        validateDataImage,
        avatarDir,
    };
}
