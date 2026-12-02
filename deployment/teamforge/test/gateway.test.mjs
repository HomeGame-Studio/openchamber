import test from 'node:test';
import assert from 'node:assert/strict';
import { streamComplete } from '../lib/gateway.mjs';

test('streams Gateway deltas and preserves the stop reason', async () => {
  const originalKey = process.env.AI_GATEWAY_API_KEY;
  const originalFetch = globalThis.fetch;
  process.env.AI_GATEWAY_API_KEY = 'test-key';
  let request;
  globalThis.fetch = async (_url, options) => {
    request = JSON.parse(options.body);
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"model":"test/model","choices":[{"delta":{"content":"Hello"},"finish_reason":null}]}\n\n'));
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":" world"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
      controller.close();
    } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  try {
    const deltas = [];
    const result = await streamComplete({ model: 'test/model', messages: [{ role: 'user', content: 'Hi' }] }, (delta) => deltas.push(delta));
    assert.equal(request.stream, true);
    assert.equal(request.max_tokens, 8000);
    assert.deepEqual(deltas, ['Hello', ' world']);
    assert.equal(result.message, 'Hello world');
    assert.equal(result.finish_reason, 'stop');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.AI_GATEWAY_API_KEY;
    else process.env.AI_GATEWAY_API_KEY = originalKey;
  }
});

test('returns at DONE even when the upstream connection stays open', async () => {
  const originalKey = process.env.AI_GATEWAY_API_KEY;
  const originalFetch = globalThis.fetch;
  process.env.AI_GATEWAY_API_KEY = 'test-key';
  let cancelled = false;
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')); },
    cancel() { cancelled = true; },
  }));
  try {
    const result = await streamComplete({ model: 'test/model', messages: [] });
    assert.equal(result.message, 'Done');
    assert.equal(cancelled, true);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.AI_GATEWAY_API_KEY;
    else process.env.AI_GATEWAY_API_KEY = originalKey;
  }
});

test('rejects a Gateway stream that closes without DONE', async () => {
  const originalKey = process.env.AI_GATEWAY_API_KEY;
  const originalFetch = globalThis.fetch;
  process.env.AI_GATEWAY_API_KEY = 'test-key';
  globalThis.fetch = async () => new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n', { status: 200 });
  try {
    await assert.rejects(streamComplete({ model: 'test/model', messages: [] }), /before a complete reply/);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.AI_GATEWAY_API_KEY;
    else process.env.AI_GATEWAY_API_KEY = originalKey;
  }
});
