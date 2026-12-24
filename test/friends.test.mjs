// test/friends.test.mjs
// Friend requests/accept/delete and block list add/remove + enforcement.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    api,
    expectApiError,
    registerUser,
    startTestServer,
} from './helpers.mjs';

test('friend request, accept, friend list and delete with WS updates', async () => {
    const ctx = await startTestServer();
    try {
        const alice = await registerUser(ctx.url, 'alice', 'password123', { nickname: 'Alice' });
        const bob = await registerUser(ctx.url, 'bob', 'password123', { nickname: 'Bob' });
        const carol = await registerUser(ctx.url, 'carol', 'password123', { nickname: 'Carol' });

        const aliceWs = await ctx.connect(alice.token);
        const bobWs = await ctx.connect(bob.token);
        try {
            const aliceHello = await aliceWs.waitFor('hello');
            assert.equal(aliceHello.user.id, alice.user.id);
            assert.deepEqual(aliceHello.blocks, []);
            const bobHello = await bobWs.waitFor('hello');
            assert.equal(bobHello.user.id, bob.user.id);

            const requested = await api(ctx.url, '/api/friends/request', {
                method: 'POST',
                token: alice.token,
                body: { username: 'bob' },
            });
            assert.equal(requested.status, 200);
            assert.equal(requested.json.ok, true);

            const friendRequest = await bobWs.waitFor('friend.request');
            assert.equal(friendRequest.from.id, alice.user.id);
            assert.equal(friendRequest.from.username, 'alice');
            assert.equal(friendRequest.from.nickname, 'Alice');

            const bobFriends = await api(ctx.url, '/api/friends', { token: bob.token });
            assert.equal(bobFriends.status, 200);
            assert.equal(bobFriends.json.ok, true);
            assert.equal(bobFriends.json.friends.length, 0);
            assert.equal(bobFriends.json.requests.incoming.length, 1);
            assert.equal(typeof bobFriends.json.requests.incoming[0].id, 'string');
            assert.equal(bobFriends.json.requests.incoming[0].user.id, alice.user.id);
            assert.equal(bobFriends.json.requests.incoming[0].user.username, 'alice');

            const aliceFriendsBefore = await api(ctx.url, '/api/friends', { token: alice.token });
            assert.equal(aliceFriendsBefore.json.requests.outgoing.length, 1);
            assert.equal(aliceFriendsBefore.json.requests.outgoing[0].user.username, 'bob');

            // Decline path: carol requests bob, bob declines.
            await api(ctx.url, '/api/friends/request', {
                method: 'POST',
                token: carol.token,
                body: { username: 'bob' },
            });
            await bobWs.waitFor('friend.request');
            const declined = await api(ctx.url, '/api/friends/respond', {
                method: 'POST',
                token: bob.token,
                body: { requesterId: carol.user.id, accept: false },
            });
            assert.equal(declined.json.ok, true);
            const carolFriends = await api(ctx.url, '/api/friends', { token: carol.token });
            assert.equal(carolFriends.json.friends.length, 0);
            assert.equal(carolFriends.json.requests.outgoing.length, 0);

            // Accept alice.
            aliceWs.drain();
            bobWs.drain();
            const accepted = await api(ctx.url, '/api/friends/respond', {
                method: 'POST',
                token: bob.token,
                body: { requesterId: alice.user.id, accept: true },
            });
            assert.equal(accepted.status, 200);
            assert.equal(accepted.json.ok, true);

            const aliceUpdated = await aliceWs.waitFor(
                (frame) => frame.kind === 'friend.updated' && frame.friends.some((u) => u.id === bob.user.id),
            );
            assert.ok(aliceUpdated.friendRequests.incoming.length === 0);
            const bobUpdated = await bobWs.waitFor(
                (frame) => frame.kind === 'friend.updated' && frame.friends.some((u) => u.id === alice.user.id),
            );
            assert.ok(bobUpdated.friendRequests.incoming.length === 0);

            const aliceList = await api(ctx.url, '/api/friends', { token: alice.token });
            assert.equal(aliceList.json.friends.length, 1);
            const friend = aliceList.json.friends[0];
            assert.equal(friend.id, bob.user.id);
            assert.equal(friend.username, 'bob');
            assert.equal(friend.nickname, 'Bob');
            assert.equal(typeof friend.online, 'boolean');
            assert.equal(typeof friend.createdAt, 'number');

            const removed = await api(ctx.url, `/api/friends/${alice.user.id}`, {
                method: 'DELETE',
                token: bob.token,
            });
            assert.equal(removed.status, 200);
            assert.equal(removed.json.ok, true);

            const aliceAfter = await api(ctx.url, '/api/friends', { token: alice.token });
            const bobAfter = await api(ctx.url, '/api/friends', { token: bob.token });
            assert.equal(aliceAfter.json.friends.length, 0);
            assert.equal(bobAfter.json.friends.length, 0);
        } finally {
            aliceWs.close();
            bobWs.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('blocks add/remove, listing and blocked friend requests', async () => {
    const ctx = await startTestServer();
    try {
        const alice = await registerUser(ctx.url, 'alice', 'password123');
        const bob = await registerUser(ctx.url, 'bob', 'password123');

        const aliceWs = await ctx.connect(alice.token);
        try {
            const hello = await aliceWs.waitFor('hello');
            assert.deepEqual(hello.blocks, []);

            const blocked = await api(ctx.url, '/api/blocks', {
                method: 'POST',
                token: alice.token,
                body: { userId: bob.user.id },
            });
            assert.equal(blocked.status, 200);
            assert.equal(blocked.json.ok, true);

            const blocksUpdated = await aliceWs.waitFor(
                (frame) => frame.kind === 'blocks.updated' && frame.blocks.includes(bob.user.id),
            );
            assert.ok(blocksUpdated.blocks.includes(bob.user.id));

            const list = await api(ctx.url, '/api/blocks', { token: alice.token });
            assert.equal(list.status, 200);
            assert.equal(list.json.blocks.length, 1);
            const entry = list.json.blocks[0];
            assert.equal(entry.id, bob.user.id);
            assert.equal(entry.username, 'bob');
            assert.equal(typeof entry.nickname, 'string');
            assert.equal(typeof entry.createdAt, 'number');

            const bobList = await api(ctx.url, '/api/blocks', { token: bob.token });
            assert.equal(bobList.json.blocks.length, 0);

            // A blocked user cannot send a friend request to the blocker.
            const rejected = await api(ctx.url, '/api/friends/request', {
                method: 'POST',
                token: bob.token,
                body: { username: 'alice' },
            });
            expectApiError(rejected, ['blocked', 'forbidden']);

            // A fresh connection reports the persisted block list.
            const aliceWs2 = await ctx.connect(alice.token);
            const hello2 = await aliceWs2.waitFor('hello');
            assert.deepEqual(hello2.blocks, [bob.user.id]);
            aliceWs2.close();

            const unblocked = await api(ctx.url, `/api/blocks/${bob.user.id}`, {
                method: 'DELETE',
                token: alice.token,
            });
            assert.equal(unblocked.status, 200);
            assert.equal(unblocked.json.ok, true);

            const blocksCleared = await aliceWs.waitFor(
                (frame) => frame.kind === 'blocks.updated' && frame.blocks.length === 0,
            );
            assert.deepEqual(blocksCleared.blocks, []);

            const listAfter = await api(ctx.url, '/api/blocks', { token: alice.token });
            assert.equal(listAfter.json.blocks.length, 0);

            const requestAfter = await api(ctx.url, '/api/friends/request', {
                method: 'POST',
                token: bob.token,
                body: { username: 'alice' },
            });
            assert.equal(requestAfter.status, 200);
            assert.equal(requestAfter.json.ok, true);
        } finally {
            aliceWs.close();
        }
    } finally {
        await ctx.stop();
    }
});
