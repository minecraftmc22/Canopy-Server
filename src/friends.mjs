// Canopy-Server/src/friends.mjs
// Friend requests, friendships and user blocks.

import { newId } from './db.mjs';

function compactUser(row) {
    return {
        id: row.id,
        username: row.username,
        nickname: row.nickname,
        avatar: row.avatar || null,
    };
}

/**
 * @param {{ db: import('node:sqlite').DatabaseSync, log?: object, hooks?: object }} deps
 */
export function createFriends({ db, log, hooks = {} }) {
    const sendToUser = (userId, frame) => {
        try { hooks.sendToUser?.(userId, frame); } catch (error) { log?.warn?.('[canopy] friend push failed', error); }
    };
    const isOnline = (userId) => {
        try { return !!hooks.isOnline?.(userId); } catch { return false; }
    };

    const areFriends = (a, b) => {
        if (!a || !b || a === b) return false;
        const row = db.prepare('SELECT 1 AS one FROM friends WHERE user_id = ? AND friend_id = ?').get(a, b);
        return !!row;
    };

    const isBlockedEither = (a, b) => {
        if (!a || !b) return false;
        const row = db.prepare(
            'SELECT 1 AS one FROM user_blocks WHERE (user_id = ? AND blocked_id = ?) OR (user_id = ? AND blocked_id = ?) LIMIT 1',
        ).get(a, b, b, a);
        return !!row;
    };

    const sharesOpenRoom = (a, b) => {
        if (!a || !b || a === b) return false;
        const row = db.prepare(
            'SELECT 1 AS one FROM room_members m1 '
            + 'JOIN room_members m2 ON m2.room_id = m1.room_id AND m2.user_id = ? '
            + 'JOIN rooms r ON r.id = m1.room_id AND r.closed_at IS NULL '
            + 'WHERE m1.user_id = ? LIMIT 1',
        ).get(b, a);
        return !!row;
    };

    const listFriends = (userId) => {
        const rows = db.prepare(
            'SELECT u.id, u.username, u.nickname, u.avatar, f.created_at AS friend_created_at '
            + 'FROM friends f JOIN users u ON u.id = f.friend_id '
            + 'WHERE f.user_id = ? ORDER BY f.created_at ASC',
        ).all(userId);
        return rows.map((row) => ({
            id: row.id,
            username: row.username,
            nickname: row.nickname,
            avatar: row.avatar || null,
            online: isOnline(row.id),
            createdAt: row.friend_created_at,
        }));
    };

    const listFriendRequests = (userId) => {
        const incomingRows = db.prepare(
            'SELECT fr.id, fr.created_at, u.id AS user_id, u.username, u.nickname, u.avatar '
            + 'FROM friend_requests fr JOIN users u ON u.id = fr.from_id '
            + "WHERE fr.to_id = ? AND fr.status = 'pending' ORDER BY fr.created_at ASC",
        ).all(userId);
        const outgoingRows = db.prepare(
            'SELECT fr.id, fr.created_at, u.id AS user_id, u.username, u.nickname, u.avatar '
            + 'FROM friend_requests fr JOIN users u ON u.id = fr.to_id '
            + "WHERE fr.from_id = ? AND fr.status = 'pending' ORDER BY fr.created_at ASC",
        ).all(userId);
        return {
            incoming: incomingRows.map((row) => ({
                id: row.id,
                user: compactUser({ id: row.user_id, username: row.username, nickname: row.nickname, avatar: row.avatar }),
                createdAt: row.created_at,
            })),
            outgoing: outgoingRows.map((row) => ({
                id: row.id,
                user: compactUser({ id: row.user_id, username: row.username, nickname: row.nickname, avatar: row.avatar }),
                createdAt: row.created_at,
            })),
        };
    };

    const getBlocks = (userId) => {
        const rows = db.prepare(
            'SELECT b.blocked_id, b.created_at, u.username, u.nickname, u.avatar '
            + 'FROM user_blocks b JOIN users u ON u.id = b.blocked_id '
            + 'WHERE b.user_id = ? ORDER BY b.created_at ASC',
        ).all(userId);
        return rows.map((row) => ({
            id: row.blocked_id,
            username: row.username,
            nickname: row.nickname,
            avatar: row.avatar || null,
            createdAt: row.created_at,
        }));
    };

    const getBlockedIds = (userId) => db.prepare(
        'SELECT blocked_id FROM user_blocks WHERE user_id = ? ORDER BY created_at ASC',
    ).all(userId).map((row) => row.blocked_id);

    const pushBlocks = (userId) => {
        sendToUser(userId, { kind: 'blocks.updated', blocks: getBlockedIds(userId) });
    };

    const pushFriendState = (userId) => {
        sendToUser(userId, {
            kind: 'friend.updated',
            friends: listFriends(userId),
            friendRequests: listFriendRequests(userId),
        });
    };

    const getFriendState = (userId) => ({
        friends: listFriends(userId),
        friendRequests: listFriendRequests(userId),
    });

    const requestFriend = (userId, username) => {
        if (typeof username !== 'string' || !username.trim()) {
            return { ok: false, error: 'invalid-arguments', message: 'username is required' };
        }
        const target = db.prepare('SELECT * FROM users WHERE username = ?').get(username.trim());
        if (!target) return { ok: false, error: 'not-found', message: 'User not found' };
        if (target.id === userId) return { ok: false, error: 'invalid-arguments', message: 'Cannot add yourself' };
        if (isBlockedEither(userId, target.id)) {
            return { ok: false, error: 'blocked', message: 'Cannot send a friend request' };
        }
        const meRow = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
        if (!meRow) return { ok: false, error: 'not-found' };
        if (areFriends(userId, target.id)) {
            return { ok: true };
        }
        const now = Date.now();
        const existing = db.prepare(
            "SELECT id FROM friend_requests WHERE from_id = ? AND to_id = ? AND status = 'pending' LIMIT 1",
        ).get(userId, target.id);
        if (!existing) {
            db.prepare(
                "INSERT INTO friend_requests (id, from_id, to_id, status, created_at) VALUES (?, ?, ?, 'pending', ?)",
            ).run(newId('f'), userId, target.id, now);
        }
        sendToUser(target.id, {
            kind: 'friend.request',
            from: compactUser(meRow),
        });
        pushFriendState(target.id);
        pushFriendState(userId);
        return { ok: true };
    };

    const respondFriendRequest = (userId, requesterId, accept) => {
        if (typeof requesterId !== 'string' || !requesterId) {
            return { ok: false, error: 'invalid-arguments', message: 'requesterId is required' };
        }
        if (typeof accept !== 'boolean') {
            return { ok: false, error: 'invalid-arguments', message: 'accept must be a boolean' };
        }
        const pending = db.prepare(
            "SELECT * FROM friend_requests WHERE from_id = ? AND to_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1",
        ).get(requesterId, userId);
        if (!pending) return { ok: false, error: 'not-found', message: 'No pending friend request' };
        const now = Date.now();
        if (accept) {
            db.prepare(
                "UPDATE friend_requests SET status = 'accepted', responded_at = ? WHERE from_id = ? AND to_id = ? AND status = 'pending'",
            ).run(now, requesterId, userId);
            db.prepare(
                "UPDATE friend_requests SET status = 'accepted', responded_at = ? WHERE from_id = ? AND to_id = ? AND status = 'pending'",
            ).run(now, userId, requesterId);
            db.prepare('INSERT OR IGNORE INTO friends (user_id, friend_id, created_at) VALUES (?, ?, ?)').run(userId, requesterId, now);
            db.prepare('INSERT OR IGNORE INTO friends (user_id, friend_id, created_at) VALUES (?, ?, ?)').run(requesterId, userId, now);
        } else {
            db.prepare(
                "UPDATE friend_requests SET status = 'rejected', responded_at = ? WHERE from_id = ? AND to_id = ? AND status = 'pending'",
            ).run(now, requesterId, userId);
        }
        pushFriendState(requesterId);
        pushFriendState(userId);
        return { ok: true };
    };

    const deleteFriend = (userId, otherId) => {
        if (typeof otherId !== 'string' || !otherId) {
            return { ok: false, error: 'invalid-arguments', message: 'userId is required' };
        }
        db.prepare(
            'DELETE FROM friends WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)',
        ).run(userId, otherId, otherId, userId);
        db.prepare(
            'DELETE FROM friend_requests WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)',
        ).run(userId, otherId, otherId, userId);
        pushFriendState(otherId);
        pushFriendState(userId);
        return { ok: true };
    };

    const blockUser = (userId, targetId) => {
        if (typeof targetId !== 'string' || !targetId) {
            return { ok: false, error: 'invalid-arguments', message: 'userId is required' };
        }
        if (targetId === userId) return { ok: false, error: 'invalid-arguments', message: 'Cannot block yourself' };
        const target = db.prepare('SELECT id FROM users WHERE id = ?').get(targetId);
        if (!target) return { ok: false, error: 'not-found', message: 'User not found' };
        db.prepare('INSERT OR IGNORE INTO user_blocks (user_id, blocked_id, created_at) VALUES (?, ?, ?)').run(
            userId, targetId, Date.now(),
        );
        pushBlocks(userId);
        return { ok: true };
    };

    const unblockUser = (userId, targetId) => {
        if (typeof targetId !== 'string' || !targetId) {
            return { ok: false, error: 'invalid-arguments', message: 'userId is required' };
        }
        db.prepare('DELETE FROM user_blocks WHERE user_id = ? AND blocked_id = ?').run(userId, targetId);
        pushBlocks(userId);
        return { ok: true };
    };

    const countFriends = (userId) => {
        const row = db.prepare('SELECT COUNT(*) AS count FROM friends WHERE user_id = ?').get(userId);
        return Number(row?.count || 0);
    };

    return {
        areFriends,
        isBlockedEither,
        sharesOpenRoom,
        listFriends,
        listFriendRequests,
        getFriendState,
        getBlocks,
        getBlockedIds,
        requestFriend,
        respondFriendRequest,
        deleteFriend,
        blockUser,
        unblockUser,
        pushFriendState,
        pushBlocks,
        countFriends,
    };
}
