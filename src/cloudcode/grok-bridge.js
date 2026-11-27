/**
 * Anthropic-compatible bridge to the Grok CLI.
 */
import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from 'child_process';
import crypto from 'crypto';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { delimiter, join, win32 } from 'path';
import { GrokAccountManager } from '../grok/grok-account-manager.js';
import { logger } from '../utils/logger.js';

const DEFAULT_HEALTH_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const GROK_BIN_DIR = join(homedir(), '.grok', 'bin');

const TOOL_CALL_JSON_SCHEMA = {
    type: 'object',
    properties: {
        tool_calls: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    name: { type: 'string' },
                    input: { type: 'object' }
                },
                required: ['name', 'input']
            }
        },
        text: { type: 'string' }
    },
    required: ['tool_calls', 'text']
};

const RATE_LIMIT_MARKERS = [
    'rate limit', 'rate-limit', '429', 'too many requests',
    'usage limit', 'quota', 'try again later', 'capacity'
];
const AUTH_FAILURE_MARKERS = ['not signed in', 'unauthorized', 'login required', 'authentication'];
const GROK_SYSTEM_PROMPT_OVERRIDE = 'You are a stateless API completion backend. Follow ONLY the caller instructions, conversation messages, and declared tool schemas in the prompt. Never reference built-in Grok CLI tools, sessions, or local prompt files.';

function safeJsonStringify(value) {
    try { return JSON.stringify(value) ?? 'null'; } catch { return String(value); }
}

function isAuthFailure(error) {
    const message = String(error?.message || '').toLowerCase();
    return AUTH_FAILURE_MARKERS.some(marker => message.includes(marker));
}

function findOnPath(fileName, env, existsSyncImpl) {
    for (const directory of (env.PATH || '').split(delimiter).filter(Boolean)) {
        const candidate = join(directory.replace(/^"|"$/g, ''), fileName);
        if (existsSyncImpl(candidate)) return candidate;
    }
    return null;
}

export function resolveGrokCommand({
    platform = process.platform,
    homeDir = homedir(),
    env = process.env,
    existsSyncImpl = existsSync
} = {}) {
    const binDir = join(homeDir, '.grok', 'bin');
    if (platform === 'win32') {
        const preferredExe = join(binDir, 'grok.exe');
        if (existsSyncImpl(preferredExe)) return { command: preferredExe, kind: 'executable' };
        const preferredCmd = join(binDir, 'grok.cmd');
        if (existsSyncImpl(preferredCmd)) return { command: preferredCmd, kind: 'cmd' };
        const pathExe = findOnPath('grok.exe', env, existsSyncImpl);
        if (pathExe) return { command: pathExe, kind: 'executable' };
        const pathCmd = findOnPath('grok.cmd', env, existsSyncImpl);
        if (pathCmd) return { command: pathCmd, kind: 'cmd' };
    } else {
        const preferred = join(binDir, 'grok');
        if (existsSyncImpl(preferred)) return { command: preferred, kind: 'executable' };
    }
    return { command: 'grok', kind: 'executable' };
}

function quoteCmdToken(value) {
    const token = String(value);
    if (/\r|\n|\0/.test(token)) throw new Error('Invalid newline in Grok CLI argument');
    return `"${token.replace(/%/g, '%%').replace(/"/g, '""')}"`;
}

export function buildGrokLaunch(commandSpec, args, {
    platform = process.platform,
    comSpec = process.env.ComSpec || 'cmd.exe'
} = {}) {
    const options = { shell: false, windowsHide: platform === 'win32' };
    if (platform === 'win32' && commandSpec.kind === 'cmd') {
        const commandLine = [commandSpec.command, ...args].map(quoteCmdToken).join(' ');
        return {
            command: comSpec,
            args: ['/d', '/s', '/c', commandLine],
            options: { ...options, windowsVerbatimArguments: true }
        };
    }
    return { command: commandSpec.command, args, options };
}

function buildEnv(homeDir, baseEnv) {
    const currentPath = baseEnv.PATH || '';
    const fullPath = currentPath.includes(GROK_BIN_DIR)
        ? currentPath
        : `${GROK_BIN_DIR}${delimiter}${currentPath}`;
    return {
        ...baseEnv,
        PATH: fullPath,
        USERPROFILE: homeDir,
        HOME: homeDir,
        GROK_MEMORY: '0',
        GROK_SUBAGENTS: '0'
    };
}

export function spawnGrokProcess(args, {
    homeDir,
    stdio = ['ignore', 'pipe', 'pipe'],
    spawnImpl = nodeSpawn,
    platform = process.platform,
    grokCommand = resolveGrokCommand({ platform }),
    comSpec = process.env.ComSpec || 'cmd.exe',
    baseEnv = process.env
} = {}) {
    const launch = buildGrokLaunch(grokCommand, args, { platform, comSpec });
    return spawnImpl(launch.command, launch.args, {
        ...launch.options,
        stdio,
        env: buildEnv(homeDir, baseEnv)
    });
}

export function terminateGrokProcess(child, {
    platform = process.platform,
    spawnSyncImpl = nodeSpawnSync,
    systemRoot = process.env.SystemRoot || 'C:\\Windows'
} = {}) {
    if (platform === 'win32' && Number.isInteger(child.pid)) {
        const taskkill = win32.join(systemRoot, 'System32', 'taskkill.exe');
        const result = spawnSyncImpl(taskkill, ['/pid', String(child.pid), '/t', '/f'], {
            stdio: 'ignore',
            shell: false,
            windowsHide: true
        });
        if (!result.error && result.status === 0) return true;
    }
    try { child.kill(); } catch { /* process already exited */ }
    return false;
}

function buildGrokPrompt(anthropicRequest, { hasTools } = {}) {
    const { messages, system } = anthropicRequest;
    let prompt = '';
    if (system) {
        if (typeof system === 'string') prompt += `${system}\n\n`;
        else if (Array.isArray(system)) {
            prompt += `${system.map(block => block.text || '').filter(Boolean).join('\n')}\n\n`;
        }
    }
    for (const message of messages || []) {
        const role = message.role === 'assistant' ? 'Assistant' : 'Human';
        if (typeof message.content === 'string') {
            prompt += `\n\n${role}: ${message.content}`;
        } else if (Array.isArray(message.content)) {
            for (const block of message.content) {
                if (block.type === 'text') {
                    prompt += `\n\n${role}: ${block.text}`;
                } else if (block.type === 'tool_use') {
                    prompt += `\n\n${role}: [Tool use id=${block.id || ''} name=${block.name || ''} input=${safeJsonStringify(block.input ?? {})}]`;
                } else if (block.type === 'tool_result') {
                    prompt += `\n\n${role}: [Tool result tool_use_id=${block.tool_use_id || ''} is_error=${Boolean(block.is_error)} content=${safeJsonStringify(block.content)}]`;
                }
            }
        }
    }
    if (hasTools) {
        const tools = (anthropicRequest.tools || []).map(tool => ({
            name: tool?.name,
            description: tool?.description,
            input_schema: tool?.input_schema
        }));
        const choice = anthropicRequest.tool_choice;
        let constraint = 'auto';
        if (choice?.type === 'any') constraint = 'any (call at least one tool)';
        else if (choice?.type === 'tool' && choice.name) constraint = `tool:${choice.name}`;
        prompt += `\n\nTools available (selection: ${constraint}):\n${safeJsonStringify(tools)}`;
        prompt += '\nRespond ONLY with a JSON object matching {"tool_calls":[{"name":"<tool name>","input":{...}}],"text":"..."}. ';
        prompt += 'When calling tools, populate tool_calls (use text for a brief status or ""). ';
        prompt += 'When no tool call is needed, return "tool_calls": [] with the final answer in text. ';
        prompt += 'Use ONLY exact parameter names from each tool input_schema and never call unlisted tools.';
    }
    return `${prompt}\n\nAssistant:`;
}

function parseGrokResponse(grokJson, model, { hasTools } = {}) {
    let stopReason = 'end_turn';
    if (grokJson.stopReason === 'max_tokens' || grokJson.stopReason === 'MAX_TOKENS') {
        stopReason = 'max_tokens';
    } else if (grokJson.stopReason === 'tool_use' || grokJson.stopReason === 'TOOL_USE') {
        stopReason = 'tool_use';
    }

    let structured = grokJson.structuredOutput;
    if (!structured && hasTools && typeof grokJson.text === 'string') {
        try {
            const parsedText = JSON.parse(grokJson.text);
            if (parsedText && typeof parsedText === 'object') structured = parsedText;
        } catch { /* plain text response */ }
    }

    let content;
    if (hasTools && Array.isArray(structured?.tool_calls) && structured.tool_calls.length > 0) {
        content = [];
        if (typeof structured.text === 'string' && structured.text) {
            content.push({ type: 'text', text: structured.text });
        }
        for (const call of structured.tool_calls) {
            if (!call?.name) continue;
            content.push({
                type: 'tool_use',
                id: `toolu_${crypto.randomBytes(12).toString('hex')}`,
                name: call.name,
                input: call.input && typeof call.input === 'object' ? call.input : {}
            });
        }
        stopReason = 'tool_use';
    } else {
        const text = typeof structured?.text === 'string' ? structured.text : (grokJson.text || '');
        content = [{ type: 'text', text }];
    }

    return {
        id: `msg_${crypto.randomBytes(16).toString('hex')}`,
        type: 'message',
        role: 'assistant',
        content,
        model,
        stop_reason: stopReason,
        stop_sequence: null,
        usage: {
            input_tokens: grokJson.usage?.input_tokens || 0,
            output_tokens: grokJson.usage?.output_tokens || 0
        }
    };
}

function isRateLimited(code, stderr, json, stdout) {
    if (code === 0) return false;
    const lower = [stderr, json?.message, stdout].filter(Boolean).join(' ').toLowerCase();
    if (RATE_LIMIT_MARKERS.some(marker => lower.includes(marker))) return true;
    if (code === 1 && json?.stopReason === 'Cancelled') return false;
    return false;
}

function writePromptFile(prompt) {
    const directory = join(tmpdir(), 'grok-bridge');
    mkdirSync(directory, { recursive: true });
    const filePath = join(directory, `prompt-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.txt`);
    writeFileSync(filePath, prompt, 'utf-8');
    return filePath;
}

function createTimeoutError(timeoutMs) {
    const error = new Error(`Grok CLI request timed out after ${timeoutMs}ms`);
    error.code = 'ETIMEDOUT';
    return error;
}

function createAbortError() {
    const error = new Error('Grok CLI request aborted');
    error.name = 'AbortError';
    error.code = 'ABORT_ERR';
    return error;
}

export function createGrokBridge({
    accountManager = new GrokAccountManager(),
    spawnImpl = nodeSpawn,
    platform = process.platform,
    grokCommand = resolveGrokCommand({ platform }),
    comSpec = process.env.ComSpec || 'cmd.exe',
    baseEnv = process.env,
    terminateProcess = child => terminateGrokProcess(child, { platform }),
    healthTimeoutMs = DEFAULT_HEALTH_TIMEOUT_MS,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS
} = {}) {
    function runGrok(args, account, { signal, timeoutMs, stdio = ['ignore', 'pipe', 'pipe'] } = {}) {
        if (signal?.aborted) return Promise.reject(createAbortError());
        const child = spawnGrokProcess(args, {
            homeDir: account.homeDir,
            stdio,
            spawnImpl,
            platform,
            grokCommand,
            comSpec,
            baseEnv
        });

        return new Promise((resolve, reject) => {
            let stdout = '';
            let stderr = '';
            let settled = false;
            let terminationError = null;
            let terminationGraceTimer = null;
            const finish = (callback, value) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                clearTimeout(terminationGraceTimer);
                signal?.removeEventListener('abort', onAbort);
                child.stdout?.destroy();
                child.stderr?.destroy();
                child.unref?.();
                callback(value);
            };
            const terminate = error => {
                terminationError = error;
                const treeTerminated = terminateProcess(child);
                if (treeTerminated) {
                    finish(reject, error);
                    return;
                }
                terminationGraceTimer = setTimeout(() => finish(reject, error), 2_000);
            };
            const onAbort = () => terminate(createAbortError());
            const timer = setTimeout(() => terminate(createTimeoutError(timeoutMs)), timeoutMs);

            child.stdout?.on('data', data => { stdout += data.toString(); });
            child.stderr?.on('data', data => { stderr += data.toString(); });
            child.on('error', error => finish(reject, new Error(`Grok CLI unavailable: ${error.message}`)));
            child.on('close', (code, childSignal) => {
                if (terminationError) {
                    finish(reject, terminationError);
                    return;
                }
                finish(resolve, { code, signal: childSignal, stdout, stderr });
            });
            signal?.addEventListener('abort', onAbort, { once: true });
        });
    }

    async function checkGrokAvailable({ signal } = {}) {
        await accountManager.initialize();
        const account = accountManager.selectAccount();
        if (!account) return false;
        try {
            const result = await runGrok(['--version'], account, {
                signal,
                timeoutMs: healthTimeoutMs,
                stdio: ['ignore', 'ignore', 'ignore']
            });
            return result.code === 0;
        } catch {
            return false;
        }
    }

    async function runRequest(account, prompt, model, { signal, hasTools } = {}) {
        const promptFile = writePromptFile(prompt);
        try {
            const args = [
                '--prompt-file', promptFile,
                '--output-format', 'json',
                '--max-turns', '1',
                '--tools', '',
                '--no-subagents',
                '--no-plan',
                '--disable-web-search',
                '--system-prompt-override', GROK_SYSTEM_PROMPT_OVERRIDE
            ];
            if (hasTools) args.push('--json-schema', JSON.stringify(TOOL_CALL_JSON_SCHEMA));
            args.push('--model', model);
            const result = await runGrok(args, account, { signal, timeoutMs: requestTimeoutMs });
            const jsonMatch = result.stdout.match(/\{[\s\S]*\}/);
            let parsed = null;
            if (jsonMatch) {
                try { parsed = JSON.parse(jsonMatch[0]); } catch { /* invalid JSON handled below */ }
            }
            if (isRateLimited(result.code, result.stderr, parsed, result.stdout)) {
                throw Object.assign(new Error('Rate limited'), { rateLimited: true });
            }
            if (result.code !== 0) {
                const output = parsed?.message || result.stderr.trim() || result.stdout.trim() || `exit code ${result.code}`;
                throw new Error(`Grok CLI failed: ${output.substring(0, 500)}`);
            }
            if (!parsed) {
                const output = result.stdout.substring(0, 200) || result.stderr.substring(0, 200);
                throw new Error(`Grok CLI returned no valid JSON. Output: ${output}`);
            }
            return parseGrokResponse(parsed, model, { hasTools });
        } finally {
            try { unlinkSync(promptFile); } catch { /* already removed */ }
        }
    }

    async function sendGrokMessage(anthropicRequest, options = {}) {
        const model = anthropicRequest.model || 'grok-4.7';
        const hasTools = Array.isArray(anthropicRequest.tools)
            && anthropicRequest.tools.length > 0
            && anthropicRequest.tool_choice?.type !== 'none';
        const prompt = buildGrokPrompt(anthropicRequest, { hasTools });
        await accountManager.initialize();
        const accounts = accountManager.getAccounts() || [];
        const maxAttempts = Math.max(1, accounts.length || 1);
        const triedAliases = new Set();
        let lastError = null;

        const isUntried = candidate => candidate
            && candidate.enabled !== false
            && !triedAliases.has(candidate.alias)
            && candidate.hasAuth !== false
            && !candidate.isCurrentlyRateLimited;

        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            let account = accountManager.selectAccount();
            if (!isUntried(account)) {
                const fallback = accounts.find(isUntried);
                if (!fallback) break;
                account = {
                    ...fallback,
                    homeDir: fallback.homeDir || accountManager.getHomeDir?.(fallback.alias)
                };
            }
            triedAliases.add(account.alias);
            logger.debug(`[GrokBridge] Try ${attempt + 1}/${maxAttempts} account=${account.alias}`);
            try {
                const response = await runRequest(account, prompt, model, { hasTools, signal: options.signal });
                accountManager.markSuccess(account.alias);
                return response;
            } catch (error) {
                if (error.name === 'AbortError' || error.code === 'ETIMEDOUT') throw error;
                lastError = error;
                const hasUntriedAccounts = accounts.some(isUntried);
                if (error.rateLimited || (hasUntriedAccounts && attempt < maxAttempts - 1)) {
                    const reason = error.rateLimited ? 'Rate limited' : error.message;
                    if (typeof accountManager.markFailure === 'function') {
                        accountManager.markFailure(account.alias, reason);
                    } else {
                        accountManager.markRateLimited?.(account.alias, reason);
                    }
                    logger.warn(`[GrokBridge] Account ${account.alias} failed (${reason}), trying next${isAuthFailure(error) ? ' [auth]' : ''}`);
                    continue;
                }
                throw error;
            }
        }
        if (lastError) throw lastError;
        throw new Error(`All Grok accounts are rate-limited after ${maxAttempts} attempts`);
    }

    async function* sendGrokMessageStream(anthropicRequest, options = {}) {
        const model = anthropicRequest.model || 'grok-4.7';
        const response = await sendGrokMessage(anthropicRequest, options);
        yield {
            type: 'message_start',
            message: {
                id: response.id,
                type: 'message',
                role: 'assistant',
                content: [],
                model,
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: response.usage.input_tokens, output_tokens: 0 }
            }
        };
        let index = 0;
        for (const block of response.content) {
            if (block.type === 'text') {
                yield { type: 'content_block_start', index, content_block: { type: 'text', text: '' } };
                if (block.text) {
                    yield { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } };
                }
            } else if (block.type === 'tool_use') {
                yield {
                    type: 'content_block_start',
                    index,
                    content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} }
                };
                yield {
                    type: 'content_block_delta',
                    index,
                    delta: { type: 'input_json_delta', partial_json: safeJsonStringify(block.input || {}) }
                };
            } else {
                continue;
            }
            yield { type: 'content_block_stop', index };
            index += 1;
        }
        yield {
            type: 'message_delta',
            delta: { stop_reason: response.stop_reason || 'end_turn', stop_sequence: null },
            usage: { output_tokens: response.usage.output_tokens }
        };
        yield { type: 'message_stop' };
    }

    return { checkGrokAvailable, sendGrokMessage, sendGrokMessageStream };
}

export const accountManager = new GrokAccountManager();
const defaultBridge = createGrokBridge({ accountManager });
export const checkGrokAvailable = defaultBridge.checkGrokAvailable;
export const sendGrokMessage = defaultBridge.sendGrokMessage;
export const sendGrokMessageStream = defaultBridge.sendGrokMessageStream;
