// test/playback_queue.test.mjs
// Shared queue operations, permission matrix, playback anchors/ticks,
// favorites, lyrics chunks, playlists and play/listen history.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    api,
    expectApiError,
    expectNoFrame,
    makeSong,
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

const queueSongIds = (queue) => queue.map((item) => item.song.id);

test('queue add end/next, remove, move, replace, invalid songs and QUEUE_MAX', async () => {
    const ctx = await startTestServer();
    try {
        const host = await registerUser(ctx.url, 'host', 'password123');
        const member = await registerUser(ctx.url, 'member', 'password123', { nickname: 'Member' });

        const hostWs = await ctx.connect(host.token);
        const memberWs = await ctx.connect(member.token);
        try {
            await hostWs.waitFor('hello');
            await memberWs.waitFor('hello');
            const snapshot = await createRoomWs(hostWs, { title: 'Queue Room' });
            const room = snapshot.room;
            await joinRoomWs(memberWs, room.code);

            const s1 = makeSong('s1');
            const s2 = makeSong('s2');
            const s3 = makeSong('s3');
            const s4 = makeSong('s4');

            memberWs.drain();
            memberWs.send({ type: 'queue.add', song: s1 });
            const added1 = await memberWs.waitFor('room.queue');
            assert.equal(added1.queue.length, 1);
            const item1 = added1.queue[0];
            assert.ok(String(item1.id).startsWith('q_'));
            assert.equal(item1.song.source, 'netease');
            assert.equal(item1.song.id, 's1');
            assert.equal(item1.song.title, 'Song s1');
            assert.equal(item1.song.artist, 'Artist');
            assert.equal(item1.song.durationMs, 210000);
            assert.equal(item1.addedBy.id, member.user.id);
            assert.equal(item1.addedBy.nickname, 'Member');
            assert.equal(typeof item1.addedAt, 'number');
            const hostQueue1 = await hostWs.waitFor(
                (frame) => frame.kind === 'room.queue' && frame.queue.length === 1,
            );
            assert.equal(hostQueue1.queue[0].id, item1.id);

            memberWs.drain();
            memberWs.send({ type: 'queue.add', song: s2, position: 'end' });
            const added2 = await memberWs.waitFor('room.queue');
            assert.deepEqual(queueSongIds(added2.queue), ['s1', 's2']);

            // Remove the first item.
            memberWs.drain();
            memberWs.send({ type: 'queue.remove', itemId: item1.id });
            const removed = await memberWs.waitFor('room.queue');
            assert.deepEqual(queueSongIds(removed.queue), ['s2']);
            await hostWs.waitFor(
                (frame) => frame.kind === 'room.queue' && frame.queue.length === 1 && frame.queue[0].song.id === 's2',
            );

            // Append s3 and s4, then move s4 to index 0.
            memberWs.drain();
            memberWs.send({ type: 'queue.add', song: s3 });
            await memberWs.waitFor((frame) => frame.kind === 'room.queue' && frame.queue.length === 2);
            memberWs.drain();
            memberWs.send({ type: 'queue.add', song: s4 });
            const withFour = await memberWs.waitFor((frame) => frame.kind === 'room.queue' && frame.queue.length === 3);
            assert.deepEqual(queueSongIds(withFour.queue), ['s2', 's3', 's4']);
            const s4Item = withFour.queue.find((item) => item.song.id === 's4');

            memberWs.drain();
            memberWs.send({ type: 'queue.move', itemId: s4Item.id, toIndex: 0 });
            const moved = await memberWs.waitFor('room.queue');
            assert.deepEqual(queueSongIds(moved.queue), ['s4', 's2', 's3']);

            await sendExpectWsError(
                memberWs,
                { type: 'queue.remove', itemId: 'q_missing' },
                ['invalid-arguments', 'not-found'],
            );

            // 允许成员编辑队列时，成员也能整队替换（模组把成员本地 Folia 播放列表的改动同步上来走这条）。
            memberWs.drain();
            memberWs.send({ type: 'queue.replace', songs: [s1] });
            const memberReplacedOnce = await memberWs.waitFor('room.queue');
            assert.deepEqual(queueSongIds(memberReplacedOnce.queue), ['s1']);
            await hostWs.waitFor(
                (frame) => frame.kind === 'room.queue' && frame.queue.length === 1 && frame.queue[0].song.id === 's1',
            );

            hostWs.drain();
            hostWs.send({ type: 'queue.replace', songs: [s1, s2, s3] });
            const replaced = await hostWs.waitFor('room.queue');
            assert.deepEqual(queueSongIds(replaced.queue), ['s1', 's2', 's3']);
            const memberReplaced = await memberWs.waitFor(
                (frame) => frame.kind === 'room.queue' && frame.queue.length === 3 && frame.queue[0].song.id === 's1',
            );
            assert.deepEqual(queueSongIds(memberReplaced.queue), ['s1', 's2', 's3']);

            // Invalid songs are rejected.
            for (const bad of [
                { source: 'netease', title: 'No id', artist: 'A' },
                { source: '', id: 'x1', title: 'No source', artist: 'A' },
                { source: 'local', id: '', title: 'Local file', artist: '' },
            ]) {
                await sendExpectWsError(memberWs, { type: 'queue.add', song: bad }, 'invalid-song');
            }

            // QUEUE_MAX = 200.
            const overMax = Array.from({ length: 201 }, (_, i) => makeSong(`over-${i}`));
            await sendExpectWsError(hostWs, { type: 'queue.replace', songs: overMax }, 'queue-full');

            const exactlyMax = Array.from({ length: 200 }, (_, i) => ({
                source: 'netease',
                id: `max-${i}`,
                title: `Max ${i}`,
                artist: 'Artist',
            }));
            hostWs.drain();
            hostWs.send({ type: 'queue.replace', songs: exactlyMax });
            const full = await hostWs.waitFor('room.queue', 6000);
            assert.equal(full.queue.length, 200);

            await sendExpectWsError(hostWs, { type: 'queue.add', song: s1 }, 'queue-full');
        } finally {
            hostWs.close();
            memberWs.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('queue.add position "next" inserts after the currently playing queue item', async () => {
    const ctx = await startTestServer();
    try {
        const host = await registerUser(ctx.url, 'host', 'password123');
        const member = await registerUser(ctx.url, 'member', 'password123');
        const hostWs = await ctx.connect(host.token);
        const memberWs = await ctx.connect(member.token);
        try {
            await hostWs.waitFor('hello');
            await memberWs.waitFor('hello');
            const snapshot = await createRoomWs(hostWs, { title: 'Next Room' });
            await joinRoomWs(memberWs, snapshot.room.code);

            const s1 = makeSong('n1');
            const s2 = makeSong('n2');
            const s3 = makeSong('n3');
            const s4 = makeSong('n4');

            memberWs.drain();
            memberWs.send({ type: 'queue.add', song: s1, position: 'next' });
            const q1 = await memberWs.waitFor('room.queue');
            assert.deepEqual(queueSongIds(q1.queue), ['n1']);

            memberWs.drain();
            memberWs.send({ type: 'queue.add', song: s2 });
            await memberWs.waitFor((frame) => frame.kind === 'room.queue' && frame.queue.length === 2);

            memberWs.drain();
            memberWs.send({ type: 'queue.add', song: s3, position: 'next' });
            const q3 = await memberWs.waitFor('room.queue');
            assert.deepEqual(queueSongIds(q3.queue), ['n1', 'n2', 'n3']);

            hostWs.drain();
            hostWs.send({
                type: 'playback.anchor',
                song: s1,
                state: 'playing',
                position: 0,
                duration: 210,
                loopMode: 'off',
            });
            await hostWs.waitFor((frame) => frame.kind === 'room.playback' && frame.playback.song?.id === 'n1');

            memberWs.drain();
            memberWs.send({ type: 'queue.add', song: s4, position: 'next' });
            const q4 = await memberWs.waitFor('room.queue');
            assert.deepEqual(queueSongIds(q4.queue), ['n1', 'n4', 'n2', 'n3']);

            // queue.applyPlaylist uses the same queue permission as edit operations.
            const playlist = await api(ctx.url, '/api/playlists', {
                method: 'POST',
                token: member.token,
                body: { name: 'Apply Me', songs: [s2, s3] },
            });
            assert.equal(playlist.json.ok, true);
            memberWs.drain();
            memberWs.send({ type: 'queue.applyPlaylist', playlistId: playlist.json.playlist.id });
            const applied = await memberWs.waitFor('room.queue');
            assert.deepEqual(queueSongIds(applied.queue), ['n2', 'n3']);

            await sendExpectWsError(
                memberWs,
                { type: 'queue.applyPlaylist', playlistId: 'p_missing' },
                'not-found',
            );
        } finally {
            hostWs.close();
            memberWs.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('permission matrix: allowMemberQueue, allowMemberPlayback and host-only actions', async () => {
    const ctx = await startTestServer();
    try {
        const host = await registerUser(ctx.url, 'host', 'password123');
        const member = await registerUser(ctx.url, 'member', 'password123');
        const hostWs = await ctx.connect(host.token);
        const memberWs = await ctx.connect(member.token);
        try {
            await hostWs.waitFor('hello');
            await memberWs.waitFor('hello');
            const snapshot = await createRoomWs(hostWs, { title: 'Perm Room' });
            const room = snapshot.room;
            assert.equal(room.allowMemberQueue, true);
            assert.equal(room.allowMemberPlayback, false);
            await joinRoomWs(memberWs, room.code);

            const s1 = makeSong('p1');
            const s2 = makeSong('p2');

            memberWs.drain();
            memberWs.send({ type: 'queue.add', song: s1 });
            const q = await memberWs.waitFor('room.queue');
            let itemId = q.queue[0].id;

            const playlist = await api(ctx.url, '/api/playlists', {
                method: 'POST',
                token: member.token,
                body: { name: 'Perm Playlist', songs: [s2] },
            });
            assert.equal(playlist.json.ok, true);
            const playlistId = playlist.json.playlist.id;

            // Defaults: member may edit queue, but not control playback.
            await sendExpectWsError(memberWs, { type: 'queue.play', itemId }, 'playback-not-allowed');
            await sendExpectWsError(
                memberWs,
                { type: 'playback.command', action: 'pause' },
                'playback-not-allowed',
            );
            memberWs.drain();
            memberWs.send({ type: 'queue.replace', songs: [s2] });
            const memberReplaced = await memberWs.waitFor('room.queue');
            assert.deepEqual(queueSongIds(memberReplaced.queue), ['p2']);
            itemId = memberReplaced.queue[0].id;
            await sendExpectWsError(memberWs, { type: 'playback.anchor', song: s1, state: 'playing' }, ['not-host', 'forbidden']);

            const hostOnly = [
                { type: 'room.settings', title: 'Nope' },
                { type: 'room.transferHost', userId: host.user.id },
                { type: 'room.kick', userId: host.user.id, ban: false },
                { type: 'room.mute', userId: host.user.id, muted: true },
                { type: 'room.invite', userId: host.user.id },
            ];
            for (const frame of hostOnly) {
                await sendExpectWsError(memberWs, frame, ['not-host', 'forbidden']);
            }

            // Enable member playback.
            hostWs.drain();
            hostWs.send({ type: 'room.settings', allowMemberPlayback: true });
            await hostWs.waitFor(
                (frame) => frame.kind === 'room.updated' && frame.room?.allowMemberPlayback === true,
            );

            hostWs.drain();
            memberWs.send({ type: 'queue.play', itemId });
            const playQueue = await hostWs.waitFor(
                (frame) => frame.kind === 'playback.command' && frame.action === 'playQueue' && frame.itemId === itemId,
            );
            assert.equal(playQueue.action, 'playQueue');

            hostWs.drain();
            memberWs.send({ type: 'playback.command', action: 'pause', requestId: 'req-pause' });
            const forwardedPause = await hostWs.waitFor(
                (frame) => frame.kind === 'playback.command' && frame.action === 'pause' && frame.fromUserId === member.user.id,
            );
            assert.equal(forwardedPause.fromUserId, member.user.id);
            assert.equal(forwardedPause.requestId, 'req-pause');

            hostWs.drain();
            memberWs.send({ type: 'playback.command', action: 'seek', position: 42 });
            const forwardedSeek = await hostWs.waitFor(
                (frame) => frame.kind === 'playback.command' && frame.action === 'seek' && frame.fromUserId === member.user.id,
            );
            assert.ok(forwardedSeek);

            hostWs.drain();
            memberWs.send({ type: 'playback.command', action: 'loop', mode: 'all' });
            await hostWs.waitFor(
                (frame) => frame.kind === 'playback.command' && frame.action === 'loop' && frame.mode === 'all',
            );

            // Disable member queue editing.
            hostWs.drain();
            hostWs.send({ type: 'room.settings', allowMemberQueue: false });
            await hostWs.waitFor(
                (frame) => frame.kind === 'room.updated' && frame.room?.allowMemberQueue === false,
            );

            await sendExpectWsError(memberWs, { type: 'queue.add', song: s2 }, 'queue-not-allowed');
            await sendExpectWsError(memberWs, { type: 'queue.remove', itemId }, 'queue-not-allowed');
            await sendExpectWsError(memberWs, { type: 'queue.move', itemId, toIndex: 0 }, 'queue-not-allowed');
            await sendExpectWsError(
                memberWs,
                { type: 'queue.applyPlaylist', playlistId },
                'queue-not-allowed',
            );
            await sendExpectWsError(memberWs, { type: 'queue.replace', songs: [s1] }, 'queue-not-allowed');

            // Host is always allowed.
            hostWs.drain();
            hostWs.send({ type: 'queue.add', song: s1 });
            const hostAdded = await hostWs.waitFor((frame) => frame.kind === 'room.queue' && frame.queue.length === 2);
            assert.deepEqual(queueSongIds(hostAdded.queue), ['p2', 'p1']);
            hostWs.drain();
            hostWs.send({ type: 'queue.replace', songs: [s1] });
            const hostReplaced = await hostWs.waitFor('room.queue');
            assert.deepEqual(queueSongIds(hostReplaced.queue), ['p1']);
        } finally {
            hostWs.close();
            memberWs.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('playback.anchor updates seq/serverTime, broadcasts room.playback and ticks while playing', async () => {
    const ctx = await startTestServer();
    try {
        const host = await registerUser(ctx.url, 'host', 'password123');
        const member = await registerUser(ctx.url, 'member', 'password123');
        const hostWs = await ctx.connect(host.token);
        const memberWs = await ctx.connect(member.token);
        try {
            await hostWs.waitFor('hello');
            await memberWs.waitFor('hello');
            const snapshot = await createRoomWs(hostWs, { title: 'Playback Room' });
            const room = snapshot.room;
            assert.equal(snapshot.playback.seq, 0);
            assert.equal(snapshot.playback.state, 'stopped');
            await joinRoomWs(memberWs, room.code);

            const song = makeSong('pb1', { durationMs: 210000 });
            await sendExpectWsError(
                memberWs,
                { type: 'playback.anchor', song, state: 'playing', position: 0, duration: 210, loopMode: 'off' },
                ['not-host', 'forbidden'],
            );

            hostWs.drain();
            memberWs.drain();
            hostWs.send({
                type: 'playback.anchor',
                song,
                state: 'playing',
                position: 10,
                duration: 210,
                loopMode: 'off',
            });
            const hostAnchor = await hostWs.waitFor(
                (frame) => frame.kind === 'room.playback' && frame.playback.state === 'playing',
            );
            const memberAnchor = await memberWs.waitFor(
                (frame) => frame.kind === 'room.playback' && frame.playback.state === 'playing',
            );
            for (const frame of [hostAnchor, memberAnchor]) {
                const playback = frame.playback;
                assert.equal(playback.song.source, 'netease');
                assert.equal(playback.song.id, 'pb1');
                assert.equal(playback.song.title, 'Song pb1');
                assert.equal(playback.song.artist, 'Artist');
                assert.equal(playback.state, 'playing');
                assert.equal(playback.position, 10);
                assert.equal(playback.duration, 210);
                assert.equal(playback.loopMode, 'off');
                assert.equal(playback.seq, 1);
                assert.equal(playback.at, playback.serverTime);
                assert.ok(Math.abs(playback.serverTime - Date.now()) < 5000);
            }
            const anchor = memberAnchor.playback;

            const tick = await memberWs.waitFor(
                (frame) => frame.kind === 'room.tick' && frame.seq === anchor.seq,
                2500,
            );
            assert.equal(tick.state, 'playing');
            assert.equal(tick.duration, 210);
            assert.equal(tick.loopMode, 'off');
            assert.equal(typeof tick.position, 'number');
            const expectedPos = anchor.position + (tick.serverTime - anchor.at) / 1000;
            assert.ok(Math.abs(tick.position - expectedPos) < 0.5, `tick position ${tick.position} vs ${expectedPos}`);
            assert.ok(tick.position >= 0 && tick.position <= 210);

            // Pausing stops ticks and increments seq.
            hostWs.drain();
            memberWs.drain();
            hostWs.send({
                type: 'playback.anchor',
                song,
                state: 'paused',
                position: 25,
                duration: 210,
                loopMode: 'all',
            });
            const pausedFrame = await memberWs.waitFor(
                (frame) => frame.kind === 'room.playback' && frame.playback.state === 'paused',
            );
            const paused = pausedFrame.playback;
            assert.equal(paused.seq, anchor.seq + 1);
            assert.equal(paused.position, 25);
            assert.equal(paused.loopMode, 'all');
            assert.equal(paused.at, paused.serverTime);

            memberWs.drain();
            await sleep(1300);
            const strayTicks = memberWs.received.filter(
                (frame) => frame.kind === 'room.tick' && frame.seq === paused.seq && frame.serverTime > paused.serverTime,
            );
            assert.equal(strayTicks.length, 0);
        } finally {
            hostWs.close();
            memberWs.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('favorites toggle, invalid songs and snapshot favorites', async () => {
    const ctx = await startTestServer();
    try {
        const host = await registerUser(ctx.url, 'host', 'password123');
        const member = await registerUser(ctx.url, 'member', 'password123', { nickname: 'Member' });
        const third = await registerUser(ctx.url, 'third', 'password123');
        const hostWs = await ctx.connect(host.token);
        const memberWs = await ctx.connect(member.token);
        try {
            await hostWs.waitFor('hello');
            await memberWs.waitFor('hello');
            const snapshot = await createRoomWs(hostWs, { title: 'Favorites Room' });
            const room = snapshot.room;
            await joinRoomWs(memberWs, room.code);

            const song = makeSong('fav1');
            memberWs.drain();
            memberWs.send({ type: 'room.favorite.toggle', song });
            const favAdded = await memberWs.waitFor(
                (frame) => frame.kind === 'room.favorites' && frame.favorites.length === 1,
            );
            const favorite = favAdded.favorites[0];
            assert.equal(favorite.songKey, 'netease:fav1');
            assert.equal(favorite.song.id, 'fav1');
            assert.equal(favorite.addedBy.id, member.user.id);
            assert.equal(favorite.addedBy.nickname, 'Member');
            assert.equal(typeof favorite.addedAt, 'number');

            const hostFav = await hostWs.waitFor(
                (frame) => frame.kind === 'room.favorites' && frame.favorites.length === 1,
            );
            assert.equal(hostFav.favorites[0].songKey, 'netease:fav1');

            await sendExpectWsError(
                memberWs,
                { type: 'room.favorite.toggle', song: { source: 'netease', title: 'bad', artist: '' } },
                'invalid-song',
            );

            const thirdWs = await ctx.connect(third.token);
            try {
                await thirdWs.waitFor('hello');
                const joinSnap = await joinRoomWs(thirdWs, room.code);
                assert.equal(joinSnap.favorites.length, 1);
                assert.equal(joinSnap.favorites[0].songKey, 'netease:fav1');
            } finally {
                thirdWs.close();
            }

            memberWs.drain();
            memberWs.send({ type: 'room.favorite.toggle', song });
            const favRemoved = await memberWs.waitFor(
                (frame) => frame.kind === 'room.favorites' && frame.favorites.length === 0,
            );
            assert.deepEqual(favRemoved.favorites, []);
            await hostWs.waitFor(
                (frame) => frame.kind === 'room.favorites' && frame.favorites.length === 0,
            );
        } finally {
            hostWs.close();
            memberWs.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('lyrics push chunks, broadcast, chunked get, snapshot meta and chunk limits', async () => {
    const ctx = await startTestServer();
    try {
        const host = await registerUser(ctx.url, 'host', 'password123');
        const member = await registerUser(ctx.url, 'member', 'password123');
        const third = await registerUser(ctx.url, 'third', 'password123');
        const hostWs = await ctx.connect(host.token);
        const memberWs = await ctx.connect(member.token);
        try {
            await hostWs.waitFor('hello');
            await memberWs.waitFor('hello');
            const snapshot = await createRoomWs(hostWs, { title: 'Lyrics Room' });
            const room = snapshot.room;
            await joinRoomWs(memberWs, room.code);

            const song = makeSong('lyr1');
            const songKey = 'netease:lyr1';
            const line = (i, text = `line ${i}`) => ({
                startTime: i * 4,
                endTime: i * 4 + 3.5,
                fullText: text,
                translation: '',
                words: [],
            });
            const lines = [line(0), line(1), line(2), line(3)];
            const chunks = [lines.slice(0, 2), lines.slice(2)];

            // lyricsMeta is only set for the song that is currently anchored, so
            // anchor first and wait for the playback broadcast to land.
            hostWs.drain();
            memberWs.drain();
            hostWs.send({ type: 'playback.anchor', song, state: 'playing', position: 0 });
            await hostWs.waitFor(
                (frame) => frame.kind === 'room.playback' && frame.playback.song?.id === 'lyr1',
            );
            await memberWs.waitFor(
                (frame) => frame.kind === 'room.playback' && frame.playback.song?.id === 'lyr1',
            );

            await sendExpectWsError(
                memberWs,
                { type: 'lyrics.push', songKey, chunkIndex: 0, chunkCount: 2, lines: chunks[0] },
                ['not-host', 'forbidden'],
            );

            hostWs.drain();
            hostWs.send({ type: 'lyrics.push', songKey, chunkIndex: 0, chunkCount: 2, lines: chunks[0] });
            await expectNoFrame(hostWs, (frame) => frame.kind === 'lyrics.updated' && frame.songKey === songKey, 400);

            hostWs.send({ type: 'lyrics.push', songKey, chunkIndex: 1, chunkCount: 2, lines: chunks[1] });
            const updated = await hostWs.waitFor(
                (frame) => frame.kind === 'lyrics.updated' && frame.songKey === songKey,
            );
            assert.equal(updated.chunks, 2);
            assert.ok(updated.bytes > 0);
            const memberUpdated = await memberWs.waitFor(
                (frame) => frame.kind === 'lyrics.updated' && frame.songKey === songKey,
            );
            assert.equal(memberUpdated.chunks, 2);
            assert.equal(memberUpdated.bytes, updated.bytes);

            memberWs.drain();
            memberWs.send({ type: 'lyrics.get', songKey });
            const receivedChunks = [];
            for (let i = 0; i < 2; i += 1) {
                const chunk = await memberWs.waitFor(
                    (frame) => frame.kind === 'lyrics.chunk' && frame.songKey === songKey,
                );
                assert.equal(chunk.chunkCount, 2);
                receivedChunks.push(chunk);
            }
            receivedChunks.sort((a, b) => a.chunkIndex - b.chunkIndex);
            assert.deepEqual(receivedChunks.map((chunk) => chunk.chunkIndex), [0, 1]);
            assert.deepEqual(receivedChunks[0].lines, chunks[0]);
            assert.deepEqual(receivedChunks[1].lines, chunks[1]);
            assert.deepEqual([...receivedChunks[0].lines, ...receivedChunks[1].lines], lines);

            memberWs.drain();
            memberWs.send({ type: 'lyrics.get', songKey: 'netease:missing-song' });
            const notFound = await memberWs.waitFor('error', 3000);
            assert.equal(notFound.error, 'lyrics-not-found');

            const thirdWs = await ctx.connect(third.token);
            try {
                await thirdWs.waitFor('hello');
                const joinSnap = await joinRoomWs(thirdWs, room.code);
                assert.ok(joinSnap.lyricsMeta);
                assert.equal(joinSnap.lyricsMeta.songKey, songKey);
                assert.equal(joinSnap.lyricsMeta.chunks, 2);
                assert.equal(joinSnap.lyricsMeta.bytes, updated.bytes);
            } finally {
                thirdWs.close();
            }

            // Chunk limits: LYRICS_MAX_CHUNKS = 20.
            await sendExpectWsError(
                hostWs,
                { type: 'lyrics.push', songKey: 'netease:limit1', chunkIndex: 0, chunkCount: 21, lines: [line(0)] },
                ['invalid-arguments', 'payload-too-large'],
            );

            // Chunk size limit: LYRICS_CHUNK_BYTES = 49152.
            const hugeLine = line(0, 'x'.repeat(60000));
            await sendExpectWsError(
                hostWs,
                { type: 'lyrics.push', songKey: 'netease:limit2', chunkIndex: 0, chunkCount: 1, lines: [hugeLine] },
                ['payload-too-large', 'invalid-arguments'],
            );

            // Total lines limit: LYRICS_MAX_LINES = 2000 (2001 lines across 4 small chunks).
            const manyLines = Array.from({ length: 2001 }, () => line(0, ''));
            const manyChunks = [
                manyLines.slice(0, 501),
                manyLines.slice(501, 1002),
                manyLines.slice(1002, 1503),
                manyLines.slice(1503),
            ];
            for (const chunk of manyChunks) {
                assert.ok(Buffer.byteLength(JSON.stringify(chunk)) <= 49152);
            }
            hostWs.drain();
            for (let i = 0; i < manyChunks.length - 1; i += 1) {
                hostWs.send({
                    type: 'lyrics.push',
                    songKey: 'netease:limit3',
                    chunkIndex: i,
                    chunkCount: manyChunks.length,
                    lines: manyChunks[i],
                });
            }
            hostWs.send({
                type: 'lyrics.push',
                songKey: 'netease:limit3',
                chunkIndex: manyChunks.length - 1,
                chunkCount: manyChunks.length,
                lines: manyChunks[manyChunks.length - 1],
            });
            const linesLimitError = await hostWs.waitFor('error', 4000);
            assert.ok(['invalid-arguments', 'payload-too-large'].includes(linesLimitError.error));
        } finally {
            hostWs.close();
            memberWs.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('playlists CRUD, validation and ownership', async () => {
    const ctx = await startTestServer();
    try {
        const alice = await registerUser(ctx.url, 'alice', 'password123');
        const bob = await registerUser(ctx.url, 'bobmin', 'password123');
        const s1 = makeSong('pl1');
        const s2 = makeSong('pl2');
        const s3 = makeSong('pl3');

        const emptyList = await api(ctx.url, '/api/playlists', { token: alice.token });
        assert.equal(emptyList.status, 200);
        assert.equal(emptyList.json.ok, true);
        assert.deepEqual(emptyList.json.playlists, []);

        const created = await api(ctx.url, '/api/playlists', {
            method: 'POST',
            token: alice.token,
            body: { name: 'Road Trip', songs: [s1, s2] },
        });
        assert.equal(created.status, 200);
        assert.equal(created.json.ok, true);
        const playlist = created.json.playlist;
        assert.ok(String(playlist.id).startsWith('p_'));
        assert.equal(playlist.name, 'Road Trip');
        assert.equal(playlist.songs.length, 2);
        assert.equal(playlist.songs[0].id, 'pl1');
        assert.equal(playlist.songs[1].id, 'pl2');
        assert.equal(typeof playlist.createdAt, 'number');
        assert.equal(typeof playlist.updatedAt, 'number');

        const listed = await api(ctx.url, '/api/playlists', { token: alice.token });
        assert.equal(listed.json.playlists.length, 1);
        assert.equal(listed.json.playlists[0].id, playlist.id);

        const patched = await api(ctx.url, `/api/playlists/${playlist.id}`, {
            method: 'PATCH',
            token: alice.token,
            body: { name: 'Renamed', songs: [s2, s3] },
        });
        assert.equal(patched.status, 200);
        assert.equal(patched.json.ok, true);
        assert.equal(patched.json.playlist.name, 'Renamed');
        assert.deepEqual(patched.json.playlist.songs.map((song) => song.id), ['pl2', 'pl3']);
        assert.ok(patched.json.playlist.updatedAt >= playlist.createdAt);

        expectApiError(
            await api(ctx.url, '/api/playlists', {
                method: 'POST',
                token: alice.token,
                body: { name: 'Bad songs', songs: [{ source: 'netease', title: 'no id', artist: '' }] },
            }),
            'invalid-song',
        );
        expectApiError(
            await api(ctx.url, '/api/playlists', {
                method: 'POST',
                token: alice.token,
                body: { name: 'x'.repeat(61), songs: [] },
            }),
            'invalid-arguments',
        );
        const tooManySongs = Array.from({ length: 201 }, (_, i) => ({
            source: 'netease',
            id: `plmax-${i}`,
            title: '',
            artist: '',
        }));
        expectApiError(
            await api(ctx.url, '/api/playlists', {
                method: 'POST',
                token: alice.token,
                body: { name: 'Too many', songs: tooManySongs },
            }),
            ['invalid-arguments', 'payload-too-large'],
        );

        // Another user cannot modify or delete alice's playlist.
        expectApiError(
            await api(ctx.url, `/api/playlists/${playlist.id}`, {
                method: 'PATCH',
                token: bob.token,
                body: { name: 'Mine now' },
            }),
            ['not-found', 'forbidden'],
        );
        expectApiError(
            await api(ctx.url, `/api/playlists/${playlist.id}`, { method: 'DELETE', token: bob.token }),
            ['not-found', 'forbidden'],
        );

        const removed = await api(ctx.url, `/api/playlists/${playlist.id}`, {
            method: 'DELETE',
            token: alice.token,
        });
        assert.equal(removed.status, 200);
        assert.equal(removed.json.ok, true);

        const afterDelete = await api(ctx.url, '/api/playlists', { token: alice.token });
        assert.deepEqual(afterDelete.json.playlists, []);

        expectApiError(
            await api(ctx.url, `/api/playlists/${playlist.id}`, { method: 'DELETE', token: alice.token }),
            'not-found',
        );
    } finally {
        await ctx.stop();
    }
});

test('play history and listen sessions', async () => {
    const ctx = await startTestServer();
    try {
        const host = await registerUser(ctx.url, 'host', 'password123', { nickname: 'Host' });
        const member = await registerUser(ctx.url, 'member', 'password123', { nickname: 'Member' });
        const hostWs = await ctx.connect(host.token);
        const memberWs = await ctx.connect(member.token);
        try {
            await hostWs.waitFor('hello');
            await memberWs.waitFor('hello');
            const snapshot = await createRoomWs(hostWs, { title: 'History Room' });
            const room = snapshot.room;
            await joinRoomWs(memberWs, room.code);

            for (const id of ['h1', 'h2', 'h3']) {
                hostWs.drain();
                hostWs.send({
                    type: 'playback.anchor',
                    song: makeSong(id),
                    state: 'playing',
                    position: 0,
                    duration: 210,
                    loopMode: 'off',
                });
                await hostWs.waitFor(
                    (frame) => frame.kind === 'room.playback' && frame.playback.song?.id === id,
                );
            }

            // Member leaves and gets leftAt in the history session.
            memberWs.drain();
            memberWs.send({ type: 'room.leave' });

            let memberSessions = [];
            for (let attempt = 0; attempt < 20; attempt += 1) {
                const history = await api(ctx.url, '/api/history', { token: member.token });
                assert.equal(history.json.ok, true);
                memberSessions = history.json.sessions;
                const found = memberSessions.find((session) => session.roomId === room.id);
                if (found && found.leftAt) break;
                await sleep(50);
            }
            const leftSession = memberSessions.find((session) => session.roomId === room.id);
            assert.ok(leftSession, 'expected a listen session for the member');
            assert.equal(leftSession.roomTitle, 'History Room');
            assert.equal(typeof leftSession.joinedAt, 'number');
            assert.ok(leftSession.joinedAt > 0);
            assert.equal(typeof leftSession.leftAt, 'number');
            assert.ok(leftSession.leftAt > 0);

            const hostHistory = await api(ctx.url, '/api/history?limit=50', { token: host.token });
            assert.equal(hostHistory.status, 200);
            assert.equal(hostHistory.json.ok, true);
            assert.ok(hostHistory.json.sessions.some((session) => session.roomId === room.id));

            const played = hostHistory.json.played;
            assert.ok(Array.isArray(played));
            for (const songId of ['h1', 'h2']) {
                const entry = played.find((item) => item.song?.id === songId);
                assert.ok(entry, `expected play history entry for ${songId}`);
                assert.equal(entry.roomId, room.id);
                assert.equal(entry.roomTitle, 'History Room');
                assert.equal(entry.song.source, 'netease');
                assert.equal(entry.playedBy.id, host.user.id);
                assert.equal(entry.playedBy.nickname, 'Host');
                assert.equal(typeof entry.playedAt, 'number');
                assert.ok(entry.playedAt > 0);
            }

            const limited = await api(ctx.url, '/api/history?limit=1', { token: host.token });
            assert.equal(limited.json.ok, true);
            assert.ok(limited.json.sessions.length <= 1);
            assert.ok(limited.json.played.length <= 1);

            expectApiError(await api(ctx.url, '/api/history'), 'unauthorized');
        } finally {
            hostWs.close();
            memberWs.close();
        }
    } finally {
        await ctx.stop();
    }
});

test('per-member permission overrides: grant/revoke playback and queue, cleanup on leave/kick', async () => {
    const ctx = await startTestServer();
    try {
        const host = await registerUser(ctx.url, 'host', 'password123');
        const member = await registerUser(ctx.url, 'member', 'password123');
        const other = await registerUser(ctx.url, 'other', 'password123');
        const hostWs = await ctx.connect(host.token);
        const memberWs = await ctx.connect(member.token);
        const otherWs = await ctx.connect(other.token);
        try {
            await hostWs.waitFor('hello');
            await memberWs.waitFor('hello');
            await otherWs.waitFor('hello');
            const snapshot = await createRoomWs(hostWs, {
                title: 'Override Room',
                allowMemberPlayback: false,
                allowMemberQueue: false,
            });
            const room = snapshot.room;
            assert.equal(room.allowMemberPlayback, false);
            assert.equal(room.allowMemberQueue, false);
            await joinRoomWs(memberWs, room.code);
            await joinRoomWs(otherWs, room.code);

            const s1 = makeSong('ov1');
            const s2 = makeSong('ov2');

            // Defaults: no overrides, and both room-wide switches are off.
            const initialMembers = await hostWs.waitFor(
                (frame) => frame.kind === 'room.members' && frame.members.some((m) => m.id === member.user.id),
            );
            const initialMember = initialMembers.members.find((m) => m.id === member.user.id);
            assert.equal(initialMember.playbackPermission, false);
            assert.equal(initialMember.queuePermission, false);

            await sendExpectWsError(memberWs, { type: 'queue.add', song: s1 }, 'queue-not-allowed');
            await sendExpectWsError(memberWs, { type: 'playback.command', action: 'pause' }, 'playback-not-allowed');
            await sendExpectWsError(memberWs, { type: 'queue.play', itemId: 'q_x' }, 'playback-not-allowed');
            // Members cannot grant overrides.
            await sendExpectWsError(
                memberWs,
                { type: 'room.permissions', userId: other.user.id, playback: true },
                'not-host',
            );
            // Host cannot target self, non-members, or non-boolean flags.
            await sendExpectWsError(
                hostWs,
                { type: 'room.permissions', userId: host.user.id, playback: true },
                ['invalid-arguments', 'forbidden'],
            );
            await sendExpectWsError(
                hostWs,
                { type: 'room.permissions', userId: 'u_missing', playback: true },
                ['not-member', 'not-found'],
            );
            await sendExpectWsError(
                hostWs,
                { type: 'room.permissions', userId: member.user.id, playback: 'yes' },
                'invalid-arguments',
            );
            await sendExpectWsError(
                hostWs,
                { type: 'room.permissions', userId: member.user.id, queue: 1 },
                'invalid-arguments',
            );

            hostWs.drain();
            hostWs.send({ type: 'queue.add', song: s1 });
            const hostQueue = await hostWs.waitFor(
                (frame) => frame.kind === 'room.queue' && frame.queue.length === 1,
            );
            const itemId = hostQueue.queue[0].id;
            memberWs.drain();

            // Grant playback only: broadcast carries playbackPermission, queue remains false.
            hostWs.drain();
            hostWs.send({ type: 'room.permissions', userId: member.user.id, playback: true });
            const grantedPlayback = await memberWs.waitFor(
                (frame) => frame.kind === 'room.members'
                    && frame.members.some((m) => m.id === member.user.id && m.playbackPermission === true),
            );
            const memberAfterGrant = grantedPlayback.members.find((m) => m.id === member.user.id);
            assert.equal(memberAfterGrant.playbackPermission, true);
            assert.equal(memberAfterGrant.queuePermission, false);

            hostWs.drain();
            memberWs.send({ type: 'playback.command', action: 'pause', requestId: 'perm-pause' });
            const forwardedPause = await hostWs.waitFor(
                (frame) => frame.kind === 'playback.command'
                    && frame.action === 'pause'
                    && frame.fromUserId === member.user.id,
            );
            assert.equal(forwardedPause.requestId, 'perm-pause');

            hostWs.drain();
            memberWs.send({ type: 'queue.play', itemId });
            const forwardedPlay = await hostWs.waitFor(
                (frame) => frame.kind === 'playback.command'
                    && frame.action === 'playQueue'
                    && frame.itemId === itemId,
            );
            assert.equal(forwardedPlay.fromUserId, member.user.id);

            // Playback override does not grant queue editing, and other members stay denied.
            await sendExpectWsError(memberWs, { type: 'queue.add', song: s2 }, 'queue-not-allowed');
            await sendExpectWsError(otherWs, { type: 'playback.command', action: 'pause' }, 'playback-not-allowed');

            // Grant queue (omitted playback keeps the existing override).
            hostWs.drain();
            hostWs.send({ type: 'room.permissions', userId: member.user.id, queue: true });
            const grantedQueue = await memberWs.waitFor(
                (frame) => frame.kind === 'room.members'
                    && frame.members.some((m) => m.id === member.user.id && m.queuePermission === true),
            );
            const memberWithQueue = grantedQueue.members.find((m) => m.id === member.user.id);
            assert.equal(memberWithQueue.playbackPermission, true);
            assert.equal(memberWithQueue.queuePermission, true);

            memberWs.drain();
            memberWs.send({ type: 'queue.add', song: s2 });
            const memberAdded = await memberWs.waitFor(
                (frame) => frame.kind === 'room.queue' && frame.queue.length === 2,
            );
            const addedItem = memberAdded.queue.find((item) => item.song.id === 'ov2');
            assert.ok(addedItem);
            memberWs.drain();
            memberWs.send({ type: 'queue.remove', itemId: addedItem.id });
            const memberRemoved = await memberWs.waitFor(
                (frame) => frame.kind === 'room.queue' && frame.queue.length === 1,
            );
            assert.deepEqual(queueSongIds(memberRemoved.queue), ['ov1']);

            // Revoke both: room.members reports false and operations are denied again.
            hostWs.drain();
            hostWs.send({ type: 'room.permissions', userId: member.user.id, playback: false, queue: false });
            const revoked = await memberWs.waitFor(
                (frame) => frame.kind === 'room.members'
                    && frame.members.some((m) => m.id === member.user.id
                        && m.playbackPermission === false && m.queuePermission === false),
            );
            assert.ok(revoked);
            await sendExpectWsError(memberWs, { type: 'playback.command', action: 'pause' }, 'playback-not-allowed');
            await sendExpectWsError(memberWs, { type: 'queue.add', song: s2 }, 'queue-not-allowed');

            // Leaving clears overrides: rejoining is denied until granted again.
            hostWs.drain();
            hostWs.send({ type: 'room.permissions', userId: member.user.id, playback: true, queue: true });
            await memberWs.waitFor(
                (frame) => frame.kind === 'room.members'
                    && frame.members.some((m) => m.id === member.user.id
                        && m.playbackPermission === true && m.queuePermission === true),
            );
            hostWs.drain();
            memberWs.drain();
            memberWs.send({ type: 'room.leave' });
            await hostWs.waitFor(
                (frame) => frame.kind === 'room.members' && !frame.members.some((m) => m.id === member.user.id),
            );
            const rejoined = await joinRoomWs(memberWs, room.code);
            const rejoinedMember = rejoined.members.find((m) => m.id === member.user.id);
            assert.equal(rejoinedMember.playbackPermission, false);
            assert.equal(rejoinedMember.queuePermission, false);
            await sendExpectWsError(memberWs, { type: 'playback.command', action: 'pause' }, 'playback-not-allowed');

            // Kick also clears overrides.
            hostWs.drain();
            hostWs.send({ type: 'room.permissions', userId: member.user.id, playback: true });
            await memberWs.waitFor(
                (frame) => frame.kind === 'room.members'
                    && frame.members.some((m) => m.id === member.user.id && m.playbackPermission === true),
            );
            memberWs.drain();
            hostWs.send({ type: 'room.kick', userId: member.user.id, ban: false });
            await memberWs.waitFor('kicked');
            const rejoinedAfterKick = await joinRoomWs(memberWs, room.code);
            const kickedRejoined = rejoinedAfterKick.members.find((m) => m.id === member.user.id);
            assert.equal(kickedRejoined.playbackPermission, false);
            await sendExpectWsError(memberWs, { type: 'playback.command', action: 'pause' }, 'playback-not-allowed');
        } finally {
            hostWs.close();
            memberWs.close();
            otherWs.close();
        }
    } finally {
        await ctx.stop();
    }
});
