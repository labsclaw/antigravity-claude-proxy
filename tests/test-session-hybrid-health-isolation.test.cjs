const test = require('node:test');
const assert = require('node:assert/strict');

async function strategyModule() {
    return import('../src/account-manager/strategies/session-hybrid-strategy.js');
}

function account() {
    return { email: 'isolation@example.test', enabled: true, quotaThreshold: 0.09,
        quota: { lastChecked: Date.now(), models: {
            'model-a': { remainingFraction: 1 }, 'model-b': { remainingFraction: 1 }
        } } };
}

test('model rate limits do not poison unrelated models or keep the account blocked after reset', async () => {
    const { SessionHybridStrategy } = await strategyModule();
    const strategy = new SessionHybridStrategy();
    const a = account();
    const options = { sessionId: 'cross-model', reserveCapacity: false };
    assert.equal(strategy.selectAccount([a], 'model-b', options).account, a);
    a.modelRateLimits = { 'model-a': { isRateLimited: true, resetTime: Date.now() + 60000 } };
    for (let i = 0; i < 3; i++) strategy.onRateLimit(a, 'model-a');
    assert.equal(strategy.selectAccount([a], 'model-a', options).account, null);
    assert.equal(strategy.selectAccount([a], 'model-b', options).account, a);
    a.modelRateLimits['model-a'].resetTime = Date.now() - 1;
    assert.equal(strategy.selectAccount([a], 'model-a', options).account, a);
});

test('genuine failures still block all models and quota bypass cannot ignore unhealthy accounts', async () => {
    const { SessionHybridStrategy } = await strategyModule();
    const strategy = new SessionHybridStrategy({ sessionHybrid: { emergencyQuotaBypass: true } });
    const a = account();
    strategy.onFailure(a, 'model-a');
    strategy.onFailure(a, 'model-a');
    assert.equal(strategy.selectAccount([a], 'model-b', { reserveCapacity: false }).account, null);
    strategy.getHealthTracker().reset(a.email);
    assert.equal(strategy.selectAccount([a], 'model-b', { reserveCapacity: false }).account, a);
});

test('handlers fail once without upstream calls when strategy cannot select and cannot wait', async () => {
    const { sendMessage } = await import('../src/cloudcode/message-handler.js');
    const { sendMessageStream } = await import('../src/cloudcode/streaming-handler.js');
    for (const stream of [false, true]) {
        let selections = 0;
        const manager = {
            getAccountCount: () => 16,
            clearExpiredLimits() {},
            getAvailableAccounts: () => [account()],
            selectAccount() { selections++; return { account: null, waitMs: 0, reason: 'health-or-quota' }; }
        };
        const request = { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'OK' }] };
        await assert.rejects(async () => {
            if (stream) {
                for await (const _event of sendMessageStream(request, manager, false)) { /* consume */ }
            } else await sendMessage(request, manager, false);
        }, /No eligible account/);
        assert.equal(selections, 1);
    }
});
