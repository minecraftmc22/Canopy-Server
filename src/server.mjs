// Canopy-Server/src/server.mjs
// Wires configuration, database, auth, friends, chat, avatars, rooms, WS hub, HTTP and
// the optional admin module together. Exports createServer(options) for programmatic use.

import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, createSettings } from './config.mjs';
import { openDatabase, newId } from './db.mjs';
import { createAuth } from './auth.mjs';
import { createFriends } from './friends.mjs';
import { createChat } from './chat.mjs';
import { createAvatars } from './avatars.mjs';
import { createRooms } from './rooms.mjs';
import { createHub, attachWebSocket } from './ws.mjs';
import { createHttpHandler, getClientIp, findBannedIp, extractToken, ipMatchesCidr } from './http.mjs';
import { LIMITS } from './protocol.mjs';

const MAX_LOG_LINES = 300;

function parseOptionInt(value, fallback, min = 0) {
    if (value === undefined || value === null || value === '') return fallback;
    const number = Number(value);
    return Number.isFinite(number) && Number.isInteger(number) && number >= min ? number : fallback;
}

function toList(value) {
    if (Array.isArray(value)) return value.map((item) => String(item ?? '').trim()).filter(Boolean);
    if (typeof value === 'string') return value.split(',').map((item) => item.trim()).filter(Boolean);
    return undefined;
}

function formatLogArg(arg) {
    if (arg instanceof Error) return arg.stack || arg.message;
    if (typeof arg === 'string') return arg;
    try { return JSON.stringify(arg); } catch { return String(arg); }
}

/**
 * Create a Canopy-Server instance without binding a port yet.
 * Call `start(port?)` to listen and `stop()` to shut down.
 * @param {object} [options]
 */
export function createServer(options = {}) {
    const env = { ...process.env, ...(options.env && typeof options.env === 'object' ? options.env : {}) };
    const config = loadConfig(env);
    if (options.port !== undefined) config.port = Number(options.port);
    if (options.dataDir !== undefined) config.dataDir = String(options.dataDir);
    if (options.publicUrl !== undefined) config.publicUrl = String(options.publicUrl || '').trim().replace(/\/+$/, '');
    const admins = toList(options.admins);
    if (admins !== undefined) config.admins = admins;
    const adminIps = toList(options.adminIps);
    if (adminIps !== undefined) config.adminIps = adminIps;
    if (options.trustProxy !== undefined) config.trustProxy = !!options.trustProxy;
    config.dataDir = path.resolve(String(config.dataDir || './data'));
    const host = options.host || env.CANOPY_HOST || '0.0.0.0';
    const hostGraceMs = parseOptionInt(
        options.hostGraceMs !== undefined ? options.hostGraceMs : env.CANOPY_HOST_GRACE_MS,
        LIMITS.HOST_GRACE_MS,
        0,
    );
    const maxActiveRoomsPerUser = parseOptionInt(
        options.maxActiveRoomsPerUser !== undefined ? options.maxActiveRoomsPerUser : env.CANOPY_MAX_ACTIVE_ROOMS_PER_USER,
        5,
        1,
    );
    const maxActiveRoomsTotal = parseOptionInt(
        options.maxActiveRooms !== undefined
            ? options.maxActiveRooms
            : (options.maxActiveRoomsTotal !== undefined ? options.maxActiveRoomsTotal : env.CANOPY_MAX_ACTIVE_ROOMS),
        500,
        1,
    );

    // ---------------------------------------------------------------- logging
    const logLines = [];
    const log = {
        debug: (...args) => writeLog('debug', args),
        info: (...args) => writeLog('info', args),
        warn: (...args) => writeLog('warn', args),
        error: (...args) => writeLog('error', args),
    };
    function writeLog(level, args) {
        const text = args.map(formatLogArg).join(' ');
        const prefixed = text.startsWith('[canopy]') ? text : `[canopy] ${text}`;
        const line = `${new Date().toISOString()} [${level}] ${prefixed}`;
        logLines.push(line);
        if (logLines.length > MAX_LOG_LINES) logLines.splice(0, logLines.length - MAX_LOG_LINES);
        const out = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
        out(prefixed);
    }
    function getRecentLogs(limit = 100) {
        const count = Math.min(MAX_LOG_LINES, Math.max(1, Number.parseInt(limit, 10) || 100));
        return logLines.slice(-count);
    }

    // ---------------------------------------------------------------- database
    let database;
    try {
        database = openDatabase(config.dataDir);
    } catch (error) {
        log.error('[canopy] failed to open database', error);
        throw error;
    }
    const db = database.db;
    const settings = createSettings({ db, config, log });

    // Apply settings passed directly as options (mostly for tests).
    const settingKeys = [
        'registrationOpen', 'defaultMaxMembers', 'defaultAllowMemberPlayback',
        'defaultAllowMemberQueue', 'defaultIsPublic', 'sensitiveWords', 'userAgreement',
        'privacyPolicy', 'disclaimer',
    ];
    const settingsPatch = {};
    for (const key of settingKeys) {
        if (options[key] !== undefined) settingsPatch[key] = options[key];
    }
    if (options.settings && typeof options.settings === 'object') {
        for (const key of settingKeys) {
            if (options.settings[key] !== undefined) settingsPatch[key] = options.settings[key];
        }
    }
    if (Object.keys(settingsPatch).length) {
        try {
            settings.update(settingsPatch);
        } catch (error) {
            log.warn('[canopy] ignored invalid settings option', error);
        }
    }

    // ---------------------------------------------------------------- hooks
    let hub = null;
    let rooms = null;
    let admin = null;
    let audit = null;
    let stopping = false;

    const hooks = {
        sendToUser: (userId, frame) => (hub && !stopping ? hub.sendToUser(userId, frame) : 0),
        sendToClient: (client, frame) => (hub ? hub.sendToClient(client, frame) : false),
        broadcastAll: (frame) => (hub && !stopping ? hub.broadcastAll(frame) : 0),
        broadcastToRoom: (roomId, frame, excludeUserId) => (hub ? hub.broadcastToRoom(roomId, frame, excludeUserId) : 0),
        disconnectUser: (userId, frame) => {
            // Force-logout / ban should also invalidate stored sessions.
            try { auth.revokeAllSessions(userId); } catch { /* ignore */ }
            return hub ? hub.disconnectUser(userId, frame) : 0;
        },
        disconnectUserExceptToken: (userId, keepTokenHash, frame) => (
            hub ? hub.disconnectUserExceptToken(userId, keepTokenHash, frame) : 0
        ),
        disconnectByTokenHash: (tokenHash, frame) => (
            hub ? hub.disconnectByTokenHash(tokenHash, frame) : 0
        ),
        disconnectIp: (cidr, frame) => (
            hub ? hub.disconnectWhere((client) => ipMatchesCidr(client.meta?.ip || '', cidr), frame) : 0
        ),
        removeUserFromRooms: (userId, roomOptions) => (
            rooms ? rooms.removeUserFromRooms(userId, roomOptions) : { ok: false, error: 'not-found' }
        ),
        refreshUser: (userId) => {
            try { rooms?.refreshMembersForUser(userId); } catch { /* ignore */ }
        },
        isOnline: (userId) => (hub ? hub.isOnline(userId) : false),
        getOnlineStats: () => (hub
            ? { onlineUsers: hub.onlineCount(), connections: hub.connectionCount() }
            : { onlineUsers: 0, connections: 0 }),
        getRecentLogs,
        onUserDeleted: (userId) => { try { rooms?.handleUserDeleted(userId); } catch { /* ignore */ } },
    };

    // ---------------------------------------------------------------- modules
    const auth = createAuth({ db, config, log, hooks, settings });
    try { auth.ensureAdmins(); } catch (error) { log.warn('[canopy] ensureAdmins failed', error); }
    const friends = createFriends({ db, log, hooks });
    const chat = createChat({ db, log });
    const avatars = createAvatars({ db, config, log });
    rooms = createRooms({
        db,
        auth,
        friends,
        chat,
        settings,
        config,
        log,
        hooks,
        hostGraceMs,
        maxActiveRoomsPerUser,
        maxActiveRoomsTotal,
    });

    // ---------------------------------------------------------------- announcements
    function getActiveAnnouncement() {
        try {
            const now = Date.now();
            const row = db.prepare(
                'SELECT * FROM announcements WHERE disabled_at IS NULL AND (expires_at IS NULL OR expires_at > ?) '
                + 'ORDER BY created_at DESC LIMIT 1',
            ).get(now);
            if (!row) return null;
            return { id: row.id, text: row.text, createdAt: row.created_at };
        } catch (error) {
            log.warn('[canopy] failed to read active announcement', error);
            return null;
        }
    }

    // ---------------------------------------------------------------- WS hub
    const handleWsConnect = (client, user) => {
        try {
            const friendState = friends.getFriendState(user.id);
            const hello = {
                kind: 'hello',
                user,
                friends: friendState.friends,
                friendRequests: friendState.friendRequests,
                blocks: friends.getBlockedIds(user.id),
                roomsHistory: rooms.listRoomHistory(user.id),
                room: rooms.getRoomSnapshotForUser(user.id),
                announcement: getActiveAnnouncement(),
                unread: { dm: chat.unreadTotal(user.id) },
                serverTime: Date.now(),
            };
            hub.sendToClient(client, hello);
            rooms.handleConnect(user.id);
            log.info(`[canopy] ws connected user=${user.id} connections=${hub.connectionCount()}`);
        } catch (error) {
            log.error('[canopy] ws connect handler failed', error);
        }
    };

    const handleWsMessage = (client, text) => {
        let msg;
        try {
            msg = JSON.parse(text);
        } catch {
            hub.sendToClient(client, { kind: 'error', error: 'invalid-arguments', message: 'Malformed JSON' });
            return;
        }
        if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.type !== 'string') {
            const frame = { kind: 'error', error: 'invalid-arguments', message: 'Invalid frame' };
            if (msg && typeof msg === 'object' && msg.requestId !== undefined) frame.requestId = msg.requestId;
            hub.sendToClient(client, frame);
            return;
        }
        if (msg.type === 'ping') {
            hub.sendToClient(client, { kind: 'pong', t: msg.t, serverTime: Date.now() });
            return;
        }
        try {
            rooms.handleWs(client, msg);
        } catch (error) {
            log.error('[canopy] ws dispatch failed', error);
            const frame = { kind: 'error', error: 'invalid-arguments', message: 'Internal error' };
            if (msg.requestId !== undefined) frame.requestId = msg.requestId;
            hub.sendToClient(client, frame);
        }
    };

    hub = createHub({
        log,
        resolveRoomMembers: (roomId) => rooms.getMemberIds(roomId),
        onConnect: (client, user) => { if (!stopping) handleWsConnect(client, user); },
        onDisconnect: (userId, client) => { if (!stopping) rooms.handleDisconnect(userId, client); },
        onMessage: (client, text) => { if (!stopping) handleWsMessage(client, text); },
    });

    const authenticateUpgrade = (req, url) => {
        const ip = getClientIp(req, config.trustProxy);
        if (findBannedIp(db, ip)) return { ok: false, status: 403, error: 'ip-banned' };
        const token = extractToken(req, url);
        if (!token) return { ok: false, status: 401, error: 'unauthorized' };
        const checked = auth.authenticate(token, ip);
        if (!checked.ok) {
            return { ok: false, status: checked.error === 'banned' ? 403 : 401, error: checked.error };
        }
        return { ok: true, user: checked.user, ip, tokenHash: checked.tokenHash };
    };

    // ---------------------------------------------------------------- HTTP
    const deps = {
        db,
        dbPath: database.path,
        config,
        settings,
        auth,
        friends,
        rooms,
        chat,
        avatars,
        admin: null,
        audit: null,
        hooks,
        log,
        getActiveAnnouncement,
    };
    const httpHandler = createHttpHandler(deps);

    // ---------------------------------------------------------------- optional admin/audit
    function createFallbackAudit() {
        return {
            log({ adminId = null, action, targetType = null, targetId = null, detail = null, ip = null } = {}) {
                try {
                    const id = newId('a');
                    let detailText = null;
                    if (detail !== null && detail !== undefined) {
                        detailText = typeof detail === 'string' ? detail : JSON.stringify(detail);
                    }
                    db.prepare(
                        'INSERT INTO admin_audit (id, admin_id, action, target_type, target_id, detail, ip, created_at) '
                        + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                    ).run(id, adminId || null, String(action || ''), targetType || null, targetId || null, detailText, ip || null, Date.now());
                    return { ok: true, id };
                } catch (error) {
                    log.warn('[canopy] fallback audit insert failed', error);
                    return { ok: false };
                }
            },
            list({ limit = 100 } = {}) {
                try {
                    const count = Math.min(500, Math.max(1, Number.parseInt(limit, 10) || 100));
                    return db.prepare('SELECT * FROM admin_audit ORDER BY created_at DESC LIMIT ?').all(count);
                } catch { return []; }
            },
        };
    }

    async function loadOptionalModules() {
        let auditImpl = null;
        try {
            const mod = await import('./audit.mjs');
            const createAudit = mod?.createAudit || (typeof mod?.default === 'function' ? mod.default : mod?.default?.createAudit);
            if (typeof createAudit === 'function') auditImpl = createAudit({ db });
        } catch (error) {
            if (error?.code === 'ERR_MODULE_NOT_FOUND') {
                log.warn('[canopy] audit module not found; using built-in fallback');
            } else {
                log.warn('[canopy] failed to load audit module; using built-in fallback', error);
            }
        }
        if (!auditImpl) auditImpl = createFallbackAudit();

        let adminImpl = null;
        try {
            const mod = await import('./admin.mjs');
            const createAdmin = mod?.createAdmin || (typeof mod?.default === 'function' ? mod.default : mod?.default?.createAdmin);
            if (typeof createAdmin === 'function') {
                adminImpl = createAdmin({
                    db,
                    dbPath: database.path,
                    auth,
                    rooms,
                    settings,
                    config,
                    audit: auditImpl,
                    hooks,
                    log,
                    avatars,
                    chat,
                    getActiveAnnouncement,
                });
                log.info('[canopy] admin module loaded');
            } else {
                log.warn('[canopy] admin module has no createAdmin export; /admin disabled');
            }
        } catch (error) {
            if (error?.code === 'ERR_MODULE_NOT_FOUND') {
                log.warn('[canopy] admin module not found; /admin disabled');
            } else {
                log.warn('[canopy] failed to load admin module; /admin disabled', error);
            }
        }
        audit = auditImpl;
        admin = adminImpl;
        deps.admin = adminImpl;
        deps.audit = auditImpl;
        server.admin = adminImpl;
        server.audit = auditImpl;
    }

    // ---------------------------------------------------------------- lifecycle
    let httpServer = null;
    let started = false;
    let stopPromise = null;

    const server = {
        db,
        dbPath: database.path,
        config,
        settings,
        auth,
        friends,
        chat,
        avatars,
        rooms,
        hub,
        hooks,
        log,
        admin: null,
        audit: null,
        port: 0,
        url: '',
        hostGraceMs,
        maxActiveRoomsPerUser,
        maxActiveRoomsTotal,
        get httpServer() { return httpServer; },

        async start(portArg) {
            if (started) return { port: server.port, url: server.url };
            await loadOptionalModules();
            const listenPort = portArg !== undefined ? Number(portArg) : config.port;
            httpServer = http.createServer((req, res) => {
                httpHandler(req, res).catch((error) => {
                    log.error('[canopy] unhandled http error', error);
                    if (!res.headersSent && !res.writableEnded) {
                        try {
                            res.statusCode = 500;
                            res.setHeader('Content-Type', 'application/json; charset=utf-8');
                            res.end(JSON.stringify({ ok: false, error: 'invalid-arguments', message: 'Internal error' }));
                        } catch { /* ignore */ }
                    } else {
                        try { res.destroy(); } catch { /* ignore */ }
                    }
                });
            });
            httpServer.on('error', (error) => {
                log.error('[canopy] http server error', error);
            });
            httpServer.on('clientError', (error, socket) => {
                try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch { /* ignore */ }
            });
            attachWebSocket(httpServer, { hub, authenticate: authenticateUpgrade, log });
            try {
                await new Promise((resolve, reject) => {
                    const onError = (error) => {
                        httpServer.removeListener('listening', onListening);
                        reject(error);
                    };
                    const onListening = () => {
                        httpServer.removeListener('error', onError);
                        resolve();
                    };
                    httpServer.once('error', onError);
                    httpServer.once('listening', onListening);
                    httpServer.listen(listenPort, host);
                });
            } catch (error) {
                try { rooms.shutdown(); } catch { /* ignore */ }
                try { hub.stopHeartbeat(); hub.closeAll(); } catch { /* ignore */ }
                httpServer = null;
                throw error;
            }
            const address = httpServer.address();
            const actualPort = address && typeof address === 'object' ? address.port : listenPort;
            const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
            server.port = actualPort;
            server.url = `http://${displayHost}:${actualPort}`;
            started = true;
            rooms.startTick();
            hub.startHeartbeat(20000);
            log.info(`[canopy] listening on ${server.url}${config.publicUrl ? ` (public: ${config.publicUrl})` : ''}`);
            return { port: actualPort, url: server.url };
        },

        async stop() {
            if (stopPromise) return stopPromise;
            stopPromise = (async () => {
                stopping = true;
                try { rooms.shutdown(); } catch (error) { log.warn('[canopy] rooms shutdown failed', error); }
                try { hub.stopHeartbeat(); hub.closeAll(); } catch (error) { log.warn('[canopy] ws shutdown failed', error); }
                if (httpServer) {
                    const closing = httpServer;
                    httpServer = null;
                    await new Promise((resolve) => {
                        let done = false;
                        const finish = () => {
                            if (done) return;
                            done = true;
                            resolve();
                        };
                        try { closing.close(finish); } catch { finish(); }
                        try { closing.closeAllConnections?.(); } catch { /* ignore */ }
                        const timer = setTimeout(finish, 500);
                        timer.unref?.();
                    });
                }
                try { database.close(); } catch (error) { log.warn('[canopy] database close failed', error); }
                started = false;
                log.info('[canopy] server stopped');
            })();
            return stopPromise;
        },
    };

    return server;
}

// ------------------------------------------------------------------ main entry

function readPasswordFromPipe() {
    return new Promise((resolve) => {
        let data = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (chunk) => {
            data += chunk;
            if (data.includes('\n')) {
                const line = data.slice(0, data.indexOf('\n')).replace(/\r$/, '');
                try { process.stdin.pause(); } catch { /* ignore */ }
                resolve(line);
            }
        });
        process.stdin.on('end', () => resolve((data.split(/\r?\n/)[0]) ?? ''));
        process.stdin.on('error', () => resolve(''));
        process.stdin.resume();
    });
}

function readPasswordFromTty() {
    return new Promise((resolve) => {
        const stdin = process.stdin;
        let value = '';
        const wasRaw = Boolean(stdin.isRaw);
        process.stderr.write('Password: ');
        try { stdin.setRawMode(true); } catch { /* ignore */ }
        stdin.resume();
        stdin.setEncoding('utf8');
        const cleanup = () => {
            stdin.removeListener('data', onData);
            try { stdin.setRawMode(wasRaw); } catch { /* ignore */ }
            try { stdin.pause(); } catch { /* ignore */ }
        };
        const onData = (chunk) => {
            for (const ch of chunk) {
                if (ch === '\u0003') {
                    cleanup();
                    process.stderr.write('\n');
                    process.exit(130);
                }
                if (ch === '\r' || ch === '\n') {
                    cleanup();
                    process.stderr.write('\n');
                    resolve(value);
                    return;
                }
                if (ch === '\u007f' || ch === '\b') {
                    value = value.slice(0, -1);
                    continue;
                }
                if (ch >= ' ') value += ch;
            }
        };
        stdin.on('data', onData);
    });
}

async function readPasswordFromStdin() {
    if (process.stdin.isTTY) return readPasswordFromTty();
    return readPasswordFromPipe();
}

/**
 * CLI bootstrap: `node src/server.mjs create-admin <username>`
 * Uses CANOPY_DATA_DIR (same default as the server), reads the password from
 * CANOPY_NEW_ADMIN_PASSWORD or stdin (TTY prompt without echo, or piped line),
 * and never logs the password.
 */
async function runCreateAdminCli() {
    const username = process.argv[3];
    if (!username) {
        console.error('Usage: node src/server.mjs create-admin <username>');
        process.exitCode = 2;
        return;
    }
    let password = process.env.CANOPY_NEW_ADMIN_PASSWORD;
    if (password === undefined) password = await readPasswordFromStdin();
    else password = String(password).replace(/\r?\n$/, '');

    const config = loadConfig(process.env);
    config.dataDir = path.resolve(String(config.dataDir || './data'));
    const cliLog = {
        debug: () => {},
        info: (...args) => console.log(...args),
        warn: (...args) => console.error(...args),
        error: (...args) => console.error(...args),
    };
    let database;
    try {
        database = openDatabase(config.dataDir);
    } catch (error) {
        console.error(`[canopy] create-admin failed: ${error?.message || error}`);
        process.exitCode = 1;
        return;
    }
    try {
        const settings = createSettings({ db: database.db, config, log: cliLog });
        const auth = createAuth({ db: database.db, config, log: cliLog, settings, hooks: {} });
        try { auth.ensureAdmins(); } catch { /* ignore */ }
        const result = auth.createAdminAccount(username, password);
        if (!result || result.ok === false) {
            const code = result?.error || 'invalid-arguments';
            const message = result?.message ? ` (${result.message})` : '';
            console.error(`[canopy] create-admin failed: ${code}${message}`);
            process.exitCode = 1;
            return;
        }
        console.log(`[canopy] admin account ${result.created ? 'created' : 'updated'}: ${result.user.username} (${result.user.id})`);
    } catch (error) {
        console.error(`[canopy] create-admin failed: ${error?.message || error}`);
        process.exitCode = 1;
    } finally {
        try { database.close(); } catch { /* ignore */ }
    }
}

const isMainModule = (() => {
    try {
        const argv1 = process.argv[1];
        if (!argv1) return false;
        return path.resolve(argv1).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
    } catch {
        return false;
    }
})();

if (isMainModule) {
    if (process.argv[2] === 'create-admin') {
        runCreateAdminCli().catch((error) => {
            console.error(`[canopy] create-admin failed: ${error?.message || error}`);
            process.exitCode = 1;
        });
    } else {
        const instance = createServer();
        instance.start().then(({ url }) => {
            instance.log.info(`[canopy] ready at ${url}`);
        }).catch((error) => {
            instance.log.error('[canopy] failed to start', error);
            process.exitCode = 1;
        });
        const shutdown = (signal) => {
            instance.log.info(`[canopy] received ${signal}; shutting down`);
            instance.stop().then(() => process.exit(0)).catch(() => process.exit(1));
        };
        process.on('SIGINT', () => shutdown('SIGINT'));
        process.on('SIGTERM', () => shutdown('SIGTERM'));
        process.on('uncaughtException', (error) => {
            instance.log.error('[canopy] uncaught exception', error);
        });
        process.on('unhandledRejection', (error) => {
            instance.log.error('[canopy] unhandled rejection', error);
        });
    }
}
