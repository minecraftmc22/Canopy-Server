// Canopy-Server/src/audit.mjs
// Admin audit log: sanitized inserts into admin_audit and parsed listing.

import { randomBytes } from 'node:crypto';

const SENSITIVE_KEY = /(pass(word)?|pwd|token|secret|cookie|authorization|credential|hash|salt)/i;
const MAX_DEPTH = 5;
const MAX_STRING = 2000;
const MAX_ITEMS = 100;
const MAX_DETAIL_JSON = 16000;

const resolveDb = (input) => {
    if (input && typeof input.prepare === 'function') return input;
    if (input && input.db && typeof input.db.prepare === 'function') return input.db;
    return input;
};

const newAuditId = () => `a_${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;

/**
 * Copy a detail value while dropping any credential-like keys and bounding size.
 */
export function sanitizeAuditDetail(value, depth = 0) {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}...` : value;
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value !== 'object') return String(value).slice(0, MAX_STRING);
    if (depth >= MAX_DEPTH) return '[truncated]';
    if (Array.isArray(value)) {
        return value.slice(0, MAX_ITEMS).map((item) => sanitizeAuditDetail(item, depth + 1));
    }
    const output = {};
    let count = 0;
    for (const [key, item] of Object.entries(value)) {
        if (count >= MAX_ITEMS) break;
        count += 1;
        if (SENSITIVE_KEY.test(key)) {
            output[key] = '[redacted]';
            continue;
        }
        output[key] = sanitizeAuditDetail(item, depth + 1);
    }
    return output;
}

function parseDetail(raw) {
    if (raw === null || raw === undefined || raw === '') return {};
    if (typeof raw === 'object') return raw;
    try {
        const parsed = JSON.parse(String(raw));
        if (parsed && typeof parsed === 'object') return Array.isArray(parsed) ? { items: parsed } : parsed;
        return { value: parsed };
    } catch {
        return { raw: String(raw) };
    }
}

function auditSchema(d) {
    let columns = [];
    try {
        columns = d.prepare('PRAGMA table_info(admin_audit)').all();
    } catch {
        columns = [];
    }
    const names = new Set(columns.map((column) => column.name));
    if (!names.size) {
        return { autoId: false, hasId: true, detailCol: 'detail' };
    }
    const idColumn = columns.find((column) => column.name === 'id');
    const autoId = Boolean(idColumn && /int/i.test(String(idColumn.type || '')) && Number(idColumn.pk) === 1);
    const detailCol = names.has('detail_json') ? 'detail_json' : (names.has('detail') ? 'detail' : 'detail_json');
    return { autoId, hasId: Boolean(idColumn), detailCol };
}

/**
 * createAudit({ db }) -> { log({ adminId, action, targetType, targetId, detail, ip }), list({ limit, action, adminId }) }
 */
export function createAudit({ db: dbInput } = {}) {
    const d = resolveDb(dbInput);
    let schema = null;
    let joinedQueryWorks = null;

    function getSchema() {
        if (!schema) schema = auditSchema(d);
        return schema;
    }

    function log({ adminId = null, action = '', targetType = null, targetId = null, detail = null, ip = null } = {}) {
        if (!d || typeof d.prepare !== 'function') throw new Error('audit database unavailable');
        const safeAction = typeof action === 'string' ? action.trim() : String(action ?? '');
        if (!safeAction) throw new Error('audit action required');
        const safeDetail = detail === null || detail === undefined ? {} : sanitizeAuditDetail(detail);
        let detailJson;
        try {
            detailJson = JSON.stringify(safeDetail);
        } catch {
            detailJson = '{}';
        }
        if (!detailJson) detailJson = '{}';
        if (detailJson.length > MAX_DETAIL_JSON) detailJson = JSON.stringify({ truncated: true });

        const createdAt = Date.now();
        const values = [
            adminId === null || adminId === undefined ? null : String(adminId),
            safeAction,
            targetType === null || targetType === undefined ? null : String(targetType),
            targetId === null || targetId === undefined ? null : String(targetId),
            detailJson,
            ip === null || ip === undefined ? null : String(ip),
            createdAt,
        ];
        const info = getSchema();
        const insert = info.hasId && !info.autoId
            ? () => {
                const insertedId = newAuditId();
                d.prepare(
                    `INSERT INTO admin_audit (id, admin_id, action, target_type, target_id, ${info.detailCol}, ip, created_at) `
                    + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                ).run(insertedId, ...values);
                return { id: insertedId };
            }
            : () => {
                const result = d.prepare(
                    `INSERT INTO admin_audit (admin_id, action, target_type, target_id, ${info.detailCol}, ip, created_at) `
                    + 'VALUES (?, ?, ?, ?, ?, ?, ?)',
                ).run(...values);
                const insertedId = result && result.lastInsertRowid !== undefined && result.lastInsertRowid !== null
                    ? Number(result.lastInsertRowid)
                    : null;
                return { id: insertedId };
            };
        return insert();
    }

    function list({ limit = 100, action, adminId } = {}) {
        if (!d || typeof d.prepare !== 'function') return [];
        let lim = Number(limit);
        if (!Number.isFinite(lim)) lim = 100;
        lim = Math.max(1, Math.min(1000, Math.floor(lim)));

        const where = [];
        const params = [];
        if (action) {
            where.push('a.action = ?');
            params.push(String(action));
        }
        if (adminId) {
            where.push('a.admin_id = ?');
            params.push(String(adminId));
        }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        let rows;
        if (joinedQueryWorks !== false) {
            try {
                rows = d.prepare(
                    'SELECT a.*, u.username AS admin_username FROM admin_audit a '
                    + `LEFT JOIN users u ON u.id = a.admin_id ${whereSql} `
                    + 'ORDER BY a.created_at DESC, a.rowid DESC LIMIT ?',
                ).all(...params, lim);
                joinedQueryWorks = true;
            } catch {
                joinedQueryWorks = false;
            }
        }
        if (rows === undefined) {
            try {
                rows = d.prepare(
                    `SELECT a.* FROM admin_audit a ${whereSql} ORDER BY a.created_at DESC, a.rowid DESC LIMIT ?`,
                ).all(...params, lim);
            } catch {
                rows = d.prepare(
                    `SELECT a.* FROM admin_audit a ${whereSql} ORDER BY a.created_at DESC LIMIT ?`,
                ).all(...params, lim);
            }
        }
        const info = getSchema();
        return (rows || []).map((row) => {
            const rawDetail = row[info.detailCol] ?? row.detail_json ?? row.detail ?? null;
            return {
                id: row.id,
                adminId: row.admin_id ?? null,
                adminUsername: row.admin_username ?? null,
                action: row.action,
                targetType: row.target_type ?? null,
                targetId: row.target_id ?? null,
                detail: parseDetail(rawDetail),
                ip: row.ip ?? null,
                createdAt: row.created_at ?? null,
            };
        });
    }

    return { log, list };
}
