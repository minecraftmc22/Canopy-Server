// test/rooms.test.mjs
// Room creation/join/validation: codes, passwords, friendsOnly, approval,
// capacity, settings, host transfer/leave, kick and room bans.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    TEST_PNG_DATA_URL,
    api,
    expectApiError,
    registerUser,
    sendExpectWsError,
    startTestServer,
} from './helpers.mjs';

async function createRoomHttp(ctx, token, body = {}) {
    const res = await api(ctx.url, '/api/rooms', {
        method: 'POST',
        token,
        body: { title: 'Test Room', ...body },
    });
    assert.equal(res.json?.ok, true, `create room failed: ${res.status} ${res.text}`);
    return res.json.room;
}

async function joinRoomHttp(ctx, token, code, extra = {}) {
    return api(ctx.url, '/api/rooms/join', {
        method: 'POST',
        token,
        body: { code, ...extra },
    });
}

async function createRoomWs(client, body = {}) {
    const title = body.title || 'Test Room';
    client.drain();
    client.send({ type: 'room.create', title, ...body });
    const snapshot = await client.waitFor(
        (frame) => frame.kind === 'room.snapshot' && frame.room?.title === title,
        5000,
    );
    return snapshot;
}

async function joinRoomWs(client, code, extra = {}) {
    client.drain();
    client.send({ type: 'room.join', code, ...extra });
    return client.waitFor('room.snapshot', 5000);
}

test('room creation defaults, validation, unique codes, public list and info', async () => {
    const ctx = await startTestServer();
    try {
        const host = await registerUser(ctx.url, 'host', 'password123', { nickname: 'Host' });

        const room = await createRoomHttp(ctx, host.token);
        assert.ok(String(room.id).startsWith('r_'));
        assert.match(room.code, /^\d{6}$/);
        assert.equal(room.title, 'Test Room');
        assert.equal(room.isPublic, true);
        assert.equal(room.hostId, host.user.id);
        assert.equal(room.memberCount, 1);
        assert.equal(room.maxMembers, 8);
        assert.equal(room.allowMemberPlayback, false);
        assert.equal(room.allowMemberQueue, true);
        assert.equal(room.friendsOnly, false);
        assert.equal(room.requireApproval, false);
        assert.equal(room.hasPassword, false);
        assert.equal(room.announcement, '');
        assert.equal(room.description, '');
        assert.equal(room.cover, null);
        assert.equal(room.themeColor, '#7C9CFF');
        assert.equal(room.slowModeSec, 0);
        assert.equal(typeof room.createdAt, 'number');
        assert.equal('password' in room, false);
        assert.equal('passwordHash' in room, false);
        assert.equal('password_hash' in room, false);

        for (const bad of [1, 51, 'eight']) {
            const res = await api(ctx.url, '/api/rooms', {
                method: 'POST',
                token: host.token,
                body: { title: 'Bad room', maxMembers: bad },
            });
            expectApiError(res, 'invalid-max-members');
        }

        for (const title of ['', 'x'.repeat(61)]) {
            const res = await api(ctx.url, '/api/rooms', {
                method: 'POST',
                token: host.token,
                body: { title },
            });
            expectApiError(res, 'invalid-arguments');
        }

        // Single active room policy: a user holds at most one open room (creating a
        // new room closes the previous host-only one), so every additional open
        // room needs its own host.
        const otherHosts = [];
        for (let i = 0; i < 7; i += 1) {
            otherHosts.push(await registerUser(ctx.url, `extra_host_${i}`, 'password123'));
        }

        const min = await createRoomHttp(ctx, otherHosts[0].token, { title: 'Min 2', maxMembers: 2 });
        const max = await createRoomHttp(ctx, otherHosts[1].token, { title: 'Max 50', maxMembers: 50 });
        assert.equal(min.maxMembers, 2);
        assert.equal(max.maxMembers, 50);

        const codes = new Set([room.code]);
        for (let i = 2; i < 7; i += 1) {
            const extra = await createRoomHttp(ctx, otherHosts[i].token, { title: `Extra ${i - 2}` });
            assert.match(extra.code, /^\d{6}$/);
            assert.equal(codes.has(extra.code), false, 'room codes must be unique among open rooms');
            codes.add(extra.code);
        }

        const list = await api(ctx.url, '/api/rooms/public', { token: host.token });
        assert.equal(list.status, 200);
        assert.equal(list.json.ok, true);
        const listed = list.json.rooms.find((item) => item.id === room.id);
        assert.ok(listed);
        assert.equal(listed.code, room.code);
        assert.equal(listed.title, 'Test Room');
        assert.equal(listed.host.id, host.user.id);
        assert.equal(listed.host.nickname, 'Host');
        assert.equal(listed.memberCount, 1);
        assert.equal(listed.maxMembers, 8);
        assert.equal(listed.isPlaying, false);
        assert.equal(listed.song, null);
        assert.equal(listed.hasPassword, false);
        assert.equal(listed.friendsOnly, false);
        assert.equal(listed.requireApproval, false);
        assert.equal(listed.themeColor, '#7C9CFF');
        assert.equal(listed.cover, null);
        assert.equal(listed.password, undefined);

        const info = await api(ctx.url, `/api/rooms/info?code=${room.code}`);
        assert.equal(info.status, 200);
        assert.equal(info.json.ok, true);
        assert.equal(info.json.room.code, room.code);
        assert.equal(info.json.room.title, 'Test Room');
        assert.equal(info.json.room.host.id, host.user.id);
        assert.equal(info.json.room.memberCount, 1);
        assert.equal(info.json.room.maxMembers, 8);
        assert.equal(info.json.room.hasPassword, false);
        assert.equal(info.json.room.closed, false);
        assert.equal(info.json.room.password, undefined);

        const missing = await api(ctx.url, '/api/rooms/info?code=999999');
        expectApiError(missing, ['room-not-found', 'invalid-arguments']);
    } finally {
        await ctx.stop();
    }
});

test('join via code over HTTP and WS, idempotent join and system chat broadcast', async () => {
    const ctx = await startTestServer();
    try {
        const host = await registerUser(ctx.url, 'host', 'password123', { nickname: 'Host' });
        const member = await registerUser(ctx.url, 'member', 'password123', { nickname: 'Member' });
        const third = await registerUser(ctx.url, 'third', 'password123', { nickname: 'Third' });

        const hostWs = await ctx.connect(host.token);
        try {
            const hostHello = await hostWs.waitFor('hello');
            assert.equal(hostHello.room, null);
            assert.equal(hostHello.unread.dm, 0);

            const snapshot = await createRoomWs(hostWs, { title: 'WS Room' });
            const room = snapshot.room;
            assert.equal(room.title, 'WS Room');
            assert.equal(room.memberCount, 1);
            assert.equal(snapshot.members.length, 1);
            assert.equal(snapshot.members[0].id, host.user.id);
            assert.equal(snapshot.members[0].isHost, true);
            assert.equal(snapshot.members[0].online, true);
            assert.equal(snapshot.members[0].muted, false);
            assert.deepEqual(snapshot.queue, []);
            assert.deepEqual(snapshot.favorites, []);
            assert.equal(snapshot.playback.state, 'stopped');
            assert.equal(snapshot.playback.song, null);
            assert.equal(snapshot.lyricsMeta, null);
            assert.ok(Array.isArray(snapshot.messages));

            const memberWs = await ctx.connect(member.token);
            try {
                await memberWs.waitFor('hello');
                const memberSnap = await joinRoomWs(memberWs, room.code);
                assert.equal(memberSnap.room.id, room.id);
                assert.equal(memberSnap.room.memberCount, 2);
                assert.equal(memberSnap.members.length, 2);
                assert.equal(memberSnap.members.find((m) => m.id === host.user.id).isHost, true);
                assert.equal(memberSnap.members.find((m) => m.id === member.user.id).isHost, false);

                const membersFrame = await hostWs.waitFor(
                    (frame) => frame.kind === 'room.members' && frame.members.some((m) => m.id === member.user.id),
                );
                assert.equal(membersFrame.members.length, 2);

                const sysMsg = await hostWs.waitFor(
                    (frame) => frame.kind === 'chat.message' && frame.message.kind === 'system',
                );
                assert.equal(sysMsg.message.roomId, room.id);
                assert.ok(sysMsg.message.text.includes('加入了房间'));

                // Idempotent rejoin over HTTP.
                const again = await joinRoomHttp(ctx, member.token, room.code);
                assert.equal(again.json.ok, true);
                assert.equal(again.json.pending, false);
                assert.equal(again.json.roomId, room.id);

                // Plain HTTP join of another user.
                const joined = await joinRoomHttp(ctx, third.token, room.code);
                assert.equal(joined.status, 200);
                assert.equal(joined.json.ok, true);
                assert.equal(joined.json.roomId, room.id);
                assert.equal(joined.json.pending, false);

                const info = await api(ctx.url, `/api/rooms/info?code=${room.code}`);
                assert.equal(info.json.room.memberCount, 3);

                const history = await api(ctx.url, '/api/rooms/history', { token: third.token });
                assert.equal(history.json.ok, true);
                assert.ok(history.json.rooms.some((item) => item.id === room.id));
            } finally {
                memberWs.close();
            }
        } finally {
            hostWs.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('password-protected rooms', async () => {
    const ctx = await startTestServer();
    try {
        const host = await registerUser(ctx.url, 'host', 'password123');
        const member = await registerUser(ctx.url, 'member', 'password123');
        const later = await registerUser(ctx.url, 'later', 'password123');

        const hostWs = await ctx.connect(host.token);
        try {
            await hostWs.waitFor('hello');
            const snapshot = await createRoomWs(hostWs, { title: 'Locked Room', password: 'roompass' });
            const room = snapshot.room;
            assert.equal(room.hasPassword, true);
            assert.equal(room.password, undefined);
            const info = await api(ctx.url, `/api/rooms/info?code=${room.code}`);
            assert.equal(info.json.room.hasPassword, true);

            expectApiError(await joinRoomHttp(ctx, member.token, room.code), 'password-required');
            expectApiError(await joinRoomHttp(ctx, member.token, room.code, { password: 'wrongpass' }), 'wrong-password');

            const joined = await joinRoomHttp(ctx, member.token, room.code, { password: 'roompass' });
            assert.equal(joined.json.ok, true);
            assert.equal(joined.json.pending, false);

            const memberWs = await ctx.connect(member.token);
            try {
                await memberWs.waitFor('hello');

                await sendExpectWsError(
                    hostWs,
                    { type: 'room.settings', password: 'abc' },
                    'invalid-arguments',
                );

                hostWs.drain();
                hostWs.send({ type: 'room.settings', password: '' });
                const updated = await hostWs.waitFor(
                    (frame) => frame.kind === 'room.updated' && frame.room?.hasPassword === false,
                );
                assert.equal(updated.room.hasPassword, false);

                const memberUpdated = await memberWs.waitFor(
                    (frame) => frame.kind === 'room.updated' && frame.room?.hasPassword === false,
                );
                assert.equal(memberUpdated.room.id, room.id);

                const openJoin = await joinRoomHttp(ctx, later.token, room.code);
                assert.equal(openJoin.json.ok, true);
                assert.equal(openJoin.json.pending, false);
            } finally {
                memberWs.close();
            }
        } finally {
            hostWs.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('friendsOnly rooms, host invites and invite records', async () => {
    const ctx = await startTestServer();
    try {
        const host = await registerUser(ctx.url, 'host', 'password123', { nickname: 'Host' });
        const friend = await registerUser(ctx.url, 'friend', 'password123', { nickname: 'Friend' });
        const stranger = await registerUser(ctx.url, 'stranger', 'password123', { nickname: 'Stranger' });

        await api(ctx.url, '/api/friends/request', {
            method: 'POST',
            token: host.token,
            body: { username: 'friend' },
        });
        await api(ctx.url, '/api/friends/respond', {
            method: 'POST',
            token: friend.token,
            body: { requesterId: host.user.id, accept: true },
        });

        const hostWs = await ctx.connect(host.token);
        const strangerWs = await ctx.connect(stranger.token);
        try {
            await hostWs.waitFor('hello');
            await strangerWs.waitFor('hello');

            const snapshot = await createRoomWs(hostWs, { title: 'Friends Room', friendsOnly: true });
            const room = snapshot.room;
            assert.equal(room.friendsOnly, true);

            expectApiError(await joinRoomHttp(ctx, stranger.token, room.code), 'friends-only');

            const friendJoin = await joinRoomHttp(ctx, friend.token, room.code);
            assert.equal(friendJoin.json.ok, true);
            assert.equal(friendJoin.json.pending, false);

            hostWs.drain();
            hostWs.send({ type: 'room.invite', userId: stranger.user.id });
            const invite = await strangerWs.waitFor('room.invite', 3000);
            assert.equal(invite.from.id, host.user.id);
            assert.equal(invite.from.nickname, 'Host');
            assert.equal(invite.room.id, room.id);
            assert.equal(invite.room.code, room.code);
            assert.equal(invite.room.title, 'Friends Room');
            assert.equal(invite.room.hasPassword, false);
            assert.equal(invite.room.memberCount, 2);
            assert.equal(invite.room.maxMembers, 8);

            const invitedJoin = await joinRoomHttp(ctx, stranger.token, room.code);
            assert.equal(invitedJoin.json.ok, true);
            assert.equal(invitedJoin.json.pending, false);
        } finally {
            hostWs.close();
            strangerWs.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('requireApproval joins become pending requests that the host approves or rejects', async () => {
    const ctx = await startTestServer();
    try {
        const host = await registerUser(ctx.url, 'host', 'password123', { nickname: 'Host' });
        const m1 = await registerUser(ctx.url, 'm1user', 'password123', { nickname: 'M1' });
        const m2 = await registerUser(ctx.url, 'm2user', 'password123', { nickname: 'M2' });
        const m3 = await registerUser(ctx.url, 'm3user', 'password123', { nickname: 'M3' });

        const hostWs = await ctx.connect(host.token);
        const m1Ws = await ctx.connect(m1.token);
        const m2Ws = await ctx.connect(m2.token);
        try {
            await hostWs.waitFor('hello');
            await m1Ws.waitFor('hello');
            await m2Ws.waitFor('hello');

            const snapshot = await createRoomWs(hostWs, {
                title: 'Approval Room',
                requireApproval: true,
            });
            const room = snapshot.room;
            assert.equal(room.requireApproval, true);

            m1Ws.drain();
            m1Ws.send({ type: 'room.join', code: room.code, message: 'let me in', requestId: 'j1' });
            const pending = await m1Ws.waitFor('join.pending', 3000);
            assert.ok(pending.requestId);

            const joinReq = await hostWs.waitFor('room.joinRequest', 3000);
            assert.equal(joinReq.request.id, pending.requestId);
            assert.equal(joinReq.request.roomId, room.id);
            assert.equal(joinReq.request.userId, m1.user.id);
            assert.equal(joinReq.request.username, 'm1user');
            assert.equal(joinReq.request.nickname, 'M1');
            assert.equal(joinReq.request.message, 'let me in');
            assert.equal(typeof joinReq.request.createdAt, 'number');

            hostWs.drain();
            hostWs.send({ type: 'join.respond', requestId: pending.requestId, accept: true });
            const result = await m1Ws.waitFor('join.result', 3000);
            assert.equal(result.ok, true);
            const m1Snap = await m1Ws.waitFor('room.snapshot', 3000);
            assert.equal(m1Snap.room.id, room.id);
            assert.equal(m1Snap.members.some((m) => m.id === m1.user.id), true);

            // Reject the second user.
            m2Ws.drain();
            m2Ws.send({ type: 'room.join', code: room.code, message: 'please too' });
            const pending2 = await m2Ws.waitFor('join.pending', 3000);
            const joinReq2 = await hostWs.waitFor('room.joinRequest', 3000);
            assert.equal(joinReq2.request.id, pending2.requestId);
            hostWs.drain();
            hostWs.send({ type: 'join.respond', requestId: pending2.requestId, accept: false });
            const result2 = await m2Ws.waitFor('join.result', 3000);
            assert.equal(result2.ok, false);
            const infoAfterReject = await api(ctx.url, `/api/rooms/info?code=${room.code}`);
            assert.equal(infoAfterReject.json.room.memberCount, 2);

            // HTTP join with approval creates a pending request; a non-host cannot answer it.
            const httpPending = await joinRoomHttp(ctx, m3.token, room.code, { message: 'http hello' });
            assert.equal(httpPending.json.ok, true);
            assert.equal(httpPending.json.pending, true);
            assert.ok(httpPending.json.requestId);
            const joinReq3 = await hostWs.waitFor('room.joinRequest', 3000);
            assert.equal(joinReq3.request.userId, m3.user.id);
            assert.equal(joinReq3.request.message, 'http hello');

            await sendExpectWsError(
                m1Ws,
                { type: 'join.respond', requestId: joinReq3.request.id, accept: true },
                ['not-host', 'forbidden'],
            );

            hostWs.drain();
            hostWs.send({ type: 'join.respond', requestId: joinReq3.request.id, accept: false });
        } finally {
            hostWs.close();
            m1Ws.close();
            m2Ws.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('maxMembers defaults, custom limits, room-full and no kicks when lowering', async () => {
    const ctx = await startTestServer();
    try {
        const host = await registerUser(ctx.url, 'host', 'password123');
        const m1 = await registerUser(ctx.url, 'm1user', 'password123');
        const m2 = await registerUser(ctx.url, 'm2user', 'password123');
        const m3 = await registerUser(ctx.url, 'm3user', 'password123');

        const hostWs = await ctx.connect(host.token);
        try {
            await hostWs.waitFor('hello');
            const snapshot = await createRoomWs(hostWs, { title: 'Tiny Room', maxMembers: 2 });
            const room = snapshot.room;
            assert.equal(room.maxMembers, 2);

            assert.equal((await joinRoomHttp(ctx, m1.token, room.code)).json.ok, true);
            expectApiError(await joinRoomHttp(ctx, m2.token, room.code), 'room-full');

            hostWs.drain();
            hostWs.send({ type: 'room.settings', maxMembers: 3 });
            await hostWs.waitFor((frame) => frame.kind === 'room.updated' && frame.room?.maxMembers === 3);

            assert.equal((await joinRoomHttp(ctx, m2.token, room.code)).json.ok, true);
            let info = await api(ctx.url, `/api/rooms/info?code=${room.code}`);
            assert.equal(info.json.room.memberCount, 3);

            // Lowering maxMembers below the current count must not kick anyone.
            hostWs.drain();
            hostWs.send({ type: 'room.settings', maxMembers: 2 });
            await hostWs.waitFor((frame) => frame.kind === 'room.updated' && frame.room?.maxMembers === 2);
            info = await api(ctx.url, `/api/rooms/info?code=${room.code}`);
            assert.equal(info.json.room.memberCount, 3);
            expectApiError(await joinRoomHttp(ctx, m3.token, room.code), 'room-full');

            // Raising allows a new member to join.
            hostWs.drain();
            hostWs.send({ type: 'room.settings', maxMembers: 4 });
            await hostWs.waitFor((frame) => frame.kind === 'room.updated' && frame.room?.maxMembers === 4);
            const joined = await joinRoomHttp(ctx, m3.token, room.code);
            assert.equal(joined.json.ok, true);
            info = await api(ctx.url, `/api/rooms/info?code=${room.code}`);
            assert.equal(info.json.room.memberCount, 4);

            await sendExpectWsError(hostWs, { type: 'room.settings', maxMembers: 1 }, 'invalid-max-members');
            await sendExpectWsError(hostWs, { type: 'room.settings', maxMembers: 51 }, 'invalid-max-members');
        } finally {
            hostWs.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('room settings validation, host-only enforcement and cover upload', async () => {
    const ctx = await startTestServer();
    try {
        const host = await registerUser(ctx.url, 'host', 'password123');
        const member = await registerUser(ctx.url, 'member', 'password123');

        const hostWs = await ctx.connect(host.token);
        const memberWs = await ctx.connect(member.token);
        try {
            await hostWs.waitFor('hello');
            await memberWs.waitFor('hello');

            const snapshot = await createRoomWs(hostWs, { title: 'Settings Room', maxMembers: 5 });
            const room = snapshot.room;
            await joinRoomWs(memberWs, room.code);

            await sendExpectWsError(
                memberWs,
                { type: 'room.settings', title: 'Hacked' },
                ['not-host', 'forbidden'],
            );

            hostWs.drain();
            memberWs.drain();
            hostWs.send({
                type: 'room.settings',
                title: 'New Title',
                isPublic: false,
                allowMemberPlayback: true,
                allowMemberQueue: false,
                maxMembers: 5,
                announcement: 'Hello all',
                description: 'Desc',
                themeColor: '#112233',
                slowModeSec: 5,
            });
            const updated = await hostWs.waitFor(
                (frame) => frame.kind === 'room.updated' && frame.room?.title === 'New Title',
            );
            assert.equal(updated.room.isPublic, false);
            assert.equal(updated.room.allowMemberPlayback, true);
            assert.equal(updated.room.allowMemberQueue, false);
            assert.equal(updated.room.maxMembers, 5);
            assert.equal(updated.room.announcement, 'Hello all');
            assert.equal(updated.room.description, 'Desc');
            assert.equal(updated.room.themeColor, '#112233');
            assert.equal(updated.room.slowModeSec, 5);
            assert.equal(updated.room.memberCount, 2);
            assert.equal(updated.room.hasPassword, false);
            assert.equal(updated.room.password, undefined);

            const memberUpdated = await memberWs.waitFor(
                (frame) => frame.kind === 'room.updated' && frame.room?.title === 'New Title',
            );
            assert.equal(memberUpdated.room.id, room.id);

            const invalidSettings = [
                [{ themeColor: 'red' }, 'invalid-arguments'],
                [{ slowModeSec: 61 }, 'invalid-arguments'],
                [{ announcement: 'x'.repeat(501) }, 'invalid-arguments'],
                [{ description: 'x'.repeat(201) }, 'invalid-arguments'],
                [{ title: '' }, 'invalid-arguments'],
                [{ title: 'x'.repeat(61) }, 'invalid-arguments'],
                [{ cover: 'javascript:alert(1)' }, 'invalid-arguments'],
            ];
            for (const [frame, code] of invalidSettings) {
                await sendExpectWsError(hostWs, { type: 'room.settings', ...frame }, code);
            }

            hostWs.drain();
            hostWs.send({ type: 'room.settings', cover: 'https://example.com/cover.png' });
            const coverUpdated = await hostWs.waitFor(
                (frame) => frame.kind === 'room.updated' && frame.room?.cover === 'https://example.com/cover.png',
            );
            assert.equal(coverUpdated.room.id, room.id);

            const uploaded = await api(ctx.url, `/api/rooms/${room.id}/cover`, {
                method: 'POST',
                token: host.token,
                body: { dataUrl: TEST_PNG_DATA_URL },
            });
            assert.equal(uploaded.status, 200);
            assert.equal(uploaded.json.ok, true);
            assert.ok(uploaded.json.cover);
            const info = await api(ctx.url, `/api/rooms/info?code=${room.code}`);
            assert.equal(info.json.room.cover, uploaded.json.cover);

            const unauthorizedCover = await api(ctx.url, `/api/rooms/${room.id}/cover`, {
                method: 'POST',
                token: member.token,
                body: { dataUrl: TEST_PNG_DATA_URL },
            });
            expectApiError(unauthorizedCover, ['not-host', 'forbidden']);
        } finally {
            hostWs.close();
            memberWs.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('transferHost and host leave lifecycle (transfer or close)', async () => {
    const ctx = await startTestServer();
    try {
        const host = await registerUser(ctx.url, 'host', 'password123');
        const m1 = await registerUser(ctx.url, 'm1user', 'password123');
        const m2 = await registerUser(ctx.url, 'm2user', 'password123');
        const host2 = await registerUser(ctx.url, 'host2', 'password123');

        const hostWs = await ctx.connect(host.token);
        const m1Ws = await ctx.connect(m1.token);
        const m2Ws = await ctx.connect(m2.token);
        try {
            await hostWs.waitFor('hello');
            await m1Ws.waitFor('hello');
            await m2Ws.waitFor('hello');

            const snapshot = await createRoomWs(hostWs, { title: 'Transfer Room' });
            const room = snapshot.room;
            await joinRoomWs(m1Ws, room.code);
            await joinRoomWs(m2Ws, room.code);

            hostWs.drain();
            m1Ws.drain();
            m2Ws.drain();
            hostWs.send({ type: 'room.transferHost', userId: m1.user.id });

            const hostUpdated = await hostWs.waitFor(
                (frame) => (frame.kind === 'room.updated' && frame.room?.hostId === m1.user.id)
                    || (frame.kind === 'room.members' && frame.members.some((m) => m.id === m1.user.id && m.isHost)),
            );
            assert.ok(hostUpdated);
            const m1Updated = await m1Ws.waitFor(
                (frame) => (frame.kind === 'room.updated' && frame.room?.hostId === m1.user.id)
                    || (frame.kind === 'room.members' && frame.members.some((m) => m.id === m1.user.id && m.isHost)),
            );
            if (m1Updated.kind === 'room.updated') {
                assert.equal(m1Updated.room.id, room.id);
            } else {
                assert.equal(m1Updated.members.some((m) => m.id === host.user.id && m.isHost), false);
            }

            await sendExpectWsError(hostWs, { type: 'room.settings', title: 'Old host' }, ['not-host', 'forbidden']);
            m1Ws.drain();
            m1Ws.send({ type: 'room.settings', title: 'Transferred Room' });
            const renamed = await m1Ws.waitFor(
                (frame) => frame.kind === 'room.updated' && frame.room?.title === 'Transferred Room',
            );
            assert.equal(renamed.room.hostId, m1.user.id);

            // Current host leaves: earliest-joined remaining member (the original host) becomes host again.
            m2Ws.drain();
            hostWs.drain();
            m1Ws.send({ type: 'room.leave' });
            const promoted = await m2Ws.waitFor(
                (frame) => (frame.kind === 'room.updated' && frame.room?.hostId === host.user.id)
                    || (frame.kind === 'room.members' && frame.members.some((m) => m.id === host.user.id && m.isHost)),
                4000,
            );
            assert.ok(promoted);
            hostWs.drain();
            hostWs.send({ type: 'room.settings', title: 'Host Again' });
            const hostAgain = await hostWs.waitFor(
                (frame) => frame.kind === 'room.updated' && frame.room?.title === 'Host Again',
            );
            assert.equal(hostAgain.room.hostId, host.user.id);
        } finally {
            hostWs.close();
            m1Ws.close();
            m2Ws.close();
        }

        // A host leaving an otherwise empty room closes it.
        const host2Ws = await ctx.connect(host2.token);
        try {
            await host2Ws.waitFor('hello');
            const solo = await createRoomWs(host2Ws, { title: 'Solo Room' });
            host2Ws.drain();
            host2Ws.send({ type: 'room.leave' });
            const closed = await host2Ws.waitFor(
                (frame) => frame.kind === 'room.closed' && frame.roomId === solo.room.id,
                4000,
            );
            assert.equal(closed.reason, 'host-left');

            const publicList = await api(ctx.url, '/api/rooms/public', { token: host2.token });
            assert.equal(publicList.json.rooms.some((item) => item.id === solo.room.id), false);
        } finally {
            host2Ws.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('kick without ban allows rejoining, kick with ban blocks rejoin', async () => {
    const ctx = await startTestServer();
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

            const snapshot = await createRoomWs(hostWs, { title: 'Kick Room', maxMembers: 5 });
            const room = snapshot.room;
            await joinRoomWs(m1Ws, room.code);
            await joinRoomWs(m2Ws, room.code);

            await sendExpectWsError(
                m1Ws,
                { type: 'room.kick', userId: m2.user.id, ban: false },
                ['not-host', 'forbidden'],
            );

            hostWs.drain();
            m1Ws.drain();
            hostWs.send({ type: 'room.kick', userId: m1.user.id, ban: false });
            const kicked1 = await m1Ws.waitFor((frame) => frame.kind === 'kicked' && frame.roomId === room.id);
            assert.equal(kicked1.banned, false);
            const membersAfterKick = await hostWs.waitFor(
                (frame) => frame.kind === 'room.members' && !frame.members.some((m) => m.id === m1.user.id),
            );
            assert.equal(membersAfterKick.members.some((m) => m.id === host.user.id && m.isHost), true);

            const rejoin = await joinRoomHttp(ctx, m1.token, room.code);
            assert.equal(rejoin.json.ok, true);
            assert.equal(rejoin.json.pending, false);

            hostWs.drain();
            m2Ws.drain();
            hostWs.send({ type: 'room.kick', userId: m2.user.id, ban: true });
            const kicked2 = await m2Ws.waitFor((frame) => frame.kind === 'kicked' && frame.roomId === room.id);
            assert.equal(kicked2.banned, true);

            const blocked = await joinRoomHttp(ctx, m2.token, room.code);
            expectApiError(blocked, 'room-banned');

            if (!m2Ws.closed) {
                m2Ws.drain();
                m2Ws.send({ type: 'room.join', code: room.code });
                const wsBlocked = await m2Ws.waitFor('error', 3000);
                assert.equal(wsBlocked.error, 'room-banned');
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
