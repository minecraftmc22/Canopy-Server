// Canopy-Server/src/http.mjs
// HTTP request helpers, IP/banned checks, JSON body parsing and the non-admin route table.

import {
    SERVER_VERSION,
    LIMITS,
    errorBody,
} from './protocol.mjs';

const SECURITY_HEADERS = Object.freeze({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
});

export const CONTENT_SECURITY_POLICY = "default-src 'self'; script-src 'self' 'unsafe-inline'; "
    + "style-src 'self' 'unsafe-inline'; img-src 'self' data: http: https:; connect-src 'self'; "
    + "frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const ERROR_STATUS = Object.freeze({
    unauthorized: 401,
    'invalid-credentials': 400,
    'weak-password': 400,
    'invalid-username': 400,
    'username-taken': 409,
    'registration-closed': 403,
    banned: 403,
    'ip-banned': 403,
    'rate-limited': 429,
    'invalid-password': 400,
    'not-found': 404,
    forbidden: 403,
    'not-member': 403,
    'not-host': 403,
    disabled: 403,
    'invalid-arguments': 400,
    'invalid-max-members': 400,
    'payload-too-large': 413,
    'sensitive-word': 400,
    'room-not-found': 404,
    'room-closed': 410,
    'room-full': 409,
    'room-banned': 403,
    'password-required': 400,
    'wrong-password': 403,
    'friends-only': 403,
    'approval-required': 403,
    'already-member': 409,
    muted: 403,
    'slow-mode': 429,
    blocked: 403,
    'dm-not-allowed': 403,
    'queue-full': 400,
    'invalid-song': 400,
    'queue-empty': 400,
    'playback-not-allowed': 403,
    'queue-not-allowed': 403,
    'lyrics-not-found': 404,
    'not-admin': 403,
    'ip-not-allowed': 403,
    'admin-protected': 403,
});

export function statusForError(code) {
    return ERROR_STATUS[code] || 400;
}

// ------------------------------------------------------------------ IP utils

export function normalizeIp(raw) {
    let ip = String(raw ?? '').trim();
    if (!ip) return '';
    if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
    const zone = ip.indexOf('%');
    if (zone >= 0) ip = ip.slice(0, zone);
    if (ip.toLowerCase().startsWith('::ffff:')) {
        const tail = ip.slice(7);
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(tail)) return tail;
    }
    return ip;
}

function parseIp(raw) {
    const ip = normalizeIp(raw);
    if (!ip) return null;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
        const parts = ip.split('.').map((part) => Number.parseInt(part, 10));
        if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
        const value = (BigInt(parts[0]) << 24n) | (BigInt(parts[1]) << 16n) | (BigInt(parts[2]) << 8n) | BigInt(parts[3]);
        return { version: 4, bits: 32, value };
    }
    if (ip.includes(':')) {
        let text = ip.toLowerCase();
        const doubleIndex = text.indexOf('::');
        let groups;
        if (doubleIndex >= 0) {
            if (text.indexOf('::', doubleIndex + 2) >= 0) return null;
            const left = text.slice(0, doubleIndex).split(':').filter((part) => part !== '');
            const right = text.slice(doubleIndex + 2).split(':').filter((part) => part !== '');
            const missing = 8 - left.length - right.length;
            if (missing < 0) return null;
            groups = [...left, ...new Array(missing).fill('0'), ...right];
            if (missing === 0) groups = [...left, ...right];
        } else {
            groups = text.split(':');
        }
        if (groups.length !== 8) return null;
        let value = 0n;
        for (const group of groups) {
            if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
            value = (value << 16n) | BigInt(Number.parseInt(group, 16));
        }
        return { version: 6, bits: 128, value };
    }
    return null;
}

function normalizeForwardedEntry(raw) {
    let value = String(raw ?? '').trim();
    if (!value) return '';
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1).trim();
    if (value.startsWith('[')) {
        const end = value.indexOf(']');
        if (end > 0) value = value.slice(1, end);
    } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(value)) {
        value = value.slice(0, value.lastIndexOf(':'));
    }
    return normalizeIp(value);
}

export function ipMatchesCidr(ip, cidr) {
    if (typeof cidr !== 'string' || !cidr.trim()) return false;
    const parsedIp = parseIp(ip);
    if (!parsedIp) return false;
    const [networkText, prefixText] = cidr.trim().split('/');
    const parsedNetwork = parseIp(networkText);
    if (!parsedNetwork || parsedNetwork.version !== parsedIp.version) return false;
    let prefix = parsedNetwork.bits;
    if (prefixText !== undefined) {
        if (!/^\d{1,3}$/.test(prefixText)) return false;
        prefix = Number.parseInt(prefixText, 10);
        if (prefix < 0 || prefix > parsedNetwork.bits) return false;
    }
    if (prefix === 0) return true;
    const shift = BigInt(parsedIp.bits - prefix);
    return (parsedIp.value >> shift) === (parsedNetwork.value >> shift);
}

/** Find an active banned_ips row matching the given IP, or null. */
export function findBannedIp(db, ip) {
    const now = Date.now();
    try {
        const rows = db.prepare(
            'SELECT * FROM banned_ips WHERE expires_at IS NULL OR expires_at > ?',
        ).all(now);
        for (const row of rows) {
            if (ipMatchesCidr(ip, row.cidr)) return row;
        }
    } catch { /* ignore DB errors during ban check */ }
    return null;
}

export function getClientIp(req, trustProxy = false) {
    if (trustProxy) {
        const forwarded = req.headers['x-forwarded-for'];
        if (forwarded) {
            const raw = Array.isArray(forwarded) ? forwarded.join(',') : String(forwarded);
            const entries = raw.split(',');
            // The trusted proxy appends the real peer at the RIGHT end; values to the
            // left came from the client and must never be trusted.
            for (let index = entries.length - 1; index >= 0; index -= 1) {
                const candidate = normalizeForwardedEntry(entries[index]);
                if (!candidate) continue; // ignore blank/invalid entries
                if (parseIp(candidate)) return candidate;
            }
        }
    }
    return normalizeIp(req.socket?.remoteAddress || '');
}

// ------------------------------------------------------------------ responses

export function applySecurityHeaders(res, { csp = false } = {}) {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    if (csp) res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    return res;
}

export function sendJson(res, status, body, extraHeaders = {}) {
    if (res.writableEnded) return;
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Length', String(payload.length));
    for (const [name, value] of Object.entries(extraHeaders)) {
        if (value !== undefined && value !== null) res.setHeader(name, value);
    }
    res.end(payload);
}

export function sendHtml(res, status, html, extraHeaders = {}) {
    if (res.writableEnded) return;
    const payload = Buffer.from(String(html), 'utf8');
    res.statusCode = status;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Length', String(payload.length));
    for (const [name, value] of Object.entries(extraHeaders)) {
        if (value !== undefined && value !== null) res.setHeader(name, value);
    }
    res.end(payload);
}

export function sendBuffer(res, status, buffer, contentType, extraHeaders = {}) {
    if (res.writableEnded) return;
    res.statusCode = status;
    res.setHeader('Content-Type', contentType || 'application/octet-stream');
    res.setHeader('Content-Length', String(buffer.length));
    for (const [name, value] of Object.entries(extraHeaders)) {
        if (value !== undefined && value !== null) res.setHeader(name, value);
    }
    res.end(buffer);
}

// ------------------------------------------------------------------ requests

/**
 * Read and JSON-parse a request body with a byte limit.
 * Resolves to { ok:true, body, raw } or { ok:false, error, message }.
 */
export function readJsonBody(req, limit = LIMITS.HTTP_BODY_LIMIT) {
    return new Promise((resolve) => {
        const declared = Number.parseInt(req.headers['content-length'] || '', 10);
        if (Number.isFinite(declared) && declared > limit) {
            req.resume();
            resolve({ ok: false, error: 'payload-too-large', message: 'Request body exceeds limit' });
            return;
        }
        const chunks = [];
        let size = 0;
        let tooLarge = false;
        let finished = false;
        const finish = (result) => {
            if (finished) return;
            finished = true;
            resolve(result);
        };
        req.on('data', (chunk) => {
            if (tooLarge) return;
            size += chunk.length;
            if (size > limit) {
                tooLarge = true;
                chunks.length = 0;
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (tooLarge) {
                finish({ ok: false, error: 'payload-too-large', message: 'Request body exceeds limit' });
                return;
            }
            const raw = Buffer.concat(chunks);
            if (!raw.length) {
                finish({ ok: true, body: {}, raw });
                return;
            }
            const text = raw.toString('utf8');
            try {
                const body = JSON.parse(text);
                finish({ ok: true, body, raw });
            } catch {
                finish({ ok: false, error: 'invalid-arguments', message: 'Invalid JSON body' });
            }
        });
        req.on('error', () => {
            finish({ ok: false, error: 'invalid-arguments', message: 'Failed to read request body' });
        });
        req.on('aborted', () => {
            finish({ ok: false, error: 'invalid-arguments', message: 'Request aborted' });
        });
    });
}

export function extractToken(req, url) {
    const header = req.headers.authorization;
    if (typeof header === 'string') {
        const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
        if (match) return match[1];
    }
    if (url) {
        const fromQuery = url.searchParams.get('token');
        if (fromQuery) return fromQuery;
    }
    if (req.url) {
        try {
            const parsed = new URL(req.url, 'http://localhost');
            const fromQuery = parsed.searchParams.get('token');
            if (fromQuery) return fromQuery;
        } catch { /* ignore */ }
    }
    return null;
}

function buildQuery(url) {
    const query = {};
    for (const [key, value] of url.searchParams) {
        if (!(key in query)) query[key] = value;
    }
    Object.defineProperties(query, {
        get: { value: (key) => url.searchParams.get(key), enumerable: false },
        has: { value: (key) => url.searchParams.has(key), enumerable: false },
        getAll: { value: (key) => url.searchParams.getAll(key), enumerable: false },
    });
    return query;
}

function normalizePathname(pathname) {
    if (!pathname || pathname === '/') return '/';
    return pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
}

function decodeSegment(value) {
    try { return decodeURIComponent(value); } catch { return value; }
}

// ------------------------------------------------------------------ join page

function buildJoinHtml(langHeader) {
    const lang = /^zh/i.test(String(langHeader || '')) ? 'zh' : 'en';
    const strings = lang === 'zh'
        ? {
            title: '加入 Canopy 房间',
            heading: 'Canopy 一起听',
            subtitle: '输入 6 位房间码加入好友的听歌房间',
            codePlaceholder: '6 位房间码',
            join: '查看房间',
            loading: '正在查询房间…',
            invalidCode: '请输入 6 位数字房间码',
            notFound: '房间不存在或已关闭',
            closed: '该房间已关闭',
            host: '房主',
            members: '人数',
            password: '需要密码',
            friendsOnly: '仅限好友',
            approval: '需要房主批准',
            openInApp: '在 Folia 的 Just Enough Setting 模组中打开「一起听」，输入房间码即可加入。',
        }
        : {
            title: 'Join a Canopy room',
            heading: 'Canopy Listen Together',
            subtitle: 'Enter a 6-digit room code to join a friend\'s listening room',
            codePlaceholder: '6-digit room code',
            join: 'Look up room',
            loading: 'Looking up room…',
            invalidCode: 'Enter a 6-digit room code',
            notFound: 'Room not found or already closed',
            closed: 'This room is closed',
            host: 'Host',
            members: 'Members',
            password: 'Password required',
            friendsOnly: 'Friends only',
            approval: 'Host approval required',
            openInApp: 'Open Listen Together in Folia\'s Just Enough Setting mod and enter the room code to join.',
        };
    const labels = JSON.stringify(strings).replace(/</g, '\\u003c');
    return `<!DOCTYPE html>
<html lang="${lang === 'zh' ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${strings.title}</title>
<style>
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  background: #0f1420; color: #eef2ff; padding: 24px; }
.card { width: 100%; max-width: 440px; background: #171e2f; border: 1px solid #2a3550;
  border-radius: 18px; padding: 28px; box-shadow: 0 20px 60px rgba(0, 0, 0, .35); }
h1 { margin: 0 0 6px; font-size: 24px; }
.sub { margin: 0 0 20px; color: #9fb0d0; font-size: 14px; line-height: 1.5; }
.row { display: flex; gap: 10px; }
input { flex: 1; min-width: 0; padding: 12px 14px; font-size: 18px; letter-spacing: 2px;
  border-radius: 10px; border: 1px solid #334266; background: #0e1422; color: #eef2ff; outline: none; }
input:focus { border-color: #7c9cff; }
button { padding: 12px 18px; font-size: 15px; border: 0; border-radius: 10px; background: #7c9cff;
  color: #0b1020; font-weight: 600; cursor: pointer; white-space: nowrap; }
button:disabled { opacity: .6; cursor: default; }
.status { margin-top: 16px; font-size: 14px; color: #9fb0d0; min-height: 20px; }
.room { margin-top: 18px; padding: 16px; border-radius: 12px; background: #111827; border: 1px solid #2a3550; }
.room[hidden] { display: none; }
.cover { width: 100%; max-height: 180px; object-fit: cover; border-radius: 10px; margin-bottom: 12px; background: #0b1020; }
.room-title { margin: 0 0 4px; font-size: 19px; }
.meta { font-size: 13px; color: #9fb0d0; line-height: 1.6; }
.badges { display: flex; flex-wrap: wrap; gap: 6px; margin: 10px 0; }
.badge { font-size: 12px; padding: 3px 8px; border-radius: 999px; background: #24304a; color: #b9c8ea; }
.desc { margin: 10px 0 0; font-size: 14px; line-height: 1.6; color: #d7e0f7; white-space: pre-wrap; }
.hint { margin-top: 18px; font-size: 12px; color: #7f8fb3; line-height: 1.6; }
</style>
</head>
<body>
<main class="card">
  <h1>${strings.heading}</h1>
  <p class="sub">${strings.subtitle}</p>
  <div class="row">
    <input id="code" inputmode="numeric" maxlength="6" autocomplete="off" placeholder="${strings.codePlaceholder}" aria-label="${strings.codePlaceholder}">
    <button id="go" type="button">${strings.join}</button>
  </div>
  <div id="status" class="status" role="status"></div>
  <section id="room" class="room" hidden>
    <img id="cover" class="cover" alt="" hidden>
    <h2 id="room-title" class="room-title"></h2>
    <div id="room-meta" class="meta"></div>
    <div id="room-badges" class="badges"></div>
    <p id="room-desc" class="desc" hidden></p>
  </section>
  <p class="hint">${strings.openInApp}</p>
</main>
<script>
(function () {
  var t = ${labels};
  var input = document.getElementById('code');
  var button = document.getElementById('go');
  var statusEl = document.getElementById('status');
  var roomEl = document.getElementById('room');
  var initial = (new URLSearchParams(location.search).get('code') || location.hash.replace(/^#/, '') || '').trim();
  if (initial) input.value = initial.slice(0, 6).replace(/[^0-9]/g, '');
  function showStatus(text) { statusEl.textContent = text; }
  function clearRoom() { roomEl.hidden = true; }
  function render(info) {
    roomEl.hidden = false;
    var cover = document.getElementById('cover');
    if (info.cover) { cover.src = info.cover; cover.hidden = false; } else { cover.hidden = true; cover.removeAttribute('src'); }
    document.getElementById('room-title').textContent = info.title || '';
    var meta = document.getElementById('room-meta');
    meta.textContent = '';
    var lines = [t.host + ': ' + ((info.host && info.host.nickname) || '?'), t.members + ': ' + (info.memberCount || 0) + ' / ' + (info.maxMembers || 0)];
    lines.forEach(function (line) { var div = document.createElement('div'); div.textContent = line; meta.appendChild(div); });
    var badges = document.getElementById('room-badges');
    badges.textContent = '';
    var list = [];
    if (info.hasPassword) list.push(t.password);
    if (info.friendsOnly) list.push(t.friendsOnly);
    if (info.requireApproval) list.push(t.approval);
    list.forEach(function (text) { var span = document.createElement('span'); span.className = 'badge'; span.textContent = text; badges.appendChild(span); });
    var desc = document.getElementById('room-desc');
    var text = [info.announcement, info.description].filter(Boolean).join('\\n\\n');
    if (text) { desc.textContent = text; desc.hidden = false; } else { desc.hidden = true; }
    if (info.closed) showStatus(t.closed);
  }
  function load(code) {
    if (!/^\\d{6}$/.test(code)) { clearRoom(); showStatus(t.invalidCode); return; }
    showStatus(t.loading);
    fetch('/api/rooms/info?code=' + encodeURIComponent(code))
      .then(function (res) { return res.json(); })
      .then(function (data) {
        if (!data || !data.ok || !data.room) { clearRoom(); showStatus(t.notFound); return; }
        render(data.room);
        if (!data.room.closed) showStatus('');
      })
      .catch(function () { clearRoom(); showStatus(t.notFound); });
  }
  button.addEventListener('click', function () { load(input.value.trim()); });
  input.addEventListener('keydown', function (event) { if (event.key === 'Enter') load(input.value.trim()); });
  if (input.value && input.value.length === 6) load(input.value);
})();
</script>
</body>
</html>`;
}

// ------------------------------------------------------------------ admin glue

function sendAdminResult(res, result, pathname, { csp = false } = {}) {
    if (!result || typeof result !== 'object') {
        sendJson(res, 404, errorBody('not-found'));
        return;
    }
    const status = Number.isInteger(result.status) ? result.status : 200;
    const headers = result.headers && typeof result.headers === 'object' ? result.headers : {};
    const headerTypes = {};
    for (const [name, value] of Object.entries(headers)) {
        if (value === undefined || value === null) continue;
        res.setHeader(name, value);
        headerTypes[name.toLowerCase()] = value;
    }
    if (csp && !res.getHeader('Content-Security-Policy')) res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    const body = result.body;
    if (body === undefined || body === null) {
        res.statusCode = status;
        res.end();
        return;
    }
    if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
        const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
        sendBuffer(res, status, buffer, headerTypes['content-type'] || 'application/octet-stream');
        return;
    }
    if (typeof body === 'string') {
        const isHtml = pathname === '/admin' || pathname.startsWith('/admin/')
            || String(headerTypes['content-type'] || '').includes('text/html');
        const contentType = headerTypes['content-type'] || (isHtml ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8');
        const payload = Buffer.from(body, 'utf8');
        res.statusCode = status;
        res.setHeader('Content-Type', contentType);
        if (!res.getHeader('Cache-Control')) res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Length', String(payload.length));
        res.end(payload);
        return;
    }
    // Object -> JSON
    sendJson(res, status, body);
}

// ------------------------------------------------------------------ handler

/**
 * Create the main HTTP request handler (non-admin routes + admin delegation).
 * @param {object} deps
 */
export function createHttpHandler(deps) {
    const { db, config, settings, auth, friends, rooms, avatars, log } = deps;
    // chat is available on deps too; kept for symmetry / future use.
    // Fallback updatedAt for /api/agreement before the agreement is ever customized.
    const serverStartAt = Date.now();

    const sendFailure = (res, r) => {
        if (r && r.ok === false) {
            return sendJson(res, statusForError(r.error), errorBody(r.error, r.message));
        }
        return null;
    };

    const readBodyOrFail = async (req, res, limit = LIMITS.HTTP_BODY_LIMIT) => {
        const parsed = await readJsonBody(req, limit);
        if (!parsed.ok) {
            sendJson(res, parsed.error === 'payload-too-large' ? 413 : 400, errorBody(parsed.error, parsed.message));
            return null;
        }
        return parsed;
    };

    return async function handleRequest(req, res) {
        try {
            applySecurityHeaders(res);
            const ip = getClientIp(req, config.trustProxy);
            const method = String(req.method || 'GET').toUpperCase();
            let url;
            try {
                url = new URL(req.url || '/', 'http://localhost');
            } catch {
                sendJson(res, 400, errorBody('invalid-arguments', 'Invalid URL'));
                return;
            }
            const pathname = normalizePathname(url.pathname);
            const query = buildQuery(url);

            // Banned IPs block every HTTP request.
            if (findBannedIp(db, ip)) {
                sendJson(res, 403, errorBody('ip-banned', 'Your IP address is banned'));
                return;
            }

            // ---------------- admin delegation
            if (pathname === '/admin' || pathname.startsWith('/admin/')
                || pathname === '/api/admin' || pathname.startsWith('/api/admin/')) {
                const token = extractToken(req, url);
                let user = null;
                if (token) {
                    const checked = auth.authenticate(token, ip);
                    if (checked.ok) user = checked.user;
                }
                let body = {};
                let rawBody = Buffer.alloc(0);
                if (method !== 'GET' && method !== 'HEAD') {
                    const parsed = await readJsonBody(req, LIMITS.HTTP_BODY_LIMIT_LARGE);
                    if (!parsed.ok) {
                        sendJson(res, parsed.error === 'payload-too-large' ? 413 : 400, errorBody(parsed.error, parsed.message));
                        return;
                    }
                    body = parsed.body;
                    rawBody = parsed.raw;
                }
                const admin = deps.admin || null;
                if (!admin || typeof admin.route !== 'function') {
                    if (pathname === '/admin' || pathname.startsWith('/admin/')) {
                        applySecurityHeaders(res, { csp: true });
                        sendHtml(res, 404, '<!DOCTYPE html><html><body><h1>Admin UI not available</h1></body></html>');
                    } else {
                        sendJson(res, 404, errorBody('not-found', 'Admin module not available'));
                    }
                    return;
                }
                const request = {
                    method,
                    pathname,
                    query,
                    body,
                    rawBody,
                    headers: req.headers,
                    ip,
                    token,
                    user,
                };
                let routeResult;
                try {
                    routeResult = await admin.route(request);
                } catch (error) {
                    log?.error?.('[canopy] admin route threw', error);
                    sendJson(res, 500, errorBody('invalid-arguments', 'Internal error'));
                    return;
                }
                sendAdminResult(res, routeResult, pathname, {
                    csp: pathname === '/admin' || pathname.startsWith('/admin/'),
                });
                return;
            }

            // ---------------- public routes
            if (method === 'GET' && pathname === '/api/health') {
                sendJson(res, 200, {
                    ok: true,
                    service: 'canopy',
                    version: SERVER_VERSION,
                    serverTime: Date.now(),
                });
                return;
            }

            // Public policy documents (no auth): served even without the admin module.
            if (method === 'GET' && pathname === '/api/agreement') {
                const current = settings.get();
                const userAgreement = { zh: current.userAgreement.zh, en: current.userAgreement.en };
                sendJson(res, 200, {
                    ok: true,
                    userAgreement,
                    privacyPolicy: { zh: current.privacyPolicy.zh, en: current.privacyPolicy.en },
                    disclaimer: { zh: current.disclaimer.zh, en: current.disclaimer.en },
                    updatedAt: {
                        userAgreement: current.userAgreementUpdatedAt ?? serverStartAt,
                        privacyPolicy: current.privacyPolicyUpdatedAt ?? serverStartAt,
                        disclaimer: current.disclaimerUpdatedAt ?? serverStartAt,
                    },
                    // Legacy alias for old clients that only know the user agreement.
                    agreement: userAgreement,
                });
                return;
            }

            if (method === 'GET' && pathname === '/join') {
                applySecurityHeaders(res, { csp: true });
                sendHtml(res, 200, buildJoinHtml(req.headers['accept-language']));
                return;
            }

            if (method === 'GET' && pathname === '/api/rooms/info') {
                const code = query.code;
                if (typeof code !== 'string' || !code) {
                    sendJson(res, 400, errorBody('invalid-arguments', 'code is required'));
                    return;
                }
                const r = rooms.roomInfoByCode(code);
                if (r.ok === false) { sendFailure(res, r); return; }
                sendJson(res, 200, { ok: true, room: r.room });
                return;
            }

            if (method === 'POST' && pathname === '/api/register') {
                const parsed = await readBodyOrFail(req, res, LIMITS.HTTP_BODY_LIMIT);
                if (!parsed) return;
                const r = auth.register(parsed.body, ip);
                if (r.ok === false) { sendFailure(res, r); return; }
                sendJson(res, 200, { ok: true, token: r.token, user: r.user });
                return;
            }

            if (method === 'POST' && pathname === '/api/login') {
                const parsed = await readBodyOrFail(req, res, LIMITS.HTTP_BODY_LIMIT);
                if (!parsed) return;
                const r = auth.login(parsed.body, ip);
                if (r.ok === false) { sendFailure(res, r); return; }
                sendJson(res, 200, { ok: true, token: r.token, user: r.user });
                return;
            }

            const avatarMatch = method === 'GET' ? /^\/api\/avatars\/([^/]+)$/.exec(pathname) : null;
            if (avatarMatch) {
                const file = avatars.getAvatarFile(decodeSegment(avatarMatch[1]));
                if (!file) {
                    sendJson(res, 404, errorBody('not-found', 'Avatar not found'));
                    return;
                }
                sendBuffer(res, 200, file.buffer, file.contentType, { 'Cache-Control': 'public, max-age=3600' });
                return;
            }

            const coverMatch = method === 'GET'
                ? (/^\/api\/room-covers\/([^/]+)$/.exec(pathname) || /^\/api\/rooms\/cover\/([^/]+)$/.exec(pathname))
                : null;
            if (coverMatch) {
                const file = rooms.getCoverFile(decodeSegment(coverMatch[1]));
                if (!file) {
                    sendJson(res, 404, errorBody('not-found', 'Room cover not found'));
                    return;
                }
                sendBuffer(res, 200, file.buffer, file.contentType, { 'Cache-Control': 'public, max-age=3600' });
                return;
            }

            // ---------------- authenticated routes
            const token = extractToken(req, url);
            const authentication = token
                ? auth.authenticate(token, ip)
                : { ok: false, error: 'unauthorized', status: 401 };
            const user = authentication.ok ? authentication.user : null;
            const requireUser = () => {
                if (user) return true;
                sendJson(res, authentication.status || statusForError(authentication.error), errorBody(authentication.error, authentication.message));
                return false;
            };

            if (method === 'POST' && pathname === '/api/logout') {
                if (!requireUser()) return;
                auth.logout(authentication.token);
                try {
                    deps.hooks?.disconnectByTokenHash?.(
                        authentication.tokenHash,
                        { kind: 'force.logout', reason: 'logout' },
                    );
                } catch (error) {
                    log?.warn?.('[canopy] logout ws disconnect failed', error);
                }
                sendJson(res, 200, { ok: true });
                return;
            }

            if (method === 'GET' && pathname === '/api/me') {
                if (!requireUser()) return;
                sendJson(res, 200, { ok: true, user: auth.getUser(user.id) || user });
                return;
            }

            if (method === 'PATCH' && pathname === '/api/me') {
                if (!requireUser()) return;
                const parsed = await readBodyOrFail(req, res);
                if (!parsed) return;
                const r = auth.updateProfile(user.id, parsed.body);
                if (r.ok === false) { sendFailure(res, r); return; }
                rooms.refreshMembersForUser(user.id);
                sendJson(res, 200, { ok: true, user: r.user });
                return;
            }

            if (method === 'POST' && pathname === '/api/me/avatar') {
                if (!requireUser()) return;
                const parsed = await readBodyOrFail(req, res, LIMITS.HTTP_BODY_LIMIT_LARGE);
                if (!parsed) return;
                const r = avatars.setAvatar(user.id, parsed.body.dataUrl);
                if (r.ok === false) { sendFailure(res, r); return; }
                rooms.refreshMembersForUser(user.id);
                sendJson(res, 200, { ok: true, user: r.user });
                return;
            }

            if (method === 'DELETE' && pathname === '/api/me/avatar') {
                if (!requireUser()) return;
                const r = avatars.clearAvatar(user.id);
                if (r.ok === false) { sendFailure(res, r); return; }
                rooms.refreshMembersForUser(user.id);
                sendJson(res, 200, { ok: true, user: r.user });
                return;
            }

            if (method === 'POST' && pathname === '/api/me/password') {
                if (!requireUser()) return;
                const parsed = await readBodyOrFail(req, res);
                if (!parsed) return;
                const r = auth.changePassword(
                    user.id,
                    parsed.body.oldPassword,
                    parsed.body.newPassword,
                    { keepTokenHash: authentication.tokenHash },
                );
                if (r.ok === false) { sendFailure(res, r); return; }
                try {
                    deps.hooks?.disconnectUserExceptToken?.(
                        user.id,
                        authentication.tokenHash,
                        { kind: 'force.logout', reason: 'password-changed' },
                    );
                } catch (error) {
                    log?.warn?.('[canopy] password change ws disconnect failed', error);
                }
                sendJson(res, 200, { ok: true });
                return;
            }

            if (method === 'GET' && pathname === '/api/friends') {
                if (!requireUser()) return;
                const state = friends.getFriendState(user.id);
                sendJson(res, 200, { ok: true, friends: state.friends, requests: state.friendRequests });
                return;
            }

            if (method === 'POST' && pathname === '/api/friends/request') {
                if (!requireUser()) return;
                const parsed = await readBodyOrFail(req, res);
                if (!parsed) return;
                const r = friends.requestFriend(user.id, parsed.body.username);
                if (r.ok === false) { sendFailure(res, r); return; }
                sendJson(res, 200, { ok: true });
                return;
            }

            if (method === 'POST' && pathname === '/api/friends/respond') {
                if (!requireUser()) return;
                const parsed = await readBodyOrFail(req, res);
                if (!parsed) return;
                const r = friends.respondFriendRequest(user.id, parsed.body.requesterId, parsed.body.accept);
                if (r.ok === false) { sendFailure(res, r); return; }
                sendJson(res, 200, { ok: true });
                return;
            }

            const deleteFriendMatch = method === 'DELETE' ? /^\/api\/friends\/([^/]+)$/.exec(pathname) : null;
            if (deleteFriendMatch) {
                if (!requireUser()) return;
                const r = friends.deleteFriend(user.id, decodeSegment(deleteFriendMatch[1]));
                if (r.ok === false) { sendFailure(res, r); return; }
                sendJson(res, 200, { ok: true });
                return;
            }

            if (method === 'GET' && pathname === '/api/blocks') {
                if (!requireUser()) return;
                sendJson(res, 200, { ok: true, blocks: friends.getBlocks(user.id) });
                return;
            }

            if (method === 'POST' && pathname === '/api/blocks') {
                if (!requireUser()) return;
                const parsed = await readBodyOrFail(req, res);
                if (!parsed) return;
                const r = friends.blockUser(user.id, parsed.body.userId);
                if (r.ok === false) { sendFailure(res, r); return; }
                sendJson(res, 200, { ok: true });
                return;
            }

            const deleteBlockMatch = method === 'DELETE' ? /^\/api\/blocks\/([^/]+)$/.exec(pathname) : null;
            if (deleteBlockMatch) {
                if (!requireUser()) return;
                const r = friends.unblockUser(user.id, decodeSegment(deleteBlockMatch[1]));
                if (r.ok === false) { sendFailure(res, r); return; }
                sendJson(res, 200, { ok: true });
                return;
            }

            if (method === 'GET' && pathname === '/api/rooms/public') {
                if (!requireUser()) return;
                sendJson(res, 200, { ok: true, rooms: rooms.listPublicRooms() });
                return;
            }

            if (method === 'GET' && pathname === '/api/rooms/history') {
                if (!requireUser()) return;
                sendJson(res, 200, { ok: true, rooms: rooms.listRoomHistory(user.id) });
                return;
            }

            if (method === 'POST' && pathname === '/api/rooms') {
                if (!requireUser()) return;
                const parsed = await readBodyOrFail(req, res);
                if (!parsed) return;
                const r = rooms.createRoom(user.id, parsed.body);
                if (r.ok === false) { sendFailure(res, r); return; }
                rooms.pushSnapshotToUser(user.id, r.roomId);
                sendJson(res, 200, { ok: true, room: r.room });
                return;
            }

            if (method === 'POST' && pathname === '/api/rooms/join') {
                if (!requireUser()) return;
                const parsed = await readBodyOrFail(req, res);
                if (!parsed) return;
                const r = rooms.joinRoom(user.id, parsed.body, { ip });
                if (r.ok === false) { sendFailure(res, r); return; }
                if (r.pending) {
                    sendJson(res, 200, { ok: true, pending: true, requestId: r.requestId });
                    return;
                }
                rooms.pushSnapshotToUser(user.id, r.roomId);
                sendJson(res, 200, { ok: true, roomId: r.roomId, pending: false });
                return;
            }

            const roomCoverMatch = method === 'POST' ? /^\/api\/rooms\/([^/]+)\/cover$/.exec(pathname) : null;
            if (roomCoverMatch) {
                if (!requireUser()) return;
                const parsed = await readBodyOrFail(req, res, LIMITS.HTTP_BODY_LIMIT_LARGE);
                if (!parsed) return;
                const r = rooms.uploadRoomCover(user.id, decodeSegment(roomCoverMatch[1]), parsed.body.dataUrl);
                if (r.ok === false) { sendFailure(res, r); return; }
                sendJson(res, 200, { ok: true, cover: r.cover });
                return;
            }

            if (method === 'GET' && pathname === '/api/playlists') {
                if (!requireUser()) return;
                sendJson(res, 200, { ok: true, playlists: rooms.listPlaylists(user.id) });
                return;
            }

            if (method === 'POST' && pathname === '/api/playlists') {
                if (!requireUser()) return;
                const parsed = await readBodyOrFail(req, res);
                if (!parsed) return;
                const r = rooms.createPlaylist(user.id, parsed.body);
                if (r.ok === false) { sendFailure(res, r); return; }
                sendJson(res, 200, { ok: true, playlist: r.playlist });
                return;
            }

            const playlistMatch = /^\/api\/playlists\/([^/]+)$/.exec(pathname);
            if (playlistMatch && (method === 'PATCH' || method === 'DELETE')) {
                if (!requireUser()) return;
                const playlistId = decodeSegment(playlistMatch[1]);
                if (method === 'PATCH') {
                    const parsed = await readBodyOrFail(req, res);
                    if (!parsed) return;
                    const r = rooms.updatePlaylist(user.id, playlistId, parsed.body);
                    if (r.ok === false) { sendFailure(res, r); return; }
                    sendJson(res, 200, { ok: true, playlist: r.playlist });
                    return;
                }
                const r = rooms.deletePlaylist(user.id, playlistId);
                if (r.ok === false) { sendFailure(res, r); return; }
                sendJson(res, 200, { ok: true });
                return;
            }

            if (method === 'GET' && pathname === '/api/history') {
                if (!requireUser()) return;
                const result = rooms.getUserHistory(user.id, query.limit);
                sendJson(res, 200, { ok: true, sessions: result.sessions, played: result.played });
                return;
            }

            sendJson(res, 404, errorBody('not-found', 'Route not found'));
        } catch (error) {
            log?.error?.('[canopy] http handler failed', error);
            if (!res.headersSent && !res.writableEnded) {
                try { sendJson(res, 500, errorBody('invalid-arguments', 'Internal error')); } catch { /* ignore */ }
            } else {
                try { res.destroy(); } catch { /* ignore */ }
            }
        }
    };
}
