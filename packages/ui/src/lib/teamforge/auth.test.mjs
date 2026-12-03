import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';
import { Window } from 'happy-dom';

if (!vm.SourceTextModule) {
  test('portal authentication bootstrap', () => {
    const run = spawnSync(process.execPath, ['--experimental-vm-modules', '--test', fileURLToPath(import.meta.url)], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
  });
} else {
  async function bootstrap(t, url, signedIn = false) {
    const window = new Window({ url });
    t.after(() => window.happyDOM.close());
    const document = window.document;
    document.body.innerHTML = await readFile(new URL('../../../../../deployment/teamforge/public/collaborate.html', import.meta.url), 'utf8');
    const ready = Promise.withResolvers();
    const requests = [];
    const mount = (flow, node, options) => {
      node.textContent = flow === 'sign-up' ? 'Create your account' : 'Sign in';
      ready.resolve({ flow, options, ticketAtMount: new URL(window.location.href).searchParams.get('__clerk_ticket') });
    };
    class Clerk {
      isSignedIn = signedIn;
      session = { getToken: async () => 'fixture-session' };
      async load() {}
      mountSignIn(node, options) { mount('sign-in', node, options); }
      mountSignUp(node, options) { mount('sign-up', node, options); }
    }
    document.head.append = script => script.onload();
    const observer = new window.MutationObserver(() => {
      if (!document.querySelector('#app').hidden) ready.resolve({ flow: null });
    });
    observer.observe(document.querySelector('#app'), { attributes: true });
    t.after(() => observer.disconnect());
    const context = vm.createContext({
      document, window, location: window.location, history: window.history, URL, URLSearchParams, AbortSignal, atob,
      fetch: async (url, options) => {
        if (url === '/api/config') return Response.json({ clerkPublishableKey: 'pk_test_' + btoa('clerk.example.test$') });
        assert.equal(url, '/api/collaboration?action=bootstrap');
        assert.equal(options.headers.authorization, 'Bearer fixture-session');
        requests.push(window.location.href);
        return Response.json({ actor: { id: 'invited', name: 'Invited teammate' }, channels: [], removedChannels: [], pendingGrants: [] });
      },
    });
    const page = new vm.SourceTextModule(await readFile(new URL('../../../../../deployment/teamforge/public/collaborate.js', import.meta.url), 'utf8'), {
      context,
      importModuleDynamically: async specifier => {
        assert.equal(specifier, 'https://esm.sh/@clerk/clerk-js@6?bundle');
        const sdk = new vm.SyntheticModule(['Clerk'], function () { this.setExport('Clerk', Clerk); }, { context });
        await sdk.link(() => {}); await sdk.evaluate(); return sdk;
      },
    });
    await page.link(async specifier => new vm.SourceTextModule(await readFile(new URL('../../../../../deployment/teamforge/public/' + specifier, import.meta.url), 'utf8'), { context }));
    await page.evaluate();
    return { ...await ready.promise, window, requests };
  }

  for (const status of ['', '&__clerk_status=sign_up']) test(`application invitation mounts sign-up (${status || 'no status'})`, { timeout: 10000 }, async t => {
    const ui = await bootstrap(t, 'https://teamforge.example/collaborate.html?channel=private&skills=1&__clerk_ticket=fixture-ticket' + status + '#/verify');
    assert.equal(ui.flow, 'sign-up');
    assert.equal(ui.ticketAtMount, 'fixture-ticket', 'Clerk must still be able to consume the invitation');
    assert.equal(ui.options.forceRedirectUrl, 'https://teamforge.example/collaborate.html?channel=private&skills=1');
    assert.equal(ui.options.signInForceRedirectUrl, ui.options.forceRedirectUrl);
    assert.equal(ui.options.routing, 'hash');
    assert.deepEqual(ui.requests, []);
  });
  test('explicit sign-in invitation status takes precedence', { timeout: 10000 }, async t => {
    const ui = await bootstrap(t, 'https://teamforge.example/collaborate.html?__clerk_ticket=fixture-ticket&__clerk_status=sign_in&open=1');
    assert.equal(ui.flow, 'sign-in'); assert.equal(ui.ticketAtMount, 'fixture-ticket');
    assert.equal(ui.options.forceRedirectUrl, 'https://teamforge.example/collaborate.html?open=1');
    assert.equal(ui.options.signUpForceRedirectUrl, ui.options.forceRedirectUrl);
  });
  test('ordinary visits still mount sign-in and preserve legacy invitation parameters', { timeout: 10000 }, async t => {
    const ui = await bootstrap(t, 'https://teamforge.example/collaborate.html?invite=legacy-token#sign-in');
    assert.equal(ui.flow, 'sign-in');
    assert.equal(ui.options.forceRedirectUrl, 'https://teamforge.example/collaborate.html?invite=legacy-token');
  });
  test('completed invitation removes Clerk credentials before authenticated bootstrap and refresh', { timeout: 10000 }, async t => {
    const ui = await bootstrap(t, 'https://teamforge.example/collaborate.html?__clerk_ticket=fixture-ticket&__clerk_status=complete&skills=1#/verify', true);
    assert.equal(ui.flow, null);
    assert.equal(ui.window.location.href, 'https://teamforge.example/collaborate.html?skills=1');
    assert.deepEqual(ui.requests, [ui.window.location.href]);
    assert.equal(ui.window.document.querySelector('#user').textContent, 'Invited teammate');
    const refreshed = await bootstrap(t, ui.window.location.href, true);
    assert.equal(refreshed.flow, null);
    assert.equal(refreshed.window.location.href, ui.window.location.href);
  });
}
