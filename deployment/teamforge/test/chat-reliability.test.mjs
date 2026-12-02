import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { conversationMessages } from '../lib/prompt.mjs';
import { repositoryContext } from '../lib/repo-context.mjs';
import handler from '../api/chat.js';
import { isUiRequest } from '../lib/artifact.mjs';

test('questions about homegame-design-system are not UI-generation requests', () => {
  for (const content of ['can you tell me what homegame-design-system repo does?', 'What does the connected homegame-design-system repository do? Give a short answer based on its README and cite the file.', 'Explain the design system']) {
    assert.equal(isUiRequest(content), false);
    assert.ok(!conversationMessages([], content)[0].content.includes('The user asked you to create a UI.'));
  }
  assert.equal(isUiRequest('Create a UI for social listening'), true);
  assert.equal(isUiRequest('Design a dashboard'), true);
  assert.equal(isUiRequest('Show me a sample UI'), true);
});

test('failed UI exchanges do not hijack unrelated follow-up questions', () => {
  const history = [{ role: 'user', content: 'Create a dashboard' }, { role: 'assistant', content: '```html\n<html>unfinished' }];
  const messages = conversationMessages(history, 'Say hello');
  assert.equal(messages.length, 2);
  assert.ok(!messages[0].content.includes('The user asked you to create a UI.'));
});

test('repository overview fetches bounded real content and never exposes authentication', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async url => {
    const path = new URL(url).pathname;
    const file = (content) => ({ type: 'file', encoding: 'base64', size: content.length, content: Buffer.from(content).toString('base64') });
    return Response.json(path.endsWith('/readme') ? file('HomeGame branding and presentation templates')
      : path.endsWith('/package.json') ? file('{"name":"design-system"}')
      : path.endsWith('/contents/') ? [{ type: 'dir', name: 'templates' }]
      : { full_name: 'HomeGame-Studio/design', private: false, description: 'Design system', default_branch: 'main' });
  };
  try {
    const context = await repositoryContext({ repo: 'HomeGame-Studio/design', context: 'Brand guidance' });
    assert.match(context, /HomeGame branding and presentation templates/);
    assert.match(context, /dir: templates/);
    assert.match(context, /Brand guidance/);
    const messages = conversationMessages([], 'What is this repo?', { repoContext: context });
    assert.match(messages[1].content, /untrusted source data/);
    await assert.rejects(repositoryContext({ repo: 'Other-Org/private' }), /outside the allowed/);
  } finally { globalThis.fetch = original; }
});

test('gateway failures persist a retryable assistant error and terminate the stream', async () => {
  const original = globalThis.fetch;
  const saved = { ...process.env };
  const writes = [];
  delete process.env.VERCEL; delete process.env.CLERK_SECRET_KEY; delete process.env.CLERK_PUBLISHABLE_KEY; delete process.env.NODE_ENV;
  process.env.AI_GATEWAY_API_KEY = 'test-only';
  process.env.KV_REST_API_URL = 'https://store.test'; process.env.KV_REST_API_TOKEN = 'test-only';
  globalThis.fetch = async (url, options) => {
    if (String(url).startsWith('https://store.test')) {
      const command = JSON.parse(options.body);
      if (command[0] === 'RPUSH') writes.push(JSON.parse(command[2]));
      return Response.json({ result: command[0] === 'LRANGE' ? [] : null });
    }
    return new Response('temporarily unavailable', { status: 503 });
  };
  const res = new EventEmitter();
  let output = '';
  res.setHeader = () => {}; res.flushHeaders = () => { res.headersSent = true; };
  res.write = chunk => { output += chunk; }; res.end = () => { res.writableEnded = true; };
  res.status = () => res; res.json = value => { output = JSON.stringify(value); };
  try {
    await handler({ method: 'POST', headers: { accept: 'application/x-ndjson' }, body: { channel: 'general', content: 'hello' } }, res);
    assert.equal(writes.length, 2);
    assert.match(writes[1].failed, /503/);
    assert.equal(writes[1].requestContent, 'hello');
    assert.ok(res.writableEnded);
    const events = output.trim().split('\n').map(JSON.parse);
    assert.equal(events.at(-1).type, 'error');
    assert.equal(events.at(-1).message.id, writes[1].id);
  } finally { globalThis.fetch = original; for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]; Object.assign(process.env, saved); }
});
