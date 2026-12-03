import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';
import { Window } from 'happy-dom';

if (!vm.SourceTextModule) {
  test('repository settings page integration', () => {
    const run = spawnSync(process.execPath, ['--experimental-vm-modules', '--test', fileURLToPath(import.meta.url)], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
  });
} else {
  test('admins connect and switch a selected channel repository without changing another channel', async t => {
    const window = new Window(); t.after(() => window.happyDOM.close());
    window.document.body.innerHTML = await readFile(new URL('../../../../../deployment/teamforge/public/collaborate.html', import.meta.url), 'utf8');
    const document = window.document; const calls = [];
    const context = vm.createContext({ document, window, URL, URLSearchParams, AbortController, AbortSignal, TextDecoder, FormData: window.FormData, setTimeout: () => 0, clearTimeout() {}, fetch: async (url, options) => {
      if (url === '/api/config') return new Promise(() => {});
      if (url === '/api/github') return Response.json({ connected: true, login: 'owner', method: 'cli' });
      const data = options.method === 'GET' ? Object.fromEntries(new URL(url, 'https://test.example').searchParams) : JSON.parse(options.body);
      calls.push(data);
      if (data.action === 'messages') return Response.json({ messages: [] });
      assert.equal(data.action, 'repository');
      return Response.json({ channel: { id: data.channel, name: 'first', repo: data.repo, context: data.context } });
    } });
    const page = new vm.SourceTextModule(await readFile(new URL('../../../../../deployment/teamforge/public/collaborate.js', import.meta.url), 'utf8'), { context });
    const github = new vm.SourceTextModule(await readFile(new URL('../../../../../deployment/teamforge/public/collaborate-github.js', import.meta.url), 'utf8'), { context });
    const skills = new vm.SourceTextModule(await readFile(new URL('../../../../../deployment/teamforge/public/collaborate-skills.js', import.meta.url), 'utf8'), { context });
    const members = new vm.SourceTextModule(await readFile(new URL('../../../../../deployment/teamforge/public/collaborate-members.js', import.meta.url), 'utf8'), { context });
    const chats = new vm.SourceTextModule(await readFile(new URL('../../../../../deployment/teamforge/public/collaborate-chats.js', import.meta.url), 'utf8'), { context });
    const grants = new vm.SourceTextModule(await readFile(new URL('../../../../../deployment/teamforge/public/collaborate-grants.js', import.meta.url), 'utf8'), { context });
    await page.link(specifier => specifier === './collaborate-grants.js' ? grants : specifier === './collaborate-github.js' ? github : specifier === './collaborate-members.js' ? members : specifier === './collaborate-chats.js' ? chats : skills); await page.evaluate();
    const state = page.namespace.state;
    state.actor = { id: 'admin', owner: false, admin: true }; state.clerk = { session: { getToken: async () => 'test-session' } };
    state.channels = [{ id: 'one', name: 'first', repo: 'HomeGame-Studio/shared', context: 'Existing context' }, { id: 'two', name: 'second', repo: 'HomeGame-Studio/shared' }];
    await document.querySelector('#mobile-channels').onchange({ target: { value: 'one' } });
    document.querySelector('#repository').click();
    const form = document.querySelector('#repository-form');
    assert.ok(form); assert.equal(form.elements.repo.value, 'HomeGame-Studio/shared');
    assert.equal(form.elements.context.value, 'Existing context');
    form.elements.repo.value = 'HomeGame-Studio/different'; form.elements.context.value = 'New instructions';
    await form.onsubmit({ preventDefault() {}, currentTarget: form });
    const saved = calls.find(call => call.action === 'repository');
    assert.equal(saved.channel, 'one'); assert.equal(saved.expectedRepo, 'HomeGame-Studio/shared');
    assert.equal(saved.repo, 'HomeGame-Studio/different');
    assert.equal(state.channels[0].repo, saved.repo); assert.equal(state.channels[1].repo, 'HomeGame-Studio/shared');
    assert.equal(document.querySelector('#channel-description').textContent, saved.repo);
    document.querySelector('#repository').click();
    assert.equal(document.querySelector('#repository-form').elements.repo.value, saved.repo);
    state.actor = { owner: false };
    await document.querySelector('#mobile-channels').onchange({ target: { value: 'two' } });
    assert.equal(document.querySelector('#repository').hidden, true);
  });
}
