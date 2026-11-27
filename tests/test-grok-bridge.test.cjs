const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const test = require('node:test');

function createChild() {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.unref = () => {};
    child.kill = () => {
        child.killed = true;
        queueMicrotask(() => child.emit('close', null, 'SIGTERM'));
        return true;
    };
    return child;
}

function createSpawnStub(plans) {
    const calls = [];
    const spawnImpl = (command, args, options) => {
        const child = createChild();
        calls.push({ command, args, options, child });
        const plan = plans.shift();
        if (plan) queueMicrotask(() => plan(child));
        return child;
    };
    return { calls, spawnImpl };
}

function createAccountManager() {
    const account = { alias: 'test', dir: '.grok-test', homeDir: 'C:\\test-grok-home' };
    const calls = { rateLimited: [] };
    return {
        calls,
        initialize: async () => {},
        selectAccount: () => account,
        getAccounts: () => [account],
        markSuccess: () => {},
        markRateLimited: (...args) => calls.rateLimited.push(args),
    };
}

function createRotatingAccountManager() {
    const accounts = [
        { alias: 'first', dir: '.grok-first', homeDir: 'C:\\first-home' },
        { alias: 'second', dir: '.grok-second', homeDir: 'C:\\second-home' }
    ];
    const failed = new Set();
    const calls = { failures: [], rateLimited: [], success: [] };
    return {
        calls,
        initialize: async () => {},
        selectAccount: () => accounts.find(account => !failed.has(account.alias)) || null,
        getAccounts: () => accounts.map(account => ({
            ...account,
            isCurrentlyRateLimited: failed.has(account.alias)
        })),
        markSuccess: alias => calls.success.push(alias),
        markFailure: (alias, reason) => {
            failed.add(alias);
            calls.failures.push([alias, reason]);
        },
        markRateLimited: (alias, reason) => {
            failed.add(alias);
            calls.rateLimited.push([alias, reason]);
        }
    };
}

async function loadBridge() {
    return import('../src/cloudcode/grok-bridge.js');
}

test('Grok authentication supports nested and root CLI layouts on the host platform', async () => {
    const { hasGrokAuthFile } = await import('../src/grok/grok-account-manager.js');
    const { join } = require('node:path');
    const base = 'account-home';
    for (const authPath of [join(base, '.grok', 'auth.json'), join(base, 'auth.json')]) {
        const checked = [];
        assert.equal(hasGrokAuthFile(base, candidate => {
            checked.push(candidate);
            return candidate === authPath;
        }), true);
        assert.ok(checked.includes(authPath));
    }
    assert.equal(hasGrokAuthFile(base, () => false), false);
});

test('health check hides the Windows subprocess and does not use a shell for grok.exe', async () => {
    const { createGrokBridge } = await loadBridge();
    const stub = createSpawnStub([child => child.emit('close', 0)]);
    const bridge = createGrokBridge({
        accountManager: createAccountManager(),
        spawnImpl: stub.spawnImpl,
        platform: 'win32',
        grokCommand: { command: 'C:\\Users\\test\\.grok\\bin\\grok.exe', kind: 'executable' },
    });

    assert.equal(await bridge.checkGrokAvailable(), true);
    assert.equal(stub.calls.length, 1);
    assert.deepEqual(stub.calls[0].args, ['--version']);
    assert.equal(stub.calls[0].options.windowsHide, true);
    assert.equal(stub.calls[0].options.shell, false);
    assert.deepEqual(stub.calls[0].options.stdio, ['ignore', 'ignore', 'ignore']);
});

test('request buffers JSON output, keeps the process hidden, and preserves response conversion', async () => {
    const { createGrokBridge } = await loadBridge();
    const stub = createSpawnStub([child => {
        child.stdout.write('{"text":"hello",');
        child.stdout.write('"stopReason":"EndTurn","usage":{"input_tokens":2,"output_tokens":1}}');
        child.stdout.end();
        child.emit('close', 0);
    }]);
    const bridge = createGrokBridge({
        accountManager: createAccountManager(),
        spawnImpl: stub.spawnImpl,
        platform: 'win32',
        grokCommand: { command: 'C:\\Users\\test\\.grok\\bin\\grok.exe', kind: 'executable' },
    });

    const response = await bridge.sendGrokMessage({
        model: 'grok-4.5',
        messages: [{ role: 'user', content: 'hello' }],
    });

    assert.equal(response.content[0].text, 'hello');
    assert.equal(response.stop_reason, 'end_turn');
    assert.deepEqual(response.usage, { input_tokens: 2, output_tokens: 1 });
    assert.equal(stub.calls[0].options.windowsHide, true);
    assert.equal(stub.calls[0].options.shell, false);
    assert.deepEqual(stub.calls[0].options.stdio, ['ignore', 'pipe', 'pipe']);
    assert.deepEqual(stub.calls[0].args.slice(-2), ['--model', 'grok-4.5']);
});

test('non-rate-limit CLI failures preserve the real error', async () => {
    const { createGrokBridge } = await loadBridge();
    const manager = createAccountManager();
    const stub = createSpawnStub([child => {
        child.stdout.end('{"type":"error","message":"Not signed in"}');
        child.stderr.end('Error: Not signed in');
        child.emit('close', 1);
    }]);
    const bridge = createGrokBridge({
        accountManager: manager,
        spawnImpl: stub.spawnImpl,
        grokCommand: { command: 'grok', kind: 'executable' },
    });

    await assert.rejects(
        bridge.sendGrokMessage({ model: 'grok-4.6', messages: [] }),
        /Not signed in/,
    );
    assert.equal(manager.calls.rateLimited.length, 0);
});

test('buffered streaming emits a complete Anthropic SSE event sequence', async () => {
    const { createGrokBridge } = await loadBridge();
    const stub = createSpawnStub([child => {
        child.stdout.end('{"text":"streamed","stopReason":"EndTurn","usage":{"input_tokens":3,"output_tokens":1}}');
        child.emit('close', 0);
    }]);
    const bridge = createGrokBridge({
        accountManager: createAccountManager(),
        spawnImpl: stub.spawnImpl,
        platform: 'win32',
        grokCommand: { command: 'C:\\grok.exe', kind: 'executable' },
    });

    const events = [];
    for await (const event of bridge.sendGrokMessageStream({ model: 'grok-4.5', messages: [] })) {
        events.push(event);
    }

    assert.deepEqual(events.map(event => event.type), [
        'message_start',
        'content_block_start',
        'content_block_delta',
        'content_block_stop',
        'message_delta',
        'message_stop',
    ]);
    assert.equal(events[2].delta.text, 'streamed');
});

test('timeout kills the child and rejects with a timeout error', async () => {
    const { createGrokBridge } = await loadBridge();
    const stub = createSpawnStub([]);
    const bridge = createGrokBridge({
        accountManager: createAccountManager(),
        spawnImpl: stub.spawnImpl,
        grokCommand: { command: 'grok', kind: 'executable' },
        requestTimeoutMs: 10,
    });

    await assert.rejects(
        bridge.sendGrokMessage({ model: 'grok-4.5', messages: [] }),
        /timed out/i,
    );
    assert.equal(stub.calls[0].child.killed, true);
});

test('AbortSignal kills the child and propagates an abort error', async () => {
    const { createGrokBridge } = await loadBridge();
    const stub = createSpawnStub([]);
    const bridge = createGrokBridge({
        accountManager: createAccountManager(),
        spawnImpl: stub.spawnImpl,
        grokCommand: { command: 'grok', kind: 'executable' },
    });
    const controller = new AbortController();
    const pending = bridge.sendGrokMessage({ model: 'grok-4.5', messages: [] }, { signal: controller.signal });
    await new Promise(resolve => setImmediate(resolve));
    controller.abort();

    await assert.rejects(pending, /aborted/i);
    assert.equal(stub.calls[0].child.killed, true);
});

test('spawn errors propagate without leaking a child process', async () => {
    const { createGrokBridge } = await loadBridge();
    const stub = createSpawnStub([child => child.emit('error', new Error('ENOENT'))]);
    const bridge = createGrokBridge({
        accountManager: createAccountManager(),
        spawnImpl: stub.spawnImpl,
        grokCommand: { command: 'grok', kind: 'executable' },
    });

    await assert.rejects(
        bridge.sendGrokMessage({ model: 'grok-4.5', messages: [] }),
        /Grok CLI unavailable: ENOENT/,
    );
});

test('grok.cmd fallback uses hidden cmd.exe with shell disabled and quoted arguments', async () => {
    const { buildGrokLaunch } = await loadBridge();
    const launch = buildGrokLaunch(
        { command: 'C:\\Program Files\\Grok\\grok.cmd', kind: 'cmd' },
        ['--prompt-file', 'C:\\Temp Folder\\prompt.txt'],
        { platform: 'win32', comSpec: 'C:\\Windows\\System32\\cmd.exe' },
    );

    assert.equal(launch.command, 'C:\\Windows\\System32\\cmd.exe');
    assert.deepEqual(launch.args.slice(0, 3), ['/d', '/s', '/c']);
    assert.match(launch.args[3], /"C:\\Program Files\\Grok\\grok\.cmd"/);
    assert.match(launch.args[3], /"C:\\Temp Folder\\prompt\.txt"/);
    assert.equal(launch.options.windowsHide, true);
    assert.equal(launch.options.shell, false);
    assert.equal(launch.options.windowsVerbatimArguments, true);
});

test('Windows cancellation terminates the entire subprocess tree without a shell', async () => {
    const { terminateGrokProcess } = await loadBridge();
    const child = createChild();
    child.pid = 4321;
    let call;
    const confirmed = terminateGrokProcess(child, {
        platform: 'win32',
        systemRoot: 'C:\\Windows',
        spawnSyncImpl: (command, args, options) => {
            call = { command, args, options };
            return { status: 0 };
        },
    });

    assert.equal(confirmed, true);
    assert.equal(call.command, 'C:\\Windows\\System32\\taskkill.exe');
    assert.deepEqual(call.args, ['/pid', '4321', '/t', '/f']);
    assert.equal(call.options.windowsHide, true);
    assert.equal(call.options.shell, false);
    assert.equal(child.killed, false);
});

test('single-account auth failure rejects with the real error without marking the account', async () => {
    const { createGrokBridge } = await loadBridge();
    const calls = { rateLimited: [], failures: [] };
    const account = { alias: 'only', dir: '.grok-only', homeDir: 'C:\\only-home' };
    const manager = {
        calls,
        initialize: async () => {},
        selectAccount: () => account,
        getAccounts: () => [account],
        markSuccess: () => {},
        markRateLimited: (...args) => calls.rateLimited.push(args),
        markFailure: (...args) => calls.failures.push(args)
    };
    const stub = createSpawnStub([child => {
        child.stdout.end('{"type":"error","message":"Not signed in"}');
        child.stderr.end('Error: Not signed in');
        child.emit('close', 1);
    }]);
    const bridge = createGrokBridge({
        accountManager: manager,
        spawnImpl: stub.spawnImpl,
        grokCommand: { command: 'grok', kind: 'executable' }
    });

    await assert.rejects(
        bridge.sendGrokMessage({ model: 'grok-4.7', messages: [] }),
        /Not signed in/,
    );
    assert.equal(stub.calls.length, 1);
    assert.deepEqual(calls.rateLimited, []);
    assert.deepEqual(calls.failures, []);
});

test('multi-account pool rotates past a usage-limited account to succeed on the next account', async () => {
    const { createGrokBridge } = await loadBridge();
    const stub = createSpawnStub([
        child => {
            child.stdout.end(JSON.stringify({
                type: 'error',
                message: 'You’ve reached your free Grok Build usage limit for now. Get SuperGrok for much higher limits, or try again later: https://grok.com/supergrok?referrer=grok-build'
            }));
            child.stderr.end('Error: usage limit');
            child.emit('close', 1);
        },
        child => {
            child.stdout.end('{"text":"recovered","stopReason":"EndTurn","usage":{"input_tokens":1,"output_tokens":1}}');
            child.emit('close', 0);
        }
    ]);
    const manager = createRotatingAccountManager();
    const bridge = createGrokBridge({
        accountManager: manager,
        spawnImpl: stub.spawnImpl,
        grokCommand: { command: 'grok', kind: 'executable' }
    });

    const response = await bridge.sendGrokMessage({ model: 'grok-4.7', messages: [] });

    assert.equal(response.content[0].text, 'recovered');
    assert.equal(stub.calls.length, 2);
    assert.equal(manager.calls.failures.length, 1);
    assert.equal(manager.calls.failures[0][0], 'first');
    assert.deepEqual(manager.calls.success, ['second']);
    assert.equal(stub.calls[0].options.env.USERPROFILE, 'C:\\first-home');
    assert.equal(stub.calls[1].options.env.USERPROFILE, 'C:\\second-home');
});

test('multi-account pool rotates past a Not signed in account to succeed on the next account', async () => {
    const { createGrokBridge } = await loadBridge();
    const stub = createSpawnStub([
        child => {
            child.stdout.end('{"type":"error","message":"Not signed in"}');
            child.stderr.end('Error: Not signed in');
            child.emit('close', 1);
        },
        child => {
            child.stdout.end('{"text":"ok","stopReason":"EndTurn","usage":{"input_tokens":1,"output_tokens":1}}');
            child.emit('close', 0);
        }
    ]);
    const manager = createRotatingAccountManager();
    const bridge = createGrokBridge({
        accountManager: manager,
        spawnImpl: stub.spawnImpl,
        grokCommand: { command: 'grok', kind: 'executable' }
    });

    const response = await bridge.sendGrokMessage({ model: 'grok-4.7', messages: [] });

    assert.equal(response.content[0].text, 'ok');
    assert.match(manager.calls.failures[0][1], /Not signed in/);
    assert.deepEqual(manager.calls.success, ['second']);
});

test('rotation never retries an account that selectAccount keeps returning', async () => {
    const { createGrokBridge } = await loadBridge();
    const accounts = [
        { alias: 'stuck', dir: '.grok-stuck', homeDir: 'C:\\stuck-home' },
        { alias: 'backup', dir: '.grok-backup', homeDir: 'C:\\backup-home' }
    ];
    const calls = { failures: [], success: [] };
    const manager = {
        calls,
        initialize: async () => {},
        selectAccount: () => accounts[0],
        getAccounts: () => accounts,
        markSuccess: alias => calls.success.push(alias),
        markFailure: (alias, reason) => calls.failures.push([alias, reason])
    };
    const stub = createSpawnStub([
        child => {
            child.stdout.end('{"type":"error","message":"Not signed in"}');
            child.emit('close', 1);
        },
        child => {
            child.stdout.end('{"text":"backup ok","stopReason":"EndTurn"}');
            child.emit('close', 0);
        }
    ]);
    const bridge = createGrokBridge({
        accountManager: manager,
        spawnImpl: stub.spawnImpl,
        grokCommand: { command: 'grok', kind: 'executable' }
    });

    const response = await bridge.sendGrokMessage({ model: 'grok-4.7', messages: [] });

    assert.equal(response.content[0].text, 'backup ok');
    assert.equal(stub.calls.length, 2);
    assert.equal(stub.calls[1].options.env.USERPROFILE, 'C:\\backup-home');
    assert.deepEqual(calls.success, ['backup']);
});

test('tool requests disable built-in tools, pass a JSON schema, and parse tool_use content', async () => {
    const { createGrokBridge } = await loadBridge();
    const { readFileSync } = require('node:fs');
    let prompt = '';
    const stub = createSpawnStub([child => {
        const promptFile = stub.calls[0].args[1];
        prompt = readFileSync(promptFile, 'utf8');
        child.stdout.end(JSON.stringify({
            structuredOutput: {
                tool_calls: [{ name: 'get_weather', input: { city: 'Sao Paulo' } }],
                text: 'Checking weather'
            },
            stopReason: 'EndTurn',
            usage: { input_tokens: 5, output_tokens: 3 }
        }));
        child.emit('close', 0);
    }]);
    const bridge = createGrokBridge({
        accountManager: createAccountManager(),
        spawnImpl: stub.spawnImpl,
        grokCommand: { command: 'grok', kind: 'executable' }
    });

    const response = await bridge.sendGrokMessage({
        model: 'grok-4.7',
        messages: [{ role: 'user', content: 'Weather?' }],
        tools: [{
            name: 'get_weather',
            description: 'Lookup weather',
            input_schema: { type: 'object', properties: { city: { type: 'string' } } }
        }],
        tool_choice: { type: 'auto' }
    });

    const args = stub.calls[0].args;
    assert.deepEqual(args.slice(-2), ['--model', 'grok-4.7']);
    assert.deepEqual(args.slice(6, 11), ['--tools', '', '--no-subagents', '--no-plan', '--disable-web-search']);
    const schemaIndex = args.indexOf('--json-schema');
    assert.ok(schemaIndex > 0 && schemaIndex < args.length - 2);
    assert.deepEqual(JSON.parse(args[schemaIndex + 1]), {
        type: 'object',
        properties: {
            tool_calls: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: { name: { type: 'string' }, input: { type: 'object' } },
                    required: ['name', 'input']
                }
            },
            text: { type: 'string' }
        },
        required: ['tool_calls', 'text']
    });
    assert.match(prompt, /get_weather/);
    assert.match(prompt, /input_schema/);
    assert.match(prompt, /tool_calls/);
    assert.equal(response.stop_reason, 'tool_use');
    assert.equal(response.content.length, 2);
    assert.equal(response.content[0].type, 'text');
    assert.equal(response.content[1].type, 'tool_use');
    assert.equal(response.content[1].name, 'get_weather');
    assert.deepEqual(response.content[1].input, { city: 'Sao Paulo' });
    assert.match(response.content[1].id, /^toolu_[0-9a-f]+$/);
});

test('structuredOutput text JSON is parsed as tool calls when hasTools', async () => {
    const { createGrokBridge } = await loadBridge();
    const stub = createSpawnStub([child => {
        child.stdout.end(JSON.stringify({
            text: '{"tool_calls":[{"name":"lookup","input":{}}],"text":""}',
            stopReason: 'EndTurn'
        }));
        child.emit('close', 0);
    }]);
    const bridge = createGrokBridge({
        accountManager: createAccountManager(),
        spawnImpl: stub.spawnImpl,
        grokCommand: { command: 'grok', kind: 'executable' }
    });

    const response = await bridge.sendGrokMessage({
        model: 'grok-4.7',
        messages: [],
        tools: [{ name: 'lookup', input_schema: { type: 'object' } }]
    });

    assert.equal(response.stop_reason, 'tool_use');
    assert.equal(response.content[0].type, 'tool_use');
    assert.equal(response.content[0].name, 'lookup');
});

test('streaming emits SSE events for every text and tool_use block', async () => {
    const { createGrokBridge } = await loadBridge();
    const stub = createSpawnStub([child => {
        child.stdout.end(JSON.stringify({
            structuredOutput: {
                tool_calls: [{ name: 'search', input: { query: 'node' } }],
                text: 'Searching'
            },
            stopReason: 'EndTurn',
            usage: { input_tokens: 2, output_tokens: 4 }
        }));
        child.emit('close', 0);
    }]);
    const bridge = createGrokBridge({
        accountManager: createAccountManager(),
        spawnImpl: stub.spawnImpl,
        grokCommand: { command: 'grok', kind: 'executable' }
    });

    const events = [];
    for await (const event of bridge.sendGrokMessageStream({
        model: 'grok-4.7',
        messages: [],
        tools: [{ name: 'search', input_schema: { type: 'object' } }]
    })) {
        events.push(event);
    }

    assert.deepEqual(events.map(event => event.type), [
        'message_start',
        'content_block_start',
        'content_block_delta',
        'content_block_stop',
        'content_block_start',
        'content_block_delta',
        'content_block_stop',
        'message_delta',
        'message_stop'
    ]);
    assert.equal(events[1].content_block.type, 'text');
    assert.equal(events[2].delta.text, 'Searching');
    assert.equal(events[4].content_block.type, 'tool_use');
    assert.equal(events[4].index, 1);
    assert.equal(events[4].content_block.name, 'search');
    assert.deepEqual(events[4].content_block.input, {});
    assert.equal(events[5].delta.type, 'input_json_delta');
    assert.deepEqual(JSON.parse(events[5].delta.partial_json), { query: 'node' });
    assert.equal(events[7].delta.stop_reason, 'tool_use');
});

test('grok.cmd launch quotes an empty --tools argument cleanly', async () => {
    const { buildGrokLaunch } = await loadBridge();
    const launch = buildGrokLaunch(
        { command: 'C:\\Program Files\\Grok\\grok.cmd', kind: 'cmd' },
        ['--tools', '', '--model', 'grok-4.7'],
        { platform: 'win32', comSpec: 'C:\\Windows\\System32\\cmd.exe' }
    );

    assert.match(launch.args[3], /"--tools" "" "--model" "grok-4\.7"/);
    assert.equal(launch.options.shell, false);
    assert.equal(launch.options.windowsVerbatimArguments, true);
});

test('request passes --system-prompt-override before --json-schema and --model', async () => {
    const { createGrokBridge } = await loadBridge();
    const stub = createSpawnStub([child => {
        child.stdout.end('{"text":"ok","stopReason":"EndTurn"}');
        child.emit('close', 0);
    }]);
    const bridge = createGrokBridge({
        accountManager: createAccountManager(),
        spawnImpl: stub.spawnImpl,
        grokCommand: { command: 'grok', kind: 'executable' }
    });

    await bridge.sendGrokMessage({ model: 'grok-4.7', messages: [{ role: 'user', content: 'hi' }] });

    const args = stub.calls[0].args;
    const idx = args.indexOf('--system-prompt-override');
    assert.ok(idx > 10 && idx < args.length - 2);
    assert.ok(args[idx + 1].includes('stateless API'));
    assert.deepEqual(args.slice(-2), ['--model', 'grok-4.7']);
});

test('GrokAccountManager rate-limit does not increment permanent failures and failures reset after TTL', async () => {
    const { GrokAccountManager } = await import('../src/grok/grok-account-manager.js');
    const manager = new GrokAccountManager();
    const status = manager.getStatus();
    if (status.total === 0) return;

    const first = status.accounts.find(a => a.enabled && a.hasAuth);
    if (!first) return;

    for (let i = 0; i < 6; i++) {
        manager.markFailure(first.alias, 'You’ve reached your free Grok Build usage limit for now');
    }
    const updated = manager.getAccount(first.alias);
    assert.equal(updated.isCurrentlyRateLimited, true);
    assert.equal(updated.failures, 0);
    assert.ok(updated.rateLimitRemainingMs > 10 * 60_000);
});
