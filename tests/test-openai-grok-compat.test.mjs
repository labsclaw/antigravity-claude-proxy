import test from 'node:test';
import assert from 'node:assert/strict';
import {
    openAIToAnthropicRequest,
    anthropicToOpenAIResponse,
    anthropicEventToOpenAIChunks
} from '../src/format/openai-grok-compat.js';

test('converts OpenAI chat input to Anthropic request shape', () => {
    const request = openAIToAnthropicRequest({
        model: 'grok-4.5-build-free',
        messages: [
            { role: 'system', content: 'Be concise.' },
            { role: 'user', content: 'Hello' }
        ],
        max_tokens: 32,
        stream: false
    });

    assert.equal(request.model, 'grok-4.5-build-free');
    assert.equal(request.system, 'Be concise.');
    assert.deepEqual(request.messages, [{ role: 'user', content: 'Hello' }]);
    assert.equal(request.max_tokens, 32);
    assert.equal(request.stream, false);
});

test('converts Anthropic response to OpenAI chat completion', () => {
    const response = anthropicToOpenAIResponse({
        id: 'msg_123',
        model: 'grok-4.5-build-free',
        content: [{ type: 'text', text: 'Hello back' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 4, output_tokens: 2 }
    }, 'grok-4.5-build-free');

    assert.equal(response.id, 'chatcmpl_123');
    assert.equal(response.object, 'chat.completion');
    assert.equal(response.choices[0].message.content, 'Hello back');
    assert.equal(response.choices[0].finish_reason, 'stop');
    assert.deepEqual(response.usage, { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 });
});

test('converts Anthropic text stream events to OpenAI chunks', () => {
    const context = { id: 'chatcmpl_test', model: 'grok-4.5-build-free', created: 1 };
    const start = anthropicEventToOpenAIChunks({ type: 'message_start' }, context);
    const text = anthropicEventToOpenAIChunks({
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: 'Hi' }
    }, context);
    const finish = anthropicEventToOpenAIChunks({
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' }
    }, context);

    assert.equal(start[0].choices[0].delta.role, 'assistant');
    assert.equal(text[0].choices[0].delta.content, 'Hi');
    assert.equal(finish[0].choices[0].finish_reason, 'stop');
});

test('converts Anthropic tool_use blocks to OpenAI tool_calls', () => {
    const response = anthropicToOpenAIResponse({
        id: 'msg_tool',
        model: 'grok-4.7',
        content: [
            { type: 'text', text: 'One moment' },
            { type: 'tool_use', id: 'toolu_abc', name: 'get_weather', input: { city: 'SP' } }
        ],
        stop_reason: 'tool_use',
        usage: { input_tokens: 2, output_tokens: 1 }
    }, 'grok-4.7');

    const message = response.choices[0].message;
    assert.equal(response.choices[0].finish_reason, 'tool_calls');
    assert.equal(message.content, 'One moment');
    assert.deepEqual(message.tool_calls, [{
        id: 'toolu_abc',
        type: 'function',
        function: { name: 'get_weather', arguments: '{"city":"SP"}' }
    }]);
});

test('tool-only responses use null content in OpenAI format', () => {
    const response = anthropicToOpenAIResponse({
        id: 'msg_tool_only',
        model: 'grok-4.7',
        content: [{ type: 'tool_use', id: 'toolu_xyz', name: 'lookup', input: {} }],
        stop_reason: 'tool_use'
    }, 'grok-4.7');

    assert.equal(response.choices[0].message.content, null);
    assert.equal(response.choices[0].message.tool_calls[0].function.arguments, '{}');
});

test('converts Anthropic tool_use stream events to OpenAI tool_calls chunks', () => {
    const context = { id: 'chatcmpl_tool', model: 'grok-4.7', created: 1 };
    const start = anthropicEventToOpenAIChunks({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'toolu_abc', name: 'get_weather', input: {} }
    }, context);
    const delta = anthropicEventToOpenAIChunks({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"city":"SP"}' }
    }, context);
    const finish = anthropicEventToOpenAIChunks({
        type: 'message_delta',
        delta: { stop_reason: 'tool_use' }
    }, context);

    assert.deepEqual(start[0].choices[0].delta.tool_calls, [{
        index: 0,
        id: 'toolu_abc',
        type: 'function',
        function: { name: 'get_weather', arguments: '' }
    }]);
    assert.deepEqual(delta[0].choices[0].delta.tool_calls, [{
        index: 0,
        function: { arguments: '{"city":"SP"}' }
    }]);
    assert.equal(finish[0].choices[0].finish_reason, 'tool_calls');
});
