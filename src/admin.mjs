// Canopy-Server/src/admin.mjs
// Admin API router: /admin page and /api/admin/* endpoints with auth, IP whitelist and audit.

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { BlockList, isIP } from 'node:net';
import path from 'node:path';
import { SERVER_VERSION, LIMITS, SENSITIVE_ACTIONS, DEFAULT_SETTINGS } from './protocol.mjs';
import {
    DEFAULT_USER_AGREEMENT,
    DEFAULT_PRIVACY_POLICY,
    DEFAULT_DISCLAIMER,
    PRIVACY_POLICY_MAX_CHARS,
    DISCLAIMER_MAX_CHARS,
} from './config.mjs';
import { createAudit } from './audit.mjs';
import { renderAdminPage } from './admin-page.mjs';

const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';
const ADMIN_CSP = [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    "connect-src 'self'",
    "img-src 'self' data:",
    "font-src 'none'",
    "object-src 'none'",
    "media-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
].join('; ');

const DAY_MS = 24 * 60 * 60 * 1000;
const BACKUP_NAME_PATTERN = /^canopy-[\w.-]+\.sqlite$/;
const ANNOUNCEMENT_MAX = LIMITS.ANNOUNCEMENT_MAX || 500;
const USER_AGREEMENT_MAX = LIMITS.AGREEMENT_MAX || LIMITS.USER_AGREEMENT_MAX || 10000;
/** Configurable { zh, en } policy documents sharing the user-agreement mechanics. */
const POLICY_DOC_SPECS = Object.freeze({
    userAgreement: { defaults: DEFAULT_USER_AGREEMENT, maxChars: USER_AGREEMENT_MAX },
    privacyPolicy: { defaults: DEFAULT_PRIVACY_POLICY, maxChars: PRIVACY_POLICY_MAX_CHARS },
    disclaimer: { defaults: DEFAULT_DISCLAIMER, maxChars: DISCLAIMER_MAX_CHARS },
});
const POLICY_DOC_KEYS = Object.freeze(Object.keys(POLICY_DOC_SPECS));
const ANNOUNCEMENT_ACTIVE_COLUMNS = ['active', 'is_active', 'enabled'];
const ANNOUNCEMENT_CREATOR_COLUMNS = ['created_by', 'admin_id', 'created_by_id', 'creator_id'];
const TEMP_PASSWORD_LENGTH = 12;
const TEMP_PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const EXPORT_LIMIT = 50000;

const EXPORT_HEADERS = Object.freeze({
    users: ['id', 'username', 'nickname', 'avatar', 'isAdmin', 'bannedAt', 'createdAt'],
    rooms: [
        'id', 'code', 'hostId', 'hostUsername', 'hostNickname', 'title', 'isPublic',
        'friendsOnly', 'requireApproval', 'maxMembers', 'allowMemberPlayback',
        'allowMemberQueue', 'announcement', 'description', 'themeColor', 'slowModeSec',
        'createdAt', 'closedAt', 'closedBy', 'closeReason',
    ],
    messages: [
        'type', 'id', 'roomId', 'userId', 'senderId', 'recipientId', 'text',
        'createdAt', 'deletedAt', 'readAt',
    ],
    audit: ['id', 'adminId', 'action', 'targetType', 'targetId', 'detail', 'ip', 'createdAt'],
    listen: ['id', 'roomId', 'roomTitle', 'userId', 'username', 'nickname', 'joinedAt', 'leftAt'],
});

function makeId(prefix) {
    return `${prefix}_${Date.now().toString(36)}${randomBytes(5).toString('hex')}`;
}

function jsonResponse(status, payload, extraHeaders = {}) {
    return {
        status,
        headers: {
            'Content-Type': JSON_CONTENT_TYPE,
            'Cache-Control': 'no-store',
            ...extraHeaders,
        },
        body: payload,
    };
}

function okResponse(payload = {}) {
    return jsonResponse(200, { ok: true, ...payload });
}

function errorResponse(status, error, message) {
    return jsonResponse(status, message ? { ok: false, error, message } : { ok: false, error });
}

function methodNotAllowed() {
    return errorResponse(405, 'invalid-arguments', 'method not allowed');
}

function statusForError(error) {
    if (error === 'not-found' || error === 'room-not-found') return 404;
    if (error === 'forbidden' || error === 'not-host' || error === 'not-member' || error === 'not-admin' || error === 'ip-not-allowed') return 403;
    return 400;
}

function rawPathname(request) {
    let value = request && typeof request.pathname === 'string' ? request.pathname : '';
    if (!value && request && typeof request.url === 'string') {
        try {
            value = new URL(request.url, 'http://localhost').pathname;
        } catch {
            value = request.url;
        }
    }
    if (!value) value = '/';
    const queryIndex = value.indexOf('?');
    if (queryIndex >= 0) value = value.slice(0, queryIndex);
    if (!value.startsWith('/')) value = `/${value}`;
    return value;
}

function splitSegments(pathname) {
    return pathname.split('/').filter(Boolean).map((segment) => {
        try {
            return decodeURIComponent(segment);
        } catch {
            return segment;
        }
    });
}

function createQueryAccessor(query) {
    let params = null;
    if (query instanceof URLSearchParams) params = query;
    else if (typeof query === 'string') params = new URLSearchParams(query);
    return (name) => {
        if (params) {
            const value = params.get(name);
            return value === null ? '' : String(value);
        }
        if (query && typeof query === 'object') {
            const value = query[name];
            if (Array.isArray(value)) return value.length ? String(value[0]) : '';
            return value === undefined || value === null ? '' : String(value);
        }
        return '';
    };
}

function getHeader(headers, name) {
    if (!headers) return '';
    if (typeof headers.get === 'function') return headers.get(name) || '';
    const wanted = name.toLowerCase();
    for (const key of Object.keys(headers)) {
        if (key.toLowerCase() !== wanted) continue;
        const value = headers[key];
        return Array.isArray(value) ? value[0] || '' : value;
    }
    return '';
}

function normalizeBody(body) {
    if (body === undefined || body === null || body === '') return {};
    if (typeof body === 'string' || Buffer.isBuffer(body)) {
        try {
            const parsed = JSON.parse(Buffer.isBuffer(body) ? body.toString('utf8') : body);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        } catch {
            return {};
        }
    }
    if (typeof body === 'object' && !Array.isArray(body)) return body;
    return {};
}

function normalizeIpAddress(raw) {
    if (typeof raw !== 'string') return '';
    let value = raw.trim();
    if (!value) return '';
    if (value.startsWith('[')) {
        const end = value.indexOf(']');
        if (end > 0) value = value.slice(1, end);
    }
    if (/^::ffff:\d{1,3}(?:\.\d{1,3}){3}$/i.test(value)) value = value.slice(7);
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(value);
    if (mappedHex) {
        const high = Number.parseInt(mappedHex[1], 16);
        const low = Number.parseInt(mappedHex[2], 16);
        value = `${(high >> 8) & 255}.${high & 255}.${(low >> 8) & 255}.${low & 255}`;
    }
    if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(value)) value = value.slice(0, value.lastIndexOf(':'));
    if (value.includes('%')) value = value.slice(0, value.indexOf('%'));
    return value;
}

/** Parse a dotted IPv4 address into an unsigned 32-bit integer. */
export function parseIPv4(value) {
    if (typeof value !== 'string') return null;
    const parts = value.trim().split('.');
    if (parts.length !== 4) return null;
    let result = 0;
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part)) return null;
        const octet = Number(part);
        if (octet > 255) return null;
        result = ((result << 8) | octet) >>> 0;
    }
    return result >>> 0;
}

function canonicalizeIpv6(address) {
    if (isIP(address) !== 6) return '';
    try {
        const hostname = new URL(`http://[${address}]/`).hostname;
        const unwrapped = hostname.startsWith('[') && hostname.endsWith(']')
            ? hostname.slice(1, -1)
            : hostname;
        return unwrapped.toLowerCase();
    } catch {
        return address.toLowerCase();
    }
}

/**
 * Parse an IPv4/IPv6 address or CIDR (e.g. "1.2.3.0/24", "::1", "2001:db8::/32").
 * Returns { family, address, prefix, ip, mask, network, hasPrefix } or null.
 */
export function parseIpCidr(entry) {
    if (typeof entry !== 'string') return null;
    const trimmed = entry.trim();
    if (!trimmed) return null;
    let addressPart = trimmed;
    let prefixPart = null;
    const slashIndex = trimmed.lastIndexOf('/');
    if (slashIndex >= 0) {
        addressPart = trimmed.slice(0, slashIndex).trim();
        prefixPart = trimmed.slice(slashIndex + 1).trim();
        if (!/^\d{1,3}$/.test(prefixPart)) return null;
    }
    if (addressPart.startsWith('[') && addressPart.endsWith(']')) {
        addressPart = addressPart.slice(1, -1);
    }
    if (!addressPart || addressPart.includes('%')) return null;

    const v4 = parseIPv4(addressPart);
    if (v4 !== null) {
        const prefix = prefixPart === null ? 32 : Number(prefixPart);
        if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
        const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
        return {
            family: 4,
            address: addressPart,
            ip: v4,
            prefix,
            mask,
            network: (v4 & mask) >>> 0,
            hasPrefix: prefixPart !== null,
        };
    }

    if (isIP(addressPart) !== 6) return null;
    const prefix = prefixPart === null ? 128 : Number(prefixPart);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) return null;
    const canonical = canonicalizeIpv6(addressPart);
    if (!canonical) return null;
    try {
        const check = new BlockList();
        check.addSubnet(canonical, prefix, 'ipv6');
    } catch {
        return null;
    }
    return {
        family: 6,
        address: canonical,
        ip: null,
        prefix,
        mask: null,
        network: null,
        hasPrefix: prefixPart !== null,
    };
}

/** Format a parsed CIDR, preserving single-address form when no prefix was supplied. */
export function formatIpCidr(parsed) {
    if (!parsed || !parsed.address) return '';
    return parsed.hasPrefix ? `${parsed.address}/${parsed.prefix}` : parsed.address;
}

/** Parse "1.2.3.4" or "1.2.3.0/24" into { ip, prefix, mask, network }. */
export function parseIPv4Cidr(entry) {
    const parsed = parseIpCidr(entry);
    if (!parsed || parsed.family !== 4) return null;
    return { ip: parsed.ip, prefix: parsed.prefix, mask: parsed.mask, network: parsed.network };
}

/** Check whether an IP matches one IPv4/IPv6 single address or CIDR entry. */
export function ipMatchesEntry(rawIp, entry) {
    if (typeof entry !== 'string') return false;
    const parsed = parseIpCidr(entry);
    if (!parsed) return false;
    const ip = normalizeIpAddress(rawIp);
    if (!ip) return false;
    if (parsed.family === 4) {
        const value = parseIPv4(ip);
        if (value === null) return false;
        return ((value & parsed.mask) >>> 0) === parsed.network;
    }
    if (isIP(ip) !== 6) return false;
    const candidate = canonicalizeIpv6(ip);
    if (!candidate) return false;
    try {
        const check = new BlockList();
        check.addSubnet(parsed.address, parsed.prefix, 'ipv6');
        return check.check(candidate, 'ipv6');
    } catch {
        return false;
    }
}

/** Empty whitelist allows everyone; otherwise at least one entry must match. */
export function isAdminIpAllowed(rawIp, adminIps) {
    let list = [];
    if (Array.isArray(adminIps)) list = adminIps;
    else if (typeof adminIps === 'string') list = adminIps.split(',');
    const entries = list.map((entry) => String(entry).trim()).filter(Boolean);
    if (!entries.length) return true;
    return entries.some((entry) => ipMatchesEntry(rawIp, entry));
}

function toInt(value, fallback) {
    if (value === undefined || value === null || value === '') return fallback;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
}

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

function likePattern(text) {
    return `%${String(text).replace(/[\\%_]/g, '\\$&')}%`;
}

function normalizeOptionalString(value, maxLength = 500) {
    if (value === undefined || value === null) return '';
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (trimmed.length > maxLength) return null;
    return trimmed;
}

/** Extract a { zh, en } policy document from stored settings, falling back to the built-in default per language. */
function normalizePolicyDoc(source, defaults) {
    const doc = source && typeof source === 'object' && !Array.isArray(source) ? source : {};
    const docDefaults = defaults && typeof defaults === 'object' && !Array.isArray(defaults) ? defaults : {};
    return {
        zh: typeof doc.zh === 'string' ? doc.zh : (typeof docDefaults.zh === 'string' ? docDefaults.zh : ''),
        en: typeof doc.en === 'string' ? doc.en : (typeof docDefaults.en === 'string' ? docDefaults.en : ''),
    };
}

function normalizePolicyUpdatedAt(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Validate a policy document patch ({ zh?, en? }) from the admin config PATCH body.
 * Mirrors the settings-module rules: non-object/non-string and over-limit text are
 * invalid-arguments, per-language null keeps the current text, '' resets to the
 * built-in default (applied when persisting).
 */
function parsePolicyDocPatch(name, raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { error: errorResponse(400, 'invalid-arguments', `${name} must be an object`) };
    }
    const doc = {};
    for (const lang of ['zh', 'en']) {
        if (!Object.prototype.hasOwnProperty.call(raw, lang)) continue;
        if (raw[lang] === undefined || raw[lang] === null) continue;
        if (typeof raw[lang] !== 'string') {
            return { error: errorResponse(400, 'invalid-arguments', `${name}.${lang} must be a string`) };
        }
        const maxChars = POLICY_DOC_SPECS[name].maxChars;
        if (raw[lang].length > maxChars) {
            return { error: errorResponse(400, 'invalid-arguments', `${name}.${lang} must be at most ${maxChars} characters`) };
        }
        doc[lang] = raw[lang];
    }
    return { value: Object.keys(doc).length ? doc : null };
}

function parseTimestamp(value) {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? Math.floor(value) : NaN;
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed) return undefined;
        if (/^\d+$/.test(trimmed)) {
            let number = Number(trimmed);
            if (number > 0 && number < 1e12) number *= 1000;
            return Number.isFinite(number) && number > 0 ? Math.floor(number) : NaN;
        }
        const parsed = Date.parse(trimmed);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : NaN;
    }
    return NaN;
}

function generateTempPassword(length = TEMP_PASSWORD_LENGTH) {
    const chars = [];
    const max = 256 - (256 % TEMP_PASSWORD_ALPHABET.length);
    while (chars.length < length) {
        for (const byte of randomBytes(32)) {
            if (byte >= max) continue;
            chars.push(TEMP_PASSWORD_ALPHABET[byte % TEMP_PASSWORD_ALPHABET.length]);
            if (chars.length >= length) break;
        }
    }
    return chars.join('');
}

function mapAdminUser(row) {
    const bannedAt = row.banned_at ?? null;
    return {
        id: row.id,
        username: row.username,
        nickname: row.nickname ?? '',
        avatar: row.avatar ?? null,
        isAdmin: Boolean(row.is_admin),
        bannedAt,
        banned: bannedAt !== null && bannedAt !== undefined,
        banReason: row.ban_reason ?? null,
        createdAt: row.created_at ?? null,
    };
}

function mapAdminRoom(row, extra = {}) {
    const closedAt = row.closed_at ?? null;
    return {
        id: row.id,
        code: row.code,
        title: row.title,
        isPublic: Boolean(row.is_public),
        hostId: row.host_id,
        host: {
            id: row.host_id,
            username: row.host_username ?? '',
            nickname: row.host_nickname ?? '',
        },
        memberCount: Number(row.member_count ?? 0),
        maxMembers: Number(row.max_members ?? 0),
        allowMemberPlayback: Boolean(row.allow_member_playback),
        allowMemberQueue: Boolean(row.allow_member_queue),
        friendsOnly: Boolean(row.friends_only),
        requireApproval: Boolean(row.require_approval),
        hasPassword: Boolean(row.password_hash),
        announcement: row.announcement ?? '',
        description: row.description ?? '',
        cover: row.cover ?? null,
        themeColor: row.theme_color ?? '#7C9CFF',
        slowModeSec: Number(row.slow_mode_sec ?? 0),
        createdAt: row.created_at ?? null,
        closedAt,
        closedBy: row.closed_by ?? null,
        closeReason: row.close_reason ?? null,
        status: closedAt ? 'closed' : 'active',
        ...extra,
    };
}

function parseJsonSafe(raw, fallback) {
    if (raw === null || raw === undefined || raw === '') return fallback;
    if (typeof raw === 'object') return raw;
    try {
        return JSON.parse(raw);
    } catch {
        return fallback;
    }
}

function csvCell(value) {
    if (value === null || value === undefined) return '';
    let text;
    if (typeof value === 'object') {
        try {
            text = JSON.stringify(value);
        } catch {
            text = String(value);
        }
    } else {
        text = String(value);
    }
    // Neutralize spreadsheet formula injection (=, +, -, @ after optional whitespace).
    if (/^[\t\r\n ]*[=+\-@]/.test(text)) text = `'${text}`;
    if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
    return text;
}

function buildCsv(type, rows) {
    const headers = EXPORT_HEADERS[type] || [];
    const lines = [headers.join(',')];
    for (const row of rows) lines.push(headers.map((header) => csvCell(row[header])).join(','));
    return `${lines.join('\n')}\n`;
}

/**
 * createAdmin({ db, auth, rooms, settings, config, audit, hooks, log }) -> { route(request) }
 */
export function createAdmin({ db: dbInput, auth, rooms, settings, config, audit, hooks, log } = {}) {
    const d = dbInput && typeof dbInput.prepare === 'function' ? dbInput : dbInput && dbInput.db;
    const cfg = config && typeof config === 'object' ? config : {};
    const hk = hooks && typeof hooks === 'object' ? hooks : {};
    const localAudit = createAudit({ db: dbInput });
    const tableInfoCache = new Map();

    function logLine(level, message, error) {
        const text = `[admin] ${message}`;
        try {
            if (log && typeof log[level] === 'function') {
                if (error !== undefined) log[level](text, error);
                else log[level](text);
                return;
            }
            if (typeof log === 'function') {
                log(text, error);
                return;
            }
            const fn = level === 'warn' ? console.warn : level === 'error' ? console.error : console.log;
            if (error !== undefined) fn.call(console, text, error);
            else fn.call(console, text);
        } catch {
            // logging must never break admin requests
        }
    }

    function hook(name, ...args) {
        const fn = hk[name];
        if (typeof fn !== 'function') return undefined;
        try {
            return fn(...args);
        } catch (error) {
            logLine('warn', `hook ${name} failed`, error);
            return undefined;
        }
    }

    function broadcastAll(frame) {
        return hook('broadcastAll', frame);
    }

    function broadcastRoom(roomId, frame) {
        if (typeof hk.broadcastRoom === 'function') return hook('broadcastRoom', roomId, frame);
        if (typeof hk.broadcastToRoom === 'function') return hook('broadcastToRoom', roomId, frame);
        if (typeof hk.sendToRoom === 'function') return hook('sendToRoom', roomId, frame);
        if (rooms && typeof rooms.broadcastRoom === 'function') {
            try {
                return rooms.broadcastRoom(roomId, frame);
            } catch (error) {
                logLine('warn', 'rooms.broadcastRoom failed', error);
            }
        }
        if (typeof hk.sendToUser === 'function' && d) {
            try {
                const rows = d.prepare('SELECT user_id FROM room_members WHERE room_id = ?').all(String(roomId));
                for (const row of rows) hook('sendToUser', row.user_id, frame);
                return rows.length;
            } catch (error) {
                logLine('warn', 'sendToUser room broadcast failed', error);
            }
        }
        return hook('broadcastAll', frame);
    }

    function auditLog(entry) {
        try {
            if (audit && typeof audit.log === 'function') return audit.log(entry);
            return localAudit.log(entry);
        } catch (error) {
            logLine('warn', 'audit log failed', error);
            return null;
        }
    }

    function auditList(options = {}) {
        try {
            if (audit && typeof audit.list === 'function') return audit.list(options);
            return localAudit.list(options);
        } catch (error) {
            logLine('warn', 'audit list failed', error);
            return [];
        }
    }

    function getTableInfo(table) {
        if (tableInfoCache.has(table)) return tableInfoCache.get(table);
        let info = null;
        try {
            const rows = d.prepare(`PRAGMA table_info(${table})`).all();
            if (rows.length) info = { columns: new Set(rows.map((row) => row.name)), rows };
        } catch {
            info = null;
        }
        if (info) tableInfoCache.set(table, info);
        return info;
    }

    function resolveDataDir() {
        if (cfg.dataDir) return String(cfg.dataDir);
        if (dbInput && typeof dbInput.path === 'string') return path.dirname(dbInput.path);
        if (d && typeof d.location === 'function') {
            try {
                const location = d.location();
                if (location) return path.dirname(location);
            } catch {
                // ignore
            }
        }
        if (d && typeof d.prepare === 'function') {
            try {
                const rows = d.prepare('PRAGMA database_list').all();
                const main = rows.find((row) => row.name === 'main');
                if (main && main.file) return path.dirname(main.file);
            } catch {
                // ignore
            }
        }
        return path.resolve('data');
    }

    function getRequestIp(request) {
        const raw = request.ip ?? request.remoteIp ?? request.clientIp
            ?? (request.socket && request.socket.remoteAddress) ?? '';
        return typeof raw === 'string' ? raw.trim() : '';
    }

    function extractToken(request, query) {
        if (typeof request.token === 'string' && request.token.trim()) return request.token.trim();
        const header = getHeader(request.headers, 'authorization');
        if (header) {
            const match = /^Bearer\s+(.+)$/i.exec(String(header).trim());
            if (match && match[1].trim()) return match[1].trim();
        }
        const fromQuery = query('token');
        return fromQuery ? String(fromQuery).trim() : '';
    }

    function getUserRow(id) {
        return d.prepare('SELECT * FROM users WHERE id = ?').get(String(id)) || null;
    }

    function resolveTokenUser(token, ip) {
        if (!auth || typeof auth.verifyToken !== 'function') return null;
        let result;
        try {
            result = auth.verifyToken(token, ip);
        } catch (error) {
            logLine('warn', 'verifyToken failed', error);
            return null;
        }
        if (!result) return null;
        if (result && typeof result.then === 'function') {
            logLine('warn', 'verifyToken returned a Promise; sync auth expected');
            return null;
        }
        if (result.user && typeof result.user === 'object') return result.user;
        if (result.id !== undefined && result.id !== null) return result;
        const id = result.userId ?? result.user_id;
        if (id !== undefined && id !== null) {
            try {
                if (typeof auth.getUser === 'function') {
                    const fetched = auth.getUser(id);
                    if (fetched && typeof fetched.then !== 'function') {
                        if (fetched.user) return fetched.user;
                        if (fetched.id) return fetched;
                    }
                }
                if (d) {
                    const row = d.prepare('SELECT id, username, nickname, avatar, is_admin, banned_at, created_at FROM users WHERE id = ?').get(String(id));
                    if (row) return { ...row, isAdmin: Boolean(row.is_admin) };
                }
            } catch (error) {
                logLine('warn', 'token user lookup failed', error);
            }
        }
        return null;
    }

    function isAdminUser(user) {
        if (!user || typeof user !== 'object') return false;
        return user.isAdmin === true || user.isAdmin === 1
            || user.is_admin === true || user.is_admin === 1;
    }

    function userIdOf(user) {
        const id = user.id ?? user.userId ?? user.user_id;
        return id === undefined || id === null || id === '' ? null : String(id);
    }

    function getOnlineUserIds() {
        const set = new Set();
        try {
            let ids;
            if (typeof hk.getOnlineUserIds === 'function') ids = hook('getOnlineUserIds');
            else if (typeof hk.getOnlineUsers === 'function') ids = hook('getOnlineUsers');
            else if (typeof hk.getOnlineStats === 'function') {
                const stats = hook('getOnlineStats');
                if (stats && !(typeof stats.then === 'function')) {
                    if (Array.isArray(stats.onlineUserIds)) ids = stats.onlineUserIds;
                    else if (Array.isArray(stats.userIds)) ids = stats.userIds;
                    else if (stats.users instanceof Set) ids = stats.users;
                }
            }
            if (ids instanceof Set) {
                for (const id of ids) set.add(String(id));
            } else if (Array.isArray(ids)) {
                for (const item of ids) {
                    if (typeof item === 'string' || typeof item === 'number') set.add(String(item));
                    else if (item && typeof item === 'object') {
                        const id = item.id ?? item.userId ?? item.user_id;
                        if (id !== undefined && id !== null) set.add(String(id));
                    }
                }
            }
        } catch (error) {
            logLine('warn', 'getOnlineUserIds failed', error);
        }
        return set;
    }

    function isUserOnline(userId, onlineIds) {
        const id = String(userId);
        if (onlineIds && onlineIds.has(id)) return true;
        if (typeof hk.isOnline === 'function') {
            try {
                return Boolean(hook('isOnline', id));
            } catch {
                return false;
            }
        }
        return false;
    }

    function envAdminNames() {
        let list = [];
        if (Array.isArray(cfg.admins)) list = cfg.admins;
        else if (typeof cfg.admins === 'string') list = cfg.admins.split(',');
        return list.map((name) => String(name).trim().toLowerCase()).filter(Boolean);
    }

    function countActiveAdmins(excludeUserId = null) {
        try {
            const info = getTableInfo('users');
            const hasBannedAt = Boolean(info && info.columns.has('banned_at'));
            const where = ['is_admin = 1'];
            const params = [];
            if (hasBannedAt) where.push('banned_at IS NULL');
            if (excludeUserId !== null && excludeUserId !== undefined) {
                where.push('id != ?');
                params.push(String(excludeUserId));
            }
            const row = d.prepare(`SELECT COUNT(*) AS c FROM users WHERE ${where.join(' AND ')}`).get(...params);
            return Number(row && row.c ? row.c : 0);
        } catch {
            return 0;
        }
    }

    function isEnvAdminRow(row) {
        if (!row || !row.username) return false;
        return envAdminNames().includes(String(row.username).toLowerCase());
    }

    function isActiveAdminRow(row) {
        if (!row || !row.is_admin) return false;
        return row.banned_at === null || row.banned_at === undefined;
    }

    function isLastActiveAdminRow(row) {
        return isActiveAdminRow(row) && countActiveAdmins(row.id) < 1;
    }

    function isProtectedAdminRow(row) {
        return isEnvAdminRow(row) || isLastActiveAdminRow(row);
    }

    let transactionDepth = 0;

    function withTransaction(fn) {
        if (transactionDepth > 0) return fn();
        let started = false;
        try {
            d.exec('BEGIN IMMEDIATE');
            started = true;
        } catch {
            started = false;
        }
        transactionDepth += 1;
        try {
            const result = fn();
            if (started) d.exec('COMMIT');
            return result;
        } catch (error) {
            if (started) {
                try {
                    d.exec('ROLLBACK');
                } catch {
                    // ignore rollback failure
                }
            }
            throw error;
        } finally {
            transactionDepth = Math.max(0, transactionDepth - 1);
        }
    }

    function refreshUserRoomMemberships(userId) {
        const id = String(userId);
        if (rooms && typeof rooms.refreshMembersForUser === 'function') {
            try {
                const result = rooms.refreshMembersForUser(id);
                if (result && typeof result.then === 'function') logLine('warn', 'async rooms.refreshMembersForUser unsupported');
            } catch (error) {
                logLine('warn', 'rooms.refreshMembersForUser failed', error);
            }
            return;
        }
        if (!rooms || typeof rooms.broadcastRoomMembers !== 'function') return;
        try {
            if (!getTableInfo('rooms') || !getTableInfo('room_members')) return;
            const rows = d.prepare(
                'SELECT r.id FROM rooms r JOIN room_members m ON m.room_id = r.id WHERE m.user_id = ? AND r.closed_at IS NULL',
            ).all(id);
            for (const row of rows) {
                try {
                    rooms.broadcastRoomMembers(row.id);
                } catch (error) {
                    logLine('warn', 'rooms.broadcastRoomMembers failed', error);
                }
            }
        } catch (error) {
            logLine('warn', 'refreshUserRoomMemberships fallback failed', error);
        }
    }

    /**
     * Remove a user from all live rooms and clean related room state.
     * Prefers rooms.removeUserFromRooms (Agent A), falling back to kick/force-close + DB cleanup.
     */
    function cleanupUserFromRooms(userId, { reason = 'admin', adminId = null } = {}) {
        const id = String(userId);
        let handled = false;
        if (rooms && typeof rooms.removeUserFromRooms === 'function') {
            try {
                const result = rooms.removeUserFromRooms(id, { reason, adminId });
                if (result && typeof result.then === 'function') throw new Error('async removeUserFromRooms is not supported');
                if (result && result.ok === false) {
                    logLine('warn', `rooms.removeUserFromRooms returned ${result.error || 'error'}`);
                } else {
                    handled = true;
                }
            } catch (error) {
                logLine('warn', 'rooms.removeUserFromRooms failed; using fallback', error);
            }
        }
        if (!handled) {
            let memberships = [];
            try {
                memberships = d.prepare(
                    'SELECT r.id, r.host_id FROM rooms r JOIN room_members m ON m.room_id = r.id '
                    + 'WHERE m.user_id = ? AND r.closed_at IS NULL',
                ).all(id);
            } catch (error) {
                logLine('warn', 'lookup rooms for user cleanup failed', error);
            }
            const handledRooms = new Set();
            for (const roomRow of memberships) {
                const roomId = String(roomRow.id);
                if (!rooms || typeof rooms.kickMember !== 'function') continue;
                try {
                    let result = rooms.kickMember(roomId, id, { adminId, ban: false });
                    if (result && typeof result.then === 'function') throw new Error('async kickMember is not supported');
                    if (result && result.ok === false) {
                        logLine('warn', `rooms.kickMember failed during cleanup (${result.error || 'error'})`);
                        if (String(roomRow.host_id) === id && typeof rooms.forceCloseRoom === 'function') {
                            result = rooms.forceCloseRoom(roomId, { adminId, reason: 'host-left' });
                            if (result && typeof result.then === 'function') throw new Error('async forceCloseRoom is not supported');
                            if (!result || result.ok !== false) handledRooms.add(roomId);
                        }
                    } else {
                        handledRooms.add(roomId);
                    }
                } catch (error) {
                    logLine('warn', `rooms.kickMember threw during cleanup for ${roomId}`, error);
                }
            }
            try {
                const hosted = d.prepare('SELECT id FROM rooms WHERE host_id = ? AND closed_at IS NULL').all(id);
                for (const roomRow of hosted) {
                    const roomId = String(roomRow.id);
                    if (handledRooms.has(roomId)) continue;
                    if (!rooms || typeof rooms.forceCloseRoom !== 'function') continue;
                    try {
                        const result = rooms.forceCloseRoom(roomId, { adminId, reason: 'host-left' });
                        if (result && typeof result.then === 'function') throw new Error('async forceCloseRoom is not supported');
                    } catch (error) {
                        logLine('warn', `rooms.forceCloseRoom failed during cleanup for ${roomId}`, error);
                    }
                }
            } catch (error) {
                logLine('warn', 'lookup hosted rooms for user cleanup failed', error);
            }
            try {
                withTransaction(() => {
                    if (getTableInfo('room_members')) d.prepare('DELETE FROM room_members WHERE user_id = ?').run(id);
                    if (getTableInfo('room_mutes')) d.prepare('DELETE FROM room_mutes WHERE user_id = ?').run(id);
                    if (getTableInfo('listen_sessions')) {
                        d.prepare('UPDATE listen_sessions SET left_at = ? WHERE user_id = ? AND left_at IS NULL').run(Date.now(), id);
                    }
                });
            } catch (error) {
                logLine('warn', 'room state DB cleanup failed', error);
            }
        }
        refreshUserRoomMemberships(id);
    }

    function revokeSessions(userId) {
        const id = String(userId);
        let count = 0;
        for (const name of ['revokeSessions', 'revokeAllSessions']) {
            if (!auth || typeof auth[name] !== 'function') continue;
            try {
                const result = auth[name](id);
                if (result && typeof result.then !== 'function') {
                    if (typeof result === 'number') count = Math.max(count, result);
                    else count = Math.max(count, Number(result.count ?? result.revokedSessions ?? result.changes ?? 0) || 0);
                }
            } catch (error) {
                logLine('warn', `auth.${name} failed`, error);
            }
        }
        try {
            const result = d.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
            count = Math.max(count, Number(result && result.changes ? result.changes : 0));
        } catch (error) {
            logLine('warn', 'session revoke failed', error);
        }
        return count;
    }

    function updateUserPasswordHash(userId, passwordHash) {
        const info = getTableInfo('users');
        const hasUpdatedAt = Boolean(info && info.columns.has('updated_at'));
        if (hasUpdatedAt) {
            d.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(String(passwordHash), Date.now(), String(userId));
        } else {
            d.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(String(passwordHash), String(userId));
        }
    }

    function userExists(userId) {
        try {
            return Boolean(d.prepare('SELECT id FROM users WHERE id = ?').get(String(userId)));
        } catch {
            return false;
        }
    }

    function deleteUserRelatedRows(userId) {
        const id = String(userId);
        const userDeletes = [
            ['sessions', 'user_id = ?', [id]],
            ['friends', '(user_id = ? OR friend_id = ?)', [id, id]],
            ['friend_requests', '(from_id = ? OR to_id = ?)', [id, id]],
            ['user_blocks', '(user_id = ? OR blocked_id = ?)', [id, id]],
            ['room_members', 'user_id = ?', [id]],
            ['room_mutes', '(user_id = ? OR muted_by = ?)', [id, id]],
            ['room_bans', '(user_id = ? OR banned_by = ?)', [id, id]],
            ['join_requests', 'user_id = ?', [id]],
            ['room_invites', '(user_id = ? OR invited_by = ?)', [id, id]],
            ['room_queue', 'added_by = ?', [id]],
            ['room_favorites', 'added_by = ?', [id]],
            ['playlists', 'user_id = ?', [id]],
            ['direct_messages', '(sender_id = ? OR recipient_id = ?)', [id, id]],
            ['listen_sessions', 'user_id = ?', [id]],
            ['room_play_log', 'played_by = ?', [id]],
            ['room_messages', 'user_id = ?', [id]],
        ];
        withTransaction(() => {
            for (const [table, where, params] of userDeletes) {
                if (!getTableInfo(table)) continue;
                try {
                    d.prepare(`DELETE FROM ${table} WHERE ${where}`).run(...params);
                } catch (error) {
                    logLine('warn', `cleanup ${table} failed`, error);
                }
            }
        });
    }

    function directDeleteUser(userId) {
        const id = String(userId);
        withTransaction(() => {
            let hostedRooms = [];
            if (getTableInfo('rooms')) {
                try {
                    hostedRooms = d.prepare('SELECT id FROM rooms WHERE host_id = ?').all(id).map((row) => row.id);
                } catch (error) {
                    logLine('warn', 'lookup hosted rooms failed', error);
                }
            }
            const roomTables = [
                'room_members', 'room_mutes', 'room_bans', 'room_invites', 'join_requests',
                'room_queue', 'room_favorites', 'room_messages', 'listen_sessions', 'room_play_log',
            ];
            for (const roomId of hostedRooms) {
                for (const table of roomTables) {
                    if (!getTableInfo(table)) continue;
                    try {
                        d.prepare(`DELETE FROM ${table} WHERE room_id = ?`).run(roomId);
                    } catch (error) {
                        logLine('warn', `cleanup ${table} for room failed`, error);
                    }
                }
                if (getTableInfo('rooms')) {
                    try {
                        d.prepare('DELETE FROM rooms WHERE id = ?').run(roomId);
                    } catch (error) {
                        logLine('warn', 'cleanup room failed', error);
                    }
                }
            }
            deleteUserRelatedRows(id);
            d.prepare('DELETE FROM users WHERE id = ?').run(id);
        });
    }

    // ---- handlers: stats & users ----

    function handleStats() {
        const now = Date.now();
        const dayAgo = now - DAY_MS;
        const online = hook('getOnlineStats');
        const onlineStats = online && typeof online === 'object' ? online : {};
        let activeRooms = 0;
        let totalRooms = 0;
        let totalUsers = 0;
        let messages24h = 0;
        let dm24h = 0;
        try {
            activeRooms = Number(d.prepare('SELECT COUNT(*) AS c FROM rooms WHERE closed_at IS NULL').get().c || 0);
        } catch (error) {
            logLine('warn', 'stats activeRooms failed', error);
        }
        try {
            totalRooms = Number(d.prepare('SELECT COUNT(*) AS c FROM rooms').get().c || 0);
        } catch (error) {
            logLine('warn', 'stats totalRooms failed', error);
        }
        try {
            totalUsers = Number(d.prepare('SELECT COUNT(*) AS c FROM users').get().c || 0);
        } catch (error) {
            logLine('warn', 'stats totalUsers failed', error);
        }
        try {
            messages24h = Number(d.prepare('SELECT COUNT(*) AS c FROM room_messages WHERE created_at >= ?').get(dayAgo).c || 0);
        } catch (error) {
            logLine('warn', 'stats messages24h failed', error);
        }
        try {
            dm24h = Number(d.prepare('SELECT COUNT(*) AS c FROM direct_messages WHERE created_at >= ?').get(dayAgo).c || 0);
        } catch (error) {
            logLine('warn', 'stats dm24h failed', error);
        }
        return okResponse({
            stats: {
                onlineUsers: Number(onlineStats.onlineUsers ?? 0),
                connections: Number(onlineStats.connections ?? 0),
                activeRooms,
                totalRooms,
                totalUsers,
                messages24h,
                dm24h,
            },
            serverTime: now,
            version: SERVER_VERSION,
        });
    }

    function handleListUsers(query) {
        const search = String(query('query') || '').trim();
        const page = Math.max(1, toInt(query('page'), 1));
        const limit = clamp(toInt(query('limit'), 20), 1, 100);
        const where = search ? `WHERE (username LIKE ? ESCAPE '\\' OR nickname LIKE ? ESCAPE '\\')` : '';
        const params = search ? [likePattern(search), likePattern(search)] : [];
        let total = 0;
        let rows = [];
        try {
            total = Number(d.prepare(`SELECT COUNT(*) AS c FROM users ${where}`).get(...params).c || 0);
            rows = d.prepare(
                `SELECT id, username, nickname, avatar, is_admin, banned_at, created_at FROM users ${where} `
                + 'ORDER BY created_at DESC, id ASC LIMIT ? OFFSET ?',
            ).all(...params, limit, (page - 1) * limit);
        } catch (error) {
            logLine('error', 'list users failed', error);
            return errorResponse(500, 'invalid-arguments', 'list-users-failed');
        }
        const onlineIds = getOnlineUserIds();
        const users = rows.map((row) => ({ ...mapAdminUser(row), online: isUserOnline(row.id, onlineIds) }));
        return okResponse({ users, total, page, limit });
    }

    function handleUserDetail(id) {
        const row = getUserRow(id);
        if (!row) return errorResponse(404, 'not-found');
        let friendsCount = 0;
        let roomsCount = 0;
        let roomsHosted = 0;
        let historyCount = 0;
        try {
            const friendsInfo = getTableInfo('friends');
            if (friendsInfo && friendsInfo.columns.has('user_id')) {
                friendsCount = Number(d.prepare('SELECT COUNT(*) AS c FROM friends WHERE user_id = ?').get(row.id).c || 0);
            } else if (friendsInfo && friendsInfo.columns.has('requester_id')) {
                friendsCount = Number(d.prepare(
                    "SELECT COUNT(*) AS c FROM friends WHERE (requester_id = ? OR addressee_id = ?) "
                    + "AND LOWER(COALESCE(state, 'accepted')) NOT IN ('pending', 'rejected', 'declined', 'blocked', 'cancelled')",
                ).get(row.id, row.id).c || 0);
            }
        } catch (error) {
            logLine('warn', 'friendsCount failed', error);
        }
        try {
            roomsCount = Number(d.prepare('SELECT COUNT(*) AS c FROM room_members WHERE user_id = ?').get(row.id).c || 0);
        } catch (error) {
            logLine('warn', 'roomsCount failed', error);
        }
        try {
            roomsHosted = Number(d.prepare('SELECT COUNT(*) AS c FROM rooms WHERE host_id = ?').get(row.id).c || 0);
        } catch (error) {
            logLine('warn', 'roomsHosted failed', error);
        }
        try {
            historyCount = Number(d.prepare('SELECT COUNT(*) AS c FROM listen_sessions WHERE user_id = ?').get(row.id).c || 0);
        } catch (error) {
            logLine('warn', 'historyCount failed', error);
        }
        return okResponse({
            user: mapAdminUser(row),
            friendsCount,
            roomsCount,
            roomsHosted,
            historyCount,
        });
    }

    function handleBanUser(id, body, ctx) {
        const row = getUserRow(id);
        if (!row) return errorResponse(404, 'not-found');
        if (isProtectedAdminRow(row)) return errorResponse(400, 'admin-protected', 'cannot ban protected admin');
        const reason = normalizeOptionalString(body.reason, 200);
        if (reason === null) return errorResponse(400, 'invalid-arguments', 'invalid reason');
        const now = Date.now();
        try {
            const usersInfo = getTableInfo('users');
            const sets = ['banned_at = ?'];
            const params = [now];
            if (usersInfo && usersInfo.columns.has('ban_reason')) {
                sets.push('ban_reason = ?');
                params.push(reason || null);
            }
            if (usersInfo && usersInfo.columns.has('updated_at')) {
                sets.push('updated_at = ?');
                params.push(now);
            }
            d.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...params, row.id);
        } catch (error) {
            logLine('error', 'ban update failed', error);
            return errorResponse(500, 'invalid-arguments', 'ban-failed');
        }
        cleanupUserFromRooms(row.id, { reason: reason || 'banned', adminId: ctx.adminId });
        const revoked = revokeSessions(row.id);
        auditLog({
            adminId: ctx.adminId,
            action: 'user.ban',
            targetType: 'user',
            targetId: row.id,
            detail: { username: row.username, reason: reason || '', revokedSessions: revoked },
            ip: ctx.ip,
        });
        hook('disconnectUser', String(row.id), { kind: 'account.banned', ...(reason ? { reason } : {}) });
        const updated = getUserRow(row.id);
        return okResponse({ user: mapAdminUser(updated || { ...row, banned_at: row.banned_at || now }) });
    }

    function handleUnbanUser(id, ctx) {
        const row = getUserRow(id);
        if (!row) return errorResponse(404, 'not-found');
        try {
            const usersInfo = getTableInfo('users');
            const sets = ['banned_at = NULL'];
            const params = [];
            if (usersInfo && usersInfo.columns.has('ban_reason')) sets.push('ban_reason = NULL');
            if (usersInfo && usersInfo.columns.has('updated_at')) {
                sets.push('updated_at = ?');
                params.push(Date.now());
            }
            d.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...params, row.id);
        } catch (error) {
            logLine('error', 'unban update failed', error);
            return errorResponse(500, 'invalid-arguments', 'unban-failed');
        }
        auditLog({
            adminId: ctx.adminId,
            action: 'user.unban',
            targetType: 'user',
            targetId: row.id,
            detail: { username: row.username },
            ip: ctx.ip,
        });
        const updated = getUserRow(row.id);
        return okResponse({ user: mapAdminUser(updated || { ...row, banned_at: null }) });
    }

    function handleForceLogout(id, body, ctx) {
        const row = getUserRow(id);
        if (!row) return errorResponse(404, 'not-found');
        const reason = normalizeOptionalString(body.reason, 200);
        if (reason === null) return errorResponse(400, 'invalid-arguments', 'invalid reason');
        const revoked = revokeSessions(row.id);
        auditLog({
            adminId: ctx.adminId,
            action: 'user.force_logout',
            targetType: 'user',
            targetId: row.id,
            detail: { username: row.username, reason: reason || 'admin', revokedSessions: revoked },
            ip: ctx.ip,
        });
        hook('disconnectUser', String(row.id), { kind: 'force.logout', reason: reason || 'admin' });
        return okResponse({ revokedSessions: revoked });
    }

    function handleResetPassword(id, ctx) {
        const row = getUserRow(id);
        if (!row) return errorResponse(404, 'not-found');
        let tempPassword = generateTempPassword(TEMP_PASSWORD_LENGTH);
        const beforeHash = row.password_hash;
        try {
            let hash = '';
            if (auth && typeof auth.setPassword === 'function') {
                const result = auth.setPassword(row.id, tempPassword, { hashOnly: true });
                if (result && typeof result.then === 'function') throw new Error('async setPassword is not supported');
                if (result && typeof result === 'object' && result.ok === false) {
                    return errorResponse(400, result.error || 'invalid-arguments', result.message);
                }
                if (typeof result === 'string') hash = result;
                else if (result && typeof result === 'object') {
                    hash = result.hash ?? result.passwordHash ?? result.password_hash ?? '';
                }
            }
            if (!hash && auth && typeof auth.hashPassword === 'function') {
                const hashed = auth.hashPassword(tempPassword);
                if (typeof hashed === 'string') hash = hashed;
                else if (hashed) hash = hashed.hash ?? hashed.passwordHash ?? hashed.password_hash ?? '';
            }
            if (hash) {
                updateUserPasswordHash(row.id, hash);
            } else {
                const latest = getUserRow(row.id);
                if (!latest || latest.password_hash === beforeHash) {
                    if (auth && typeof auth.resetPassword === 'function') {
                        const resetResult = auth.resetPassword(row.id);
                        if (resetResult && resetResult.ok && typeof resetResult.password === 'string') {
                            tempPassword = resetResult.password;
                        } else {
                            throw new Error('password update did not take effect');
                        }
                    } else {
                        throw new Error('unable to hash temporary password');
                    }
                }
            }
        } catch (error) {
            logLine('error', 'reset password failed', error);
            return errorResponse(500, 'invalid-arguments', 'password-reset-failed');
        }
        const revoked = revokeSessions(row.id);
        auditLog({
            adminId: ctx.adminId,
            action: 'user.reset_password',
            targetType: 'user',
            targetId: row.id,
            detail: { username: row.username, revokedSessions: revoked },
            ip: ctx.ip,
        });
        hook('disconnectUser', String(row.id), { kind: 'force.logout', reason: 'password-reset' });
        return okResponse({ password: tempPassword });
    }

    function handleDeleteUser(id, ctx) {
        const row = getUserRow(id);
        if (!row) return errorResponse(404, 'not-found');
        if (isProtectedAdminRow(row)) return errorResponse(400, 'admin-protected', 'cannot delete protected admin');

        let hostedRooms = [];
        try {
            hostedRooms = d.prepare('SELECT id FROM rooms WHERE host_id = ? AND closed_at IS NULL').all(row.id);
        } catch (error) {
            logLine('warn', 'lookup open hosted rooms failed', error);
        }
        let closedRooms = 0;
        for (const roomRow of hostedRooms) {
            let closed = false;
            if (rooms && typeof rooms.forceCloseRoom === 'function') {
                try {
                    const result = rooms.forceCloseRoom(roomRow.id, { adminId: ctx.adminId, reason: 'user-deleted' });
                    if (result && typeof result.then === 'function') throw new Error('async forceCloseRoom is not supported');
                    if (!result || result.ok !== false) closed = true;
                } catch (error) {
                    logLine('warn', `forceCloseRoom failed for ${roomRow.id}`, error);
                }
            }
            if (!closed) {
                try {
                    const result = d.prepare(
                        'UPDATE rooms SET closed_at = ?, closed_by = ?, close_reason = ? WHERE id = ? AND closed_at IS NULL',
                    ).run(Date.now(), String(ctx.adminId), 'user-deleted', roomRow.id);
                    closed = Boolean(result && result.changes);
                    if (closed) broadcastRoom(roomRow.id, { kind: 'room.closed', roomId: roomRow.id, reason: 'user-deleted' });
                } catch (error) {
                    logLine('warn', `room close fallback failed for ${roomRow.id}`, error);
                }
            }
            if (closed) closedRooms += 1;
        }
        cleanupUserFromRooms(row.id, { reason: 'user-deleted', adminId: ctx.adminId });

        let deleted = false;
        if (auth && typeof auth.deleteUser === 'function') {
            try {
                const result = auth.deleteUser(row.id);
                if (result && typeof result.then === 'function') throw new Error('async deleteUser is not supported');
                if (result === false || (result && result.ok === false)) throw new Error((result && result.error) || 'deleteUser failed');
                deleted = true;
            } catch (error) {
                logLine('warn', 'auth.deleteUser failed; falling back to direct cleanup', error);
            }
        }
        if (!deleted || userExists(row.id)) {
            try {
                directDeleteUser(row.id);
            } catch (error) {
                logLine('error', 'direct delete user failed', error);
                return errorResponse(500, 'invalid-arguments', 'delete-failed');
            }
        } else {
            deleteUserRelatedRows(row.id);
        }
        auditLog({
            adminId: ctx.adminId,
            action: 'user.delete',
            targetType: 'user',
            targetId: row.id,
            detail: { username: row.username, closedRooms },
            ip: ctx.ip,
        });
        hook('disconnectUser', String(row.id), { kind: 'force.logout', reason: 'account-deleted' });
        return okResponse({ closedRooms });
    }

    function handleSetAdmin(id, body, ctx) {
        if (typeof body.isAdmin !== 'boolean') return errorResponse(400, 'invalid-arguments', 'isAdmin must be boolean');
        const row = getUserRow(id);
        if (!row) return errorResponse(404, 'not-found');
        const makeAdmin = body.isAdmin;
        const currently = Boolean(row.is_admin);
        if (!makeAdmin) {
            if (isProtectedAdminRow(row)) return errorResponse(400, 'admin-protected', 'cannot demote protected admin');
        }
        try {
            if (currently !== makeAdmin) {
                d.prepare('UPDATE users SET is_admin = ? WHERE id = ?').run(makeAdmin ? 1 : 0, row.id);
            }
        } catch (error) {
            logLine('error', 'set admin update failed', error);
            return errorResponse(500, 'invalid-arguments', 'set-admin-failed');
        }
        auditLog({
            adminId: ctx.adminId,
            action: makeAdmin ? 'user.set_admin' : 'user.unset_admin',
            targetType: 'user',
            targetId: row.id,
            detail: { username: row.username, isAdmin: makeAdmin },
            ip: ctx.ip,
        });
        const updated = getUserRow(row.id);
        return okResponse({ user: mapAdminUser(updated || { ...row, is_admin: makeAdmin ? 1 : 0 }) });
    }

    // ---- rooms ----

    function normalizeRoomStatus(value) {
        const status = String(value || '').trim().toLowerCase();
        if (!status) return 'all';
        if (status === 'active' || status === 'closed' || status === 'all') return status;
        return null;
    }

    function fallbackListRooms(status, search) {
        const where = [];
        const params = [];
        if (status === 'active') where.push('r.closed_at IS NULL');
        else if (status === 'closed') where.push('r.closed_at IS NOT NULL');
        if (search) {
            const pattern = likePattern(search);
            where.push(`(r.title LIKE ? ESCAPE '\\' OR r.code LIKE ? ESCAPE '\\' OR r.id LIKE ? ESCAPE '\\')`);
            params.push(pattern, pattern, pattern);
        }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const rows = d.prepare(
            'SELECT r.*, u.username AS host_username, u.nickname AS host_nickname, '
            + '(SELECT COUNT(*) FROM room_members m WHERE m.room_id = r.id) AS member_count '
            + `FROM rooms r LEFT JOIN users u ON u.id = r.host_id ${whereSql} `
            + 'ORDER BY r.created_at DESC LIMIT 500',
        ).all(...params);
        return rows.map((row) => mapAdminRoom(row));
    }

    function handleListRooms(query, statusRaw) {
        const status = normalizeRoomStatus(statusRaw);
        if (!status) return errorResponse(400, 'invalid-arguments', 'invalid status');
        const search = String(query('query') || '').trim();
        if (rooms && typeof rooms.listRooms === 'function') {
            try {
                const result = rooms.listRooms({ status, query: search });
                if (result && typeof result.then === 'function') throw new Error('async listRooms is not supported');
                if (Array.isArray(result)) return okResponse({ rooms: result });
                if (result && Array.isArray(result.rooms)) return okResponse({ rooms: result.rooms });
                if (result && result.ok === false) {
                    return errorResponse(statusForError(result.error), result.error || 'invalid-arguments', result.message);
                }
                if (result === null || result === undefined) return okResponse({ rooms: [] });
            } catch (error) {
                logLine('warn', 'rooms.listRooms failed; using DB fallback', error);
            }
        }
        try {
            return okResponse({ rooms: fallbackListRooms(status, search) });
        } catch (error) {
            logLine('error', 'list rooms failed', error);
            return errorResponse(500, 'invalid-arguments', 'list-rooms-failed');
        }
    }

    function fallbackRoomDetail(roomId) {
        const row = d.prepare(
            'SELECT r.*, u.username AS host_username, u.nickname AS host_nickname '
            + 'FROM rooms r LEFT JOIN users u ON u.id = r.host_id WHERE r.id = ?',
        ).get(String(roomId));
        if (!row) return null;
        const onlineIds = getOnlineUserIds();
        let mutedIds = new Set();
        try {
            mutedIds = new Set(d.prepare('SELECT user_id FROM room_mutes WHERE room_id = ?').all(row.id).map((item) => String(item.user_id)));
        } catch (error) {
            logLine('warn', 'room mutes lookup failed', error);
        }
        let members = [];
        try {
            members = d.prepare(
                'SELECT m.user_id, m.joined_at, u.username, u.nickname, u.avatar '
                + 'FROM room_members m LEFT JOIN users u ON u.id = m.user_id WHERE m.room_id = ? ORDER BY m.joined_at ASC',
            ).all(row.id).map((member) => ({
                id: member.user_id,
                username: member.username ?? '',
                nickname: member.nickname ?? '',
                avatar: member.avatar ?? null,
                online: isUserOnline(member.user_id, onlineIds),
                isHost: String(member.user_id) === String(row.host_id),
                muted: mutedIds.has(String(member.user_id)),
            }));
        } catch (error) {
            logLine('warn', 'room members lookup failed', error);
        }
        let queue = [];
        try {
            const queueInfo = getTableInfo('room_queue');
            const songCol = queueInfo && queueInfo.columns.has('song') ? 'song' : 'song_json';
            const hasAddedNickname = Boolean(queueInfo && queueInfo.columns.has('added_by_nickname'));
            const rows = hasAddedNickname
                ? d.prepare(
                    `SELECT q.id, q.position, q.${songCol} AS song_value, q.added_by, q.added_at, q.added_by_nickname AS added_nickname `
                    + 'FROM room_queue q WHERE q.room_id = ? ORDER BY q.position ASC, q.added_at ASC',
                ).all(row.id)
                : d.prepare(
                    `SELECT q.id, q.position, q.${songCol} AS song_value, q.added_by, q.added_at, u.nickname AS added_nickname `
                    + 'FROM room_queue q LEFT JOIN users u ON u.id = q.added_by WHERE q.room_id = ? ORDER BY q.position ASC, q.added_at ASC',
                ).all(row.id);
            queue = rows.map((item) => ({
                id: item.id,
                song: parseJsonSafe(item.song_value, null),
                addedBy: { id: item.added_by, nickname: item.added_nickname ?? '' },
                addedAt: item.added_at,
            }));
        } catch (error) {
            logLine('warn', 'room queue lookup failed', error);
        }
        let favorites = [];
        try {
            const favoritesInfo = getTableInfo('room_favorites');
            const songCol = favoritesInfo && favoritesInfo.columns.has('song') ? 'song' : 'song_json';
            const hasAddedNickname = Boolean(favoritesInfo && favoritesInfo.columns.has('added_by_nickname'));
            const rows = hasAddedNickname
                ? d.prepare(
                    `SELECT f.song_key, f.${songCol} AS song_value, f.added_by, f.added_at, f.added_by_nickname AS added_nickname `
                    + 'FROM room_favorites f WHERE f.room_id = ? ORDER BY f.added_at DESC',
                ).all(row.id)
                : d.prepare(
                    `SELECT f.song_key, f.${songCol} AS song_value, f.added_by, f.added_at, u.nickname AS added_nickname `
                    + 'FROM room_favorites f LEFT JOIN users u ON u.id = f.added_by WHERE f.room_id = ? ORDER BY f.added_at DESC',
                ).all(row.id);
            favorites = rows.map((item) => {
                const song = parseJsonSafe(item.song_value, null);
                return {
                    songKey: item.song_key || (song ? `${song.source}:${song.id}` : ''),
                    song,
                    addedBy: { id: item.added_by, nickname: item.added_nickname ?? '' },
                    addedAt: item.added_at,
                };
            });
        } catch (error) {
            logLine('warn', 'room favorites lookup failed', error);
        }
        let messages = [];
        try {
            const limit = LIMITS.SNAPSHOT_MESSAGES || 50;
            const messageInfo = getTableInfo('room_messages');
            const hasStoredNickname = Boolean(messageInfo && messageInfo.columns.has('nickname'));
            const rows = hasStoredNickname
                ? d.prepare(
                    'SELECT m.id, m.room_id, m.user_id, m.kind, m.text, m.created_at, m.deleted_at, '
                    + "CASE WHEN m.nickname != '' THEN m.nickname ELSE COALESCE(u.nickname, '') END AS display_nickname "
                    + 'FROM room_messages m LEFT JOIN users u ON u.id = m.user_id '
                    + 'WHERE m.room_id = ? AND m.deleted_at IS NULL ORDER BY m.created_at DESC LIMIT ?',
                ).all(row.id, limit)
                : d.prepare(
                    'SELECT m.id, m.room_id, m.user_id, m.kind, m.text, m.created_at, m.deleted_at, '
                    + "COALESCE(u.nickname, '') AS display_nickname "
                    + 'FROM room_messages m LEFT JOIN users u ON u.id = m.user_id '
                    + 'WHERE m.room_id = ? AND m.deleted_at IS NULL ORDER BY m.created_at DESC LIMIT ?',
                ).all(row.id, limit);
            messages = rows.reverse().map((message) => ({
                id: message.id,
                roomId: message.room_id,
                userId: message.user_id,
                nickname: message.display_nickname ?? '',
                kind: message.kind,
                text: message.text,
                createdAt: message.created_at,
            }));
        } catch (error) {
            logLine('warn', 'room messages lookup failed', error);
        }
        const room = mapAdminRoom(row, { memberCount: members.length });
        return { room, members, queue, favorites, playback: null, messages };
    }

    function handleRoomDetail(id) {
        if (rooms && typeof rooms.getRoomDetail === 'function') {
            try {
                const detail = rooms.getRoomDetail(id);
                if (detail && typeof detail.then === 'function') throw new Error('async getRoomDetail is not supported');
                if (detail && detail.ok === false) {
                    return errorResponse(statusForError(detail.error), detail.error || 'room-not-found', detail.message);
                }
                if (detail && typeof detail === 'object' && (detail.room || detail.members)) {
                    return okResponse({ ...detail });
                }
            } catch (error) {
                logLine('warn', 'rooms.getRoomDetail failed; using DB fallback', error);
            }
        }
        try {
            const detail = fallbackRoomDetail(id);
            if (!detail) return errorResponse(404, 'room-not-found');
            return okResponse(detail);
        } catch (error) {
            logLine('error', 'room detail failed', error);
            return errorResponse(500, 'invalid-arguments', 'room-detail-failed');
        }
    }

    function handleCloseRoom(roomId, body, ctx) {
        const reason = normalizeOptionalString(body.reason, 200);
        if (reason === null) return errorResponse(400, 'invalid-arguments', 'invalid reason');
        const finalReason = reason || 'admin';
        if (rooms && typeof rooms.forceCloseRoom === 'function') {
            try {
                const result = rooms.forceCloseRoom(roomId, { adminId: ctx.adminId, reason: finalReason });
                if (result && typeof result.then === 'function') throw new Error('async forceCloseRoom is not supported');
                if (result === false || (result && result.ok === false)) {
                    const error = (result && result.error) || 'room-not-found';
                    return errorResponse(statusForError(error), error, result && result.message);
                }
                auditLog({
                    adminId: ctx.adminId,
                    action: 'room.force_close',
                    targetType: 'room',
                    targetId: roomId,
                    detail: { reason: finalReason },
                    ip: ctx.ip,
                });
                return okResponse({});
            } catch (error) {
                logLine('warn', 'rooms.forceCloseRoom failed; using DB fallback', error);
            }
        }
        try {
            const row = d.prepare('SELECT id, closed_at FROM rooms WHERE id = ?').get(String(roomId));
            if (!row) return errorResponse(404, 'room-not-found');
            if (!row.closed_at) {
                d.prepare(
                    'UPDATE rooms SET closed_at = ?, closed_by = ?, close_reason = ? WHERE id = ? AND closed_at IS NULL',
                ).run(Date.now(), String(ctx.adminId), finalReason, row.id);
                broadcastRoom(row.id, { kind: 'room.closed', roomId: row.id, reason: finalReason });
            }
            auditLog({
                adminId: ctx.adminId,
                action: 'room.force_close',
                targetType: 'room',
                targetId: roomId,
                detail: { reason: finalReason },
                ip: ctx.ip,
            });
            return okResponse({});
        } catch (error) {
            logLine('error', 'close room failed', error);
            return errorResponse(500, 'invalid-arguments', 'close-room-failed');
        }
    }

    function handleKickMember(roomId, body, ctx) {
        const rawUserId = body.userId;
        const userId = typeof rawUserId === 'string' ? rawUserId.trim()
            : typeof rawUserId === 'number' ? String(rawUserId) : '';
        if (!userId) return errorResponse(400, 'invalid-arguments', 'userId is required');
        const ban = body.ban === true || body.ban === 1 || body.ban === 'true';
        if (!rooms || typeof rooms.kickMember !== 'function') {
            return errorResponse(500, 'invalid-arguments', 'rooms service unavailable');
        }
        try {
            const result = rooms.kickMember(roomId, userId, { adminId: ctx.adminId, ban });
            if (result && typeof result.then === 'function') throw new Error('async kickMember is not supported');
            if (result === false || (result && result.ok === false)) {
                const error = (result && result.error) || 'invalid-arguments';
                return errorResponse(statusForError(error), error, result && result.message);
            }
        } catch (error) {
            logLine('warn', 'rooms.kickMember failed', error);
            return errorResponse(500, 'invalid-arguments', 'kick-failed');
        }
        auditLog({
            adminId: ctx.adminId,
            action: ban ? 'room.ban' : 'room.kick',
            targetType: 'room',
            targetId: roomId,
            detail: { userId, ban },
            ip: ctx.ip,
        });
        return okResponse({});
    }

    function handleClearChat(roomId, ctx) {
        if (rooms && typeof rooms.clearChat === 'function') {
            try {
                const result = rooms.clearChat(roomId, { adminId: ctx.adminId });
                if (result && typeof result.then === 'function') throw new Error('async clearChat is not supported');
                if (result === false || (result && result.ok === false)) {
                    const error = (result && result.error) || 'room-not-found';
                    return errorResponse(statusForError(error), error, result && result.message);
                }
                auditLog({
                    adminId: ctx.adminId,
                    action: 'room.clear_chat',
                    targetType: 'room',
                    targetId: roomId,
                    detail: {},
                    ip: ctx.ip,
                });
                return okResponse({});
            } catch (error) {
                logLine('warn', 'rooms.clearChat failed; using DB fallback', error);
            }
        }
        try {
            const row = d.prepare('SELECT id FROM rooms WHERE id = ?').get(String(roomId));
            if (!row) return errorResponse(404, 'room-not-found');
            d.prepare('UPDATE room_messages SET deleted_at = ? WHERE room_id = ? AND deleted_at IS NULL').run(Date.now(), row.id);
            broadcastRoom(row.id, { kind: 'chat.clear', roomId: row.id });
            auditLog({
                adminId: ctx.adminId,
                action: 'room.clear_chat',
                targetType: 'room',
                targetId: roomId,
                detail: {},
                ip: ctx.ip,
            });
            return okResponse({});
        } catch (error) {
            logLine('error', 'clear chat failed', error);
            return errorResponse(500, 'invalid-arguments', 'clear-chat-failed');
        }
    }

    function handleSetRoomMaxMembers(roomId, body, ctx) {
        const maxMembers = Number(body.maxMembers);
        if (!Number.isInteger(maxMembers) || maxMembers < LIMITS.MAX_MEMBERS_MIN || maxMembers > LIMITS.MAX_MEMBERS_MAX) {
            return errorResponse(400, 'invalid-max-members', 'maxMembers must be an integer between 2 and 50');
        }
        if (!rooms || typeof rooms.setMaxMembers !== 'function') {
            return errorResponse(500, 'invalid-arguments', 'rooms service unavailable');
        }
        try {
            const result = rooms.setMaxMembers(roomId, maxMembers, { adminId: ctx.adminId });
            if (result && typeof result.then === 'function') throw new Error('async setMaxMembers is not supported');
            if (result === false || (result && result.ok === false)) {
                const error = (result && result.error) || 'invalid-arguments';
                return errorResponse(statusForError(error), error, result && result.message);
            }
        } catch (error) {
            logLine('warn', 'rooms.setMaxMembers failed', error);
            return errorResponse(500, 'invalid-arguments', 'set-max-members-failed');
        }
        auditLog({
            adminId: ctx.adminId,
            action: 'room.set_max_members',
            targetType: 'room',
            targetId: roomId,
            detail: { maxMembers },
            ip: ctx.ip,
        });
        return okResponse({ maxMembers });
    }

    // ---- messages ----

    function handleSearchMessages(query) {
        const type = String(query('type') || 'all').trim().toLowerCase();
        if (type !== 'all' && type !== 'chat' && type !== 'dm') {
            return errorResponse(400, 'invalid-arguments', 'invalid type');
        }
        const limit = clamp(toInt(query('limit'), 100), 1, 500);
        const search = String(query('query') || '').trim();
        const roomId = String(query('roomId') || query('room_id') || '').trim();
        const userId = String(query('userId') || query('user_id') || '').trim();
        const messages = [];

        if (type === 'chat' || type === 'all') {
            const where = ['m.deleted_at IS NULL'];
            const params = [];
            if (search) {
                where.push(`m.text LIKE ? ESCAPE '\\'`);
                params.push(likePattern(search));
            }
            if (roomId) {
                where.push('m.room_id = ?');
                params.push(roomId);
            }
            if (userId) {
                where.push('m.user_id = ?');
                params.push(userId);
            }
            try {
                const messagesInfo = getTableInfo('room_messages');
                const nicknameExpr = messagesInfo && messagesInfo.columns.has('nickname')
                    ? "COALESCE(NULLIF(m.nickname, ''), u.nickname) AS nickname"
                    : 'u.nickname AS nickname';
                const rows = d.prepare(
                    'SELECT m.id, m.room_id, m.user_id, m.kind, m.text, m.created_at, m.deleted_at, '
                    + `u.username AS username, ${nicknameExpr}, r.title AS room_title `
                    + 'FROM room_messages m LEFT JOIN users u ON u.id = m.user_id '
                    + 'LEFT JOIN rooms r ON r.id = m.room_id '
                    + `WHERE ${where.join(' AND ')} ORDER BY m.created_at DESC LIMIT ?`,
                ).all(...params, limit);
                for (const row of rows) {
                    messages.push({
                        type: 'chat',
                        id: row.id,
                        roomId: row.room_id,
                        roomTitle: row.room_title ?? '',
                        userId: row.user_id,
                        username: row.username ?? '',
                        nickname: row.nickname ?? '',
                        kind: row.kind,
                        text: row.text,
                        createdAt: row.created_at,
                        deletedAt: row.deleted_at ?? null,
                    });
                }
            } catch (error) {
                logLine('warn', 'chat message search failed', error);
            }
        }

        if (type === 'dm' || type === 'all') {
            const where = ['1 = 1'];
            const params = [];
            if (search) {
                where.push(`m.text LIKE ? ESCAPE '\\'`);
                params.push(likePattern(search));
            }
            if (userId) {
                where.push('(m.sender_id = ? OR m.recipient_id = ?)');
                params.push(userId, userId);
            }
            try {
                const rows = d.prepare(
                    'SELECT m.id, m.sender_id, m.recipient_id, m.text, m.created_at, m.read_at, '
                    + 'su.username AS sender_username, su.nickname AS sender_nickname, '
                    + 'ru.username AS recipient_username, ru.nickname AS recipient_nickname '
                    + 'FROM direct_messages m LEFT JOIN users su ON su.id = m.sender_id '
                    + 'LEFT JOIN users ru ON ru.id = m.recipient_id '
                    + `WHERE ${where.join(' AND ')} ORDER BY m.created_at DESC LIMIT ?`,
                ).all(...params, limit);
                for (const row of rows) {
                    messages.push({
                        type: 'dm',
                        id: row.id,
                        senderId: row.sender_id,
                        senderUsername: row.sender_username ?? '',
                        senderNickname: row.sender_nickname ?? '',
                        recipientId: row.recipient_id,
                        recipientUsername: row.recipient_username ?? '',
                        recipientNickname: row.recipient_nickname ?? '',
                        text: row.text,
                        createdAt: row.created_at,
                        readAt: row.read_at ?? null,
                    });
                }
            } catch (error) {
                logLine('warn', 'dm search failed', error);
            }
        }

        messages.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
        const limited = messages.slice(0, limit);
        return okResponse({ messages: limited, total: limited.length });
    }

    function handleDeleteMessage(messageId, query, ctx) {
        const type = String(query('type') || (ctx.body && ctx.body.type) || '').trim().toLowerCase();
        if (type !== 'chat' && type !== 'dm') return errorResponse(400, 'invalid-arguments', 'type must be chat or dm');
        if (type === 'chat') {
            let row;
            try {
                row = d.prepare(
                    'SELECT m.*, u.nickname AS user_nickname, u.username AS username '
                    + 'FROM room_messages m LEFT JOIN users u ON u.id = m.user_id WHERE m.id = ?',
                ).get(String(messageId));
            } catch (error) {
                logLine('error', 'chat message lookup failed', error);
                return errorResponse(500, 'invalid-arguments', 'message-lookup-failed');
            }
            if (!row) return errorResponse(404, 'not-found');
            const now = Date.now();
            if (!row.deleted_at) {
                try {
                    d.prepare('UPDATE room_messages SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL').run(now, row.id);
                } catch (error) {
                    logLine('error', 'chat message delete failed', error);
                    return errorResponse(500, 'invalid-arguments', 'message-delete-failed');
                }
                const nickname = typeof row.nickname === 'string' && row.nickname
                    ? row.nickname
                    : (row.user_nickname ?? row.username ?? '');
                broadcastRoom(row.room_id, {
                    kind: 'chat.message',
                    message: {
                        id: row.id,
                        roomId: row.room_id,
                        userId: row.user_id ?? null,
                        nickname,
                        kind: row.kind || 'user',
                        text: row.text,
                        createdAt: row.created_at,
                        deletedAt: now,
                    },
                });
            }
            auditLog({
                adminId: ctx.adminId,
                action: 'message.delete',
                targetType: 'message',
                targetId: row.id,
                detail: { roomId: row.room_id, userId: row.user_id },
                ip: ctx.ip,
            });
            return okResponse({});
        }
        let row;
        try {
            row = d.prepare('SELECT * FROM direct_messages WHERE id = ?').get(String(messageId));
        } catch (error) {
            logLine('error', 'dm lookup failed', error);
            return errorResponse(500, 'invalid-arguments', 'message-lookup-failed');
        }
        if (!row) return errorResponse(404, 'not-found');
        try {
            d.prepare('DELETE FROM direct_messages WHERE id = ?').run(row.id);
        } catch (error) {
            logLine('error', 'dm delete failed', error);
            return errorResponse(500, 'invalid-arguments', 'message-delete-failed');
        }
        auditLog({
            adminId: ctx.adminId,
            action: 'dm.delete',
            targetType: 'message',
            targetId: row.id,
            detail: { senderId: row.sender_id, recipientId: row.recipient_id },
            ip: ctx.ip,
        });
        return okResponse({});
    }

    // ---- avatars ----

    function handleListAvatars() {
        try {
            const rows = d.prepare(
                "SELECT id, username, nickname, avatar, created_at FROM users WHERE avatar IS NOT NULL AND avatar != '' ORDER BY created_at DESC",
            ).all();
            const avatars = rows.map((row) => ({
                id: row.id,
                userId: row.id,
                username: row.username,
                nickname: row.nickname ?? '',
                avatar: row.avatar,
                createdAt: row.created_at ?? null,
            }));
            return okResponse({ avatars });
        } catch (error) {
            logLine('error', 'list avatars failed', error);
            return errorResponse(500, 'invalid-arguments', 'list-avatars-failed');
        }
    }

    function removeAvatarFiles(userId, avatarValue) {
        const dir = path.resolve(resolveDataDir(), 'avatars');
        try {
            if (!fs.existsSync(dir)) return;
            const targets = new Set();
            const id = String(userId);
            if (typeof avatarValue === 'string' && avatarValue && !avatarValue.startsWith('data:')) {
                const base = path.basename(avatarValue.split('?')[0]);
                if (base && (base.startsWith(id) || base === id)) targets.add(base);
            }
            for (const name of fs.readdirSync(dir)) {
                if (name === id || name.startsWith(`${id}.`) || name.startsWith(`${id}_`) || name.startsWith(`${id}-`)) {
                    targets.add(name);
                }
            }
            for (const name of targets) {
                const target = path.resolve(dir, name);
                if (!target.startsWith(dir + path.sep)) continue;
                try {
                    fs.unlinkSync(target);
                } catch {
                    // missing file is fine
                }
            }
        } catch (error) {
            logLine('warn', 'remove avatar files failed', error);
        }
    }

    function handleDeleteAvatar(userId, ctx) {
        const row = getUserRow(userId);
        if (!row) return errorResponse(404, 'not-found');
        try {
            d.prepare('UPDATE users SET avatar = NULL WHERE id = ?').run(row.id);
        } catch (error) {
            try {
                d.prepare("UPDATE users SET avatar = '' WHERE id = ?").run(row.id);
            } catch (innerError) {
                logLine('error', 'clear avatar failed', innerError);
                return errorResponse(500, 'invalid-arguments', 'avatar-delete-failed');
            }
        }
        removeAvatarFiles(row.id, row.avatar);
        refreshUserRoomMemberships(row.id);
        auditLog({
            adminId: ctx.adminId,
            action: 'avatar.delete',
            targetType: 'user',
            targetId: row.id,
            detail: { username: row.username },
            ip: ctx.ip,
        });
        return okResponse({});
    }

    // ---- announcements ----

    function getAnnouncementSchema() {
        const info = getTableInfo('announcements');
        if (!info) return null;
        const { columns, rows } = info;
        const activeCol = ANNOUNCEMENT_ACTIVE_COLUMNS.find((name) => columns.has(name)) || null;
        const disabledAtCol = columns.has('disabled_at') ? 'disabled_at' : null;
        const expiresCol = columns.has('expires_at') ? 'expires_at' : null;
        const createdByCol = ANNOUNCEMENT_CREATOR_COLUMNS.find((name) => columns.has(name)) || null;
        const idRow = rows.find((row) => row.name === 'id');
        const autoId = Boolean(idRow && /int/i.test(String(idRow.type || '')) && Number(idRow.pk) === 1);
        return { columns, activeCol, disabledAtCol, expiresCol, createdByCol, autoId, hasId: Boolean(idRow) };
    }

    function mapAnnouncementRow(row, schema) {
        const now = Date.now();
        const storedActive = schema.activeCol ? Boolean(row[schema.activeCol]) : true;
        const disabled = schema.disabledAtCol ? row[schema.disabledAtCol] !== null && row[schema.disabledAtCol] !== undefined : false;
        const expiresAt = schema.expiresCol ? (row[schema.expiresCol] ?? null) : null;
        let active = storedActive && !disabled;
        if (expiresAt !== null && expiresAt !== undefined && Number(expiresAt) <= now) active = false;
        const item = {
            id: row.id,
            text: row.text,
            createdAt: row.created_at ?? null,
            expiresAt,
            active,
        };
        if (schema.createdByCol) item.createdBy = row[schema.createdByCol] ?? null;
        return item;
    }

    function listAnnouncements(includeInactive) {
        const schema = getAnnouncementSchema();
        if (!schema) return [];
        const rows = d.prepare('SELECT * FROM announcements ORDER BY created_at DESC LIMIT 500').all();
        const items = rows.map((row) => mapAnnouncementRow(row, schema));
        return includeInactive ? items : items.filter((item) => item.active);
    }

    function deactivateAnnouncements(schema) {
        const now = Date.now();
        let changes = 0;
        if (schema.activeCol) {
            try {
                const result = d.prepare(`UPDATE announcements SET ${schema.activeCol} = 0`).run();
                changes = Math.max(changes, Number(result && result.changes ? result.changes : 0));
            } catch (error) {
                logLine('warn', 'deactivate announcements (active) failed', error);
            }
        }
        if (schema.disabledAtCol) {
            try {
                d.prepare(`UPDATE announcements SET ${schema.disabledAtCol} = ? WHERE ${schema.disabledAtCol} IS NULL`).run(now);
            } catch (error) {
                logLine('warn', 'deactivate announcements (disabled_at) failed', error);
            }
        }
        if (!schema.activeCol && !schema.disabledAtCol) {
            try {
                const result = d.prepare('DELETE FROM announcements').run();
                changes = Math.max(changes, Number(result && result.changes ? result.changes : 0));
            } catch (error) {
                logLine('warn', 'deactivate announcements (delete) failed', error);
            }
        }
        return changes;
    }

    function handleListAnnouncements(query) {
        const includeInactive = ['1', 'true', 'yes'].includes(String(query('all') || '').toLowerCase())
            || ['1', 'true', 'yes'].includes(String(query('history') || '').toLowerCase());
        try {
            return okResponse({ announcements: listAnnouncements(includeInactive) });
        } catch (error) {
            logLine('error', 'list announcements failed', error);
            return errorResponse(500, 'invalid-arguments', 'list-announcements-failed');
        }
    }

    function handleCreateAnnouncement(body, ctx) {
        if (typeof body.text !== 'string') return errorResponse(400, 'invalid-arguments', 'text is required');
        const text = body.text.trim();
        if (!text || text.length > ANNOUNCEMENT_MAX) {
            return errorResponse(400, 'invalid-arguments', `text must be 1..${ANNOUNCEMENT_MAX} characters`);
        }
        let expiresAt = null;
        if (body.expiresAt !== undefined && body.expiresAt !== null && body.expiresAt !== '') {
            const parsed = parseTimestamp(body.expiresAt);
            if (parsed === undefined || !Number.isFinite(parsed)) {
                return errorResponse(400, 'invalid-arguments', 'invalid expiresAt');
            }
            expiresAt = parsed;
        }
        const schema = getAnnouncementSchema();
        if (!schema) {
            logLine('error', 'announcements table missing');
            return errorResponse(500, 'invalid-arguments', 'announcements-unavailable');
        }
        let announcement;
        try {
            deactivateAnnouncements(schema);
            const now = Date.now();
            const columns = ['text', 'created_at'];
            const values = [text, now];
            if (schema.expiresCol) {
                columns.push(schema.expiresCol);
                values.push(expiresAt);
            }
            if (schema.activeCol) {
                columns.push(schema.activeCol);
                values.push(1);
            }
            if (schema.createdByCol) {
                columns.push(schema.createdByCol);
                values.push(String(ctx.adminId));
            }
            if (schema.disabledAtCol) {
                columns.push(schema.disabledAtCol);
                values.push(null);
            }
            let row = null;
            if (schema.hasId && !schema.autoId) {
                const id = makeId('a');
                columns.unshift('id');
                values.unshift(id);
                d.prepare(
                    `INSERT INTO announcements (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
                ).run(...values);
                row = d.prepare('SELECT * FROM announcements WHERE id = ?').get(id);
            } else {
                const result = d.prepare(
                    `INSERT INTO announcements (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
                ).run(...values);
                const insertedId = result && result.lastInsertRowid !== undefined && result.lastInsertRowid !== null
                    ? Number(result.lastInsertRowid)
                    : null;
                if (insertedId !== null && schema.hasId) {
                    row = d.prepare('SELECT * FROM announcements WHERE id = ?').get(insertedId);
                }
            }
            announcement = row
                ? mapAnnouncementRow(row, schema)
                : { id: schema.hasId ? makeId('a') : null, text, createdAt: now, expiresAt, active: true };
        } catch (error) {
            logLine('error', 'create announcement failed', error);
            return errorResponse(500, 'invalid-arguments', 'create-announcement-failed');
        }
        broadcastAll({
            kind: 'announce',
            announcement: { id: announcement.id, text: announcement.text, createdAt: announcement.createdAt },
        });
        auditLog({
            adminId: ctx.adminId,
            action: 'announcement.create',
            targetType: 'announcement',
            targetId: announcement.id,
            detail: { text, expiresAt },
            ip: ctx.ip,
        });
        return okResponse({ announcement });
    }

    function handleDisableAnnouncement(body, ctx) {
        const schema = getAnnouncementSchema();
        if (!schema) return errorResponse(500, 'invalid-arguments', 'announcements-unavailable');
        let changes = 0;
        try {
            changes = deactivateAnnouncements(schema);
        } catch (error) {
            logLine('error', 'disable announcement failed', error);
            return errorResponse(500, 'invalid-arguments', 'disable-announcement-failed');
        }
        broadcastAll({ kind: 'announce', announcement: null });
        auditLog({
            adminId: ctx.adminId,
            action: 'announcement.disable',
            targetType: 'announcement',
            targetId: body && body.id ? body.id : 'active',
            detail: { deactivated: changes, id: body && body.id ? body.id : null },
            ip: ctx.ip,
        });
        return okResponse({});
    }

    // ---- config ----

    function normalizeSettingsObject(source) {
        const value = source && typeof source === 'object' ? source : {};
        const sensitiveWords = Array.isArray(value.sensitiveWords)
            ? value.sensitiveWords
                .filter((item) => item && typeof item === 'object' && typeof item.word === 'string')
                .map((item) => ({ word: item.word, action: item.action === 'mask' ? 'mask' : 'block' }))
            : [];
        const result = {
            registrationOpen: value.registrationOpen !== undefined ? Boolean(value.registrationOpen) : DEFAULT_SETTINGS.registrationOpen,
            defaultMaxMembers: Number.isInteger(Number(value.defaultMaxMembers))
                ? Number(value.defaultMaxMembers)
                : DEFAULT_SETTINGS.defaultMaxMembers,
            defaultAllowMemberPlayback: value.defaultAllowMemberPlayback !== undefined
                ? Boolean(value.defaultAllowMemberPlayback)
                : DEFAULT_SETTINGS.defaultAllowMemberPlayback,
            defaultAllowMemberQueue: value.defaultAllowMemberQueue !== undefined
                ? Boolean(value.defaultAllowMemberQueue)
                : DEFAULT_SETTINGS.defaultAllowMemberQueue,
            defaultIsPublic: value.defaultIsPublic !== undefined ? Boolean(value.defaultIsPublic) : DEFAULT_SETTINGS.defaultIsPublic,
            sensitiveWords,
        };
        for (const key of POLICY_DOC_KEYS) {
            result[key] = normalizePolicyDoc(value[key], POLICY_DOC_SPECS[key].defaults);
            result[`${key}UpdatedAt`] = normalizePolicyUpdatedAt(value[`${key}UpdatedAt`]);
        }
        return result;
    }

    function readSettingsObject() {
        if (settings && typeof settings.get === 'function') {
            try {
                const value = settings.get();
                if (value && typeof value === 'object' && typeof value.then !== 'function') {
                    return normalizeSettingsObject(value);
                }
            } catch (error) {
                logLine('warn', 'settings.get failed; reading DB fallback', error);
            }
        }
        try {
            const row = d.prepare("SELECT value FROM settings WHERE key = 'server_config'").get();
            if (row && typeof row.value === 'string') {
                return normalizeSettingsObject({ ...DEFAULT_SETTINGS, ...JSON.parse(row.value) });
            }
        } catch (error) {
            logLine('warn', 'read settings fallback failed', error);
        }
        return normalizeSettingsObject({ ...DEFAULT_SETTINGS });
    }

    function readSettingsUpdatedAt() {
        try {
            const info = getTableInfo('settings');
            if (!info || !info.columns.has('updated_at')) return null;
            const row = d.prepare("SELECT updated_at FROM settings WHERE key = 'server_config'").get();
            const value = row ? Number(row.updated_at) : NaN;
            return Number.isFinite(value) && value > 0 ? value : null;
        } catch {
            return null;
        }
    }

    function configView() {
        const value = readSettingsObject();
        const adminIps = Array.isArray(cfg.adminIps)
            ? cfg.adminIps.slice()
            : typeof cfg.adminIps === 'string'
                ? cfg.adminIps.split(',').map((item) => item.trim()).filter(Boolean)
                : [];
        const admins = Array.isArray(cfg.admins)
            ? cfg.admins.slice()
            : typeof cfg.admins === 'string'
                ? cfg.admins.split(',').map((item) => item.trim()).filter(Boolean)
                : [];
        const updatedAt = readSettingsUpdatedAt();
        return {
            ...value,
            adminIps,
            admins,
            publicUrl: cfg.publicUrl || '',
            ...(updatedAt !== null ? { configUpdatedAt: updatedAt } : {}),
        };
    }

    function configResponse() {
        const view = configView();
        return { config: view, ...view };
    }

    function persistSettingsPatch(patch) {
        if (settings && typeof settings.update === 'function') {
            const result = settings.update(patch);
            if (result && typeof result.then === 'function') throw new Error('async settings.update is not supported');
            if (result && result.ok === false) {
                const error = new Error(result.message || result.error || 'settings update failed');
                error.code = result.error || 'invalid-arguments';
                throw error;
            }
            return;
        }
        const current = readSettingsObject();
        const merged = { ...current, ...patch };
        for (const key of POLICY_DOC_KEYS) {
            const docPatch = patch[key];
            if (!docPatch) continue;
            // per-language merge: a partial patch (e.g. {zh}) must not drop the other language
            const mergedDoc = { ...current[key], ...docPatch };
            for (const lang of ['zh', 'en']) {
                // an empty string resets that language back to the built-in default text
                if (docPatch[lang] === '' && typeof POLICY_DOC_SPECS[key].defaults[lang] === 'string') {
                    mergedDoc[lang] = POLICY_DOC_SPECS[key].defaults[lang];
                }
            }
            merged[key] = mergedDoc;
            // stamp the matching timestamp when the content actually changed,
            // mirroring the settings module's update semantics
            if (mergedDoc.zh !== current[key].zh || mergedDoc.en !== current[key].en) {
                merged[`${key}UpdatedAt`] = Date.now();
            }
        }
        const settingsInfo = getTableInfo('settings');
        if (settingsInfo && settingsInfo.columns.has('updated_at')) {
            const now = Date.now();
            d.prepare(
                "INSERT INTO settings (key, value, updated_at) VALUES ('server_config', ?, ?) "
                + 'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
            ).run(JSON.stringify(merged), now);
        } else {
            d.prepare(
                "INSERT INTO settings (key, value) VALUES ('server_config', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            ).run(JSON.stringify(merged));
        }
    }

    function handlePatchConfig(body, ctx) {
        const patch = {};
        const has = (key) => Object.prototype.hasOwnProperty.call(body, key);
        if (has('registrationOpen')) {
            if (typeof body.registrationOpen !== 'boolean') {
                return errorResponse(400, 'invalid-arguments', 'registrationOpen must be a boolean');
            }
            patch.registrationOpen = body.registrationOpen;
        }
        if (has('defaultMaxMembers')) {
            const maxMembers = Number(body.defaultMaxMembers);
            if (!Number.isInteger(maxMembers) || maxMembers < LIMITS.MAX_MEMBERS_MIN || maxMembers > LIMITS.MAX_MEMBERS_MAX) {
                return errorResponse(400, 'invalid-max-members', 'defaultMaxMembers must be an integer between 2 and 50');
            }
            patch.defaultMaxMembers = maxMembers;
        }
        for (const key of ['defaultAllowMemberPlayback', 'defaultAllowMemberQueue', 'defaultIsPublic']) {
            if (!has(key)) continue;
            if (typeof body[key] !== 'boolean') {
                return errorResponse(400, 'invalid-arguments', `${key} must be a boolean`);
            }
            patch[key] = body[key];
        }
        if (has('sensitiveWords')) {
            if (!Array.isArray(body.sensitiveWords)) {
                return errorResponse(400, 'invalid-arguments', 'sensitiveWords must be an array');
            }
            if (body.sensitiveWords.length > 2000) {
                return errorResponse(400, 'invalid-arguments', 'too many sensitive words');
            }
            const normalized = [];
            for (const entry of body.sensitiveWords) {
                if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                    return errorResponse(400, 'invalid-arguments', 'invalid sensitive word entry');
                }
                if (typeof entry.word !== 'string') {
                    return errorResponse(400, 'invalid-arguments', 'invalid sensitive word');
                }
                const word = entry.word.trim();
                if (!word || word.length > 100) {
                    return errorResponse(400, 'invalid-arguments', 'sensitive word must be 1..100 characters');
                }
                if (!SENSITIVE_ACTIONS.includes(entry.action)) {
                    return errorResponse(400, 'invalid-arguments', 'invalid sensitive word action');
                }
                normalized.push({ word, action: entry.action });
            }
            patch.sensitiveWords = normalized;
        }
        for (const key of POLICY_DOC_KEYS) {
            if (!has(key)) continue;
            const parsed = parsePolicyDocPatch(key, body[key]);
            if (parsed.error) return parsed.error;
            if (parsed.value) patch[key] = parsed.value;
        }
        const keys = Object.keys(patch);
        if (!keys.length) return okResponse(configResponse());
        try {
            persistSettingsPatch(patch);
        } catch (error) {
            logLine('error', 'settings update failed', error);
            const code = typeof error.code === 'string' && error.code ? error.code : 'invalid-arguments';
            return errorResponse(400, code, error.message ? String(error.message) : 'settings update failed');
        }
        const sensitiveOnly = keys.length === 1 && keys[0] === 'sensitiveWords';
        const detail = { fields: keys };
        if (patch.sensitiveWords) detail.sensitiveWordsCount = patch.sensitiveWords.length;
        auditLog({
            adminId: ctx.adminId,
            action: sensitiveOnly ? 'sensitive.update' : 'config.update',
            targetType: 'config',
            targetId: 'server_config',
            detail,
            ip: ctx.ip,
        });
        return okResponse(configResponse());
    }

    // ---- logs & audit ----

    function handleLogs(query) {
        const limit = clamp(toInt(query('limit'), 100), 1, 1000);
        const raw = hook('getRecentLogs', limit);
        let logs = [];
        if (Array.isArray(raw)) {
            logs = raw.slice(0, limit).map((item) => {
                if (typeof item === 'string') return item;
                try {
                    return JSON.stringify(item);
                } catch {
                    return String(item);
                }
            });
        }
        return okResponse({ logs });
    }

    function handleAudit(query) {
        const limit = clamp(toInt(query('limit'), 100), 1, 1000);
        const action = String(query('action') || '').trim();
        const adminId = String(query('adminId') || query('admin_id') || '').trim();
        const entries = auditList({
            limit,
            ...(action ? { action } : {}),
            ...(adminId ? { adminId } : {}),
        });
        const list = Array.isArray(entries) ? entries : [];
        return okResponse({ entries: list, audit: list });
    }

    // ---- banned IPs ----

    function insertBannedIp(cidr, reason, expiresAt) {
        const info = getTableInfo('banned_ips');
        const idRow = info ? info.rows.find((row) => row.name === 'id') : null;
        const autoId = Boolean(idRow && /int/i.test(String(idRow.type || '')) && Number(idRow.pk) === 1);
        const hasId = Boolean(idRow);
        const now = Date.now();
        if (hasId && !autoId) {
            const id = makeId('ip');
            d.prepare(
                'INSERT INTO banned_ips (id, cidr, reason, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
            ).run(id, cidr, reason, now, expiresAt);
            return { id, cidr, reason, createdAt: now, expiresAt };
        }
        const result = d.prepare(
            'INSERT INTO banned_ips (cidr, reason, created_at, expires_at) VALUES (?, ?, ?, ?)',
        ).run(cidr, reason, now, expiresAt);
        const id = result && result.lastInsertRowid !== undefined && result.lastInsertRowid !== null
            ? Number(result.lastInsertRowid)
            : null;
        return { id, cidr, reason, createdAt: now, expiresAt };
    }

    function handleListIps() {
        try {
            const now = Date.now();
            const rows = d.prepare(
                'SELECT id, cidr, reason, created_at, expires_at FROM banned_ips ORDER BY created_at DESC LIMIT 1000',
            ).all();
            const ips = rows.map((row) => {
                const expiresAt = row.expires_at ?? null;
                return {
                    id: row.id,
                    cidr: row.cidr,
                    reason: row.reason ?? '',
                    createdAt: row.created_at ?? null,
                    expiresAt,
                    active: expiresAt === null || expiresAt === undefined || Number(expiresAt) > now,
                };
            });
            return okResponse({ ips });
        } catch (error) {
            logLine('error', 'list ips failed', error);
            return errorResponse(500, 'invalid-arguments', 'list-ips-failed');
        }
    }

    function disconnectClientsForIp(cidr) {
        if (typeof hk.disconnectIp === 'function') {
            hook('disconnectIp', cidr);
            return;
        }
        // Best-effort fallback when the server does not provide hooks.disconnectIp.
        try {
            const sessionsInfo = getTableInfo('sessions');
            if (!sessionsInfo || !sessionsInfo.columns.has('ip')) return;
            const rows = d.prepare("SELECT DISTINCT user_id, ip FROM sessions WHERE ip IS NOT NULL AND ip != ''").all();
            const userIds = new Set();
            for (const row of rows) {
                if (ipMatchesEntry(row.ip, cidr)) userIds.add(String(row.user_id));
            }
            for (const userId of userIds) {
                hook('disconnectUser', userId, { kind: 'force.logout', reason: 'ip-banned' });
            }
        } catch (error) {
            logLine('warn', 'disconnect sessions for banned ip failed', error);
        }
    }

    function handleAddIp(body, ctx) {
        if (typeof body.cidr !== 'string') return errorResponse(400, 'invalid-arguments', 'cidr is required');
        const cidr = body.cidr.trim();
        const parsedCidr = parseIpCidr(cidr);
        if (!parsedCidr) return errorResponse(400, 'invalid-arguments', 'invalid ip or cidr');
        const storedCidr = formatIpCidr(parsedCidr);
        const reason = normalizeOptionalString(body.reason, 200);
        if (reason === null) return errorResponse(400, 'invalid-arguments', 'invalid reason');
        let expiresAt = null;
        if (body.expiresAt !== undefined && body.expiresAt !== null && body.expiresAt !== '') {
            const parsed = parseTimestamp(body.expiresAt);
            if (parsed === undefined || !Number.isFinite(parsed)) {
                return errorResponse(400, 'invalid-arguments', 'invalid expiresAt');
            }
            expiresAt = parsed;
        }
        try {
            const ip = insertBannedIp(storedCidr, reason, expiresAt);
            auditLog({
                adminId: ctx.adminId,
                action: 'ip.ban',
                targetType: 'ip',
                targetId: ip.id,
                detail: { cidr: storedCidr, reason, expiresAt },
                ip: ctx.ip,
            });
            disconnectClientsForIp(storedCidr);
            return okResponse({ ip, id: ip.id });
        } catch (error) {
            logLine('error', 'add banned ip failed', error);
            return errorResponse(500, 'invalid-arguments', 'add-ip-failed');
        }
    }

    function handleDeleteIp(ipId, ctx) {
        let row;
        try {
            row = d.prepare('SELECT * FROM banned_ips WHERE id = ?').get(String(ipId));
        } catch (error) {
            logLine('error', 'lookup banned ip failed', error);
            return errorResponse(500, 'invalid-arguments', 'delete-ip-failed');
        }
        if (!row) return errorResponse(404, 'not-found');
        try {
            d.prepare('DELETE FROM banned_ips WHERE id = ?').run(row.id);
        } catch (error) {
            logLine('error', 'delete banned ip failed', error);
            return errorResponse(500, 'invalid-arguments', 'delete-ip-failed');
        }
        auditLog({
            adminId: ctx.adminId,
            action: 'ip.unban',
            targetType: 'ip',
            targetId: row.id,
            detail: { cidr: row.cidr, reason: row.reason ?? '' },
            ip: ctx.ip,
        });
        return okResponse({});
    }

    // ---- backups ----

    function backupsDir() {
        return path.resolve(resolveDataDir(), 'backups');
    }

    function handleCreateBackup(ctx) {
        const dir = backupsDir();
        let target;
        let name;
        try {
            fs.mkdirSync(dir, { recursive: true });
            const now = Date.now();
            const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
            name = `canopy-${stamp}.sqlite`;
            target = path.join(dir, name);
            let counter = 1;
            while (fs.existsSync(target)) {
                name = `canopy-${stamp}-${counter}.sqlite`;
                target = path.join(dir, name);
                counter += 1;
            }
        } catch (error) {
            logLine('error', 'prepare backup failed', error);
            return errorResponse(500, 'invalid-arguments', 'backup-failed');
        }
        try {
            if (!d || typeof d.exec !== 'function') throw new Error('database does not support exec');
            const escaped = target.replace(/'/g, "''");
            d.exec(`VACUUM INTO '${escaped}'`);
            const stats = fs.statSync(target);
            const createdAt = Date.now();
            auditLog({
                adminId: ctx.adminId,
                action: 'backup.create',
                targetType: 'backup',
                targetId: name,
                detail: { size: stats.size },
                ip: ctx.ip,
            });
            return okResponse({ name, size: stats.size, createdAt });
        } catch (error) {
            logLine('error', 'backup failed', error);
            try {
                if (fs.existsSync(target)) fs.unlinkSync(target);
            } catch {
                // ignore cleanup failure
            }
            return errorResponse(500, 'invalid-arguments', 'backup-failed');
        }
    }

    function listBackupFiles() {
        const dir = backupsDir();
        let names = [];
        try {
            if (!fs.existsSync(dir)) return [];
            names = fs.readdirSync(dir).filter((name) => BACKUP_NAME_PATTERN.test(name));
        } catch (error) {
            logLine('warn', 'read backups dir failed', error);
            return [];
        }
        const backups = [];
        for (const name of names) {
            try {
                const stats = fs.statSync(path.join(dir, name));
                backups.push({ name, size: stats.size, createdAt: Math.floor(stats.mtimeMs) });
            } catch {
                // skip vanished file
            }
        }
        backups.sort((a, b) => b.createdAt - a.createdAt || b.name.localeCompare(a.name));
        return backups;
    }

    function handleListBackups() {
        return okResponse({ backups: listBackupFiles() });
    }

    function handleGetBackup(rawName) {
        let name = String(rawName || '');
        try {
            name = decodeURIComponent(name);
        } catch {
            // keep as-is
        }
        if (name !== path.basename(name) || /[\\/]/.test(name) || name.includes('..')) {
            return errorResponse(400, 'invalid-arguments', 'invalid backup name');
        }
        if (!BACKUP_NAME_PATTERN.test(name)) return errorResponse(404, 'not-found');
        const dir = backupsDir();
        const target = path.resolve(dir, name);
        if (!target.startsWith(dir + path.sep)) return errorResponse(400, 'invalid-arguments', 'invalid backup name');
        let buffer;
        try {
            buffer = fs.readFileSync(target);
        } catch (error) {
            if (error && error.code === 'ENOENT') return errorResponse(404, 'not-found');
            logLine('error', 'read backup failed', error);
            return errorResponse(500, 'invalid-arguments', 'backup-read-failed');
        }
        return {
            status: 200,
            headers: {
                'Content-Type': 'application/octet-stream',
                'Content-Length': String(buffer.length),
                'Content-Disposition': `attachment; filename="${name}"`,
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
            },
            body: buffer,
        };
    }

    // ---- export ----

    function buildExportRows(type) {
        if (type === 'users') {
            return d.prepare(
                'SELECT id, username, nickname, avatar, is_admin, banned_at, created_at FROM users ORDER BY created_at ASC LIMIT ?',
            ).all(EXPORT_LIMIT).map((row) => ({
                id: row.id,
                username: row.username,
                nickname: row.nickname ?? '',
                avatar: row.avatar ?? null,
                isAdmin: Boolean(row.is_admin),
                bannedAt: row.banned_at ?? null,
                createdAt: row.created_at ?? null,
            }));
        }
        if (type === 'rooms') {
            return d.prepare(
                'SELECT r.id, r.code, r.host_id, u.username AS host_username, u.nickname AS host_nickname, '
                + 'r.title, r.is_public, r.friends_only, r.require_approval, r.max_members, '
                + 'r.allow_member_playback, r.allow_member_queue, r.announcement, r.description, '
                + 'r.theme_color, r.slow_mode_sec, r.created_at, r.closed_at, r.closed_by, r.close_reason '
                + 'FROM rooms r LEFT JOIN users u ON u.id = r.host_id ORDER BY r.created_at ASC LIMIT ?',
            ).all(EXPORT_LIMIT).map((row) => ({
                id: row.id,
                code: row.code,
                hostId: row.host_id,
                hostUsername: row.host_username ?? '',
                hostNickname: row.host_nickname ?? '',
                title: row.title,
                isPublic: Boolean(row.is_public),
                friendsOnly: Boolean(row.friends_only),
                requireApproval: Boolean(row.require_approval),
                maxMembers: row.max_members,
                allowMemberPlayback: Boolean(row.allow_member_playback),
                allowMemberQueue: Boolean(row.allow_member_queue),
                announcement: row.announcement ?? '',
                description: row.description ?? '',
                themeColor: row.theme_color ?? '',
                slowModeSec: row.slow_mode_sec ?? 0,
                createdAt: row.created_at ?? null,
                closedAt: row.closed_at ?? null,
                closedBy: row.closed_by ?? null,
                closeReason: row.close_reason ?? null,
            }));
        }
        if (type === 'messages') {
            const chatRows = d.prepare(
                'SELECT id, room_id, user_id, text, created_at, deleted_at FROM room_messages ORDER BY created_at ASC LIMIT ?',
            ).all(EXPORT_LIMIT);
            const dmRows = d.prepare(
                'SELECT id, sender_id, recipient_id, text, created_at, read_at FROM direct_messages ORDER BY created_at ASC LIMIT ?',
            ).all(EXPORT_LIMIT);
            const rows = [
                ...chatRows.map((row) => ({
                    type: 'chat',
                    id: row.id,
                    roomId: row.room_id,
                    userId: row.user_id,
                    senderId: null,
                    recipientId: null,
                    text: row.text,
                    createdAt: row.created_at,
                    deletedAt: row.deleted_at ?? null,
                    readAt: null,
                })),
                ...dmRows.map((row) => ({
                    type: 'dm',
                    id: row.id,
                    roomId: null,
                    userId: null,
                    senderId: row.sender_id,
                    recipientId: row.recipient_id,
                    text: row.text,
                    createdAt: row.created_at,
                    deletedAt: null,
                    readAt: row.read_at ?? null,
                })),
            ];
            rows.sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
            return rows;
        }
        if (type === 'audit') {
            return d.prepare('SELECT * FROM admin_audit ORDER BY created_at ASC LIMIT ?').all(EXPORT_LIMIT).map((row) => {
                const rawDetail = row.detail ?? row.detail_json ?? row.detail_text ?? '';
                let detail = {};
                try {
                    detail = rawDetail ? JSON.parse(rawDetail) : {};
                } catch {
                    detail = { raw: rawDetail };
                }
                return {
                    id: row.id,
                    adminId: row.admin_id ?? null,
                    action: row.action,
                    targetType: row.target_type ?? null,
                    targetId: row.target_id ?? null,
                    detail,
                    ip: row.ip ?? null,
                    createdAt: row.created_at ?? null,
                };
            });
        }
        if (type === 'listen') {
            return d.prepare(
                'SELECT s.id, s.room_id, r.title AS room_title, s.user_id, u.username, u.nickname, s.joined_at, s.left_at '
                + 'FROM listen_sessions s LEFT JOIN rooms r ON r.id = s.room_id LEFT JOIN users u ON u.id = s.user_id '
                + 'ORDER BY s.joined_at ASC LIMIT ?',
            ).all(EXPORT_LIMIT).map((row) => ({
                id: row.id,
                roomId: row.room_id,
                roomTitle: row.room_title ?? '',
                userId: row.user_id,
                username: row.username ?? '',
                nickname: row.nickname ?? '',
                joinedAt: row.joined_at ?? null,
                leftAt: row.left_at ?? null,
            }));
        }
        return [];
    }

    function handleExport(query) {
        const type = String(query('type') || '').trim().toLowerCase();
        if (!EXPORT_HEADERS[type]) return errorResponse(400, 'invalid-arguments', 'invalid export type');
        const format = String(query('format') || 'json').trim().toLowerCase();
        if (format !== 'json' && format !== 'csv') return errorResponse(400, 'invalid-arguments', 'invalid export format');
        let rows;
        try {
            rows = buildExportRows(type);
        } catch (error) {
            logLine('error', `export ${type} failed`, error);
            return errorResponse(500, 'invalid-arguments', 'export-failed');
        }
        const now = Date.now();
        if (format === 'json') {
            return {
                status: 200,
                headers: {
                    'Content-Type': JSON_CONTENT_TYPE,
                    'Cache-Control': 'no-store',
                    'Content-Disposition': `attachment; filename="canopy-export-${type}-${now}.json"`,
                },
                body: { ok: true, type, format: 'json', exportedAt: now, rows },
            };
        }
        const csv = buildCsv(type, rows);
        return {
            status: 200,
            headers: {
                'Content-Type': 'text/csv; charset=utf-8',
                'Cache-Control': 'no-store',
                'Content-Disposition': `attachment; filename="canopy-export-${type}-${now}.csv"`,
            },
            body: csv,
        };
    }

    // ---- dispatch ----

    function dispatch(r, method, ctx) {
        const query = ctx.query;
        if (r.length === 1 && r[0] === 'stats') return method === 'GET' ? handleStats() : methodNotAllowed();
        if (r.length === 1 && r[0] === 'users') return method === 'GET' ? handleListUsers(query) : methodNotAllowed();
        if (r.length === 2 && r[0] === 'users') {
            if (method === 'GET') return handleUserDetail(r[1]);
            if (method === 'DELETE') return handleDeleteUser(r[1], ctx);
            return methodNotAllowed();
        }
        if (r.length === 3 && r[0] === 'users') {
            if (method !== 'POST') return methodNotAllowed();
            const id = r[1];
            const action = r[2];
            if (action === 'ban') return handleBanUser(id, ctx.body, ctx);
            if (action === 'unban') return handleUnbanUser(id, ctx);
            if (action === 'force-logout') return handleForceLogout(id, ctx.body, ctx);
            if (action === 'reset-password') return handleResetPassword(id, ctx);
            if (action === 'admin') return handleSetAdmin(id, ctx.body, ctx);
        }
        if (r.length === 1 && r[0] === 'rooms') return method === 'GET' ? handleListRooms(query, query('status')) : methodNotAllowed();
        if (r.length === 2 && r[0] === 'rooms') {
            if (method === 'GET') return handleRoomDetail(r[1]);
            if (method === 'PATCH') return handleSetRoomMaxMembers(r[1], ctx.body, ctx);
            return methodNotAllowed();
        }
        if (r.length === 3 && r[0] === 'rooms') {
            if (method !== 'POST') return methodNotAllowed();
            if (r[2] === 'close') return handleCloseRoom(r[1], ctx.body, ctx);
            if (r[2] === 'kick') return handleKickMember(r[1], ctx.body, ctx);
            if (r[2] === 'clear-chat') return handleClearChat(r[1], ctx);
        }
        if (r.length === 1 && r[0] === 'messages') return method === 'GET' ? handleSearchMessages(query) : methodNotAllowed();
        if (r.length === 2 && r[0] === 'messages') return method === 'DELETE' ? handleDeleteMessage(r[1], query, ctx) : methodNotAllowed();
        if (r.length === 1 && r[0] === 'avatars') return method === 'GET' ? handleListAvatars() : methodNotAllowed();
        if (r.length === 2 && r[0] === 'avatars') return method === 'DELETE' ? handleDeleteAvatar(r[1], ctx) : methodNotAllowed();
        if (r.length === 1 && r[0] === 'announcements') return method === 'GET' ? handleListAnnouncements(query) : methodNotAllowed();
        if (r.length === 1 && r[0] === 'announcement') return method === 'POST' ? handleCreateAnnouncement(ctx.body, ctx) : methodNotAllowed();
        if (r.length === 2 && r[0] === 'announcement' && r[1] === 'disable') {
            return method === 'POST' ? handleDisableAnnouncement(ctx.body, ctx) : methodNotAllowed();
        }
        if (r.length === 1 && r[0] === 'config') {
            if (method === 'GET') return okResponse(configResponse());
            if (method === 'PATCH') return handlePatchConfig(ctx.body, ctx);
            return methodNotAllowed();
        }
        if (r.length === 1 && r[0] === 'logs') return method === 'GET' ? handleLogs(query) : methodNotAllowed();
        if (r.length === 1 && r[0] === 'audit') return method === 'GET' ? handleAudit(query) : methodNotAllowed();
        if (r.length === 1 && r[0] === 'ips') {
            if (method === 'GET') return handleListIps();
            if (method === 'POST') return handleAddIp(ctx.body, ctx);
            return methodNotAllowed();
        }
        if (r.length === 2 && r[0] === 'ips') return method === 'DELETE' ? handleDeleteIp(r[1], ctx) : methodNotAllowed();
        if (r.length === 1 && r[0] === 'backup') return method === 'POST' ? handleCreateBackup(ctx) : methodNotAllowed();
        if (r.length === 1 && r[0] === 'backups') return method === 'GET' ? handleListBackups() : methodNotAllowed();
        if (r.length === 2 && r[0] === 'backups') return method === 'GET' ? handleGetBackup(r[1]) : methodNotAllowed();
        if (r.length === 1 && r[0] === 'export') return method === 'GET' ? handleExport(query) : methodNotAllowed();
        return errorResponse(404, 'not-found');
    }

    function countAllUsers() {
        try {
            const row = d.prepare('SELECT COUNT(*) AS count FROM users').get();
            return Number(row && row.count ? row.count : 0);
        } catch {
            return 0;
        }
    }

    function setupStatus() {
        const totalUsers = countAllUsers();
        const admins = Array.isArray(cfg.admins) ? cfg.admins.filter((item) => typeof item === 'string' && item) : [];
        return { needed: totalUsers === 0, totalUsers, adminsConfigured: admins };
    }

    /** 首次运行引导：库里还没有任何账号时，允许在后台页面创建第一个管理员（不走公开注册/CLI）。 */
    function handleSetup(method, body, ip) {
        if (method === 'GET') {
            const status = setupStatus();
            return okResponse({ setup: status, ...status });
        }
        if (method !== 'POST') return methodNotAllowed();
        const status = setupStatus();
        if (!status.needed) {
            return errorResponse(403, 'forbidden', 'Setup has already been completed. Please log in instead.');
        }
        const username = typeof body.username === 'string' ? body.username.trim() : '';
        const password = typeof body.password === 'string' ? body.password : '';
        const nickname = typeof body.nickname === 'string' ? body.nickname.trim() : '';
        if (!username || !password) return errorResponse(400, 'invalid-arguments', 'Username and password are required');
        if (status.adminsConfigured.length
            && !status.adminsConfigured.some((name) => String(name).toLowerCase() === username.toLowerCase())) {
            return errorResponse(400, 'admin-protected', `Username must be one of the configured CANOPY_ADMINS: ${status.adminsConfigured.join(', ')}`);
        }
        if (!auth || typeof auth.createAdminAccount !== 'function') {
            return errorResponse(500, 'invalid-arguments', 'Auth service unavailable');
        }
        const created = auth.createAdminAccount(username, password, nickname ? { nickname } : {});
        if (!created || created.ok !== true) {
            return errorResponse(400, created && created.error ? created.error : 'invalid-arguments', created && created.message ? created.message : undefined);
        }
        let token = null;
        let user = created.user || null;
        if (typeof auth.login === 'function') {
            const logged = auth.login({ username, password }, ip);
            if (logged && logged.ok) {
                token = logged.token || null;
                user = logged.user || user;
            }
        }
        logLine('info', `first-run admin created via web setup: ${username}`);
        try {
            auditLog({
                adminId: user && user.id ? user.id : null,
                action: 'user.set_admin',
                targetType: 'user',
                targetId: user && user.id ? user.id : null,
                detail: { via: 'first-run-setup', created: created.created !== false },
                ip,
            });
        } catch { /* audit failure must not break setup */ }
        return okResponse({ token, user, created: created.created !== false });
    }

    function route(request) {
        try {
            const req = request && typeof request === 'object' ? request : {};
            const method = String(req.method || 'GET').toUpperCase();
            const pathname = rawPathname(req);
            const query = createQueryAccessor(req.query);
            const body = normalizeBody(req.body);
            const ip = getRequestIp(req);

            const isAdminPage = pathname === '/admin' || pathname === '/admin/';
            const isAdminApi = pathname === '/api/admin' || pathname.startsWith('/api/admin/');
            if (!isAdminPage && !isAdminApi) {
                if (pathname.startsWith('/admin/')) return errorResponse(404, 'not-found');
                return null;
            }

            if (isAdminPage) {
                if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed();
                const html = renderAdminPage({ publicUrl: cfg.publicUrl || '' });
                return {
                    status: 200,
                    headers: {
                        'Content-Type': 'text/html; charset=utf-8',
                        'Cache-Control': 'no-store',
                        'X-Content-Type-Options': 'nosniff',
                        'X-Frame-Options': 'DENY',
                        'Referrer-Policy': 'no-referrer',
                        'Content-Security-Policy': ADMIN_CSP,
                    },
                    body: html,
                };
            }

            if (!isAdminIpAllowed(ip, cfg.adminIps)) return errorResponse(403, 'ip-not-allowed');
            if (pathname === '/api/admin/setup') return handleSetup(method, body, ip);
            const token = extractToken(req, query);
            if (!token) return errorResponse(401, 'unauthorized');
            let user = resolveTokenUser(token, ip);
            if (!user && req.user && typeof req.user === 'object') user = req.user;
            if (!user) return errorResponse(401, 'unauthorized');
            if (!isAdminUser(user)) return errorResponse(403, 'not-admin');
            const adminId = userIdOf(user);
            if (!adminId) return errorResponse(401, 'unauthorized');

            const ctx = { adminId, adminUser: user, ip, query, body, token };
            const segments = splitSegments(pathname);
            const r = segments.slice(2);
            return dispatch(r, method, ctx);
        } catch (error) {
            logLine('error', 'admin route failed', error);
            return errorResponse(500, 'invalid-arguments', 'internal-error');
        }
    }

    return { route };
}
