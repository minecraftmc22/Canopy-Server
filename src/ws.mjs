// Canopy-Server/src/ws.mjs
// Minimal RFC 6455 WebSocket server (text JSON frames) and the user connection hub.

import crypto from 'node:crypto';
import { LIMITS } from './protocol.mjs';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP = { CONT: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };
const MAX_FRAME = LIMITS.WS_MAX_FRAME;
const MAX_OUTBOUND_BUFFER = 8 * 1024 * 1024;
const HEARTBEAT_MS = 20000;

const acceptKey = (key) => crypto.createHash('sha1').update(key + GUID).digest('base64');

/** Encode an unmasked server frame. */
export function encodeFrame(opcode, payload) {
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8');
    const length = data.length;
    let header;
    if (length < 126) {
        header = Buffer.from([0x80 | opcode, length]);
    } else if (length <= 0xffff) {
        header = Buffer.alloc(4);
        header[0] = 0x80 | opcode;
        header[1] = 126;
        header.writeUInt16BE(length, 2);
    } else {
        header = Buffer.alloc(10);
        header[0] = 0x80 | opcode;
        header[1] = 127;
        header.writeUInt32BE(0, 2);
        header.writeUInt32BE(length, 6);
    }
    return Buffer.concat([header, data]);
}

/**
 * Wrap an upgraded socket into a client object.
 */
function wrapSocket(socket, head) {
    let buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    let open = true;
    let fragments = [];
    let fragOpcode = 0;
    let fragBytes = 0;
    let messageHandler = null;
    let closeHandler = null;
    const meta = {
        connectedAt: Date.now(),
        lastActivityAt: Date.now(),
        lastPongAt: 0,
        userId: null,
        username: '',
        ip: '',
        tokenHash: '',
    };

    let cleaned = false;
    const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        open = false;
        fragments = [];
        try { closeHandler?.(); } catch { /* user callback must not break cleanup */ }
    };

    const writeFrame = (opcode, payload) => {
        if (!open || socket.destroyed) return false;
        try {
            socket.write(encodeFrame(opcode, payload));
            return true;
        } catch {
            return false;
        }
    };

    function handleFrame(fin, opcode, payload) {
        switch (opcode) {
            case OP.PING:
                writeFrame(OP.PONG, payload);
                break;
            case OP.PONG:
                meta.lastPongAt = Date.now();
                break;
            case OP.CLOSE:
                writeFrame(OP.CLOSE, Buffer.alloc(0));
                try { socket.end(); } catch { /* noop */ }
                cleanup();
                break;
            case OP.TEXT:
            case OP.BINARY:
            case OP.CONT: {
                if (opcode === OP.CONT) {
                    if (!fragOpcode) throw new Error('unexpected continuation frame');
                    fragments.push(payload);
                } else {
                    if (fragOpcode) throw new Error('new data frame while fragmented message pending');
                    fragOpcode = opcode;
                    fragments = [payload];
                    fragBytes = 0;
                }
                fragBytes += payload.length;
                if (fragBytes > MAX_FRAME) throw new Error('fragmented message exceeds limit');
                if (fin) {
                    const merged = Buffer.concat(fragments);
                    const text = merged.toString('utf8');
                    fragments = [];
                    fragOpcode = 0;
                    fragBytes = 0;
                    try { messageHandler?.(text); } catch { /* handler errors do not break parsing */ }
                }
                break;
            }
            default:
                throw new Error(`unknown opcode ${opcode}`);
        }
    }

    function parse() {
        while (open && buffer.length >= 2) {
            const first = buffer[0];
            const second = buffer[1];
            const fin = (first & 0x80) !== 0;
            const rsv = first & 0x70;
            const opcode = first & 0x0f;
            const masked = (second & 0x80) !== 0;
            let length = second & 0x7f;
            let offset = 2;
            if (rsv !== 0) throw new Error('rsv bits set without extensions');
            if (length === 126) {
                if (buffer.length < 4) return;
                length = buffer.readUInt16BE(2);
                offset = 4;
            } else if (length === 127) {
                if (buffer.length < 10) return;
                const high = buffer.readUInt32BE(2);
                if (high !== 0) throw new Error('frame too large');
                length = buffer.readUInt32BE(6);
                offset = 10;
            }
            if (length > MAX_FRAME) throw new Error('frame exceeds limit');
            if (!masked) throw new Error('client frame must be masked');
            if (buffer.length < offset + 4 + length) return;
            const mask = buffer.subarray(offset, offset + 4);
            const payload = Buffer.allocUnsafe(length);
            const start = offset + 4;
            for (let i = 0; i < length; i += 1) payload[i] = buffer[start + i] ^ mask[i & 3];
            buffer = buffer.subarray(start + length);
            handleFrame(fin, opcode, payload);
        }
    }

    socket.on('error', () => cleanup());
    socket.on('close', () => cleanup());
    socket.on('end', () => cleanup());
    socket.on('data', (chunk) => {
        if (!open) return;
        meta.lastActivityAt = Date.now();
        buffer = Buffer.concat([buffer, chunk]);
        try {
            parse();
        } catch {
            try { socket.destroy(); } catch { /* noop */ }
            cleanup();
        }
    });

    const client = {
        meta,
        socket,
        isOpen: () => open,
        send(text) {
            if (!open || socket.destroyed) return false;
            if (socket.writableLength > MAX_OUTBOUND_BUFFER) {
                try { socket.destroy(); } catch { /* noop */ }
                cleanup();
                return false;
            }
            return writeFrame(OP.TEXT, text);
        },
        ping() {
            if (!open || socket.destroyed) return;
            writeFrame(OP.PING, Buffer.alloc(0));
        },
        close(code = 1000) {
            if (!open) return;
            const payload = Buffer.alloc(2);
            payload.writeUInt16BE(Number.isInteger(code) ? code : 1000, 0);
            writeFrame(OP.CLOSE, payload);
            try { socket.end(); } catch { /* noop */ }
            cleanup();
        },
        onMessage(handler) { messageHandler = handler; },
        onClose(handler) { closeHandler = handler; },
    };
    return client;
}

/**
 * Connection hub: maps users to clients, sends/broadcasts frames, tracks presence.
 */
export function createHub({
    log = null,
    onConnect = null,
    onDisconnect = null,
    onMessage = null,
    resolveRoomMembers = null,
    heartbeatMs = HEARTBEAT_MS,
} = {}) {
    const clients = new Set();
    const byUser = new Map();
    let heartbeat = null;

    const serialize = (frame) => (typeof frame === 'string' ? frame : JSON.stringify(frame));

    const sendToClient = (client, frame) => {
        if (!client || typeof client.send !== 'function') return false;
        try { return client.send(serialize(frame)); } catch { return false; }
    };

    const sendToUser = (userId, frame) => {
        const set = byUser.get(userId);
        if (!set || !set.size) return 0;
        const text = serialize(frame);
        let sent = 0;
        for (const client of set) {
            try {
                if (client.send(text)) sent += 1;
            } catch { /* ignore */ }
        }
        return sent;
    };

    const broadcastAll = (frame) => {
        const text = serialize(frame);
        let sent = 0;
        for (const client of clients) {
            try {
                if (client.send(text)) sent += 1;
            } catch { /* ignore */ }
        }
        return sent;
    };

    const broadcastToRoom = (roomId, frame, excludeUserId = null) => {
        let userIds = [];
        try { userIds = resolveRoomMembers?.(roomId) || []; } catch { userIds = []; }
        if (!userIds.length) return 0;
        const text = serialize(frame);
        let sent = 0;
        for (const userId of userIds) {
            if (excludeUserId && userId === excludeUserId) continue;
            const set = byUser.get(userId);
            if (!set) continue;
            for (const client of set) {
                try {
                    if (client.send(text)) sent += 1;
                } catch { /* ignore */ }
            }
        }
        return sent;
    };

    const disconnectUser = (userId, frame) => {
        const set = byUser.get(userId);
        if (!set || !set.size) return 0;
        const list = [...set];
        if (frame !== undefined) {
            const text = serialize(frame);
            for (const client of list) {
                try { client.send(text); } catch { /* ignore */ }
            }
        }
        for (const client of list) {
            try { client.close(); } catch { /* ignore */ }
        }
        return list.length;
    };

    /** Close every connection matching predicate(client); optionally send a frame first. */
    const disconnectWhere = (predicate, frame) => {
        if (typeof predicate !== 'function') return 0;
        const text = frame === undefined ? null : serialize(frame);
        let count = 0;
        for (const client of [...clients]) {
            let matches = false;
            try { matches = !!predicate(client); } catch { matches = false; }
            if (!matches) continue;
            if (text !== null) {
                try { client.send(text); } catch { /* ignore */ }
            }
            try { client.close(); count += 1; } catch { /* ignore */ }
        }
        return count;
    };

    const disconnectByTokenHash = (tokenHash, frame) => {
        if (typeof tokenHash !== 'string' || !tokenHash) return 0;
        return disconnectWhere((client) => client.meta?.tokenHash === tokenHash, frame);
    };

    const disconnectUserExceptToken = (userId, keepTokenHash, frame) => {
        const keep = typeof keepTokenHash === 'string' ? keepTokenHash : '';
        return disconnectWhere(
            (client) => client.meta?.userId === userId && (!keep || client.meta?.tokenHash !== keep),
            frame,
        );
    };

    const register = (client, user) => {
        if (!client || !user) return;
        client.user = user;
        client.meta.userId = user.id;
        client.meta.username = user.username || '';
        clients.add(client);
        let set = byUser.get(user.id);
        if (!set) {
            set = new Set();
            byUser.set(user.id, set);
        }
        set.add(client);
        client.onMessage((text) => {
            try { onMessage?.(client, text); } catch (error) { log?.warn?.('[canopy] ws message handler threw', error); }
        });
        client.onClose(() => {
            const wasRegistered = clients.delete(client);
            const userSet = byUser.get(user.id);
            if (userSet) {
                userSet.delete(client);
                if (!userSet.size) byUser.delete(user.id);
            }
            if (wasRegistered) {
                try { onDisconnect?.(user.id, client); } catch (error) { log?.warn?.('[canopy] ws disconnect handler threw', error); }
            }
        });
        try {
            onConnect?.(client, user);
        } catch (error) {
            log?.warn?.('[canopy] ws connect handler threw', error);
            try { client.close(); } catch { /* ignore */ }
        }
    };

    const closeAll = () => {
        for (const client of [...clients]) {
            try { client.close(); } catch { /* ignore */ }
        }
    };

    const startHeartbeat = (intervalMs = heartbeatMs) => {
        if (heartbeat) return;
        heartbeat = setInterval(() => {
            const now = Date.now();
            for (const client of [...clients]) {
                if (!client.isOpen()) {
                    try { client.close(); } catch { /* ignore */ }
                    continue;
                }
                const lastSeen = client.meta?.lastActivityAt || client.meta?.connectedAt || 0;
                if (lastSeen && now - lastSeen > intervalMs * 3) {
                    try { client.close(); } catch { /* ignore */ }
                    continue;
                }
                client.ping();
            }
        }, intervalMs);
        heartbeat.unref?.();
    };

    const stopHeartbeat = () => {
        if (heartbeat) clearInterval(heartbeat);
        heartbeat = null;
    };

    return {
        clients,
        register,
        sendToClient,
        sendToUser,
        broadcastAll,
        broadcastToRoom,
        disconnectUser,
        disconnectWhere,
        disconnectByTokenHash,
        disconnectUserExceptToken,
        isOnline: (userId) => byUser.has(userId),
        onlineCount: () => byUser.size,
        connectionCount: () => clients.size,
        connectedUserIds: () => [...byUser.keys()],
        closeAll,
        startHeartbeat,
        stopHeartbeat,
    };
}

function rejectUpgrade(socket, status, statusText, errorCode) {
    const body = JSON.stringify({ ok: false, error: errorCode || 'unauthorized' });
    const payload = Buffer.from(body, 'utf8');
    try {
        socket.write(
            `HTTP/1.1 ${status} ${statusText}\r\n`
            + 'Content-Type: application/json; charset=utf-8\r\n'
            + `Content-Length: ${payload.length}\r\n`
            + 'Cache-Control: no-store\r\n'
            + 'Connection: close\r\n\r\n'
            + body,
        );
        socket.end();
    } catch { /* ignore */ }
    try { socket.destroy(); } catch { /* ignore */ }
}

/**
 * Attach WebSocket upgrade handling to a node:http server.
 */
export function attachWebSocket(server, { hub, authenticate, log = null } = {}) {
    server.on('upgrade', (req, socket, head) => {
        socket.on('error', () => { try { socket.destroy(); } catch { /* noop */ } });
        try {
            let url;
            try {
                url = new URL(req.url || '/', 'http://localhost');
            } catch {
                rejectUpgrade(socket, 400, 'Bad Request', 'invalid-arguments');
                return;
            }
            if (url.pathname !== '/ws') {
                rejectUpgrade(socket, 404, 'Not Found', 'not-found');
                return;
            }
            const upgrade = String(req.headers.upgrade || '').toLowerCase();
            const connection = String(req.headers.connection || '').toLowerCase();
            const key = req.headers['sec-websocket-key'];
            if (upgrade !== 'websocket' || !connection.includes('upgrade')
                || typeof key !== 'string' || !key) {
                rejectUpgrade(socket, 400, 'Bad Request', 'invalid-arguments');
                return;
            }
            let authResult;
            try {
                authResult = authenticate ? authenticate(req, url) : { ok: false, status: 401, error: 'unauthorized' };
            } catch (error) {
                log?.error?.('[canopy] ws authenticate failed', error);
                rejectUpgrade(socket, 500, 'Internal Server Error', 'invalid-arguments');
                return;
            }
            if (!authResult || !authResult.ok) {
                const status = authResult?.status || 401;
                const text = status === 403 ? 'Forbidden' : status === 404 ? 'Not Found' : 'Unauthorized';
                rejectUpgrade(socket, status, text, authResult?.error || 'unauthorized');
                return;
            }
            const accept = acceptKey(key);
            try {
                socket.write(
                    'HTTP/1.1 101 Switching Protocols\r\n'
                    + 'Upgrade: websocket\r\n'
                    + 'Connection: Upgrade\r\n'
                    + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
                );
                socket.setNoDelay?.(true);
            } catch {
                try { socket.destroy(); } catch { /* noop */ }
                return;
            }
            const client = wrapSocket(socket, head);
            client.meta.ip = authResult.ip || '';
            client.meta.tokenHash = authResult.tokenHash || '';
            hub.register(client, authResult.user);
        } catch (error) {
            log?.error?.('[canopy] ws upgrade failed', error);
            try { socket.destroy(); } catch { /* noop */ }
        }
    });
    return { hub };
}
