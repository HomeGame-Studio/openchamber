import test from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import { removeChannelDialog, chatsDialog } from '../../../../../deployment/teamforge/public/collaborate-chats.js';

function fixture(t) {
  const window = new Window(); t.after(() => window.happyDOM.close());
  const container = window.document.createElement('div'); window.document.body.append(container);
  return { container, channel: { id: 'room', name: 'room' }, dialog: (_title, html) => { container.innerHTML = html; } };
}
test('channel removal explicitly preserves chats and never calls chat deletion', async t => {
  const f = fixture(t); const calls = []; let changed;
  removeChannelDialog({ ...f, api: async (action, data) => { calls.push({ action, data }); return { channel: { ...f.channel, removedAt: 123 } }; }, onChanged: channel => { changed = channel; } });
  assert.match(f.container.textContent, /Saved chats/); assert.match(f.container.textContent, /separate action/);
  const form = f.container.querySelector('form'); form.elements.confirmation.value = 'room';
  await form.onsubmit({ preventDefault() {} });
  assert.equal(calls.length, 1); assert.equal(calls[0].action, 'remove-channel'); assert.equal(calls[0].data.confirmation, 'room'); assert.equal(changed.removedAt, 123);
});
for (const canDelete of [true, false]) test(`chat deletion is ${canDelete ? 'separately confirmed for admins' : 'hidden for members'}`, async t => {
  const f = fixture(t); const calls = [];
  const api = async (action, data) => { calls.push({ action, data }); return action === 'chats' ? { canDelete, chats: [{ id: 'ses_one', title: 'Keep channel', parentId: null }, { id: 'ses_two', title: 'Other chat', parentId: null }] } : { ok: true }; };
  await chatsDialog({ ...f, api, openChat() {} });
  if (!canDelete) { assert.equal(f.container.querySelector('[data-delete]'), null); return; }
  f.container.querySelector('[data-delete="ses_one"]').click();
  assert.equal(calls.length, 1);
  const form = f.container.querySelector('form'); await form.onsubmit({ preventDefault() {} }); assert.equal(calls.length, 1);
  form.elements.confirmed.checked = true; await form.onsubmit({ preventDefault() {} });
  assert.equal(calls[1].action, 'delete-chat'); assert.equal(calls[1].data.confirmation, 'ses_one');
  assert.ok(f.container.querySelector('[data-open="ses_two"]')); assert.equal(f.container.querySelector('[data-open="ses_one"]'), null);
});
