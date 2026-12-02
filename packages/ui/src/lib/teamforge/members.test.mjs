import test from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import { channelMembersDialog } from '../../../../../deployment/teamforge/public/collaborate-members.js';

for (const canManage of [true, false]) test(`${canManage ? 'admin' : 'member'} sees the permitted member controls`, async t => {
  const window = new Window(); t.after(() => window.happyDOM.close());
  const container = window.document.createElement('div'); window.document.body.append(container);
  const members = [{ id: 'owner', name: 'Owner', role: 'owner' }, { id: 'me', name: 'Me', role: canManage ? 'admin' : 'member' }, { id: 'other', name: 'Other', role: 'member' }];
  const calls = []; let reject = false;
  const api = async (action, data) => {
    calls.push({ action, data });
    if (action === 'members') return { members, canManage };
    if (reject) throw Error('Only workspace admins can do that.');
    if (action === 'set-role') return { member: { id: data.member, role: data.role } };
    return { ok: true };
  };
  await channelMembersDialog({ channel: { id: 'room', name: 'room' }, actor: { id: 'me', admin: true }, api, dialog: (title, html) => { container.innerHTML = html; }, container });
  assert.equal(container.querySelector('[data-role="owner"]'), null);
  assert.equal(container.querySelector('[data-role="me"]'), null);
  assert.equal(container.querySelector('[data-remove="owner"]'), null);
  if (!canManage) { assert.equal(container.querySelector('select,button'), null); return; }
  const select = container.querySelector('[data-role="other"]');
  select.value = 'admin'; await container.onchange({ target: select });
  assert.equal(calls.at(-1).action, 'set-role'); assert.equal(calls.at(-1).data.role, 'admin');
  reject = true; select.value = 'member'; await container.onchange({ target: select });
  assert.equal(select.value, 'admin'); assert.match(container.querySelector('[role="alert"]').textContent, /Only workspace admins/);
  reject = false; const remove = container.querySelector('[data-remove="other"]'); await container.onclick({ target: remove });
  assert.equal(calls.at(-1).action, 'revoke'); assert.equal(remove.isConnected, false);
});
