import test from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import { githubConnection } from '../../../../../deployment/teamforge/public/collaborate-github.js';

test('fragmented GitHub device authorization reconnects and resumes the saved form', async t => {
  const window = new Window(); const document = globalThis.document; const fetch = globalThis.fetch;
  globalThis.document = window.document;
  let connected = false; let resumed = 0;
  globalThis.fetch = async (url, options) => {
    assert.equal(url, '/api/github'); assert.equal(options.headers.authorization, 'Bearer test-only-session');
    if (options.method === 'GET') return Response.json({ connected, method: 'cli', login: connected ? 'owner' : undefined });
    assert.equal(options.method, 'POST'); connected = true;
    const bytes = new TextEncoder().encode('{"type":"device","code":"ABCD-EFGH"}\n{"type":"complete","login":"owner"}\n');
    return new Response(new ReadableStream({ start(controller) { controller.enqueue(bytes.slice(0, 13)); controller.enqueue(bytes.slice(13, 42)); controller.enqueue(bytes.slice(42)); controller.close(); } }));
  };
  t.after(() => { globalThis.document = document; globalThis.fetch = fetch; return window.happyDOM.close(); });
  const container = window.document.createElement('div');
  const panel = githubConnection(container, async () => 'test-only-session', () => { resumed++; });
  await panel.start();
  assert.equal(resumed, 1); assert.match(container.textContent, /GitHub connected as owner/);
  assert.equal(container.querySelector('button').textContent, 'Disconnect GitHub');
  assert.ok(!container.innerHTML.includes('test-only-session')); panel.close();
});
