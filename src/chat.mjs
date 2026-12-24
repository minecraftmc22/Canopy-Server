// Canopy-Server/src/chat.mjs
// Room chat messages and direct messages persistence helpers.

import { LIMITS } from './protocol.mjs';
import { newId } from './db.mjs';

function clampInt(value, min, max, fallback) {
    const number = Number.parseInt(value, 10);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, number));
}

function mapRoomMessage(row) {
    if (!row) return null;
    const message = {
        id: row.id,
        roomId: row.room_id,
        userId: row.user_id ?? null,
        nickname: row.nickname || '',
        kind: row.kind || 'user',
        text: row.text,
        createdAt: row.created_at,
    };
    if (row.deleted_at) message.deletedAt = row.deleted_at;
    return message;
}

function mapDm(row) {
    if (!row) return null;
    return {
        id: row.id,
        senderId: row.sender_id,
        recipientId: row.recipient_id,
        text: row.text,
        createdAt: row.created_at,
        readAt: row.read_at ?? null,
    };
}

/**
 * @param {{ db: import('node:sqlite').DatabaseSync, log?: object }} deps
 */
export function createChat({ db, log }) {
    const pruneRoomMessages = (roomId) => {
        try {
            // Keep the newest MESSAGES_KEEP rows per room (including soft-deleted ones
            // older than the cutoff only matter for history; keep simple total cap).
            db.prepare(
                'DELETE FROM room_messages WHERE room_id = ? AND id NOT IN ('
                + 'SELECT id FROM room_messages WHERE room_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?'
                + ')',
            ).run(roomId, roomId, LIMITS.MESSAGES_KEEP);
        } catch (error) {
            log?.warn?.('[canopy] failed to prune room messages', error);
        }
    };

    const insertRoomMessage = ({ roomId, userId = null, nickname = '', kind = 'user', text, createdAt = Date.now() }) => {
        const id = newId('m');
        db.prepare(
            'INSERT INTO room_messages (id, room_id, user_id, nickname, kind, text, created_at, deleted_at) '
            + 'VALUES (?, ?, ?, ?, ?, ?, ?, NULL)',
        ).run(id, roomId, userId ?? null, String(nickname ?? ''), kind, String(text ?? ''), createdAt);
        pruneRoomMessages(roomId);
        const row = db.prepare('SELECT * FROM room_messages WHERE id = ?').get(id);
        return mapRoomMessage(row);
    };

    const getRoomMessage = (id) => mapRoomMessage(db.prepare('SELECT * FROM room_messages WHERE id = ?').get(id));

    const listRecentMessages = (roomId, limit = LIMITS.SNAPSHOT_MESSAGES, { includeDeleted = false } = {}) => {
        const count = clampInt(limit, 1, LIMITS.MESSAGES_KEEP, LIMITS.SNAPSHOT_MESSAGES);
        const rows = includeDeleted
            ? db.prepare(
                'SELECT * FROM room_messages WHERE room_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
            ).all(roomId, count)
            : db.prepare(
                'SELECT * FROM room_messages WHERE room_id = ? AND deleted_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT ?',
            ).all(roomId, count);
        return rows.reverse().map(mapRoomMessage);
    };

    /** Soft-delete every non-deleted message in a room. Returns the number cleared. */
    const clearRoomMessages = (roomId) => {
        const now = Date.now();
        const result = db.prepare(
            'UPDATE room_messages SET deleted_at = ? WHERE room_id = ? AND deleted_at IS NULL',
        ).run(now, roomId);
        return Number(result?.changes || 0);
    };

    const deleteRoomMessage = (messageId) => {
        const now = Date.now();
        const result = db.prepare(
            'UPDATE room_messages SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL',
        ).run(now, messageId);
        return Number(result?.changes || 0) > 0;
    };

    const insertDirectMessage = ({ senderId, recipientId, text, createdAt = Date.now() }) => {
        const id = newId('d');
        db.prepare(
            'INSERT INTO direct_messages (id, sender_id, recipient_id, text, created_at, read_at) VALUES (?, ?, ?, ?, ?, NULL)',
        ).run(id, senderId, recipientId, String(text ?? ''), createdAt);
        return mapDm(db.prepare('SELECT * FROM direct_messages WHERE id = ?').get(id));
    };

    const listDirectMessages = (userA, userB, limit = LIMITS.DM_HISTORY_LIMIT) => {
        const count = clampInt(limit, 1, LIMITS.DM_HISTORY_LIMIT, LIMITS.DM_HISTORY_LIMIT);
        const rows = db.prepare(
            'SELECT * FROM direct_messages WHERE '
            + '(sender_id = ? AND recipient_id = ?) OR (sender_id = ? AND recipient_id = ?) '
            + 'ORDER BY created_at DESC, rowid DESC LIMIT ?',
        ).all(userA, userB, userB, userA, count);
        return rows.reverse().map(mapDm);
    };

    const markDirectMessagesRead = (recipientId, fromUserId) => {
        const now = Date.now();
        const result = db.prepare(
            'UPDATE direct_messages SET read_at = ? WHERE recipient_id = ? AND sender_id = ? AND read_at IS NULL',
        ).run(now, recipientId, fromUserId);
        return Number(result?.changes || 0);
    };

    const unreadBySender = (userId) => {
        const rows = db.prepare(
            'SELECT sender_id, COUNT(*) AS count FROM direct_messages WHERE recipient_id = ? AND read_at IS NULL GROUP BY sender_id',
        ).all(userId);
        const map = {};
        for (const row of rows) map[row.sender_id] = Number(row.count || 0);
        return map;
    };

    const unreadTotal = (userId) => {
        const row = db.prepare(
            'SELECT COUNT(*) AS count FROM direct_messages WHERE recipient_id = ? AND read_at IS NULL',
        ).get(userId);
        return Number(row?.count || 0);
    };

    const deleteDirectMessage = (messageId) => {
        const result = db.prepare('DELETE FROM direct_messages WHERE id = ?').run(messageId);
        return Number(result?.changes || 0) > 0;
    };

    const countRoomMessagesSince = (since) => {
        const row = db.prepare('SELECT COUNT(*) AS count FROM room_messages WHERE created_at >= ?').get(since);
        return Number(row?.count || 0);
    };

    const countDmSince = (since) => {
        const row = db.prepare('SELECT COUNT(*) AS count FROM direct_messages WHERE created_at >= ?').get(since);
        return Number(row?.count || 0);
    };

    return {
        insertRoomMessage,
        getRoomMessage,
        listRecentMessages,
        clearRoomMessages,
        deleteRoomMessage,
        insertDirectMessage,
        listDirectMessages,
        markDirectMessagesRead,
        unreadBySender,
        unreadTotal,
        deleteDirectMessage,
        countRoomMessagesSince,
        countDmSince,
        mapRoomMessage,
        mapDm,
    };
}
