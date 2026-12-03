const test = require('node:test');
const assert = require('node:assert/strict');

async function modules() {
    const [parser, state, constants] = await Promise.all([
        import('../src/cloudcode/rate-limit-parser.js'),
        import('../src/cloudcode/rate-limit-state.js'),
        import('../src/constants.js')
    ]);
    return { ...parser, ...state, ...constants };
}

test('bare RESOURCE_EXHAUSTED is not evidence of depleted account quota', async () => {
    const { parseRateLimitReason, parseResetTime, calculateSmartBackoff, BACKOFF_BY_ERROR_TYPE } = await modules();
    const body = JSON.stringify({ error: { code: 429,
        message: 'Resource has been exhausted (e.g. check quota).', status: 'RESOURCE_EXHAUSTED' } });
    assert.equal(parseRateLimitReason(body, 429), 'UNKNOWN');
    assert.equal(parseResetTime(new Response(body, { status: 429 }), body), null);
    for (const failures of [0, 1, 2, 3, 20]) {
        assert.equal(calculateSmartBackoff(body, null, failures), BACKOFF_BY_ERROR_TYPE.UNKNOWN);
    }
});

test('explicit capacity and rate-limit reasons survive the generic Google status', async () => {
    const { parseRateLimitReason } = await modules();
    assert.equal(parseRateLimitReason('{"status":"RESOURCE_EXHAUSTED","reason":"MODEL_CAPACITY_EXHAUSTED"}', 429), 'MODEL_CAPACITY_EXHAUSTED');
    assert.equal(parseRateLimitReason('{"status":"RESOURCE_EXHAUSTED","reason":"RATE_LIMIT_EXCEEDED"}', 429), 'RATE_LIMIT_EXCEEDED');
    assert.equal(parseRateLimitReason('RESOURCE_EXHAUSTED: model is currently overloaded; check quota', 429), 'MODEL_CAPACITY_EXHAUSTED');
});

test('confirmed quota exhaustion and server retry metadata retain their backoff', async () => {
    const { parseRateLimitReason, calculateSmartBackoff, QUOTA_EXHAUSTED_BACKOFF_TIERS_MS } = await modules();
    for (const text of ['RESOURCE_EXHAUSTED: quota exceeded', 'QUOTA_EXHAUSTED', 'Daily limit reached', 'quotaResetDelay: 60s']) {
        assert.equal(parseRateLimitReason(text, 429), 'QUOTA_EXHAUSTED');
        assert.equal(calculateSmartBackoff(text, null, 2), QUOTA_EXHAUSTED_BACKOFF_TIERS_MS[2]);
    }
    assert.equal(calculateSmartBackoff('RESOURCE_EXHAUSTED', 12345, 20), 12345);
    assert.equal(parseRateLimitReason('RESOURCE_EXHAUSTED', 503), 'MODEL_CAPACITY_EXHAUSTED');
    assert.equal(parseRateLimitReason('RESOURCE_EXHAUSTED', 500), 'SERVER_ERROR');
});
