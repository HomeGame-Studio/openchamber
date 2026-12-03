import test from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import { pendingChannelGrants } from '../../../../../deployment/teamforge/public/collaborate-grants.js';
import { channelMembersDialog } from '../../../../../deployment/teamforge/public/collaborate-members.js';

function fixture(t, overrides = {}) {
  const window = new Window(); t.after(() => window.happyDOM.close());
  const container = window.document.createElement('div'); window.document.body.append(container);
  const calls = []; const accepted = [];
  const clerk = { user: { primaryEmailAddress: { id: 'primary-email', emailAddress: 'alice@example.test', verification: { status: 'verified' } } }, session: {
    id: 'current-session',
    async startVerification(input) { calls.push(['start', input]); },
    async prepareFirstFactorVerification(input) { calls.push(['prepare', input]); },
    async attemptFirstFactorVerification(input) { calls.push(['attempt', input]); return { status: 'complete' }; },
    async getToken(input) { calls.push(['token', input]); return 'signed-session'; },
  } };
  Object.assign(clerk.session, overrides);
  let failure = false;
  pendingChannelGrants({ container, grants: [{ id: 'grant', channel: { id: 'private', name: 'private <script>' } }], clerk,
    api: async (action, input) => {
      calls.push([action, input]);
      if (action === 'begin-grant') return { challenge: 'challenge', expiresAt: Date.now() + 300000 };
      if (failure) throw new Error('Service unavailable. Retry joining.');
      return { channel: { id: 'private', name: 'private' } };
    },
    onAccepted: async (channel, grant) => accepted.push({ channel, grant }),
  });
  const form = container.querySelector('form'); const send = container.querySelector('[data-send]');
  return { container, clerk, calls, accepted, form, send, fail(value) { failure = value; },
    submit: () => form.onsubmit({ preventDefault() {} }),
    status: () => container.querySelector('[role="status"]').textContent };
}

test('recipient sends a primary-email code and joins only after successful reverification', async t => {
  const ui = fixture(t);
  assert.equal(ui.container.querySelector('script'), null);
  assert.equal(ui.form.hidden, true);
  await ui.send.onclick();
  assert.equal(ui.form.hidden, false); assert.match(ui.status(), /alice@example.test/);
  ui.form.elements.code.value = '123456';
  await ui.submit();
  assert.deepEqual(ui.calls, [
    ['begin-grant', { grant: 'grant' }], ['start', { level: 'first_factor' }],
    ['prepare', { strategy: 'email_code', emailAddressId: 'primary-email' }],
    ['attempt', { strategy: 'email_code', code: '123456' }], ['token', { skipCache: true }],
    ['accept-grant', { grant: 'grant', challenge: 'challenge' }],
  ]);
  assert.equal(ui.accepted[0].channel.id, 'private'); assert.equal(ui.accepted[0].grant, 'grant');
});

test('failed code delivery and invalid codes leave retry enabled without accepting', async t => {
  let failDelivery = true; let failCode = true;
  const ui = fixture(t, {
    async prepareFirstFactorVerification() { if (failDelivery) throw new Error('Email delivery unavailable'); },
    async attemptFirstFactorVerification() { if (failCode) throw new Error('Incorrect code'); return { status: 'needs_first_factor' }; },
  });
  await ui.send.onclick(); assert.equal(ui.form.hidden, true); assert.equal(ui.send.disabled, false);
  assert.match(ui.status(), /delivery unavailable/);
  failDelivery = false; await ui.send.onclick(); await ui.submit();
  assert.match(ui.status(), /Incorrect code/); assert.equal(ui.form.querySelector('button').disabled, false);
  failCode = false; await ui.submit(); assert.match(ui.status(), /incomplete/);
  assert.equal(ui.calls.some(([action]) => action === 'accept-grant'), false);
});

test('a transient accept failure retries the bound challenge without reusing the email code', async t => {
  const ui = fixture(t); await ui.send.onclick(); ui.form.elements.code.value = '123456'; ui.fail(true);
  await ui.submit(); assert.equal(ui.accepted.length, 0); assert.match(ui.status(), /Service unavailable/);
  assert.equal(ui.form.querySelector('button').textContent, 'Retry joining channel');
  ui.fail(false); await ui.submit();
  assert.equal(ui.calls.filter(([action]) => action === 'attempt').length, 1);
  assert.equal(ui.calls.filter(([action]) => action === 'accept-grant').length, 2);
  assert.equal(ui.accepted.length, 1);
});

test("switching the active Clerk session cannot finish another session's grant", async t => {
  const ui = fixture(t); await ui.send.onclick();
  ui.clerk.session = { ...ui.clerk.session, id: 'another-session' };
  await ui.submit(); assert.equal(ui.accepted.length, 0); assert.match(ui.status(), /sign-in changed/);
  assert.equal(ui.calls.some(([action]) => action === 'attempt'), false);
});

test('a removed invitation form cannot begin a late code verification', async t => {
  const ui = fixture(t); await ui.send.onclick(); ui.container.remove();
  await ui.submit(); assert.equal(ui.accepted.length, 0);
  assert.equal(ui.calls.some(([action]) => action === 'attempt'), false);
});

test('welcome members retain role management but have no channel-revoke control', async t => {
  const window = new Window(); t.after(() => window.happyDOM.close());
  const container = window.document.createElement('div'); window.document.body.append(container);
  await channelMembersDialog({ channel: { id: 'welcome-id', name: 'welcome', systemKind: 'welcome' }, actor: { id: 'owner' },
    container, dialog: (_title, html) => { container.innerHTML = html; },
    api: async () => ({ canManage: true, members: [{ id: 'other', name: 'Other', role: 'member' }] }),
  });
  assert.ok(container.querySelector('[data-role]'));
  assert.equal(container.querySelector('[data-remove]'), null);
});
