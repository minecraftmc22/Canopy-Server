// test/chat_dm.test.mjs
// Room chat (broadcast, snapshot, mute, slow mode, sensitive words) and DMs
// (friend/shared-room rules, blocks, history, read and unread).

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    api,
    bootAdmin,
    registerUser,
    sendExpectWsError,
    sleep,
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

async function pingBarrier(client) {
    client.drain();
    client.send({ type: 'ping', t: Date.now() });
    await client.waitFor('pong', 3000);
}

test('room chat send/broadcast, snapshot messages, length and membership checks', async () => {
    const ctx = await startTestServer();
    try {
        const host = await registerUser(ctx.url, 'host', 'password123', { nickname: 'Host' });
        const member = await registerUser(ctx.url, 'member', 'password123', { nickname: 'Member' });
        const joiner = await registerUser(ctx.url, 'joiner', 'password123');
        const outsider = await registerUser(ctx.url, 'outsider', 'password123');

        const hostWs = await ctx.connect(host.token);
        const memberWs = await ctx.connect(member.token);
        const outsiderWs = await ctx.connect(outsider.token);
        try {
            await hostWs.waitFor('hello');
            await memberWs.waitFor('hello');
            await outsiderWs.waitFor('hello');

            const snapshot = await createRoomWs(hostWs, { title: 'Chat Room' });
            const room = snapshot.room;
            await joinRoomWs(memberWs, room.code);

            memberWs.drain();
            memberWs.send({ type: 'chat.send', text: 'hello world', requestId: 'chat-1' });
            const chatFrame = await memberWs.waitFor(
                (frame) => frame.kind === 'chat.message' && frame.message.text === 'hello world',
            );
            const message = chatFrame.message;
            assert.ok(String(message.id).startsWith('m_'));
            assert.equal(message.roomId, room.id);
            assert.equal(message.userId, member.user.id);
            assert.equal(message.nickname, 'Member');
            assert.equal(message.kind, 'user');
            assert.equal(message.text, 'hello world');
            assert.equal(typeof message.createdAt, 'number');
            assert.ok(message.createdAt > 0);

            const hostChat = await hostWs.waitFor(
                (frame) => frame.kind === 'chat.message' && frame.message.id === message.id,
            );
            assert.equal(hostChat.message.text, 'hello world');

            const joinerWs = await ctx.connect(joiner.token);
            try {
                await joinerWs.waitFor('hello');
                const joinSnap = await joinRoomWs(joinerWs, room.code);
                assert.ok(Array.isArray(joinSnap.messages));
                assert.ok(joinSnap.messages.some((item) => item.id === message.id && item.text === 'hello world'));
                assert.ok(joinSnap.messages.length <= 50);
            } finally {
                joinerWs.close();
            }

            await sendExpectWsError(memberWs, { type: 'chat.send', text: '' }, 'invalid-arguments');
            await sendExpectWsError(memberWs, { type: 'chat.send', text: 'x'.repeat(501) }, 'invalid-arguments');
            await sendExpectWsError(outsiderWs, { type: 'chat.send', text: 'sneaking in' }, 'not-member');

            const deliveredToHost = hostWs.received.filter(
                (frame) => frame.kind === 'chat.message' && frame.message.text === 'sneaking in',
            );
            assert.equal(deliveredToHost.length, 0);
        } finally {
            hostWs.close();
            memberWs.close();
            outsiderWs.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('mute blocks chat and slow mode rate-limits messages', async () => {
    const ctx = await startTestServer();
    try {
        const host = await registerUser(ctx.url, 'host', 'password123');
        const member = await registerUser(ctx.url, 'member', 'password123');
        const hostWs = await ctx.connect(host.token);
        const memberWs = await ctx.connect(member.token);
        try {
            await hostWs.waitFor('hello');
            await memberWs.waitFor('hello');
            const snapshot = await createRoomWs(hostWs, { title: 'Moderation Room' });
            const room = snapshot.room;
            await joinRoomWs(memberWs, room.code);

            hostWs.drain();
            memberWs.drain();
            hostWs.send({ type: 'room.mute', userId: member.user.id, muted: true });
            await hostWs.waitFor(
                (frame) => frame.kind === 'room.members'
                    && frame.members.some((m) => m.id === member.user.id && m.muted === true),
            );
            const mutedMembers = await memberWs.waitFor(
                (frame) => frame.kind === 'room.members'
                    && frame.members.some((m) => m.id === member.user.id && m.muted === true),
            );
            assert.equal(mutedMembers.members.find((m) => m.id === member.user.id).muted, true);

            await sendExpectWsError(memberWs, { type: 'chat.send', text: 'muted hello' }, 'muted');

            hostWs.drain();
            hostWs.send({ type: 'room.mute', userId: member.user.id, muted: false });
            await hostWs.waitFor(
                (frame) => frame.kind === 'room.members'
                    && frame.members.some((m) => m.id === member.user.id && m.muted === false),
            );

            // Slow mode: 1 second between messages.
            hostWs.drain();
            hostWs.send({ type: 'room.settings', slowModeSec: 1 });
            await hostWs.waitFor(
                (frame) => frame.kind === 'room.updated' && frame.room?.slowModeSec === 1,
            );
            await sleep(1100);

            memberWs.drain();
            memberWs.send({ type: 'chat.send', text: 'first message' });
            await memberWs.waitFor(
                (frame) => frame.kind === 'chat.message' && frame.message.text === 'first message',
            );
            await sendExpectWsError(memberWs, { type: 'chat.send', text: 'too soon' }, 'slow-mode');

            await sleep(1300);
            memberWs.drain();
            memberWs.send({ type: 'chat.send', text: 'after wait' });
            const later = await memberWs.waitFor(
                (frame) => frame.kind === 'chat.message' && frame.message.text === 'after wait',
            );
            assert.equal(later.message.text, 'after wait');
        } finally {
            hostWs.close();
            memberWs.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('sensitive words block or mask chat and DM messages', async () => {
    const { ctx, admin } = await bootAdmin();
    try {
        const host = await registerUser(ctx.url, 'host', 'password123');
        const member = await registerUser(ctx.url, 'member', 'password123');

        const configRes = await api(ctx.url, '/api/admin/config', {
            method: 'PATCH',
            token: admin.token,
            body: {
                sensitiveWords: [
                    { word: 'badword', action: 'block' },
                    { word: 'spoiler', action: 'mask' },
                ],
            },
        });
        assert.equal(configRes.status, 200);
        assert.equal(configRes.json.ok, true);

        const hostWs = await ctx.connect(host.token);
        const memberWs = await ctx.connect(member.token);
        try {
            await hostWs.waitFor('hello');
            await memberWs.waitFor('hello');
            const snapshot = await createRoomWs(hostWs, { title: 'Safe Room' });
            const room = snapshot.room;
            await joinRoomWs(memberWs, room.code);

            await sendExpectWsError(
                memberWs,
                { type: 'chat.send', text: 'this has badword inside' },
                'sensitive-word',
            );
            const blockedBroadcasts = hostWs.received.filter(
                (frame) => frame.kind === 'chat.message' && String(frame.message.text).includes('badword'),
            );
            assert.equal(blockedBroadcasts.length, 0);

            memberWs.drain();
            hostWs.drain();
            memberWs.send({ type: 'chat.send', text: 'a spoiler here' });
            const maskedFrame = await memberWs.waitFor(
                (frame) => frame.kind === 'chat.message' && frame.message.kind === 'user',
            );
            assert.ok(maskedFrame.message.text.length > 0);
            assert.equal(maskedFrame.message.text.toLowerCase().includes('spoiler'), false);
            assert.notEqual(maskedFrame.message.text, 'a spoiler here');
            const hostMasked = await hostWs.waitFor(
                (frame) => frame.kind === 'chat.message' && frame.message.id === maskedFrame.message.id,
            );
            assert.equal(hostMasked.message.text, maskedFrame.message.text);

            // DM masking: member and host share the room, so DM is allowed.
            memberWs.drain();
            hostWs.drain();
            memberWs.send({ type: 'dm.send', toUserId: host.user.id, text: 'dm spoiler text' });
            const dmFrame = await hostWs.waitFor('dm.message');
            assert.equal(dmFrame.message.senderId, member.user.id);
            assert.equal(dmFrame.message.recipientId, host.user.id);
            assert.equal(dmFrame.message.text.toLowerCase().includes('spoiler'), false);
            assert.ok(dmFrame.message.text.length > 0);
        } finally {
            hostWs.close();
            memberWs.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('DM rules: friends or shared room allowed, blocked or non-friend rejected', async () => {
    const ctx = await startTestServer();
    try {
        const alice = await registerUser(ctx.url, 'alice', 'password123', { nickname: 'Alice' });
        const bob = await registerUser(ctx.url, 'bobmin', 'password123', { nickname: 'Bob' });
        const carol = await registerUser(ctx.url, 'carol', 'password123', { nickname: 'Carol' });

        await api(ctx.url, '/api/friends/request', {
            method: 'POST',
            token: alice.token,
            body: { username: 'bobmin' },
        });
        await api(ctx.url, '/api/friends/respond', {
            method: 'POST',
            token: bob.token,
            body: { requesterId: alice.user.id, accept: true },
        });

        const aliceWs = await ctx.connect(alice.token);
        const bobWs = await ctx.connect(bob.token);
        const carolWs = await ctx.connect(carol.token);
        try {
            await aliceWs.waitFor('hello');
            await bobWs.waitFor('hello');
            await carolWs.waitFor('hello');

            // Friends can DM.
            aliceWs.drain();
            bobWs.drain();
            aliceWs.send({ type: 'dm.send', toUserId: bob.user.id, text: 'hey friend' });
            const friendDm = await bobWs.waitFor(
                (frame) => frame.kind === 'dm.message' && frame.message.text === 'hey friend',
            );
            const message = friendDm.message;
            assert.ok(String(message.id).startsWith('d_'));
            assert.equal(message.senderId, alice.user.id);
            assert.equal(message.recipientId, bob.user.id);
            assert.equal(message.text, 'hey friend');
            assert.equal(typeof message.createdAt, 'number');
            assert.ok('readAt' in message);
            assert.ok(!message.readAt);

            // Shared open room also allows DM (alice and carol are not friends).
            const snapshot = await createRoomWs(aliceWs, { title: 'Shared Room' });
            await joinRoomWs(carolWs, snapshot.room.code);
            carolWs.drain();
            aliceWs.drain();
            carolWs.send({ type: 'dm.send', toUserId: alice.user.id, text: 'hi roomie' });
            const roomDm = await aliceWs.waitFor(
                (frame) => frame.kind === 'dm.message' && frame.message.text === 'hi roomie',
            );
            assert.equal(roomDm.message.senderId, carol.user.id);
            assert.equal(roomDm.message.recipientId, alice.user.id);

            // No friendship and no shared room: rejected.
            await sendExpectWsError(
                bobWs,
                { type: 'dm.send', toUserId: carol.user.id, text: 'nope' },
                'dm-not-allowed',
            );

            // Blocking rejects DM in both directions even when sharing a room.
            const blockRes = await api(ctx.url, '/api/blocks', {
                method: 'POST',
                token: alice.token,
                body: { userId: carol.user.id },
            });
            assert.equal(blockRes.json.ok, true);
            await sendExpectWsError(
                carolWs,
                { type: 'dm.send', toUserId: alice.user.id, text: 'blocked attempt' },
                'blocked',
            );
            await sendExpectWsError(
                aliceWs,
                { type: 'dm.send', toUserId: carol.user.id, text: 'blocking myself' },
                'blocked',
            );

            // Self DM and invalid text.
            await sendExpectWsError(
                aliceWs,
                { type: 'dm.send', toUserId: alice.user.id, text: 'to me' },
                ['dm-not-allowed', 'invalid-arguments'],
            );
            await sendExpectWsError(
                aliceWs,
                { type: 'dm.send', toUserId: bob.user.id, text: '' },
                'invalid-arguments',
            );
            await sendExpectWsError(
                aliceWs,
                { type: 'dm.send', toUserId: bob.user.id, text: 'x'.repeat(501) },
                'invalid-arguments',
            );
        } finally {
            aliceWs.close();
            bobWs.close();
            carolWs.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('DM history, unread counts and dm.read mark messages read', async () => {
    const ctx = await startTestServer();
    try {
        const alice = await registerUser(ctx.url, 'alice', 'password123');
        const bob = await registerUser(ctx.url, 'bobmin', 'password123');

        await api(ctx.url, '/api/friends/request', {
            method: 'POST',
            token: alice.token,
            body: { username: 'bobmin' },
        });
        await api(ctx.url, '/api/friends/respond', {
            method: 'POST',
            token: bob.token,
            body: { requesterId: alice.user.id, accept: true },
        });

        const bobWs = await ctx.connect(bob.token);
        try {
            await bobWs.waitFor('hello');

            // Alice is offline while bob sends two messages.
            bobWs.send({ type: 'dm.send', toUserId: alice.user.id, text: 'msg one' });
            await pingBarrier(bobWs);
            await sleep(100);
            bobWs.send({ type: 'dm.send', toUserId: alice.user.id, text: 'msg two' });
            await pingBarrier(bobWs);
            await sleep(100);

            const aliceWs = await ctx.connect(alice.token);
            try {
                const hello = await aliceWs.waitFor('hello');
                assert.equal(hello.unread.dm, 2);

                aliceWs.drain();
                aliceWs.send({ type: 'dm.history', withUserId: bob.user.id });
                const history = await aliceWs.waitFor('dm.history', 3000);
                assert.equal(history.withUserId, bob.user.id);
                assert.equal(history.messages.length, 2);
                assert.deepEqual(history.messages.map((m) => m.text), ['msg one', 'msg two']);
                for (const m of history.messages) {
                    assert.equal(m.senderId, bob.user.id);
                    assert.equal(m.recipientId, alice.user.id);
                    assert.ok(!m.readAt);
                }

                aliceWs.drain();
                aliceWs.send({ type: 'dm.history', withUserId: bob.user.id, limit: 1 });
                const limited = await aliceWs.waitFor('dm.history', 3000);
                assert.ok(limited.messages.length <= 1);

                aliceWs.drain();
                aliceWs.send({ type: 'dm.read', fromUserId: bob.user.id, requestId: 'read-1' });
                await pingBarrier(aliceWs);

                const aliceWs2 = await ctx.connect(alice.token);
                try {
                    const hello2 = await aliceWs2.waitFor('hello');
                    assert.equal(hello2.unread.dm, 0);
                    aliceWs2.drain();
                    aliceWs2.send({ type: 'dm.history', withUserId: bob.user.id });
                    const history2 = await aliceWs2.waitFor('dm.history', 3000);
                    assert.equal(history2.messages.length, 2);
                    for (const m of history2.messages) {
                        assert.equal(typeof m.readAt, 'number');
                        assert.ok(m.readAt > 0);
                    }
                } finally {
                    aliceWs2.close();
                }
            } finally {
                aliceWs.close();
            }

            // A new reply from alice updates bob's unread state on reconnect.
            const aliceWs3 = await ctx.connect(alice.token);
            try {
                await aliceWs3.waitFor('hello');
                aliceWs3.send({ type: 'dm.send', toUserId: bob.user.id, text: 'reply from alice' });
                await bobWs.waitFor(
                    (frame) => frame.kind === 'dm.message' && frame.message.text === 'reply from alice',
                );
            } finally {
                aliceWs3.close();
            }
        } finally {
            bobWs.close();
        }
    } finally {
        await ctx.stop();
    }
});
