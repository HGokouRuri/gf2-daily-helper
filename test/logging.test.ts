import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { format } from 'node:util';
import { DailyTask } from '../src/service.js';

const token = 'private-test-token';
const credentials = {
    account_name: 'private-test@example.invalid',
    passwd: 'private-test-password',
    encryptKey: '0123456789abcdef',
};

function mockCommunity(t: TestContext, login: () => Response, task = () => Response.json({
    Code: 0, Message: token, data: { account: credentials },
})) {
    const logs: string[] = [];
    const requests: { path: string; auth: string | null; method: string }[] = [];
    for (const method of ['log', 'error', 'warn', 'info', 'debug'] as const) {
        t.mock.method(console, method, (...args: unknown[]) => logs.push(format(...args)));
    }
    t.mock.method(globalThis, 'setTimeout', (callback: () => void) => queueMicrotask(callback));
    t.mock.method(globalThis, 'fetch', async (url: string, options?: RequestInit) => {
        const path = new URL(url).pathname;
        if (path === '/login/account') return login();
        if (path === '/community/topic/list') {
            return Response.json({ Code: 0, data: { list: [{ topic_id: 1 }] } });
        }
        requests.push({
            path, auth: new Headers(options?.headers).get('Authorization'), method: options?.method ?? 'GET',
        });
        return task();
    });
    t.after(() => {
        const output = logs.join('\n');
        for (const secret of [token, ...Object.values(credentials)]) {
            assert.ok(!output.includes(secret), 'Sensitive data appeared in the logs');
        }
    });
    return { logs, requests };
}

const success = () => Response.json({
    Code: 0, data: { account: { ...credentials, token } },
});

test('successful login passes the token to the API without logging response bodies', async t => {
    const { logs, requests } = mockCommunity(t, success);
    await DailyTask({ ...credentials });
    assert.deepEqual(requests.map(r => `${r.method} ${r.path}`), [
        'POST /community/task/common_sign_in',
        'GET /community/topic/1',
        'GET /community/topic/like/1',
        'GET /community/topic/share/1',
        ...Array(8).fill('POST /community/item/exchange'),
    ]);
    assert.ok(requests.every(r => r.auth === token));
    assert.match(logs.join('\n'), /Login success/);
});

for (const [name, login, expected] of [
    ['HTTP failure', () => new Response(token, { status: 401 }), /401/],
    ['login rejected', () => Response.json({ Code: 10004, Message: token, data: { account: { token } } }), /10004/],
    ['invalid code', () => Response.json({ Code: token }), /Login/],
    ['missing token', () => Response.json({ Code: 0, Message: token }), /Login/],
    ['empty token', () => Response.json({ Code: '0', data: { account: { token: ' ' } } }), /missing token/],
    ['malformed JSON', () => new Response(token), /Login/],
    ['network error', () => { throw new Error(token); }, /Login/],
] as const) {
    test(`${name} stops authenticated tasks and only reports a safe error`, async t => {
        const { requests } = mockCommunity(t, login);
        await assert.rejects(DailyTask({ ...credentials }), (error: Error) => {
            assert.doesNotMatch(format(error), /private-test/);
            assert.match(error.message, expected);
            return true;
        });
        assert.equal(requests.length, 0);
    });
}

test('authenticated requests do not log raw exceptions', async t => {
    const { logs } = mockCommunity(t, success, () => { throw new Error(token); });
    await DailyTask({ ...credentials });
    assert.match(logs.join('\n'), /failed/i);
});

test('a task failure logs only the operation and numeric response code', async t => {
    const { logs } = mockCommunity(t, success, () => Response.json({
        Code: '30005', Message: token, data: credentials,
    }));
    await DailyTask({ ...credentials });
    assert.ok(logs.includes('Sign in failed (Code 30005)'));
});
