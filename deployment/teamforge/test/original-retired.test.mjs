import test from 'node:test';
import assert from 'node:assert/strict';
import config from '../api/config.js';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';

for (const endpoint of ['chat', 'messages', 'channel-access', 'repo', 'run', 'attachment']) {
  for (const path of [`../api/${endpoint}.js`, `../../../api/${endpoint}.js`]) test(`${path} is retired for every method without reading request data or calling services`, async () => {
    const { default: handler } = await import(path);
    const original = globalThis.fetch;
    globalThis.fetch = () => { throw new Error('Retired endpoints must not contact a service'); };
    try {
      for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
        let code; let body; const headers = {};
        const request = new Proxy({ method }, { get() { throw new Error('Retired endpoints must not authorize, parse inputs or inspect data'); } });
        const response = { setHeader(name, value) { headers[name] = value; }, status(value) { code = value; return this; }, json(value) { body = value; return this; } };
        await handler(request, response);
        assert.equal(code, 410); assert.equal(headers['cache-control'], 'no-store');
        assert.deepEqual(body, { code: 'original_teamforge_retired', error: 'Original Teamforge is no longer available. Open the collaboration workspace.', workspace: '/collaborate.html' });
      }
    } finally { globalThis.fetch = original; }
  });
}

test('public config exposes only the Clerk publishable key', () => {
  let code; let body;
  config({}, { setHeader() {}, status(value) { code = value; return this; }, json(value) { body = value; } });
  assert.equal(code, 200); assert.deepEqual(Object.keys(body), ['clerkPublishableKey']);
});


test('local server matches production retirement, public config and collaboration root', { timeout: 10000 }, async t => {
  const reservation = http.createServer();
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../server.mjs', import.meta.url))], {
    env: { PATH: process.env.PATH, HOST: '127.0.0.1', PORT: String(port), NODE_ENV: 'test' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => { if (child.exitCode === null) { child.kill('SIGTERM'); await once(child, 'exit'); } });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => { if (String(chunk).includes('Teamforge running at')) resolve(); });
    child.once('exit', code => reject(new Error(`Local server exited: ${code}`)));
    child.once('error', reject);
  });
  const base = `http://127.0.0.1:${port}`;
  for (const endpoint of ['chat', 'messages', 'channel-access', 'repo', 'run', 'attachment']) {
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
      const options = { method };
      if (method === 'POST' || method === 'PUT') options.body = 'not even JSON';
      const response = await fetch(`${base}/api/${endpoint}?channel=private`, options);
      assert.equal(response.status, 410, `${method} ${endpoint}`);
      assert.equal((await response.json()).code, 'original_teamforge_retired');
    }
  }
  const config = await fetch(base + '/api/config');
  assert.equal(config.status, 200); assert.deepEqual(Object.keys(await config.json()), ['clerkPublishableKey']);
  const root = await fetch(base + '/');
  assert.equal(root.status, 200); const html = await root.text();
  assert.match(html, /src="\/collaborate.js"/); assert.doesNotMatch(html, /Original Teamforge|src="\/app.js"/);
  const former = await fetch(base + '/index.html');
  assert.match(await former.text(), /location.replace\('\/collaborate.html'/);
});
