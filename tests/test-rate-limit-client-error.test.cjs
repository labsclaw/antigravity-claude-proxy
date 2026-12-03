const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
const start = source.indexOf('function parseError(error) {');
const end = source.indexOf('\n}', start) + 2;
const parse = vm.runInNewContext('(' + source.slice(start, end) + ')');
test('opaque 429 preserves evidence without claiming depleted balance', () => {
    const message = '429 RESOURCE_EXHAUSTED: Resource has been exhausted (e.g. check quota).';
    const result = parse(new Error(message));
    assert.equal(result.statusCode, 429);
    assert.equal(result.errorType, 'rate_limit_error');
    assert.equal(result.errorMessage, message);
    assert.ok(!result.errorMessage.includes('You have exhausted your capacity'));
});
test('local cooldown remains local and authentication semantics survive', () => {
    const message = 'RESOURCE_EXHAUSTED: Local retry cooldown: 60s. This is not a confirmed quota reset.';
    assert.equal(parse(new Error(message)).errorMessage, message);
    assert.equal(parse(new Error('401 UNAUTHENTICATED')).statusCode, 401);
    assert.equal(parse(new Error('INVALID_ARGUMENT')).statusCode, 400);
    assert.equal(parse(new Error('PERMISSION_DENIED')).statusCode, 403);
});
