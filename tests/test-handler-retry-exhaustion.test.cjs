const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const serverSource = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
const parseStart = serverSource.indexOf('function parseError(error) {');
const parseEnd = serverSource.indexOf('\n}', parseStart) + 2;
const parseClientError = vm.runInNewContext('(' + serverSource.slice(parseStart, parseEnd) + ')');

async function handlers() {
    const [message, stream, errors, constants] = await Promise.all([
        import('../src/cloudcode/message-handler.js'), import('../src/cloudcode/streaming-handler.js'),
        import('../src/errors.js'), import('../src/constants.js')
    ]);
    return { ...message, ...stream, ...errors, ...constants };
}

async function run(h, streaming, manager) {
    const request = { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'OK' }] };
    if (streaming) for await (const _event of h.sendMessageStream(request, manager)) { /* consume */ }
    else await h.sendMessage(request, manager);
}

test('exhausted upstream 429 retries retain the upstream error in both handlers', { timeout: 3000 }, async () => {
    const h = await handlers();
    const originalFetch = global.fetch;
    const originalSetTimeout = global.setTimeout;
    global.setTimeout = (callback) => { queueMicrotask(callback); return 0; };
    global.fetch = async () => new Response('{"error":{"code":429,"message":"upstream-marker","status":"RESOURCE_EXHAUSTED"}}', { status: 429 });
    try {
        for (const streaming of [false, true]) {
            let selected = 0;
            const manager = {
                getAccountCount: () => 1, clearExpiredLimits() {}, getAvailableAccounts: () => [{}],
                selectAccount: () => ({ account: { email: `retry-${streaming}-${selected++}@example.test` }, waitMs: 0 }),
                getTokenForAccount: async () => 'synthetic', getProjectForAccount: async () => 'project',
                getConsecutiveFailures: () => 0, markRateLimited() {}, notifyRateLimit() {}, notifyRequestComplete() {}
            };
            await assert.rejects(() => run(h, streaming, manager), error => {
                assert.equal(h.isRateLimitError(error), true);
                assert.equal(parseClientError(error).statusCode, 429);
                assert.equal(parseClientError(error).errorType, 'rate_limit_error');
                assert.match(error.message, /upstream-marker/);
                assert.doesNotMatch(error.message, /Max retries exceeded/);
                return true;
            });
            assert.equal(selected, h.MAX_RETRIES);
        }
    } finally { global.fetch = originalFetch; global.setTimeout = originalSetTimeout; }
});

test('repeated short account cooldowns terminate within a cumulative wait budget', { timeout: 3000 }, async () => {
    const h = await handlers();
    const originalSetTimeout = global.setTimeout;
    global.setTimeout = (callback) => { queueMicrotask(callback); return 0; };
    try {
        for (const streaming of [false, true]) {
            let rounds = 0;
            const manager = {
                getAccountCount: () => 1, clearExpiredLimits() {}, getAvailableAccounts: () => [],
                isAllAccountsInvalid: () => false, isAllRateLimited: () => true,
                getMinWaitTimeMs: () => { rounds++; if (rounds > 5) throw new Error('unbounded-wait-loop'); return 60000; }
            };
            await assert.rejects(() => run(h, streaming, manager), /Local retry wait budget/);
            assert.ok(rounds <= 2);
        }
    } finally { global.setTimeout = originalSetTimeout; }
});

test('inner capacity waits respect the shared budget and release the current lease', async () => {
    const h = await handlers();
    const originalFetch = global.fetch;
    global.fetch = async () => new Response('{"error":{"code":429,"message":"capacity-marker","status":"RESOURCE_EXHAUSTED","reason":"MODEL_CAPACITY_EXHAUSTED"}}', {
        status: 429, headers: { 'retry-after': '120' }
    });
    try {
        for (const streaming of [false, true]) {
            let selections = 0;
            let releases = 0;
            const manager = {
                getAccountCount: () => 1, clearExpiredLimits() {}, getAvailableAccounts: () => [{}],
                selectAccount: () => { selections++; return { account: { email: `capacity-${streaming}@example.test` }, waitMs: 0, leaseId: 'lease' }; },
                getTokenForAccount: async () => 'synthetic', getProjectForAccount: async () => 'project',
                getConsecutiveFailures: () => 0, incrementConsecutiveFailures() {},
                notifyRequestComplete: () => { releases++; }
            };
            const request = { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'OK' }] };
            const state = { waitedMs: 1 };
            await assert.rejects(async () => {
                if (streaming) for await (const _event of h.sendMessageStream(request, manager, false, state)) { /* consume */ }
                else await h.sendMessage(request, manager, false, state);
            }, /429 upstream response:.*capacity-marker/);
            assert.equal(selections, 1);
            assert.equal(releases, 1);
            assert.equal(state.waitedMs, 1);
        }
    } finally { global.fetch = originalFetch; }
});

test('authorized fallback is attempted before rethrowing the exhausted upstream error', async () => {
    const h = await handlers();
    const previousFallback = h.MODEL_FALLBACK_MAP['gemini-2.5-flash'];
    const originalFetch = global.fetch;
    const originalSetTimeout = global.setTimeout;
    h.MODEL_FALLBACK_MAP['gemini-2.5-flash'] = 'synthetic-fallback';
    global.setTimeout = (callback) => { queueMicrotask(callback); return 0; };
    global.fetch = async () => new Response('{"error":{"code":429,"message":"upstream-marker","status":"RESOURCE_EXHAUSTED"}}', { status: 429 });
    try {
        for (const streaming of [false, true]) {
            const selections = [];
            const manager = {
                getAccountCount: () => 1, clearExpiredLimits() {}, getAvailableAccounts: () => [{}],
                selectAccount: (model) => { selections.push(model); return { account: { email: `fallback-${streaming}-${selections.length}@example.test` }, waitMs: 0 }; },
                getTokenForAccount: async () => { if (selections.at(-1) === 'synthetic-fallback') throw new Error('fallback-was-attempted'); return 'synthetic'; },
                getProjectForAccount: async () => 'project', getConsecutiveFailures: () => 0,
                markRateLimited() {}, notifyRateLimit() {}, notifyRequestComplete() {}
            };
            const request = { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'OK' }] };
            await assert.rejects(async () => {
                if (streaming) for await (const _event of h.sendMessageStream(request, manager, true)) { /* consume */ }
                else await h.sendMessage(request, manager, true);
            }, /fallback-was-attempted/);
            assert.deepEqual(selections, [...Array(h.MAX_RETRIES).fill(request.model), 'synthetic-fallback']);
        }
    } finally {
        if (previousFallback === undefined) delete h.MODEL_FALLBACK_MAP['gemini-2.5-flash'];
        else h.MODEL_FALLBACK_MAP['gemini-2.5-flash'] = previousFallback;
        global.fetch = originalFetch;
        global.setTimeout = originalSetTimeout;
    }
});
