// test/persistence.test.mjs
// Restarting the server on the same data dir keeps users, sessions, rooms,
// chat, playlists, history, config, audit, avatars and friends.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
    TEST_PNG_BYTES,
    TEST_PNG_DATA_URL,
    api,
    bootstrapAdmin,
    expectApiError,
    loginUser,
    makeTempDataDir,
    makeSong,
    registerUser,
    startTestServer,
} from './helpers.mjs';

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

test('data persists across a server restart on the same data directory', async () => {
    const dataDir = makeTempDataDir();
    let roomId;
    let roomCode;
    let bobId;
    let carolId;
    let aliceId;
    let adminId;

    const ctx1 = await startTestServer({ dataDir, admins: ['admin'] });
    try {
        const admin = await bootstrapAdmin(ctx1);
        const alice = await registerUser(ctx1.url, 'alice', 'password123', { nickname: 'Alice' });
        const bob = await registerUser(ctx1.url, 'bobmin', 'password123', { nickname: 'Bob' });
        const carol = await registerUser(ctx1.url, 'carol', 'password123');
        adminId = admin.user.id;
        aliceId = alice.user.id;
        bobId = bob.user.id;
        carolId = carol.user.id;

        await api(ctx1.url, '/api/friends/request', {
            method: 'POST',
            token: alice.token,
            body: { username: 'bobmin' },
        });
        await api(ctx1.url, '/api/friends/respond', {
            method: 'POST',
            token: bob.token,
            body: { requesterId: aliceId, accept: true },
        });

        const avatar = await api(ctx1.url, '/api/me/avatar', {
            method: 'POST',
            token: carol.token,
            body: { dataUrl: TEST_PNG_DATA_URL },
        });
        assert.equal(avatar.json.ok, true);

        const aliceWs = await ctx1.connect(alice.token);
        const bobWs = await ctx1.connect(bob.token);
        try {
            await aliceWs.waitFor('hello');
            await bobWs.waitFor('hello');
            const snapshot = await createRoomWs(aliceWs, { title: 'Persisted Room' });
            roomId = snapshot.room.id;
            roomCode = snapshot.room.code;
            await joinRoomWs(bobWs, roomCode);

            bobWs.drain();
            bobWs.send({ type: 'chat.send', text: 'persisted chat message' });
            await bobWs.waitFor(
                (frame) => frame.kind === 'chat.message' && frame.message.text === 'persisted chat message',
            );

            const playlist = await api(ctx1.url, '/api/playlists', {
                method: 'POST',
                token: bob.token,
                body: { name: 'Persist Playlist', songs: [makeSong('pl-persist')] },
            });
            assert.equal(playlist.json.ok, true);

            aliceWs.drain();
            aliceWs.send({
                type: 'playback.anchor',
                song: makeSong('persist-song'),
                state: 'playing',
                position: 0,
                duration: 210,
                loopMode: 'off',
            });
            await aliceWs.waitFor(
                (frame) => frame.kind === 'room.playback' && frame.playback.song?.id === 'persist-song',
            );

            // Close the room so room history has closedAt set while members remain recorded.
            aliceWs.drain();
            const closed = await api(ctx1.url, `/api/admin/rooms/${roomId}/close`, {
                method: 'POST',
                token: admin.token,
                body: { reason: 'persist-close' },
            });
            assert.equal(closed.json.ok, true);
            const closedFrame = await aliceWs.waitFor(
                (frame) => frame.kind === 'room.closed' && frame.roomId === roomId,
                4000,
            );
            assert.equal(closedFrame.reason, 'persist-close');

            const historyBefore = await api(ctx1.url, '/api/rooms/history', { token: alice.token });
            assert.equal(historyBefore.json.ok, true);
            const historyEntry = historyBefore.json.rooms.find((item) => item.id === roomId);
            assert.ok(historyEntry);
            assert.equal(typeof historyEntry.closedAt, 'number');
            assert.ok(historyEntry.closedAt > 0);
        } finally {
            aliceWs.close();
            bobWs.close();
        }

        const configPatch = await api(ctx1.url, '/api/admin/config', {
            method: 'PATCH',
            token: admin.token,
            body: {
                registrationOpen: false,
                defaultMaxMembers: 6,
                defaultAllowMemberPlayback: true,
                sensitiveWords: [{ word: 'persistword', action: 'mask' }],
            },
        });
        assert.equal(configPatch.json.ok, true);
    } finally {
        await ctx1.stop();
    }

    assert.ok(fs.existsSync(path.join(dataDir, 'canopy.sqlite')), 'expected data/canopy.sqlite after shutdown');

    const ctx2 = await startTestServer({ dataDir, admins: ['admin'] });
    try {
        const closedReg = await api(ctx2.url, '/api/register', {
            method: 'POST',
            body: { username: 'newcomer', password: 'password123' },
        });
        expectApiError(closedReg, 'registration-closed');

        const admin = await loginUser(ctx2.url, 'admin', 'adminpassword');
        const alice = await loginUser(ctx2.url, 'alice', 'password123');
        const bob = await loginUser(ctx2.url, 'bobmin', 'password123');
        const carol = await loginUser(ctx2.url, 'carol', 'password123');

        const cfgRes = await api(ctx2.url, '/api/admin/config', { token: admin.token });
        assert.equal(cfgRes.json.ok, true);
        const cfg = cfgRes.json.config ?? cfgRes.json;
        assert.equal(cfg.registrationOpen, false);
        assert.equal(cfg.defaultMaxMembers, 6);
        assert.equal(cfg.defaultAllowMemberPlayback, true);
        assert.deepEqual(cfg.sensitiveWords, [{ word: 'persistword', action: 'mask' }]);

        const friends = await api(ctx2.url, '/api/friends', { token: alice.token });
        assert.equal(friends.json.ok, true);
        assert.ok(friends.json.friends.some((friend) => friend.id === bobId));

        const roomHistory = await api(ctx2.url, '/api/rooms/history', { token: alice.token });
        assert.equal(roomHistory.json.ok, true);
        const historyRoom = roomHistory.json.rooms.find((item) => item.id === roomId);
        assert.ok(historyRoom, 'room history should survive restart');
        assert.equal(historyRoom.title, 'Persisted Room');
        assert.equal(typeof historyRoom.closedAt, 'number');
        assert.ok(historyRoom.closedAt > 0);

        const playlists = await api(ctx2.url, '/api/playlists', { token: bob.token });
        assert.equal(playlists.json.ok, true);
        assert.ok(playlists.json.playlists.some((item) => item.name === 'Persist Playlist'));

        const listenHistory = await api(ctx2.url, '/api/history', { token: alice.token });
        assert.equal(listenHistory.json.ok, true);
        assert.ok(listenHistory.json.sessions.some((session) => session.roomId === roomId));
        const played = listenHistory.json.played.find((item) => item.song?.id === 'persist-song');
        assert.ok(played, 'play history should survive restart');
        assert.equal(played.roomId, roomId);

        const audit = await api(ctx2.url, '/api/admin/audit?action=config.update', { token: admin.token });
        assert.equal(audit.json.ok, true);
        const auditEntries = audit.json.audit ?? audit.json.entries ?? audit.json.items ?? audit.json.rows ?? [];
        assert.ok(auditEntries.some((entry) => entry.action === 'config.update'));

        const detail = await api(ctx2.url, `/api/admin/rooms/${roomId}`, { token: admin.token });
        assert.equal(detail.status, 200);
        assert.equal(detail.json.ok, true);
        assert.ok(detail.json.messages.some((msg) => msg.text === 'persisted chat message'));

        const avatar = await api(ctx2.url, `/api/avatars/${carolId}`);
        assert.equal(avatar.status, 200);
        assert.deepEqual(avatar.buffer, TEST_PNG_BYTES);

        assert.ok(admin.user.isAdmin);
        assert.equal(admin.user.id, adminId);
        assert.equal(carol.user.id, carolId);
    } finally {
        await ctx2.stop();
    }
});
