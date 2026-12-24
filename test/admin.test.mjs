// test/admin.test.mjs
// Admin page/API: auth and IP whitelist, user/room/message management,
// announcements, config, sensitive words, IP bans, audit, logs, backups and exports.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
    api,
    bootAdmin,
    expectApiError,
    registerUser,
} from './helpers.mjs';

function pickArray(body, keys) {
    for (const key of keys) {
        if (Array.isArray(body?.[key])) return body[key];
    }
    if (Array.isArray(body)) return body;
    return null;
}

function configOf(body) {
    return body?.config ?? body;
}

async function createRoomWs(client, body = {}) {
    const title = body.title || 'Test Room';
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

test('/admin HTML is self-contained and admin APIs reject anonymous or non-admin callers', async () => {
    const { ctx, admin } = await bootAdmin();
    try {
        const regular = await registerUser(ctx.url, 'regular', 'password123');

        const page = await api(ctx.url, '/admin');
        assert.equal(page.status, 200);
        assert.match(page.headers.get('content-type') || '', /text\/html/i);
        assert.ok(page.text.length > 100);
        assert.match(page.text, /<html|<!doctype/i);
        const externalTag = /<(?:script|link|img|iframe|source|video|audio|object|embed)\b[^>]*(?:src|href|data)\s*=\s*["']\s*(?:https?:)?\/\//i;
        assert.equal(externalTag.test(page.text), false, 'admin page must not load external http(s) resources');
        assert.equal(/@import\s+(?:url\()?['"]?https?:\/\//i.test(page.text), false);

        const anonymous = await api(ctx.url, '/api/admin/stats');
        assert.ok([401, 403].includes(anonymous.status), `expected 401/403, got ${anonymous.status}`);
        expectApiError(anonymous, ['unauthorized', 'not-admin']);

        const nonAdmin = await api(ctx.url, '/api/admin/stats', { token: regular.token });
        assert.ok([401, 403].includes(nonAdmin.status), `expected 401/403, got ${nonAdmin.status}`);
        expectApiError(nonAdmin, ['not-admin', 'forbidden', 'unauthorized']);

        const stats = await api(ctx.url, '/api/admin/stats', { token: admin.token });
        assert.equal(stats.status, 200);
        assert.equal(stats.json.ok, true);
        const s = stats.json.stats;
        for (const key of ['onlineUsers', 'connections', 'activeRooms', 'totalRooms', 'totalUsers', 'messages24h', 'dm24h']) {
            assert.equal(typeof s[key], 'number', `stats.${key} should be a number`);
        }
        assert.equal(stats.json.version, '1.0.0');
        assert.equal(typeof stats.json.serverTime, 'number');
    } finally {
        await ctx.stop();
    }
});

test('admin users list/detail expose counts but never password hashes or tokens', async () => {
    const { ctx, admin } = await bootAdmin();
    try {
        const bob = await registerUser(ctx.url, 'bobmin', 'password123', { nickname: 'Bob' });
        await registerUser(ctx.url, 'carol', 'password123');

        const list = await api(ctx.url, '/api/admin/users?query=bob', { token: admin.token });
        assert.equal(list.status, 200);
        assert.equal(list.json.ok, true);
        assert.ok(Array.isArray(list.json.users));
        assert.equal(typeof list.json.total, 'number');
        assert.equal(list.json.total, 1);
        assert.equal(list.json.users.length, 1);
        assert.equal(list.json.users[0].id, bob.user.id);
        assert.equal(list.json.users[0].username, 'bobmin');
        const listJson = JSON.stringify(list.json);
        assert.equal(listJson.includes('passwordHash'), false);
        assert.equal(listJson.includes('password_hash'), false);
        assert.equal(listJson.includes('scrypt'), false);

        const all = await api(ctx.url, '/api/admin/users?page=1&limit=1', { token: admin.token });
        assert.equal(all.json.ok, true);
        assert.ok(all.json.users.length <= 1);
        assert.equal(all.json.total, 3);

        const detail = await api(ctx.url, `/api/admin/users/${bob.user.id}`, { token: admin.token });
        assert.equal(detail.status, 200);
        assert.equal(detail.json.ok, true);
        assert.equal(detail.json.user.id, bob.user.id);
        assert.equal(detail.json.user.username, 'bobmin');
        assert.equal(typeof detail.json.friendsCount, 'number');
        assert.equal(typeof detail.json.roomsCount, 'number');
        assert.equal(typeof detail.json.historyCount, 'number');
        assert.equal(detail.json.friendsCount, 0);
        const detailJson = JSON.stringify(detail.json);
        assert.equal(detailJson.includes('passwordHash'), false);
        assert.equal(detailJson.includes('password_hash'), false);
        assert.equal(detailJson.includes('scrypt'), false);
        assert.equal(detailJson.includes('password123'), false);

        const missing = await api(ctx.url, '/api/admin/users/u_missing', { token: admin.token });
        expectApiError(missing, 'not-found');
    } finally {
        await ctx.stop();
    }
});

test('ban disconnects WS, invalidates token and blocks login until unbanned', async () => {
    const { ctx, admin } = await bootAdmin();
    try {
        const bob = await registerUser(ctx.url, 'bobmin', 'password123');
        const bobWs = await ctx.connect(bob.token);
        try {
            await bobWs.waitFor('hello');

            const closePromise = bobWs.waitForClose(4000);
            const banned = await api(ctx.url, `/api/admin/users/${bob.user.id}/ban`, {
                method: 'POST',
                token: admin.token,
                body: { reason: 'spam' },
            });
            assert.equal(banned.status, 200);
            assert.equal(banned.json.ok, true);
            await closePromise;
            assert.ok(
                bobWs.received.some((frame) => frame.kind === 'account.banned'),
                'expected account.banned before the WS closes',
            );

            const withOldToken = await api(ctx.url, '/api/me', { token: bob.token });
            expectApiError(withOldToken, ['unauthorized', 'banned']);

            const loginBlocked = await api(ctx.url, '/api/login', {
                method: 'POST',
                body: { username: 'bobmin', password: 'password123' },
            });
            expectApiError(loginBlocked, 'banned');

            const auditBefore = await api(ctx.url, '/api/admin/audit?action=user.ban', { token: admin.token });
            assert.equal(auditBefore.json.ok, true);
            const entries = pickArray(auditBefore.json, ['audit', 'entries', 'items', 'rows']);
            assert.ok(entries && entries.length >= 1);
            assert.ok(entries.some((entry) => entry.action === 'user.ban'));
            const auditJson = JSON.stringify(entries);
            assert.equal(auditJson.includes('password123'), false);
            assert.equal(auditJson.includes(bob.token), false);

            const unbanned = await api(ctx.url, `/api/admin/users/${bob.user.id}/unban`, {
                method: 'POST',
                token: admin.token,
            });
            assert.equal(unbanned.status, 200);
            assert.equal(unbanned.json.ok, true);

            const relogin = await api(ctx.url, '/api/login', {
                method: 'POST',
                body: { username: 'bobmin', password: 'password123' },
            });
            assert.equal(relogin.json.ok, true);
            assert.equal(relogin.json.user.username, 'bobmin');

            const auditAfter = await api(ctx.url, '/api/admin/audit?action=user.unban', { token: admin.token });
            const unbanEntries = pickArray(auditAfter.json, ['audit', 'entries', 'items', 'rows']);
            assert.ok(unbanEntries && unbanEntries.some((entry) => entry.action === 'user.unban'));
        } finally {
            bobWs.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('force-logout disconnects WS and revokes the token, reset-password issues a working temp password', async () => {
    const { ctx, admin } = await bootAdmin();
    try {
        const bob = await registerUser(ctx.url, 'bobmin', 'password123');

        const bobWs = await ctx.connect(bob.token);
        try {
            await bobWs.waitFor('hello');
            const closePromise = bobWs.waitForClose(4000);
            const forced = await api(ctx.url, `/api/admin/users/${bob.user.id}/force-logout`, {
                method: 'POST',
                token: admin.token,
            });
            assert.equal(forced.status, 200);
            assert.equal(forced.json.ok, true);
            await closePromise;
            assert.ok(
                bobWs.received.some((frame) => frame.kind === 'force.logout'),
                'expected force.logout before the WS closes',
            );
        } finally {
            bobWs.close();
        }

        const oldToken = await api(ctx.url, '/api/me', { token: bob.token });
        expectApiError(oldToken, 'unauthorized');

        const stillWorks = await api(ctx.url, '/api/login', {
            method: 'POST',
            body: { username: 'bobmin', password: 'password123' },
        });
        assert.equal(stillWorks.json.ok, true);
        const freshToken = stillWorks.json.token;

        const reset = await api(ctx.url, `/api/admin/users/${bob.user.id}/reset-password`, {
            method: 'POST',
            token: admin.token,
        });
        assert.equal(reset.status, 200);
        assert.equal(reset.json.ok, true);
        assert.equal(typeof reset.json.password, 'string');
        assert.ok(reset.json.password.length >= 8);

        const oldLogin = await api(ctx.url, '/api/login', {
            method: 'POST',
            body: { username: 'bobmin', password: 'password123' },
        });
        expectApiError(oldLogin, 'invalid-credentials');

        const newLogin = await api(ctx.url, '/api/login', {
            method: 'POST',
            body: { username: 'bobmin', password: reset.json.password },
        });
        assert.equal(newLogin.json.ok, true);

        const audit = await api(ctx.url, '/api/admin/audit?limit=100', { token: admin.token });
        const entries = pickArray(audit.json, ['audit', 'entries', 'items', 'rows']);
        assert.ok(entries.some((entry) => entry.action === 'user.force_logout'));
        assert.ok(entries.some((entry) => entry.action === 'user.reset_password'));
        const auditJson = JSON.stringify(entries);
        assert.equal(auditJson.includes(reset.json.password), false, 'audit must not contain the temp password');
        assert.equal(auditJson.includes(freshToken), false, 'audit must not contain tokens');
    } finally {
        await ctx.stop();
    }
});

test('deleting a user closes hosted rooms and removes the account', async () => {
    const { ctx, admin } = await bootAdmin();
    try {
        const bob = await registerUser(ctx.url, 'bobmin', 'password123');
        const carol = await registerUser(ctx.url, 'carol', 'password123');

        const bobWs = await ctx.connect(bob.token);
        const carolWs = await ctx.connect(carol.token);
        try {
            await bobWs.waitFor('hello');
            await carolWs.waitFor('hello');
            const snapshot = await createRoomWs(bobWs, { title: 'Bob Room' });
            const room = snapshot.room;
            await joinRoomWs(carolWs, room.code);

            carolWs.drain();
            const deleted = await api(ctx.url, `/api/admin/users/${bob.user.id}`, {
                method: 'DELETE',
                token: admin.token,
            });
            assert.equal(deleted.status, 200);
            assert.equal(deleted.json.ok, true);

            const closed = await carolWs.waitFor(
                (frame) => frame.kind === 'room.closed' && frame.roomId === room.id,
                4000,
            );
            assert.equal(typeof closed.reason, 'string');

            const oldToken = await api(ctx.url, '/api/me', { token: bob.token });
            expectApiError(oldToken, 'unauthorized');

            const login = await api(ctx.url, '/api/login', {
                method: 'POST',
                body: { username: 'bobmin', password: 'password123' },
            });
            expectApiError(login, ['invalid-credentials', 'not-found']);

            const users = await api(ctx.url, '/api/admin/users?query=bobmin', { token: admin.token });
            assert.equal(users.json.users.length, 0);

            const audit = await api(ctx.url, '/api/admin/audit?action=user.delete', { token: admin.token });
            const entries = pickArray(audit.json, ['audit', 'entries', 'items', 'rows']);
            assert.ok(entries && entries.some((entry) => entry.action === 'user.delete'));
        } finally {
            bobWs.close();
            carolWs.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('set/unset admin works and protected admins cannot be demoted', async () => {
    const { ctx, admin } = await bootAdmin();
    try {
        const bob = await registerUser(ctx.url, 'bobmin', 'password123');

        const promoted = await api(ctx.url, `/api/admin/users/${bob.user.id}/admin`, {
            method: 'POST',
            token: admin.token,
            body: { isAdmin: true },
        });
        assert.equal(promoted.status, 200);
        assert.equal(promoted.json.ok, true);

        const bobStats = await api(ctx.url, '/api/admin/stats', { token: bob.token });
        assert.equal(bobStats.status, 200);
        assert.equal(bobStats.json.ok, true);
        const bobMe = await api(ctx.url, '/api/me', { token: bob.token });
        assert.equal(bobMe.json.user.isAdmin, true);

        const demoted = await api(ctx.url, `/api/admin/users/${bob.user.id}/admin`, {
            method: 'POST',
            token: admin.token,
            body: { isAdmin: false },
        });
        assert.equal(demoted.status, 200);
        assert.equal(demoted.json.ok, true);
        const bobStatsAfter = await api(ctx.url, '/api/admin/stats', { token: bob.token });
        assert.ok([401, 403].includes(bobStatsAfter.status));
        expectApiError(bobStatsAfter, ['not-admin', 'forbidden', 'unauthorized']);

        const demoteEnvAdmin = await api(ctx.url, `/api/admin/users/${admin.user.id}/admin`, {
            method: 'POST',
            token: admin.token,
            body: { isAdmin: false },
        });
        expectApiError(demoteEnvAdmin, 'admin-protected');

        const audit = await api(ctx.url, '/api/admin/audit?limit=100', { token: admin.token });
        const entries = pickArray(audit.json, ['audit', 'entries', 'items', 'rows']);
        assert.ok(entries.some((entry) => entry.action === 'user.set_admin'));
        assert.ok(entries.some((entry) => entry.action === 'user.unset_admin'));
    } finally {
        await ctx.stop();
    }
});

test('admin room list/detail, maxMembers patch, kick/ban, clear chat and force close', async () => {
    const { ctx, admin } = await bootAdmin();
    try {
        const host = await registerUser(ctx.url, 'host', 'password123');
        const m1 = await registerUser(ctx.url, 'm1user', 'password123');
        const m2 = await registerUser(ctx.url, 'm2user', 'password123');

        const hostWs = await ctx.connect(host.token);
        const m1Ws = await ctx.connect(m1.token);
        const m2Ws = await ctx.connect(m2.token);
        try {
            await hostWs.waitFor('hello');
            await m1Ws.waitFor('hello');
            await m2Ws.waitFor('hello');
            const snapshot = await createRoomWs(hostWs, { title: 'Admin Room', maxMembers: 5 });
            const room = snapshot.room;
            await joinRoomWs(m1Ws, room.code);
            await joinRoomWs(m2Ws, room.code);

            m1Ws.drain();
            m1Ws.send({ type: 'chat.send', text: 'hello admin message' });
            await m1Ws.waitFor(
                (frame) => frame.kind === 'chat.message' && frame.message.text === 'hello admin message',
            );

            const activeList = await api(ctx.url, '/api/admin/rooms?status=active', { token: admin.token });
            assert.equal(activeList.status, 200);
            assert.equal(activeList.json.ok, true);
            const activeRooms = pickArray(activeList.json, ['rooms', 'items']);
            assert.ok(activeRooms.some((item) => item.id === room.id));

            const detail = await api(ctx.url, `/api/admin/rooms/${room.id}`, { token: admin.token });
            assert.equal(detail.status, 200);
            assert.equal(detail.json.ok, true);
            assert.equal(detail.json.room.id, room.id);
            assert.equal(detail.json.members.length, 3);
            assert.ok(Array.isArray(detail.json.queue));
            assert.ok(Array.isArray(detail.json.favorites));
            assert.equal(typeof detail.json.playback, 'object');
            assert.ok(detail.json.messages.some((msg) => msg.text === 'hello admin message'));

            const patched = await api(ctx.url, `/api/admin/rooms/${room.id}`, {
                method: 'PATCH',
                token: admin.token,
                body: { maxMembers: 3 },
            });
            assert.equal(patched.status, 200);
            assert.equal(patched.json.ok, true);
            const detailAfterPatch = await api(ctx.url, `/api/admin/rooms/${room.id}`, { token: admin.token });
            assert.equal(detailAfterPatch.json.room.maxMembers, 3);

            const badPatch = await api(ctx.url, `/api/admin/rooms/${room.id}`, {
                method: 'PATCH',
                token: admin.token,
                body: { maxMembers: 1 },
            });
            expectApiError(badPatch, 'invalid-max-members');

            m1Ws.drain();
            const kicked = await api(ctx.url, `/api/admin/rooms/${room.id}/kick`, {
                method: 'POST',
                token: admin.token,
                body: { userId: m1.user.id, ban: false },
            });
            assert.equal(kicked.status, 200);
            assert.equal(kicked.json.ok, true);
            const kickedFrame = await m1Ws.waitFor(
                (frame) => frame.kind === 'kicked' && frame.roomId === room.id,
                4000,
            );
            assert.equal(kickedFrame.banned, false);
            const detailAfterKick = await api(ctx.url, `/api/admin/rooms/${room.id}`, { token: admin.token });
            assert.equal(detailAfterKick.json.members.some((member) => member.id === m1.user.id), false);

            m2Ws.drain();
            const banned = await api(ctx.url, `/api/admin/rooms/${room.id}/kick`, {
                method: 'POST',
                token: admin.token,
                body: { userId: m2.user.id, ban: true },
            });
            assert.equal(banned.status, 200);
            const bannedFrame = await m2Ws.waitFor(
                (frame) => frame.kind === 'kicked' && frame.roomId === room.id,
                4000,
            );
            assert.equal(bannedFrame.banned, true);
            const rejoin = await api(ctx.url, '/api/rooms/join', {
                method: 'POST',
                token: m2.token,
                body: { code: room.code },
            });
            expectApiError(rejoin, 'room-banned');

            // Clear chat.
            hostWs.drain();
            hostWs.send({ type: 'chat.send', text: 'to be cleared' });
            await hostWs.waitFor(
                (frame) => frame.kind === 'chat.message' && frame.message.text === 'to be cleared',
            );
            const cleared = await api(ctx.url, `/api/admin/rooms/${room.id}/clear-chat`, {
                method: 'POST',
                token: admin.token,
            });
            assert.equal(cleared.status, 200);
            assert.equal(cleared.json.ok, true);
            const clearFrame = await hostWs.waitFor(
                (frame) => frame.kind === 'chat.clear' && frame.roomId === room.id,
                4000,
            );
            assert.ok(clearFrame);
            const detailAfterClear = await api(ctx.url, `/api/admin/rooms/${room.id}`, { token: admin.token });
            const visibleMessages = detailAfterClear.json.messages.filter((msg) => !msg.deletedAt);
            assert.equal(visibleMessages.some((msg) => msg.text === 'to be cleared'), false);

            // Force close.
            hostWs.drain();
            const closed = await api(ctx.url, `/api/admin/rooms/${room.id}/close`, {
                method: 'POST',
                token: admin.token,
                body: { reason: 'admin-test' },
            });
            assert.equal(closed.status, 200);
            assert.equal(closed.json.ok, true);
            const closedFrame = await hostWs.waitFor(
                (frame) => frame.kind === 'room.closed' && frame.roomId === room.id,
                4000,
            );
            assert.equal(closedFrame.reason, 'admin-test');

            const activeAfter = await api(ctx.url, '/api/admin/rooms?status=active', { token: admin.token });
            const activeAfterRooms = pickArray(activeAfter.json, ['rooms', 'items']);
            assert.equal(activeAfterRooms.some((item) => item.id === room.id), false);
            const closedList = await api(ctx.url, '/api/admin/rooms?status=closed', { token: admin.token });
            const closedRooms = pickArray(closedList.json, ['rooms', 'items']);
            assert.ok(closedRooms.some((item) => item.id === room.id));

            const audit = await api(ctx.url, '/api/admin/audit?limit=200', { token: admin.token });
            const entries = pickArray(audit.json, ['audit', 'entries', 'items', 'rows']);
            for (const action of [
                'room.set_max_members',
                'room.kick',
                'room.ban',
                'room.clear_chat',
                'room.force_close',
            ]) {
                assert.ok(entries.some((entry) => entry.action === action), `missing audit action ${action}`);
            }
        } finally {
            hostWs.close();
            m1Ws.close();
            m2Ws.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('admin message search and deletion for chat and DM', async () => {
    const { ctx, admin } = await bootAdmin();
    try {
        const alice = await registerUser(ctx.url, 'alice', 'password123');
        const bob = await registerUser(ctx.url, 'bobmin', 'password123');
        const aliceWs = await ctx.connect(alice.token);
        const bobWs = await ctx.connect(bob.token);
        try {
            await aliceWs.waitFor('hello');
            await bobWs.waitFor('hello');
            const snapshot = await createRoomWs(aliceWs, { title: 'Message Room' });
            const room = snapshot.room;
            await joinRoomWs(bobWs, room.code);

            aliceWs.drain();
            aliceWs.send({ type: 'chat.send', text: 'searchable chat keyword' });
            const chatFrame = await aliceWs.waitFor(
                (frame) => frame.kind === 'chat.message' && frame.message.text === 'searchable chat keyword',
            );
            const chatId = chatFrame.message.id;

            bobWs.drain();
            bobWs.send({ type: 'dm.send', toUserId: alice.user.id, text: 'searchable dm keyword' });
            const dmFrame = await aliceWs.waitFor(
                (frame) => frame.kind === 'dm.message' && frame.message.text === 'searchable dm keyword',
            );
            const dmId = dmFrame.message.id;

            const chatSearch = await api(
                ctx.url,
                `/api/admin/messages?type=chat&query=searchable&roomId=${room.id}`,
                { token: admin.token },
            );
            assert.equal(chatSearch.status, 200);
            assert.equal(chatSearch.json.ok, true);
            const chatMessages = pickArray(chatSearch.json, ['messages', 'items', 'rows', 'results']);
            assert.ok(chatMessages.some((msg) => msg.id === chatId && msg.text === 'searchable chat keyword'));

            const dmSearch = await api(ctx.url, '/api/admin/messages?type=dm&query=searchable', { token: admin.token });
            assert.equal(dmSearch.status, 200);
            assert.equal(dmSearch.json.ok, true);
            const dmMessages = pickArray(dmSearch.json, ['messages', 'items', 'rows', 'results']);
            assert.ok(dmMessages.some((msg) => msg.id === dmId && msg.text === 'searchable dm keyword'));

            const allSearch = await api(ctx.url, '/api/admin/messages?type=all&query=searchable', { token: admin.token });
            assert.equal(allSearch.json.ok, true);
            const allMessages = pickArray(allSearch.json, ['messages', 'items', 'rows', 'results']);
            assert.ok(allMessages.some((msg) => msg.id === chatId));
            assert.ok(allMessages.some((msg) => msg.id === dmId));

            const deleteChat = await api(ctx.url, `/api/admin/messages/${chatId}?type=chat`, {
                method: 'DELETE',
                token: admin.token,
            });
            assert.equal(deleteChat.status, 200);
            assert.equal(deleteChat.json.ok, true);

            const chatSearchAfter = await api(
                ctx.url,
                `/api/admin/messages?type=chat&query=searchable&roomId=${room.id}`,
                { token: admin.token },
            );
            const chatAfter = pickArray(chatSearchAfter.json, ['messages', 'items', 'rows', 'results']);
            const deletedChat = chatAfter.find((msg) => msg.id === chatId);
            assert.ok(!deletedChat || deletedChat.deletedAt);

            const deleteDm = await api(ctx.url, `/api/admin/messages/${dmId}?type=dm`, {
                method: 'DELETE',
                token: admin.token,
            });
            assert.equal(deleteDm.status, 200);
            assert.equal(deleteDm.json.ok, true);

            const dmSearchAfter = await api(
                ctx.url,
                '/api/admin/messages?type=dm&query=searchable',
                { token: admin.token },
            );
            const dmAfter = pickArray(dmSearchAfter.json, ['messages', 'items', 'rows', 'results']);
            const deletedDm = dmAfter.find((msg) => msg.id === dmId);
            assert.ok(!deletedDm || deletedDm.deletedAt);

            const audit = await api(ctx.url, '/api/admin/audit?limit=100', { token: admin.token });
            const entries = pickArray(audit.json, ['audit', 'entries', 'items', 'rows']);
            assert.ok(entries.some((entry) => entry.action === 'message.delete'));
            assert.ok(entries.some((entry) => entry.action === 'dm.delete'));
        } finally {
            aliceWs.close();
            bobWs.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('admin avatar list and deletion', async () => {
    const { ctx, admin } = await bootAdmin();
    try {
        const bob = await registerUser(ctx.url, 'bobmin', 'password123');
        const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
        const uploaded = await api(ctx.url, '/api/me/avatar', {
            method: 'POST',
            token: bob.token,
            body: { dataUrl: `data:image/png;base64,${png}` },
        });
        assert.equal(uploaded.json.ok, true);

        const list = await api(ctx.url, '/api/admin/avatars', { token: admin.token });
        assert.equal(list.status, 200);
        assert.equal(list.json.ok, true);
        const avatars = pickArray(list.json, ['avatars', 'users', 'items']);
        assert.ok(Array.isArray(avatars));
        const entry = avatars.find((item) => item.id === bob.user.id || item.userId === bob.user.id || item.user?.id === bob.user.id);
        assert.ok(entry, 'expected the avatar owner in the admin list');

        const removed = await api(ctx.url, `/api/admin/avatars/${bob.user.id}`, {
            method: 'DELETE',
            token: admin.token,
        });
        assert.equal(removed.status, 200);
        assert.equal(removed.json.ok, true);

        const avatarFile = await api(ctx.url, `/api/avatars/${bob.user.id}`);
        assert.equal(avatarFile.status, 404);
        const me = await api(ctx.url, '/api/me', { token: bob.token });
        assert.ok(!me.json.user.avatar);

        const audit = await api(ctx.url, '/api/admin/audit?action=avatar.delete', { token: admin.token });
        const entries = pickArray(audit.json, ['audit', 'entries', 'items', 'rows']);
        assert.ok(entries.some((item) => item.action === 'avatar.delete'));
    } finally {
        await ctx.stop();
    }
});

test('announcements broadcast to clients and can be disabled', async () => {
    const { ctx, admin } = await bootAdmin();
    try {
        const bob = await registerUser(ctx.url, 'bobmin', 'password123');
        const bobWs = await ctx.connect(bob.token);
        try {
            await bobWs.waitFor('hello');

            const before = await api(ctx.url, '/api/admin/announcements', { token: admin.token });
            assert.equal(before.status, 200);
            assert.equal(before.json.ok, true);

            const created = await api(ctx.url, '/api/admin/announcement', {
                method: 'POST',
                token: admin.token,
                body: { text: 'Maintenance tonight' },
            });
            assert.equal(created.status, 200);
            assert.equal(created.json.ok, true);

            const ann = await bobWs.waitFor('announce', 3000);
            assert.ok(ann.announcement);
            assert.equal(ann.announcement.text, 'Maintenance tonight');
            assert.ok(ann.announcement.id);
            assert.equal(typeof ann.announcement.createdAt, 'number');

            const bobWs2 = await ctx.connect(bob.token);
            try {
                const hello2 = await bobWs2.waitFor('hello');
                assert.equal(hello2.announcement.text, 'Maintenance tonight');
            } finally {
                bobWs2.close();
            }

            const afterCreate = await api(ctx.url, '/api/admin/announcements', { token: admin.token });
            assert.ok(JSON.stringify(afterCreate.json).includes('Maintenance tonight'));

            const disabled = await api(ctx.url, '/api/admin/announcement/disable', {
                method: 'POST',
                token: admin.token,
            });
            assert.equal(disabled.status, 200);
            assert.equal(disabled.json.ok, true);

            const cleared = await bobWs.waitFor(
                (frame) => frame.kind === 'announce' && frame.announcement === null,
                3000,
            );
            assert.equal(cleared.announcement, null);

            const bobWs3 = await ctx.connect(bob.token);
            try {
                const hello3 = await bobWs3.waitFor('hello');
                assert.ok(!hello3.announcement);
            } finally {
                bobWs3.close();
            }

            const audit = await api(ctx.url, '/api/admin/audit?limit=100', { token: admin.token });
            const entries = pickArray(audit.json, ['audit', 'entries', 'items', 'rows']);
            assert.ok(entries.some((entry) => entry.action === 'announcement.create'));
            assert.ok(entries.some((entry) => entry.action === 'announcement.disable'));
        } finally {
            bobWs.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('admin config updates defaults for new rooms, registration and sensitive words', async () => {
    const { ctx, admin } = await bootAdmin();
    try {
        const bob = await registerUser(ctx.url, 'bobmin', 'password123');

        const patched = await api(ctx.url, '/api/admin/config', {
            method: 'PATCH',
            token: admin.token,
            body: {
                registrationOpen: false,
                defaultMaxMembers: 4,
                defaultAllowMemberPlayback: true,
                defaultAllowMemberQueue: false,
                defaultIsPublic: false,
            },
        });
        assert.equal(patched.status, 200);
        assert.equal(patched.json.ok, true);

        const cfgRes = await api(ctx.url, '/api/admin/config', { token: admin.token });
        assert.equal(cfgRes.status, 200);
        assert.equal(cfgRes.json.ok, true);
        const cfg = configOf(cfgRes.json);
        assert.equal(cfg.registrationOpen, false);
        assert.equal(cfg.defaultMaxMembers, 4);
        assert.equal(cfg.defaultAllowMemberPlayback, true);
        assert.equal(cfg.defaultAllowMemberQueue, false);
        assert.equal(cfg.defaultIsPublic, false);

        const closed = await api(ctx.url, '/api/register', {
            method: 'POST',
            body: { username: 'newcomer', password: 'password123' },
        });
        expectApiError(closed, 'registration-closed');

        const roomRes = await api(ctx.url, '/api/rooms', {
            method: 'POST',
            token: bob.token,
            body: { title: 'Defaults Room' },
        });
        assert.equal(roomRes.json.ok, true);
        const room = roomRes.json.room;
        assert.equal(room.maxMembers, 4);
        assert.equal(room.allowMemberPlayback, true);
        assert.equal(room.allowMemberQueue, false);
        assert.equal(room.isPublic, false);

        const audit1 = await api(ctx.url, '/api/admin/audit?action=config.update', { token: admin.token });
        const entries1 = pickArray(audit1.json, ['audit', 'entries', 'items', 'rows']);
        assert.ok(entries1 && entries1.some((entry) => entry.action === 'config.update'));

        const sensitive = await api(ctx.url, '/api/admin/config', {
            method: 'PATCH',
            token: admin.token,
            body: { sensitiveWords: [{ word: 'secretword', action: 'mask' }] },
        });
        assert.equal(sensitive.status, 200);
        assert.equal(sensitive.json.ok, true);
        const cfgAfter = await api(ctx.url, '/api/admin/config', { token: admin.token });
        const cfg2 = configOf(cfgAfter.json);
        assert.deepEqual(cfg2.sensitiveWords, [{ word: 'secretword', action: 'mask' }]);

        const audit2 = await api(ctx.url, '/api/admin/audit?limit=100', { token: admin.token });
        const entries2 = pickArray(audit2.json, ['audit', 'entries', 'items', 'rows']);
        assert.ok(entries2.some((entry) => entry.action === 'sensitive.update'));
    } finally {
        await ctx.stop();
    }
});

test('admin IP ban rules: validation, listing, deletion and localhost enforcement', async () => {
    const { ctx, admin } = await bootAdmin();
    try {
        const invalid = await api(ctx.url, '/api/admin/ips', {
            method: 'POST',
            token: admin.token,
            body: { cidr: 'not-an-ip' },
        });
        expectApiError(invalid, 'invalid-arguments');

        const created = await api(ctx.url, '/api/admin/ips', {
            method: 'POST',
            token: admin.token,
            body: { cidr: '10.123.45.0/24', reason: 'test range' },
        });
        assert.equal(created.status, 200);
        assert.equal(created.json.ok, true);

        const listed = await api(ctx.url, '/api/admin/ips', { token: admin.token });
        assert.equal(listed.status, 200);
        assert.equal(listed.json.ok, true);
        const ips = pickArray(listed.json, ['ips', 'rules', 'items']);
        assert.ok(ips.some((rule) => rule.cidr === '10.123.45.0/24'));
        const rule = ips.find((item) => item.cidr === '10.123.45.0/24');
        assert.ok(rule.id);

        const removed = await api(ctx.url, `/api/admin/ips/${rule.id}`, {
            method: 'DELETE',
            token: admin.token,
        });
        assert.equal(removed.status, 200);
        assert.equal(removed.json.ok, true);
        const listedAfter = await api(ctx.url, '/api/admin/ips', { token: admin.token });
        const ipsAfter = pickArray(listedAfter.json, ['ips', 'rules', 'items']);
        assert.equal(ipsAfter.some((item) => item.cidr === '10.123.45.0/24'), false);

        const audit = await api(ctx.url, '/api/admin/audit?limit=100', { token: admin.token });
        const entries = pickArray(audit.json, ['audit', 'entries', 'items', 'rows']);
        assert.ok(entries.some((entry) => entry.action === 'ip.ban'));
        assert.ok(entries.some((entry) => entry.action === 'ip.unban'));
    } finally {
        await ctx.stop();
    }

    // Separate server: banning 127.0.0.1/32 blocks subsequent requests from localhost.
    const { ctx: bannedCtx, admin: bannedAdmin } = await bootAdmin();
    try {
        const bob = await registerUser(bannedCtx.url, 'bobmin', 'password123');
        const rule = await api(bannedCtx.url, '/api/admin/ips', {
            method: 'POST',
            token: bannedAdmin.token,
            body: { cidr: '127.0.0.1/32', reason: 'localhost test' },
        });
        assert.equal(rule.json.ok, true);

        const login = await api(bannedCtx.url, '/api/login', {
            method: 'POST',
            body: { username: 'bobmin', password: 'password123' },
        });
        expectApiError(login, 'ip-banned');

        const register = await api(bannedCtx.url, '/api/register', {
            method: 'POST',
            body: { username: 'newcomer', password: 'password123' },
        });
        expectApiError(register, 'ip-banned');
        assert.ok(bob.user.id);
    } finally {
        await bannedCtx.stop();
    }
});

test('CANOPY_ADMIN_IPS whitelist allows matching IPs and rejects others with ip-not-allowed', async () => {
    const allowed = await bootAdmin({ adminIps: ['127.0.0.1/32'] });
    try {
        const stats = await api(allowed.ctx.url, '/api/admin/stats', { token: allowed.admin.token });
        assert.equal(stats.status, 200);
        assert.equal(stats.json.ok, true);
    } finally {
        await allowed.ctx.stop();
    }

    const denied = await bootAdmin({ adminIps: ['10.0.0.0/8'] });
    try {
        const stats = await api(denied.ctx.url, '/api/admin/stats', { token: denied.admin.token });
        assert.equal(stats.status, 403);
        assert.equal(stats.json.ok, false);
        assert.equal(stats.json.error, 'ip-not-allowed');

        // Regular user endpoints still work from the same IP.
        const me = await api(denied.ctx.url, '/api/me', { token: denied.admin.token });
        assert.equal(me.status, 200);
        assert.equal(me.json.ok, true);
    } finally {
        await denied.ctx.stop();
    }
});

test('audit log filters, admin logs endpoint and no secrets in audit entries', async () => {
    const { ctx, admin } = await bootAdmin();
    try {
        const bob = await registerUser(ctx.url, 'bobmin', 'password123');

        await api(ctx.url, '/api/admin/config', {
            method: 'PATCH',
            token: admin.token,
            body: { defaultMaxMembers: 6 },
        });
        await api(ctx.url, '/api/admin/announcement', {
            method: 'POST',
            token: admin.token,
            body: { text: 'Audit test announcement' },
        });
        await api(ctx.url, '/api/admin/announcement/disable', {
            method: 'POST',
            token: admin.token,
        });
        await api(ctx.url, `/api/admin/users/${bob.user.id}/ban`, {
            method: 'POST',
            token: admin.token,
            body: { reason: 'audit test' },
        });
        await api(ctx.url, `/api/admin/users/${bob.user.id}/unban`, {
            method: 'POST',
            token: admin.token,
        });

        const logs = await api(ctx.url, '/api/admin/logs?limit=100', { token: admin.token });
        assert.equal(logs.status, 200);
        assert.equal(logs.json.ok, true);
        assert.ok(Array.isArray(logs.json.logs), 'admin logs endpoint should return an array');

        const audit = await api(ctx.url, '/api/admin/audit?limit=100', { token: admin.token });
        assert.equal(audit.status, 200);
        assert.equal(audit.json.ok, true);
        const entries = pickArray(audit.json, ['audit', 'entries', 'items', 'rows']);
        assert.ok(Array.isArray(entries));
        assert.ok(entries.length >= 5);
        for (const action of ['config.update', 'announcement.create', 'announcement.disable', 'user.ban', 'user.unban']) {
            assert.ok(entries.some((entry) => entry.action === action), `missing audit action ${action}`);
        }
        for (const entry of entries) {
            assert.equal(typeof entry.action, 'string');
            assert.equal(typeof entry.createdAt, 'number');
            assert.equal(entry.adminId, admin.user.id);
        }

        const filtered = await api(ctx.url, '/api/admin/audit?action=user.ban', { token: admin.token });
        const banEntries = pickArray(filtered.json, ['audit', 'entries', 'items', 'rows']);
        assert.ok(banEntries.length >= 1);
        assert.ok(banEntries.every((entry) => entry.action === 'user.ban'));

        const byAdmin = await api(ctx.url, `/api/admin/audit?adminId=${admin.user.id}`, { token: admin.token });
        const adminEntries = pickArray(byAdmin.json, ['audit', 'entries', 'items', 'rows']);
        assert.ok(adminEntries.length >= 1);
        assert.ok(adminEntries.every((entry) => entry.adminId === admin.user.id));

        const byOther = await api(ctx.url, '/api/admin/audit?adminId=u_nonexistent', { token: admin.token });
        const otherEntries = pickArray(byOther.json, ['audit', 'entries', 'items', 'rows']);
        assert.equal(otherEntries.length, 0);

        const auditJson = JSON.stringify(entries);
        for (const secret of ['adminpassword', 'password123', 'passwordHash', 'password_hash', 'scrypt', admin.token]) {
            assert.equal(auditJson.includes(secret), false, `audit entries must not contain ${secret}`);
        }
    } finally {
        await ctx.stop();
    }
});

test('backup create/list/download and JSON/CSV exports', async () => {
    const { ctx, admin } = await bootAdmin();
    try {
        const bob = await registerUser(ctx.url, 'bobmin', 'password123');
        await api(ctx.url, '/api/rooms', {
            method: 'POST',
            token: bob.token,
            body: { title: 'Export Room' },
        });
        await api(ctx.url, '/api/admin/config', {
            method: 'PATCH',
            token: admin.token,
            body: { defaultMaxMembers: 7 },
        });

        const backup = await api(ctx.url, '/api/admin/backup', { method: 'POST', token: admin.token });
        assert.equal(backup.status, 200);
        assert.equal(backup.json.ok, true);
        assert.equal(typeof backup.json.name, 'string');
        assert.ok(backup.json.name.length > 0);
        assert.ok(backup.json.size > 0);
        assert.equal(typeof backup.json.createdAt, 'number');
        const backupPath = path.join(ctx.dataDir, 'backups', backup.json.name);
        assert.ok(fs.existsSync(backupPath), `backup file ${backupPath} should exist`);
        assert.ok(fs.statSync(backupPath).size > 0);

        const backups = await api(ctx.url, '/api/admin/backups', { token: admin.token });
        assert.equal(backups.status, 200);
        assert.equal(backups.json.ok, true);
        const backupList = pickArray(backups.json, ['backups', 'files', 'items']);
        assert.ok(Array.isArray(backupList));
        assert.ok(backupList.some((item) => (typeof item === 'string' ? item : item.name) === backup.json.name));

        const download = await api(
            ctx.url,
            `/api/admin/backups/${encodeURIComponent(backup.json.name)}`,
            { token: admin.token },
        );
        assert.equal(download.status, 200);
        assert.ok(download.buffer.length > 0);

        const missingBackup = await api(ctx.url, '/api/admin/backups/does-not-exist.sqlite', { token: admin.token });
        expectApiError(missingBackup, ['not-found']);

        for (const type of ['users', 'rooms', 'messages', 'audit', 'listen']) {
            const res = await api(ctx.url, `/api/admin/export?type=${type}&format=json`, { token: admin.token });
            assert.equal(res.status, 200, `export ${type} json status`);
            assert.equal(res.json?.ok, true, `export ${type} json ok`);
            const serialized = JSON.stringify(res.json);
            assert.equal(serialized.includes('passwordHash'), false);
            assert.equal(serialized.includes('password_hash'), false);
            assert.equal(serialized.includes('scrypt'), false);
            if (type === 'users') assert.ok(serialized.includes('bobmin'));
            if (type === 'rooms') assert.ok(serialized.includes('Export Room'));
            if (type === 'audit') assert.ok(serialized.includes('config.update'));
        }

        const csvUsers = await api(ctx.url, '/api/admin/export?type=users&format=csv', { token: admin.token });
        assert.equal(csvUsers.status, 200);
        assert.match(csvUsers.headers.get('content-type') || '', /text\/csv/i);
        assert.ok(csvUsers.text.includes('bobmin'));
        assert.ok(csvUsers.text.includes('username'));

        const csvMessages = await api(ctx.url, '/api/admin/export?type=messages&format=csv', { token: admin.token });
        assert.equal(csvMessages.status, 200);
        assert.match(csvMessages.headers.get('content-type') || '', /text\/csv/i);

        const csvAudit = await api(ctx.url, '/api/admin/export?type=audit&format=csv', { token: admin.token });
        assert.equal(csvAudit.status, 200);
        assert.match(csvAudit.headers.get('content-type') || '', /text\/csv/i);
    } finally {
        await ctx.stop();
    }
});
