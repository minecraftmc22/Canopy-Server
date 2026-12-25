// test/contract.test.mjs
// Contract additions: reserved admin names, rightmost-XFF trust proxy, host grace
// timer, short room-cover URLs, single active room, logout WS close, rate limits
// (join/chat/favorites), sensitive-word matching, admin IPv6 support, admin chat
// deletion broadcast and WS requestId echo.

import test from 'node:test';
import assert from 'node:assert/strict';
import { ipMatchesCidr } from '../src/http.mjs';
import {
    TEST_PNG_BYTES,
    TEST_PNG_DATA_URL,
    api,
    bootAdmin,
    bootstrapAdmin,
    expectApiError,
    loginUser,
    makeSong,
    makeTempDataDir,
    registerUser,
    sendExpectWsError,
    sleep,
    startTestServer,
} from './helpers.mjs';

async function createRoomHttp(ctx, token, body = {}) {
    const res = await api(ctx.url, '/api/rooms', {
        method: 'POST',
        token,
        body: { title: 'Contract Room', ...body },
    });
    assert.equal(res.json?.ok, true, `create room failed: ${res.status} ${res.text}`);
    return res.json.room;
}

async function joinRoomHttp(ctx, token, code, extra = {}) {
    const res = await api(ctx.url, '/api/rooms/join', {
        method: 'POST',
        token,
        body: { code, ...extra },
    });
    assert.equal(res.json?.ok, true, `join room failed: ${res.status} ${res.text}`);
    return res.json;
}

async function createRoomWs(client, body = {}) {
    const title = body.title || 'Contract Room';
    client.drain();
    client.send({ type: 'room.create', title, ...body });
    return client.waitFor(
        (frame) => frame.kind === 'room.snapshot' && frame.room?.title === title,
        5000,
    );
}

async function joinRoomWs(client, code, extra = {}) {
    client.drain();
    client.send({ type: 'room.join', code, ...extra });
    return client.waitFor('room.snapshot', 5000);
}

test('configured admin names are reserved and bootstrap via createAdminAccount', async () => {
    const ctx = await startTestServer({ admins: ['admin'] });
    try {
        assert.equal(ctx.server.hostGraceMs, 60000);
        assert.equal(ctx.server.maxActiveRoomsPerUser, 5);
        assert.equal(ctx.server.maxActiveRoomsTotal, 500);

        expectApiError(
            await api(ctx.url, '/api/register', {
                method: 'POST',
                body: { username: 'admin', password: 'adminpassword' },
            }),
            'admin-protected',
        );
        // Reservation is case-insensitive while usernames keep their case.
        expectApiError(
            await api(ctx.url, '/api/register', {
                method: 'POST',
                body: { username: 'ADMIN', password: 'adminpassword' },
            }),
            'admin-protected',
        );

        const created = ctx.server.auth.createAdminAccount('admin', 'adminpassword');
        assert.equal(created.ok, true);
        assert.equal(created.created, true);
        assert.equal(created.user.isAdmin, true);

        const admin = await loginUser(ctx.url, 'admin', 'adminpassword');
        assert.equal(admin.user.isAdmin, true);
        assert.equal(admin.user.username, 'admin');

        // createAdminAccount on an existing account promotes it instead of failing.
        const plain = await registerUser(ctx.url, 'bossuser', 'password123');
        assert.equal(plain.user.isAdmin, false);
        const promoted = ctx.server.auth.createAdminAccount('bossuser', 'newpassword123');
        assert.equal(promoted.ok, true);
        assert.equal(promoted.created, false);
        assert.equal(promoted.user.isAdmin, true);
        const bossLogin = await loginUser(ctx.url, 'bossuser', 'newpassword123');
        assert.equal(bossLogin.user.isAdmin, true);
    } finally {
        await ctx.stop();
    }
});

test('existing users matching configured admins are promoted on startup', async () => {
    const dataDir = makeTempDataDir();
    const ctx1 = await startTestServer({ dataDir });
    try {
        const chief = await registerUser(ctx1.url, 'chief', 'password123');
        assert.equal(chief.user.isAdmin, false);
    } finally {
        await ctx1.stop();
    }

    const ctx2 = await startTestServer({ dataDir, admins: ['chief'] });
    try {
        // ensureAdmins runs while wiring the server, before any login happens.
        const row = ctx2.server.db.prepare('SELECT is_admin FROM users WHERE username = ?').get('chief');
        assert.equal(row?.is_admin, 1);
        const chief = await loginUser(ctx2.url, 'chief', 'password123');
        assert.equal(chief.user.isAdmin, true);
    } finally {
        await ctx2.stop();
    }
});

test('trustProxy trusts the rightmost X-Forwarded-For entry only', async () => {
    const ctx = await startTestServer({ trustProxy: true, admins: ['admin'] });
    try {
        const admin = await bootstrapAdmin(ctx);
        const ban = await api(ctx.url, '/api/admin/ips', {
            method: 'POST',
            token: admin.token,
            body: { cidr: '203.0.113.5', reason: 'xff-test' },
        });
        assert.equal(ban.json.ok, true);

        // The spoofable left entries are ignored; the rightmost one is the client.
        const spoofed = await api(ctx.url, '/api/health', {
            headers: { 'x-forwarded-for': '8.8.8.8, 203.0.113.5' },
        });
        assert.equal(spoofed.status, 403);
        assert.equal(spoofed.json.error, 'ip-banned');

        const clean = await api(ctx.url, '/api/health', {
            headers: { 'x-forwarded-for': '8.8.8.8, 9.9.9.9' },
        });
        assert.equal(clean.status, 200);

        // A blank rightmost entry is skipped, falling back to the next one.
        const trailingBlank = await api(ctx.url, '/api/health', {
            headers: { 'x-forwarded-for': '203.0.113.5, ' },
        });
        assert.equal(trailingBlank.status, 403);
    } finally {
        await ctx.stop();
    }

    // Without trustProxy the header is ignored and the socket address is used.
    const direct = await startTestServer({ admins: ['admin'] });
    try {
        const admin = await bootstrapAdmin(direct);
        const ban = await api(direct.url, '/api/admin/ips', {
            method: 'POST',
            token: admin.token,
            body: { cidr: '203.0.113.5', reason: 'xff-test' },
        });
        assert.equal(ban.json.ok, true);
        const spoofed = await api(direct.url, '/api/health', {
            headers: { 'x-forwarded-for': '203.0.113.5' },
        });
        assert.equal(spoofed.status, 200);
    } finally {
        await direct.stop();
    }
});

test('host grace timer closes solo rooms and transfers rooms with members', async () => {
    const ctx = await startTestServer({ hostGraceMs: 300 });
    try {
        const host = await registerUser(ctx.url, 'host', 'password123');
        const member = await registerUser(ctx.url, 'member', 'password123');

        // Solo HTTP-created room: the host never connects, so after the injected
        // grace the room closes because there is no one to hand over to.
        const solo = await createRoomHttp(ctx, host.token, { title: 'Grace Solo Room' });
        await sleep(400);
        let info = await api(ctx.url, `/api/rooms/info?code=${solo.code}`);
        assert.equal(info.json.room.closed, true);

        // With another member present the room is transferred instead of closing.
        const shared = await createRoomHttp(ctx, host.token, { title: 'Grace Shared Room' });
        await joinRoomHttp(ctx, member.token, shared.code);
        await sleep(400);
        info = await api(ctx.url, `/api/rooms/info?code=${shared.code}`);
        assert.equal(info.json.room.closed, false);
        assert.equal(info.json.room.host.id, member.user.id);
    } finally {
        await ctx.stop();
    }

    const envCtx = await startTestServer({ env: { CANOPY_HOST_GRACE_MS: '250' } });
    try {
        assert.equal(envCtx.server.hostGraceMs, 250);
    } finally {
        await envCtx.stop();
    }
});

test('member reconnect does not cancel the grace timer; host reconnect keeps the room', async () => {
    const ctx = await startTestServer({ hostGraceMs: 300 });
    try {
        const host = await registerUser(ctx.url, 'host', 'password123');
        const member = await registerUser(ctx.url, 'member', 'password123');
        const hostWs = await ctx.connect(host.token);
        const memberWs = await ctx.connect(member.token);
        try {
            await hostWs.waitFor('hello');
            await memberWs.waitFor('hello');
            const snapshot = await createRoomWs(hostWs, { title: 'Grace WS Room' });
            const room = snapshot.room;
            await joinRoomWs(memberWs, room.code);

            // Host goes offline (timer arms), then the member reconnects. The
            // reconnect must not clear the timer: the room is still transferred.
            hostWs.close();
            await sleep(80);
            const memberWs2 = await ctx.connect(member.token);
            try {
                await memberWs2.waitFor('hello');
                const transferred = await memberWs2.waitFor(
                    (frame) => frame.kind === 'room.updated' && frame.room?.hostId === member.user.id,
                    4000,
                );
                assert.equal(transferred.reason, 'host-transferred');
                const info = await api(ctx.url, `/api/rooms/info?code=${room.code}`);
                assert.equal(info.json.room.closed, false);
            } finally {
                memberWs2.close();
            }
        } finally {
            hostWs.close();
            memberWs.close();
        }
    } finally {
        await ctx.stop();
    }

    // A host returning inside the grace window keeps the room open.
    const ctx2 = await startTestServer({ hostGraceMs: 300 });
    try {
        const host = await registerUser(ctx2.url, 'host', 'password123');
        const hostWs = await ctx2.connect(host.token);
        try {
            await hostWs.waitFor('hello');
            const snapshot = await createRoomWs(hostWs, { title: 'Reconnect Room' });
            const room = snapshot.room;
            hostWs.close();
            await sleep(80);
            const hostWs2 = await ctx2.connect(host.token);
            try {
                const hello = await hostWs2.waitFor('hello');
                // hello.room is the full room snapshot.
                assert.equal(hello.room?.room?.id, room.id);
                await sleep(500);
                const info = await api(ctx2.url, `/api/rooms/info?code=${room.code}`);
                assert.equal(info.json.room.closed, false);
            } finally {
                hostWs2.close();
            }
        } finally {
            hostWs.close();
        }
    } finally {
        await ctx2.stop();
    }
});

test('room covers are stored and served as short /api/room-covers URLs', async () => {
    const ctx = await startTestServer();
    try {
        const host = await registerUser(ctx.url, 'host', 'password123');
        const hostWs = await ctx.connect(host.token);
        try {
            await hostWs.waitFor('hello');
            const snapshot = await createRoomWs(hostWs, { title: 'Cover Room' });
            const room = snapshot.room;

            hostWs.drain();
            const uploaded = await api(ctx.url, `/api/rooms/${room.id}/cover`, {
                method: 'POST',
                token: host.token,
                body: { dataUrl: TEST_PNG_DATA_URL },
            });
            assert.equal(uploaded.status, 200);
            assert.equal(uploaded.json.ok, true);
            const coverUrl = uploaded.json.cover;
            assert.match(coverUrl, new RegExp(`^/api/room-covers/${room.id}\\?v=\\d+$`));

            const updated = await hostWs.waitFor(
                (frame) => frame.kind === 'room.updated' && frame.room?.cover === coverUrl,
            );
            assert.equal(updated.reason, 'cover');

            const fetched = await api(ctx.url, coverUrl);
            assert.equal(fetched.status, 200);
            assert.match(fetched.headers.get('content-type') || '', /image\/png/i);
            assert.deepEqual(fetched.buffer, TEST_PNG_BYTES);

            const info = await api(ctx.url, `/api/rooms/info?code=${room.code}`);
            assert.equal(info.json.room.cover, coverUrl);
            const list = await api(ctx.url, '/api/rooms/public', { token: host.token });
            const listed = list.json.rooms.find((item) => item.id === room.id);
            assert.ok(listed);
            assert.equal(listed.cover, coverUrl);
            assert.equal(
                JSON.stringify({ info: info.json.room, listed, updated: updated.room }).includes('data:'),
                false,
                'no data URLs may appear in room payloads',
            );
        } finally {
            hostWs.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('single active room: creating or joining another room leaves the previous one', async () => {
    const ctx = await startTestServer();
    try {
        const hostA = await registerUser(ctx.url, 'hosta', 'password123');
        const hostB = await registerUser(ctx.url, 'hostb', 'password123');
        const roamer = await registerUser(ctx.url, 'roamer', 'password123');
        const wsA = await ctx.connect(hostA.token);
        const wsB = await ctx.connect(hostB.token);
        const wsR = await ctx.connect(roamer.token);
        try {
            await wsA.waitFor('hello');
            await wsB.waitFor('hello');
            await wsR.waitFor('hello');

            const roomA = (await createRoomWs(wsA, { title: 'Room A' })).room;
            await joinRoomWs(wsR, roomA.code);
            const roomB = (await createRoomWs(wsB, { title: 'Room B' })).room;

            // A member moving to another room simply leaves the old one.
            const roamerSnap = await joinRoomWs(wsR, roomB.code);
            assert.equal(roamerSnap.room.id, roomB.id);
            const infoA = await api(ctx.url, `/api/rooms/info?code=${roomA.code}`);
            assert.equal(infoA.json.room.memberCount, 1);
            assert.equal(infoA.json.room.closed, false);

            // A host creating a second room closes the host-only first room.
            const snapA2 = await createRoomWs(wsA, { title: 'Room A2' });
            assert.equal(snapA2.room.title, 'Room A2');
            const closed = await wsA.waitFor(
                (frame) => frame.kind === 'room.closed' && frame.roomId === roomA.id,
                3000,
            );
            assert.equal(closed.reason, 'host-left');
            const infoClosed = await api(ctx.url, `/api/rooms/info?code=${roomA.code}`);
            assert.equal(infoClosed.json.room.closed, true);
        } finally {
            wsA.close();
            wsB.close();
            wsR.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('logout closes the WebSocket of that token and invalidates the session', async () => {
    const ctx = await startTestServer();
    try {
        const user = await registerUser(ctx.url, 'logoutuser', 'password123');
        const ws = await ctx.connect(user.token);
        try {
            await ws.waitFor('hello');
            const out = await api(ctx.url, '/api/logout', { method: 'POST', token: user.token });
            assert.equal(out.json.ok, true);

            const forced = await ws.waitFor('force.logout', 3000);
            assert.equal(forced.reason, 'logout');
            const closeInfo = await ws.waitForClose(3000);
            assert.ok(closeInfo);

            const me = await api(ctx.url, '/api/me', { token: user.token });
            expectApiError(me, 'unauthorized');
        } finally {
            ws.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('favorites cap 200 per room and 30 toggles per minute per user', async () => {
    const ctx = await startTestServer();
    try {
        const host = await registerUser(ctx.url, 'host', 'password123');
        const hostWs = await ctx.connect(host.token);
        const members = [];
        try {
            await hostWs.waitFor('hello');
            const snapshot = await createRoomWs(hostWs, { title: 'Fav Cap Room' });
            const room = snapshot.room;
            for (let i = 0; i < 7; i += 1) {
                const u = await registerUser(ctx.url, `favuser${i}`, 'password123');
                const uws = await ctx.connect(u.token);
                await uws.waitFor('hello');
                await joinRoomWs(uws, room.code);
                members.push(uws);
            }

            let added = 0;
            const toggleOnce = async (client, song) => {
                added += 1;
                client.drain();
                client.send({ type: 'room.favorite.toggle', song });
                await client.waitFor(
                    (frame) => frame.kind === 'room.favorites' && frame.favorites.length === added,
                );
            };

            // The toggle limiter allows 30 changes per user per minute.
            for (let i = 0; i < 30; i += 1) await toggleOnce(members[0], makeSong(`cap${added}`));
            const limited = await sendExpectWsError(
                members[0],
                { type: 'room.favorite.toggle', song: makeSong('cap-rate-over') },
                'rate-limited',
            );
            assert.match(String(limited.message || ''), /Too many favorite changes/);

            for (const client of members.slice(1, 6)) {
                for (let i = 0; i < 30; i += 1) await toggleOnce(client, makeSong(`cap${added}`));
            }
            assert.equal(added, 180);
            const last = members[6];
            for (let i = 0; i < 20; i += 1) await toggleOnce(last, makeSong(`cap${added}`));
            assert.equal(added, 200);

            last.drain();
            last.send({ type: 'room.favorite.toggle', song: makeSong('cap-over-the-cap') });
            const capped = await last.waitFor('error', 3000);
            assert.equal(capped.error, 'forbidden');
            assert.match(String(capped.message || ''), /Favorites limit is 200/);
        } finally {
            for (const client of members) client.close();
            hostWs.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('room.join is rate limited to 20 attempts per minute', async () => {
    const ctx = await startTestServer();
    try {
        const user = await registerUser(ctx.url, 'joiner', 'password123');
        const ws = await ctx.connect(user.token);
        try {
            await ws.waitFor('hello');
            for (let i = 0; i < 20; i += 1) {
                await sendExpectWsError(ws, { type: 'room.join', code: '000000' }, 'room-not-found');
            }
            await sendExpectWsError(ws, { type: 'room.join', code: '000000' }, 'rate-limited');
        } finally {
            ws.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('chat allows a burst of 5 messages per 5 seconds then rate limits', async () => {
    const ctx = await startTestServer();
    try {
        const host = await registerUser(ctx.url, 'host', 'password123');
        const ws = await ctx.connect(host.token);
        try {
            await ws.waitFor('hello');
            await createRoomWs(ws, { title: 'Burst Room' });
            for (let i = 0; i < 5; i += 1) {
                ws.drain();
                ws.send({ type: 'chat.send', text: `burst ${i}` });
                await ws.waitFor(
                    (frame) => frame.kind === 'chat.message' && frame.message.text === `burst ${i}`,
                );
            }
            await sendExpectWsError(ws, { type: 'chat.send', text: 'one too many' }, 'rate-limited');
        } finally {
            ws.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('sensitive words merge overlapping masks, prefer block and ignore zero-width or case', async () => {
    const { ctx, admin } = await bootAdmin();
    try {
        const configRes = await api(ctx.url, '/api/admin/config', {
            method: 'PATCH',
            token: admin.token,
            body: {
                sensitiveWords: [
                    { word: 'boo', action: 'mask' },
                    { word: 'boom', action: 'block' },
                    { word: 'xy', action: 'mask' },
                    { word: 'yz', action: 'mask' },
                ],
            },
        });
        assert.equal(configRes.json.ok, true);

        const host = await registerUser(ctx.url, 'host', 'password123');
        const ws = await ctx.connect(host.token);
        try {
            await ws.waitFor('hello');
            await createRoomWs(ws, { title: 'Words Room' });

            // Overlapping mask rules cover the union of their spans.
            ws.drain();
            ws.send({ type: 'chat.send', text: 'wxyzend' });
            const masked = await ws.waitFor(
                (frame) => frame.kind === 'chat.message' && frame.message.text === 'w***end',
            );
            assert.ok(masked.message.id);

            // Block wins over mask when their spans overlap ('boom' hits both).
            await sendExpectWsError(ws, { type: 'chat.send', text: 'boom' }, 'sensitive-word');

            // Zero-width characters and casing do not hide a blocked word.
            await sendExpectWsError(ws, { type: 'chat.send', text: 'bo\u200bom' }, 'sensitive-word');
            await sendExpectWsError(ws, { type: 'chat.send', text: 'BOOM' }, 'sensitive-word');
        } finally {
            ws.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('admin supports IPv6 allowlist entries and IPv6 CIDR bans', async () => {
    const strict = await startTestServer({ admins: ['admin'], adminIps: ['2001:db8::/32'] });
    try {
        const admin = await bootstrapAdmin(strict);
        const denied = await api(strict.url, '/api/admin/config', { token: admin.token });
        assert.equal(denied.status, 403);
        assert.equal(denied.json.error, 'ip-not-allowed');
    } finally {
        await strict.stop();
    }

    const permissive = await startTestServer({ admins: ['admin'], adminIps: ['127.0.0.1', '2001:db8::/32'] });
    try {
        const admin = await bootstrapAdmin(permissive);
        const allowed = await api(permissive.url, '/api/admin/config', { token: admin.token });
        assert.equal(allowed.json.ok, true);

        const v6ban = await api(permissive.url, '/api/admin/ips', {
            method: 'POST',
            token: admin.token,
            body: { cidr: '2001:db8:85a3::/48', reason: 'ipv6-ban' },
        });
        assert.equal(v6ban.json.ok, true);
        assert.equal(v6ban.json.ip.cidr, '2001:db8:85a3::/48');

        expectApiError(
            await api(permissive.url, '/api/admin/ips', {
                method: 'POST',
                token: admin.token,
                body: { cidr: '2001:db8::/129' },
            }),
            'invalid-arguments',
        );

        const list = await api(permissive.url, '/api/admin/ips', { token: admin.token });
        assert.equal(list.json.ips.length, 1);
        assert.equal(list.json.ips[0].cidr, '2001:db8:85a3::/48');
        assert.equal(list.json.ips[0].active, true);
    } finally {
        await permissive.stop();
    }

    // The matcher behind hooks.disconnectIp understands IPv6 CIDRs too.
    assert.equal(ipMatchesCidr('2001:db8::1', '2001:db8::/32'), true);
    assert.equal(ipMatchesCidr('2001:db9::1', '2001:db8::/32'), false);
    assert.equal(ipMatchesCidr('127.0.0.1', '127.0.0.0/8'), true);
    assert.equal(ipMatchesCidr('192.168.1.10', '192.168.1.0/24'), true);
});

test('banning an IP closes the existing WebSocket connections from it', async () => {
    const ctx = await startTestServer({ admins: ['admin'] });
    try {
        const admin = await bootstrapAdmin(ctx);
        const user = await registerUser(ctx.url, 'bancatch', 'password123');
        const ws = await ctx.connect(user.token);
        try {
            await ws.waitFor('hello');
            const ban = await api(ctx.url, '/api/admin/ips', {
                method: 'POST',
                token: admin.token,
                body: { cidr: '127.0.0.1', reason: 'self-ban' },
            });
            assert.equal(ban.json.ok, true);

            const closeInfo = await ws.waitForClose(3000);
            assert.ok(closeInfo, 'existing WS should be closed by the IP ban');

            const health = await api(ctx.url, '/api/health');
            assert.equal(health.status, 403);
            assert.equal(health.json.error, 'ip-banned');
        } finally {
            ws.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('admin chat deletion broadcasts the full chat.message with deletedAt', async () => {
    const { ctx, admin } = await bootAdmin();
    try {
        const host = await registerUser(ctx.url, 'host', 'password123');
        const ws = await ctx.connect(host.token);
        try {
            await ws.waitFor('hello');
            const snapshot = await createRoomWs(ws, { title: 'Delete Chat Room' });
            ws.drain();
            ws.send({ type: 'chat.send', text: 'delete me please' });
            const sent = await ws.waitFor(
                (frame) => frame.kind === 'chat.message' && frame.message.text === 'delete me please',
            );
            const messageId = sent.message.id;
            assert.equal(sent.message.deletedAt, undefined);

            const del = await api(ctx.url, `/api/admin/messages/${messageId}?type=chat`, {
                method: 'DELETE',
                token: admin.token,
            });
            assert.equal(del.json.ok, true);

            const broadcast = await ws.waitFor(
                (frame) => frame.kind === 'chat.message' && frame.message.id === messageId
                    && frame.message.deletedAt !== undefined,
                3000,
            );
            assert.equal(broadcast.message.roomId, snapshot.room.id);
            assert.equal(broadcast.message.userId, host.user.id);
            assert.equal(broadcast.message.kind, 'user');
            assert.equal(broadcast.message.text, 'delete me please');
            assert.equal(typeof broadcast.message.createdAt, 'number');
            assert.equal(typeof broadcast.message.deletedAt, 'number');
        } finally {
            ws.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('WS error frames echo the client requestId', async () => {
    const ctx = await startTestServer();
    try {
        const user = await registerUser(ctx.url, 'echouser', 'password123');
        const ws = await ctx.connect(user.token);
        try {
            await ws.waitFor('hello');
            const unknown = await sendExpectWsError(
                ws,
                { type: 'nonsense.type', requestId: 'req-1' },
                'invalid-arguments',
            );
            assert.equal(unknown.requestId, 'req-1');

            const notMember = await sendExpectWsError(
                ws,
                { type: 'chat.send', text: 'hi', requestId: 42 },
                'not-member',
            );
            assert.equal(notMember.requestId, 42);

            const noEcho = await sendExpectWsError(ws, { type: 'chat.send', text: 'hi' }, 'not-member');
            assert.equal('requestId' in noEcho, false);
        } finally {
            ws.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('first-run admin setup via /api/admin/setup', async () => {
    const ctx = await startTestServer();
    try {
        const before = await api(ctx.url, '/api/admin/setup');
        assert.equal(before.status, 200);
        assert.equal(before.json.ok, true);
        assert.equal(before.json.needed, true);

        const created = await api(ctx.url, '/api/admin/setup', {
            method: 'POST',
            body: { username: 'rootadmin', password: 'password123', nickname: 'Root' },
        });
        assert.equal(created.status, 200, created.text);
        assert.equal(created.json.ok, true);
        assert.equal(created.json.user.isAdmin, true);
        assert.ok(created.json.token, 'setup should auto-login with a token');

        const login = await api(ctx.url, '/api/login', { method: 'POST', body: { username: 'rootadmin', password: 'password123' } });
        assert.equal(login.json.ok, true);
        assert.equal(login.json.user.isAdmin, true);

        const after = await api(ctx.url, '/api/admin/setup');
        assert.equal(after.json.needed, false);
        const again = await api(ctx.url, '/api/admin/setup', {
            method: 'POST',
            body: { username: 'other', password: 'password123' },
        });
        assert.equal(again.status, 403);
        assert.equal(again.json.error, 'forbidden');
    } finally {
        await ctx.stop();
    }

    const ctx2 = await startTestServer({ admins: ['admin'] });
    try {
        const bad = await api(ctx2.url, '/api/admin/setup', {
            method: 'POST',
            body: { username: 'other', password: 'password123' },
        });
        assert.equal(bad.status, 400);
        assert.equal(bad.json.error, 'admin-protected');
        const good = await api(ctx2.url, '/api/admin/setup', {
            method: 'POST',
            body: { username: 'admin', password: 'password123' },
        });
        assert.equal(good.status, 200, good.text);
        assert.equal(good.json.user.isAdmin, true);
    } finally {
        await ctx2.stop();
    }

    const ctx3 = await startTestServer();
    try {
        await registerUser(ctx3.url, 'normaluser', 'password123');
        const state = await api(ctx3.url, '/api/admin/setup');
        assert.equal(state.json.needed, false, 'once any account exists web setup must be closed');
        const blocked = await api(ctx3.url, '/api/admin/setup', {
            method: 'POST',
            body: { username: 'sneaky', password: 'password123' },
        });
        assert.equal(blocked.status, 403);
    } finally {
        await ctx3.stop();
    }
});
