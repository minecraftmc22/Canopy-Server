// test/helpers.mjs
// Shared test utilities for Canopy-Server: in-process server on a temp data dir,
// JSON HTTP client, and a minimal RFC 6455 WebSocket client (masked client frames).

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP = Object.freeze({ CONT: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xA });

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function makeTempDataDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'canopy-test-'));
}

function encodeClientFrame(opcode, payload) {
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8');
    const len = data.length;
    let header;
    if (len < 126) {
        header = Buffer.from([0x80 | opcode, 0x80 | len]);
    } else if (len <= 0xffff) {
        header = Buffer.alloc(4);
        header[0] = 0x80 | opcode;
        header[1] = 0x80 | 126;
        header.writeUInt16BE(len, 2);
    } else {
        header = Buffer.alloc(10);
        header[0] = 0x80 | opcode;
        header[1] = 0x80 | 127;
        header.writeUInt32BE(Math.floor(len / 0x100000000), 2);
        header.writeUInt32BE(len >>> 0, 6);
    }
    const mask = crypto.randomBytes(4);
    const masked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i += 1) masked[i] = data[i] ^ mask[i & 3];
    return Buffer.concat([header, mask, masked]);
}

function toMatch(match) {
    if (typeof match === 'function') return match;
    if (typeof match === 'string') return (frame) => frame.kind === match;
    if (match && typeof match === 'object') {
        return (frame) => Object.entries(match).every(([key, value]) => frame[key] === value);
    }
    throw new TypeError('waitFor expects a kind string, partial object or predicate function');
}

function describeMatch(match) {
    if (typeof match === 'string') return `kind=${match}`;
    if (typeof match === 'function') return match.name || 'predicate';
    try { return JSON.stringify(match); } catch { return String(match); }
}

const kindsOf = (frames) => (frames.length ? frames.map((frame) => frame.kind).join(', ') : '(none)');

/**
 * Connect a hand-written WebSocket client to `${baseUrl}/ws?token=${token}`.
 * Frames are JSON; `received` keeps every frame, `waitFor` consumes unclaimed ones.
 */
export function connectWs(baseUrl, token, { timeoutMs = 5000 } = {}) {
    const target = new URL(baseUrl);
    const host = target.hostname;
    const port = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
    const wsPath = `/ws?token=${encodeURIComponent(token)}`;
    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');

    return new Promise((resolveConnect, rejectConnect) => {
        let connectSettled = false;
        let connected = false;
        let closed = false;
        let closeInfo = null;
        let pendingFrameBuffer = Buffer.alloc(0);
        let handshakeBuffer = Buffer.alloc(0);
        let fragments = [];
        const received = [];
        const unclaimed = [];
        const waiters = [];
        const closeWaiters = [];

        const socket = net.connect({ host, port });
        socket.setNoDelay(true);

        const connectTimer = setTimeout(() => {
            failConnect(new Error(`WS connect timeout after ${timeoutMs}ms`));
        }, timeoutMs);

        const client = {
            received,
            get closed() { return closed; },
            get closeInfo() { return closeInfo; },
            send(frame) {
                if (closed || socket.destroyed) throw new Error('WS is already closed');
                socket.write(encodeClientFrame(OP.TEXT, JSON.stringify(frame)));
            },
            sendRaw(text) {
                if (closed || socket.destroyed) throw new Error('WS is already closed');
                socket.write(encodeClientFrame(OP.TEXT, text));
            },
            ping(payload = Buffer.alloc(0)) {
                if (closed || socket.destroyed) throw new Error('WS is already closed');
                socket.write(encodeClientFrame(OP.PING, payload));
            },
            count(kind) {
                return received.filter((frame) => frame.kind === kind).length;
            },
            drain() {
                return unclaimed.splice(0, unclaimed.length);
            },
            waitFor(match, waitMs = 4000) {
                const predicate = toMatch(match);
                for (let i = 0; i < unclaimed.length; i += 1) {
                    if (predicate(unclaimed[i])) {
                        const [frame] = unclaimed.splice(i, 1);
                        return Promise.resolve(frame);
                    }
                }
                if (closed) {
                    return Promise.reject(new Error(`WS closed before frame ${describeMatch(match)} arrived. Received: ${kindsOf(received)}`));
                }
                return new Promise((resolveWait, rejectWait) => {
                    const waiter = {
                        match: predicate,
                        label: describeMatch(match),
                        resolve: resolveWait,
                        reject: rejectWait,
                        timer: null,
                    };
                    waiter.timer = setTimeout(() => {
                        const index = waiters.indexOf(waiter);
                        if (index >= 0) waiters.splice(index, 1);
                        rejectWait(new Error(`Timed out waiting for WS frame ${waiter.label} after ${waitMs}ms. Received: ${kindsOf(received)}`));
                    }, waitMs);
                    waiters.push(waiter);
                });
            },
            waitForClose(waitMs = 4000) {
                if (closed) return Promise.resolve(closeInfo);
                return new Promise((resolveWait, rejectWait) => {
                    const entry = {
                        resolve: (info) => { clearTimeout(entry.timer); resolveWait(info); },
                        reject: (error) => { clearTimeout(entry.timer); rejectWait(error); },
                        timer: null,
                    };
                    entry.timer = setTimeout(() => {
                        const index = closeWaiters.indexOf(entry);
                        if (index >= 0) closeWaiters.splice(index, 1);
                        rejectWait(new Error(`Timed out waiting for WS close after ${waitMs}ms. Received: ${kindsOf(received)}`));
                    }, waitMs);
                    closeWaiters.push(entry);
                });
            },
            close() {
                if (closed) return;
                try { socket.write(encodeClientFrame(OP.CLOSE, Buffer.alloc(0))); } catch { /* ignore */ }
                try { socket.end(); } catch { /* ignore */ }
                finishClose({ reason: 'client-close' });
                const destroyTimer = setTimeout(() => {
                    try { socket.destroy(); } catch { /* ignore */ }
                }, 100);
                destroyTimer.unref?.();
            },
        };

        function resolveClient() {
            if (connectSettled) return;
            connectSettled = true;
            clearTimeout(connectTimer);
            resolveConnect(client);
        }

        function failConnect(error) {
            if (connectSettled) return;
            connectSettled = true;
            clearTimeout(connectTimer);
            try { socket.destroy(); } catch { /* ignore */ }
            rejectConnect(error);
        }

        function finishClose(info) {
            if (closed) return;
            closed = true;
            closeInfo = info;
            for (const waiter of [...waiters]) {
                clearTimeout(waiter.timer);
                waiter.reject(new Error(`WS closed (${info.reason || 'closed'}) while waiting for ${waiter.label}. Received: ${kindsOf(received)}`));
            }
            waiters.length = 0;
            for (const entry of [...closeWaiters]) {
                clearTimeout(entry.timer);
                entry.resolve(info);
            }
            closeWaiters.length = 0;
            if (!connectSettled) {
                failConnect(new Error(`WS closed before handshake (${info.reason || 'closed'})`));
            }
        }

        function dispatch(frame) {
            received.push(frame);
            let consumed = false;
            for (let i = waiters.length - 1; i >= 0; i -= 1) {
                const waiter = waiters[i];
                if (waiter.match(frame)) {
                    clearTimeout(waiter.timer);
                    waiters.splice(i, 1);
                    waiter.resolve(frame);
                    consumed = true;
                }
            }
            if (!consumed) unclaimed.push(frame);
        }

        function handleFrame(opcode, fin, payload) {
            if (opcode === OP.PING) {
                if (!socket.destroyed) {
                    try { socket.write(encodeClientFrame(OP.PONG, payload)); } catch { /* ignore */ }
                }
                return;
            }
            if (opcode === OP.PONG) return;
            if (opcode === OP.CLOSE) {
                if (!socket.destroyed) {
                    try { socket.write(encodeClientFrame(OP.CLOSE, Buffer.alloc(0))); } catch { /* ignore */ }
                }
                try { socket.end(); } catch { /* ignore */ }
                finishClose({ reason: 'server-close' });
                return;
            }
            if (opcode === OP.TEXT || opcode === OP.BINARY || opcode === OP.CONT) {
                if (opcode === OP.CONT) {
                    fragments.push(payload);
                } else {
                    fragments = [payload];
                }
                if (fin) {
                    const text = Buffer.concat(fragments).toString('utf8');
                    fragments = [];
                    let frame;
                    try {
                        frame = JSON.parse(text);
                    } catch {
                        frame = { kind: '__raw__', raw: text };
                    }
                    if (frame && typeof frame === 'object' && !Array.isArray(frame)) {
                        dispatch(frame);
                    } else {
                        dispatch({ kind: '__json__', value: frame });
                    }
                }
            }
        }

        function processFrames(chunk) {
            pendingFrameBuffer = Buffer.concat([pendingFrameBuffer, chunk]);
            while (pendingFrameBuffer.length >= 2 && !closed) {
                const b0 = pendingFrameBuffer[0];
                const b1 = pendingFrameBuffer[1];
                const fin = (b0 & 0x80) !== 0;
                const rsv = b0 & 0x70;
                const opcode = b0 & 0x0f;
                const masked = (b1 & 0x80) !== 0;
                let len = b1 & 0x7f;
                let offset = 2;
                if (rsv !== 0) throw new Error('server frame has reserved bits set');
                if (len === 126) {
                    if (pendingFrameBuffer.length < 4) return;
                    len = pendingFrameBuffer.readUInt16BE(2);
                    offset = 4;
                } else if (len === 127) {
                    if (pendingFrameBuffer.length < 10) return;
                    const high = pendingFrameBuffer.readUInt32BE(2);
                    if (high !== 0) throw new Error('WS frame too large');
                    len = pendingFrameBuffer.readUInt32BE(6);
                    offset = 10;
                }
                let mask = null;
                if (masked) {
                    if (pendingFrameBuffer.length < offset + 4) return;
                    mask = pendingFrameBuffer.subarray(offset, offset + 4);
                    offset += 4;
                }
                if (pendingFrameBuffer.length < offset + len) return;
                const raw = pendingFrameBuffer.subarray(offset, offset + len);
                let payload;
                if (mask) {
                    payload = Buffer.allocUnsafe(len);
                    for (let i = 0; i < len; i += 1) payload[i] = raw[i] ^ mask[i & 3];
                } else {
                    payload = Buffer.from(raw);
                }
                pendingFrameBuffer = pendingFrameBuffer.subarray(offset + len);
                handleFrame(opcode, fin, payload);
            }
        }

        socket.on('connect', () => {
            const hostHeader = target.port ? `${host}:${target.port}` : host;
            socket.write(
                `GET ${wsPath} HTTP/1.1\r\n`
                + `Host: ${hostHeader}\r\n`
                + 'Upgrade: websocket\r\n'
                + 'Connection: Upgrade\r\n'
                + `Sec-WebSocket-Key: ${key}\r\n`
                + 'Sec-WebSocket-Version: 13\r\n'
                + '\r\n',
            );
        });

        socket.on('data', (chunk) => {
            try {
                if (!connected) {
                    handshakeBuffer = Buffer.concat([handshakeBuffer, chunk]);
                    const headerEnd = handshakeBuffer.indexOf('\r\n\r\n');
                    if (headerEnd === -1) {
                        if (handshakeBuffer.length > 32 * 1024) {
                            failConnect(new Error('WS handshake response too large'));
                        }
                        return;
                    }
                    const headerText = handshakeBuffer.subarray(0, headerEnd).toString('utf8');
                    const rest = handshakeBuffer.subarray(headerEnd + 4);
                    handshakeBuffer = Buffer.alloc(0);
                    const lines = headerText.split('\r\n');
                    const statusLine = lines[0] || '';
                    const statusMatch = /^HTTP\/\d\.\d\s+(\d+)/.exec(statusLine);
                    const status = statusMatch ? Number(statusMatch[1]) : 0;
                    if (status !== 101) {
                        failConnect(new Error(`WS handshake failed: ${statusLine}`));
                        return;
                    }
                    const acceptLine = lines.find((line) => line.toLowerCase().startsWith('sec-websocket-accept:')) || '';
                    const acceptValue = acceptLine.split(':').slice(1).join(':').trim();
                    if (acceptValue && acceptValue !== expectedAccept) {
                        failConnect(new Error('WS handshake returned an unexpected Sec-WebSocket-Accept'));
                        return;
                    }
                    connected = true;
                    resolveClient();
                    if (rest.length) processFrames(rest);
                    return;
                }
                processFrames(chunk);
            } catch (error) {
                failConnect(error);
                finishClose({ reason: 'protocol-error', error });
                try { socket.destroy(); } catch { /* ignore */ }
            }
        });

        socket.on('error', (error) => {
            failConnect(error);
            finishClose({ reason: 'socket-error', error });
        });
        socket.on('close', () => finishClose({ reason: 'socket-close' }));
        socket.on('end', () => finishClose({ reason: 'socket-end' }));
    });
}

/**
 * Start an in-process Canopy-Server on a random port with its own temp data dir.
 * Returns { server, port, url, dataDir, connect(token), api(path, opts), stop() }.
 */
export async function startTestServer(options = {}) {
    const mod = await import('../src/server.mjs');
    const createServer = mod.createServer;
    if (typeof createServer !== 'function') {
        throw new Error('src/server.mjs does not export createServer(options)');
    }
    const dataDir = options.dataDir ?? makeTempDataDir();
    fs.mkdirSync(dataDir, { recursive: true });
    const server = createServer({
        port: 0,
        admins: [],
        adminIps: [],
        ...options,
        dataDir,
    });
    const started = await server.start(0);
    const port = started?.port ?? server.address?.()?.port ?? server.port;
    const url = started?.url ?? server.url ?? `http://127.0.0.1:${port}`;
    if (!port) throw new Error('server.start() did not report a listening port');

    const clients = new Set();
    let stopped = false;
    return {
        server,
        port,
        url,
        dataDir,
        async connect(token) {
            const client = await connectWs(url, token);
            clients.add(client);
            return client;
        },
        api(pathname, opts) {
            return api(url, pathname, opts);
        },
        async stop() {
            if (stopped) return;
            stopped = true;
            for (const client of [...clients]) {
                try { client.close(); } catch { /* ignore */ }
            }
            clients.clear();
            await server.stop();
        },
    };
}

/** Fetch JSON/text from the server. Returns { status, ok, headers, buffer, text, json }. */
export async function api(baseUrl, pathname, options = {}) {
    const { method = 'GET', token, body, rawBody, headers = {}, timeoutMs = 10000 } = options;
    const target = new URL(pathname, baseUrl).toString();
    const finalHeaders = new Headers(headers);
    if (token) finalHeaders.set('authorization', `Bearer ${token}`);
    let payload;
    if (rawBody !== undefined) {
        payload = rawBody;
        if (!finalHeaders.has('content-type')) finalHeaders.set('content-type', 'application/json');
    } else if (body !== undefined) {
        payload = typeof body === 'string' ? body : JSON.stringify(body);
        finalHeaders.set('content-type', 'application/json');
    }
    const res = await fetch(target, {
        method,
        headers: finalHeaders,
        body: payload,
        redirect: options.redirect ?? 'manual',
        signal: AbortSignal.timeout(timeoutMs),
    });
    const buffer = Buffer.from(await res.arrayBuffer());
    const text = buffer.toString('utf8');
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, ok: res.ok, headers: res.headers, buffer, text, json };
}

export async function registerUser(baseUrl, username, password = 'password123', extra = {}) {
    const res = await api(baseUrl, '/api/register', { method: 'POST', body: { username, password, ...extra } });
    if (!res.json?.ok) throw new Error(`register ${username} failed (${res.status}): ${res.text}`);
    return res.json;
}

export async function loginUser(baseUrl, username, password = 'password123') {
    const res = await api(baseUrl, '/api/login', { method: 'POST', body: { username, password } });
    if (!res.json?.ok) throw new Error(`login ${username} failed (${res.status}): ${res.text}`);
    return res.json;
}

/**
 * Bootstrap an admin account through server.auth.createAdminAccount and log it in.
 * Public /api/register rejects configured admin names (`admin-protected`), so the
 * bootstrap must never go through it. Returns the login payload { ok, token, user }.
 */
export async function bootstrapAdmin(ctx, username = 'admin', password = 'adminpassword') {
    const created = ctx.server.auth.createAdminAccount(username, password);
    assert.equal(created?.ok, true, `createAdminAccount(${username}) failed: ${JSON.stringify(created)}`);
    const admin = await loginUser(ctx.url, username, password);
    assert.equal(admin.user?.isAdmin, true, 'bootstrapped admin should have isAdmin true');
    return admin;
}

/**
 * Start a test server with `admins` configured and bootstrap its admin account.
 * On any bootstrap failure the server is stopped before throwing so a failing
 * test can never leave a listening server behind (which hung the whole runner).
 */
export async function bootAdmin(options = {}) {
    const ctx = await startTestServer({ admins: ['admin'], ...options });
    try {
        const admin = await bootstrapAdmin(ctx);
        return { ctx, admin };
    } catch (error) {
        await ctx.stop();
        throw error;
    }
}

export function expectApiError(res, expected) {
    assert.equal(res.json?.ok, false, `expected ok:false, got HTTP ${res.status}: ${res.text}`);
    assert.ok(res.status >= 400, `expected an HTTP error status, got ${res.status}: ${res.text}`);
    if (expected) {
        const allowed = Array.isArray(expected) ? expected : [expected];
        assert.ok(
            allowed.includes(res.json.error),
            `expected error ${allowed.join(' / ')}, got ${res.json.error} (${res.status} ${res.text})`,
        );
    }
    return res.json;
}

export function expectWsError(frame, expected) {
    assert.equal(frame.kind, 'error', `expected an error frame, got ${JSON.stringify(frame)}`);
    if (expected) {
        const allowed = Array.isArray(expected) ? expected : [expected];
        assert.ok(
            allowed.includes(frame.error),
            `expected error ${allowed.join(' / ')}, got ${frame.error} (${JSON.stringify(frame)})`,
        );
    }
    return frame;
}

/** Wait for the next WS `error` frame and assert its error code. */
export async function waitWsError(client, expected, waitMs = 4000) {
    const frame = await client.waitFor('error', waitMs);
    return expectWsError(frame, expected);
}

/** Send a client frame, then wait for the resulting WS `error` frame. */
export async function sendExpectWsError(client, frame, expected, waitMs = 4000) {
    client.drain();
    client.send(frame);
    const reply = await client.waitFor('error', waitMs);
    return expectWsError(reply, expected);
}

/** Assert that no new frame matching `match` arrives within `waitMs`. */
export async function expectNoFrame(client, match, waitMs = 600) {
    const predicate = toMatch(match);
    try {
        await client.waitFor(predicate, waitMs);
    } catch (error) {
        if (String(error?.message || '').startsWith('Timed out waiting for WS frame')) return;
        throw error;
    }
    assert.fail(`unexpected WS frame matching ${describeMatch(match)}`);
}

export const TEST_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
export const TEST_PNG_DATA_URL = `data:image/png;base64,${TEST_PNG_BASE64}`;
export const TEST_PNG_BYTES = Buffer.from(TEST_PNG_BASE64, 'base64');

export function makeSong(id, extra = {}) {
    return {
        source: 'netease',
        id: String(id),
        title: `Song ${id}`,
        artist: 'Artist',
        album: 'Album',
        durationMs: 210000,
        coverUrl: null,
        ...extra,
    };
}
