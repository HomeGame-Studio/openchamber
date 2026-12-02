import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';
import net from 'node:net';

// Runs the actual pinned, patched server, with a real isolated SQLite database.
// No model credentials are provided: directory changes must not invoke a model.
test('quiet moves preserve pending human messages, attachments, children, and IDs without inference', { timeout: 90000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'teamforge-quiet-move-'));
  const source = path.join(root, 'a'); const target = path.join(root, 'b');
  await mkdir(source); await mkdir(target);
  for (const directory of [source, target]) execFileSync('git', ['init', directory], { stdio: 'ignore' });
  const listener = net.createServer(); listener.listen(0, '127.0.0.1'); await once(listener, 'listening');
  const port = listener.address().port; await new Promise(resolve => listener.close(resolve));
  const password = randomBytes(24).toString('hex');
  const child = spawn(process.execPath, [path.resolve('packages/web/build/opencode-server/serve.mjs'), 'serve', '--hostname', '127.0.0.1', '--port', String(port)], {
    cwd: source, env: { ...process.env, HOME: root, XDG_DATA_HOME: path.join(root, 'data'), XDG_CONFIG_HOME: path.join(root, 'config'), XDG_CACHE_HOME: path.join(root, 'cache'), OPENCODE_CONFIG_DIR: path.join(root, 'config'), OPENCODE_DB: path.join(root, 'chat.db'), OPENCODE_PASSWORD: password, OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_FFF: '1', TEAMFORGE_QUIET_SESSION_MOVE: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let diagnostic = ''; child.stdout.on('data', chunk => { diagnostic += chunk; }); child.stderr.on('data', chunk => { diagnostic += chunk; });
  t.after(async () => { child.kill('SIGTERM'); await Promise.race([once(child, 'exit'), delay(3000)]); if (child.exitCode === null) child.kill('SIGKILL'); await rm(root, { recursive: true, force: true }); });
  const request = async (url, body) => {
    const response = await fetch(`http://127.0.0.1:${port}/api${url}`, { method: body ? 'POST' : 'GET', headers: { authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64'), 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000) });
    assert.ok(response.ok, `${url}: ${response.status}`);
    return response.status === 204 ? null : response.json();
  };
  let ready = false;
  for (let i = 0; i < 100; i++) { if (child.exitCode !== null) throw new Error('Bundled server exited: ' + diagnostic.slice(-2500).replaceAll(password, '[redacted]')); try { await request('/info'); ready = true; break; } catch {} await delay(200); }
  assert.ok(ready, 'Bundled server becomes ready: '+diagnostic.slice(-2500).replaceAll(password,'[redacted]'));
  const created = await request('/session', { title: 'quiet move', agent: 'build', location: { directory: source } });
  const id = (created.data || created).id;
  const childCreated = await request('/session', { title: 'child', parentID: id, agent: 'build', location: { directory: source } });
  const childId = (childCreated.data || childCreated).id;
  await request(`/session/${id}/prompt`, { text: 'Human-only context', files: [{ name: 'brief.txt', uri: 'data:text/plain;base64,VEVTVA==' }], metadata: { teamforgeHuman: true }, resume: false });
  const before = await request(`/session/${id}/inbox`);
  assert.ok(JSON.stringify(before).includes('brief.txt'));
  for (const directory of [target, source]) {
    await request(`/session/${id}/move`, { directory });
    for (const session of [id, childId]) { const row = await request(`/session/${session}`); assert.equal((row.data || row).location.directory, directory); }
    await delay(500);
    assert.deepEqual(await request(`/session/${id}/inbox`), before);
    const messages = await request(`/session/${id}/message?limit=30`);
    assert.equal(messages.data.filter(m => m.type === 'assistant').length, 0);
    assert.deepEqual((await request('/session/active')).data, {});
  }
});
