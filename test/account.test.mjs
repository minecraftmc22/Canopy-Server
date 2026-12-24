// test/account.test.mjs
// Account flows: register/login/me/profile/avatar/password/logout, validation,
// registration-closed setting and token handling.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    TEST_PNG_BYTES,
    TEST_PNG_DATA_URL,
    api,
    bootAdmin,
    expectApiError,
    registerUser,
    startTestServer,
} from './helpers.mjs';

test('register, me, profile update and logout', async () => {
    const ctx = await startTestServer();
    try {
        const reg = await registerUser(ctx.url, 'alice', 'password123', { nickname: 'Alice' });
        assert.equal(reg.ok, true);
        assert.equal(typeof reg.token, 'string');
        assert.ok(reg.token.length > 10);
        const user = reg.user;
        assert.equal(user.username, 'alice');
        assert.equal(user.nickname, 'Alice');
        assert.equal(user.isAdmin, false);
        assert.ok(String(user.id).startsWith('u_'));
        assert.ok(!user.avatar);
        assert.equal(typeof user.createdAt, 'number');
        assert.ok(user.createdAt > 0);
        assert.equal('password' in user, false);
        assert.equal('passwordHash' in user, false);

        const me = await api(ctx.url, '/api/me', { token: reg.token });
        assert.equal(me.status, 200);
        assert.equal(me.json.ok, true);
        assert.equal(me.json.user.username, 'alice');

        const meQuery = await api(ctx.url, `/api/me?token=${encodeURIComponent(reg.token)}`);
        assert.equal(meQuery.status, 200);
        assert.equal(meQuery.json.user.username, 'alice');

        const patched = await api(ctx.url, '/api/me', {
            method: 'PATCH',
            token: reg.token,
            body: { nickname: 'Alice Two' },
        });
        assert.equal(patched.status, 200);
        assert.equal(patched.json.ok, true);
        assert.equal(patched.json.user.nickname, 'Alice Two');

        const tooLong = await api(ctx.url, '/api/me', {
            method: 'PATCH',
            token: reg.token,
            body: { nickname: 'x'.repeat(33) },
        });
        expectApiError(tooLong, 'invalid-arguments');

        const out = await api(ctx.url, '/api/logout', { method: 'POST', token: reg.token });
        assert.equal(out.status, 200);
        assert.equal(out.json.ok, true);

        const afterLogout = await api(ctx.url, '/api/me', { token: reg.token });
        expectApiError(afterLogout, 'unauthorized');

        const relogin = await api(ctx.url, '/api/login', {
            method: 'POST',
            body: { username: 'alice', password: 'password123' },
        });
        assert.equal(relogin.json.ok, true);
        assert.equal(relogin.json.user.username, 'alice');
    } finally {
        await ctx.stop();
    }
});

test('username and password validation, duplicates and bad credentials', async () => {
    const ctx = await startTestServer();
    try {
        for (const username of ['ab', 'a b', 'bad-name', 'x'.repeat(21), '']) {
            const res = await api(ctx.url, '/api/register', {
                method: 'POST',
                body: { username, password: 'password123' },
            });
            expectApiError(res, 'invalid-username');
        }

        for (const password of ['short', 'x'.repeat(129)]) {
            const res = await api(ctx.url, '/api/register', {
                method: 'POST',
                body: { username: 'validname', password },
            });
            expectApiError(res, 'weak-password');
        }

        const created = await registerUser(ctx.url, 'bobmin', '12345678');
        assert.equal(created.user.username, 'bobmin');

        const duplicate = await api(ctx.url, '/api/register', {
            method: 'POST',
            body: { username: 'bobmin', password: 'password123' },
        });
        expectApiError(duplicate, 'username-taken');

        const wrong = await api(ctx.url, '/api/login', {
            method: 'POST',
            body: { username: 'bobmin', password: 'wrong-password' },
        });
        expectApiError(wrong, 'invalid-credentials');

        const unknown = await api(ctx.url, '/api/login', {
            method: 'POST',
            body: { username: 'nobody', password: 'password123' },
        });
        expectApiError(unknown, 'invalid-credentials');

        const noToken = await api(ctx.url, '/api/me');
        expectApiError(noToken, 'unauthorized');

        const badToken = await api(ctx.url, '/api/me', { token: 'not-a-real-token' });
        expectApiError(badToken, 'unauthorized');
    } finally {
        await ctx.stop();
    }
});

test('avatar upload, serve, clear and invalid data', async () => {
    const ctx = await startTestServer();
    try {
        const reg = await registerUser(ctx.url, 'avataruser', 'password123');
        const userId = reg.user.id;

        const uploaded = await api(ctx.url, '/api/me/avatar', {
            method: 'POST',
            token: reg.token,
            body: { dataUrl: TEST_PNG_DATA_URL },
        });
        assert.equal(uploaded.status, 200);
        assert.equal(uploaded.json.ok, true);
        assert.ok(uploaded.json.user.avatar);

        const fetched = await api(ctx.url, `/api/avatars/${userId}`);
        assert.equal(fetched.status, 200);
        assert.match(fetched.headers.get('content-type') || '', /image\/png/i);
        assert.deepEqual(fetched.buffer, TEST_PNG_BYTES);

        const invalid = await api(ctx.url, '/api/me/avatar', {
            method: 'POST',
            token: reg.token,
            body: { dataUrl: 'not-a-data-url' },
        });
        expectApiError(invalid, 'invalid-arguments');

        const cleared = await api(ctx.url, '/api/me/avatar', {
            method: 'DELETE',
            token: reg.token,
        });
        assert.equal(cleared.status, 200);
        assert.equal(cleared.json.ok, true);
        assert.ok(!cleared.json.user.avatar);

        const gone = await api(ctx.url, `/api/avatars/${userId}`);
        assert.equal(gone.status, 404);
    } finally {
        await ctx.stop();
    }
});

test('password change requires the old password and validates the new one', async () => {
    const ctx = await startTestServer();
    try {
        const reg = await registerUser(ctx.url, 'carol', 'password123');

        const wrongOld = await api(ctx.url, '/api/me/password', {
            method: 'POST',
            token: reg.token,
            body: { oldPassword: 'wrong-password', newPassword: 'newpassword123' },
        });
        expectApiError(wrongOld, 'invalid-password');

        const weakNew = await api(ctx.url, '/api/me/password', {
            method: 'POST',
            token: reg.token,
            body: { oldPassword: 'password123', newPassword: 'short' },
        });
        expectApiError(weakNew, 'weak-password');

        const changed = await api(ctx.url, '/api/me/password', {
            method: 'POST',
            token: reg.token,
            body: { oldPassword: 'password123', newPassword: 'newpassword123' },
        });
        assert.equal(changed.status, 200);
        assert.equal(changed.json.ok, true);

        const oldLogin = await api(ctx.url, '/api/login', {
            method: 'POST',
            body: { username: 'carol', password: 'password123' },
        });
        expectApiError(oldLogin, 'invalid-credentials');

        const newLogin = await api(ctx.url, '/api/login', {
            method: 'POST',
            body: { username: 'carol', password: 'newpassword123' },
        });
        assert.equal(newLogin.json.ok, true);
        assert.equal(newLogin.json.user.username, 'carol');
    } finally {
        await ctx.stop();
    }
});

test('registration can be closed from the admin config', async () => {
    const { ctx, admin } = await bootAdmin();
    try {
        const closed = await api(ctx.url, '/api/admin/config', {
            method: 'PATCH',
            token: admin.token,
            body: { registrationOpen: false },
        });
        assert.equal(closed.status, 200);
        assert.equal(closed.json.ok, true);

        const cfg = await api(ctx.url, '/api/admin/config', { token: admin.token });
        assert.equal(cfg.json.config?.registrationOpen ?? cfg.json.registrationOpen, false);

        const denied = await api(ctx.url, '/api/register', {
            method: 'POST',
            body: { username: 'newcomer', password: 'password123' },
        });
        expectApiError(denied, 'registration-closed');
    } finally {
        await ctx.stop();
    }
});
