import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';

if (!vm.SourceTextModule) {
  test('channel page module integration', () => {
    const run = spawnSync(process.execPath, ['--experimental-vm-modules', '--test', fileURLToPath(import.meta.url)], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
  });
} else {
async function fixture({ messages = async () => [], launch = async () => ({ action: 'https://room.vercel.run/__teamforge/launch', ticket: 'test-ticket' }) } = {}) {
  const elements = new Map();
  const requests = [];
  const submissions = [];
  function element(selector) {
    if (!elements.has(selector)) elements.set(selector, {
      value: '', textContent: '', innerHTML: '', disabled: false, hidden: false,
      scrollHeight: 0, scrollTop: 0, clientHeight: 0, addEventListener() {},
    });
    return elements.get(selector);
  }
  const context = vm.createContext({
    document: {
      querySelector: element, hidden: false,
      body: { append() {} },
      createElement(tag) {
        return {
          tag, children: [], append(child) { this.children.push(child); }, remove() {},
          submit() { submissions.push({ action: this.action, method: this.method, target: this.target, fields: this.children.map(child => ({ name: child.name, value: child.value, type: child.type })) }); },
        };
      },
    },
    crypto: webcrypto, URL, URLSearchParams, AbortSignal,
    // Explicit channel selections drive these scenarios; polling and Clerk's
    // external bootstrap never run against a real service.
    setTimeout: () => 0, clearTimeout() {},
    fetch: async (url, options) => {
      if (url === '/api/config') return new Promise(() => {});
      const parsed = new URL(url, 'https://teamforge.example');
      assert.equal(parsed.pathname, '/api/collaboration');
      assert.equal(options.headers.authorization, 'Bearer fixture-token');
      const body = options.method === 'GET' ? Object.fromEntries(parsed.searchParams) : JSON.parse(options.body);
      requests.push(body);
      if (body.action === 'messages') return Response.json({ messages: await messages(body.channel) });
      assert.equal(body.action, 'launch');
      return Response.json(await launch(body.channel));
    },
  });
  // Execute the real page and invoke its DOM handlers, without inspecting source text.
  const dependency = new vm.SourceTextModule(await readFile(new URL('../public/collaborate-github.js', import.meta.url), 'utf8'), { context });
  const page = new vm.SourceTextModule(await readFile(new URL('../public/collaborate.js', import.meta.url), 'utf8'), { context });
  await page.link(specifier => { assert.equal(specifier, './collaborate-github.js'); return dependency; });
  await page.evaluate();
  page.namespace.state.clerk = { session: { getToken: async () => 'fixture-token' } };
  page.namespace.state.actor = { owner: true };
  page.namespace.state.channels = [{ id: 'private', name: 'private' }, { id: 'shared', name: 'shared' }];
  return {
    element, requests, submissions,
    select: id => element('#mobile-channels').onchange({ target: { value: id } }),
    open: () => element('#open-workspace').onclick(),
  };
}

test('a delayed private-channel response cannot overwrite the selected shared channel', async () => {
  const started = Promise.withResolvers();
  const privateMessages = Promise.withResolvers();
  const ui = await fixture({ messages: channel => {
    if (channel === 'private') { started.resolve(); return privateMessages.promise; }
    return [{ author: 'Teammate', content: 'Shared update', createdAt: 1000 }];
  } });
  const privateSelection = ui.select('private');
  await started.promise;
  await ui.select('shared');
  privateMessages.resolve([{ author: 'Owner', content: 'Private note', createdAt: 1000 }]);
  await privateSelection;
  assert.equal(ui.element('#channel-title').textContent, '# shared');
  assert.match(ui.element('#messages').innerHTML, /Shared update/);
  assert.doesNotMatch(ui.element('#messages').innerHTML, /Private note/);
  assert.equal(ui.element('#sync').textContent, 'Synced');
  assert.equal(ui.element('#chat-form').onsubmit, undefined, 'the portal must not install a chat sender');
  assert.ok(ui.requests.every(request => request.action === 'messages'), 'reading notes must not post messages');
});

test('workspace launch submits its one-time ticket by full-page POST', async () => {
  const ui = await fixture();
  await ui.select('private'); await ui.open();
  assert.equal(ui.requests.at(-1).channel, 'private');
  assert.deepEqual(ui.submissions, [{ action: 'https://room.vercel.run/__teamforge/launch', method: 'POST', target: '_self', fields: [{ name: 'ticket', value: 'test-ticket', type: 'hidden' }] }]);
  assert.equal(ui.element('#open-workspace').disabled, false);
});

test('switching channels during launch discards the old channel destination', async () => {
  const started = Promise.withResolvers();
  const launched = Promise.withResolvers();
  const ui = await fixture({ launch: () => { started.resolve(); return launched.promise; } });
  await ui.select('private'); const opening = ui.open(); await started.promise;
  await ui.select('shared');
  launched.resolve({ action: 'https://private.vercel.run/__teamforge/launch', ticket: 'private-ticket' });
  await opening;
  assert.equal(ui.submissions.length, 0);
  assert.equal(ui.element('#channel-title').textContent, '# shared');
  assert.equal(ui.element('#open-workspace').disabled, false);
});

test('invalid launch destinations never receive the ticket and leave retry enabled', async () => {
  for (const action of ['https://evil.example/__teamforge/launch', 'http://room.vercel.run/__teamforge/launch', 'https://room.vercel.run/other']) {
    const ui = await fixture({ launch: async () => ({ action, ticket: 'test-ticket' }) });
    await ui.select('private'); await ui.open();
    assert.equal(ui.submissions.length, 0);
    assert.match(ui.element('#notice').textContent, /invalid launch address/);
    assert.equal(ui.element('#notice').hidden, false);
    assert.equal(ui.element('#open-workspace').disabled, false);
  }
});

}
