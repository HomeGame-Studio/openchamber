import { Sandbox } from '@vercel/sandbox';
import { z } from 'zod';
import { CollaborationError } from './collaboration-types.mjs';
import { ensureOpenChamber } from './channel-runtime.mjs';
import { channelLease } from './channel-repository.mjs';

export const channelChatsScript = String.raw`
const fs = require('node:fs');
const input = JSON.parse(process.argv[1]);
const api = async (path, method = 'GET') => {
  const r = await fetch('http://127.0.0.1:3000' + path, { method, signal: AbortSignal.timeout(15000) });
  if (r.status === 404 && method === 'DELETE') return null;
  if (!r.ok) throw Error('native');
  return r.status === 204 ? null : r.json();
};
let paused = false;
const pause = async value => {
  const { secret } = JSON.parse(fs.readFileSync('/root/teamforge/config.json', 'utf8'));
  const r = await fetch('http://127.0.0.1:1024/__teamforge/maintenance?paused=' + value, { method: 'POST', headers: { authorization: 'Bearer ' + secret }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw Error('busy');
};
(async () => {
  try {
    if (input.action === 'delete-chat') { paused = true; await pause('1'); }
    const rows = new Map();
    {
      let cursor; const seen = new Set();
      do {
        const page = await api('/api/session?limit=100' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
        for (const row of page.data) rows.set(row.id, row);
        cursor = page.cursor?.next;
        if (cursor && seen.has(cursor) || rows.size > 5000) throw Error('limit');
        if (cursor) seen.add(cursor);
      } while (cursor);
    }
    const chats = [...rows.values()];
    if (input.action !== 'delete-chat') {
      console.log(JSON.stringify({ chats: chats.map(row => ({ id: row.id, title: (row.title || 'Untitled chat').slice(0, 500), parentId: row.parentID || null })) })); return;
    }
    const descendants = new Set([input.sessionId]);
    for (let previous = -1; previous !== descendants.size;) {
      previous = descendants.size;
      for (const row of chats) if (descendants.has(row.parentID)) descendants.add(row.id);
    }
    const active = await api('/api/session/active');
    if (Object.keys(active.data || active).some(id => descendants.has(id))) throw Error('busy');
    // Delete leaves first so a failed child deletion leaves its parent available
    // for retry. Native parent-first cascade can otherwise strand child chats.
    const remaining = new Set(descendants);
    while (remaining.size) {
      const leaves = [...remaining].filter(id => !chats.some(row => row.parentID === id && remaining.has(row.id)));
      if (!leaves.length) throw Error('native');
      for (const id of leaves) { await api('/api/session/' + encodeURIComponent(id), 'DELETE'); remaining.delete(id); }
    }
    console.log(JSON.stringify({ ok: true }));
  } finally { if (paused) await pause('0'); }
})().catch(error => { console.log(JSON.stringify({ error: ['busy', 'limit'].includes(error.message) ? error.message : 'native' })); process.exitCode = 1; });
`;
export const ensureChatGatewayScript = String.raw`
const fs = require('node:fs');
const { spawn } = require('node:child_process');
(async () => {
  try { const response = await fetch('http://127.0.0.1:1024/', { signal: AbortSignal.timeout(3000) }); if (response.status === 401) return; throw Error('gateway'); }
  catch (error) { if (error.cause?.code !== 'ECONNREFUSED') throw error; }
  const log = fs.openSync('/root/teamforge/gateway.log', 'a');
  try { const child = spawn(process.execPath, ['/root/teamforge/gateway.mjs'], { detached: true, cwd: '/root/teamforge', stdio: ['ignore', log, log] }); child.unref(); }
  finally { fs.closeSync(log); }
  for (let attempt = 0; attempt < 40; attempt++) {
    try { const response = await fetch('http://127.0.0.1:1024/', { signal: AbortSignal.timeout(1000) }); if (response.status === 401) return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw Error('gateway');
})().catch(() => { process.exitCode = 1; });
`;
const resultSchema = z.object({
  chats: z.array(z.object({ id: z.string().regex(/^ses_[A-Za-z0-9]+$/), title: z.string(), parentId: z.string().nullable() })).optional(),
  ok: z.boolean().optional(), error: z.string().optional(),
});
export async function channelChats(store, actor, id, input = {}, { getSandbox = name => Sandbox.get({ name, resume: true }) } = {}) {
  await store.channel(actor, id);
  const deleting = input.action === 'delete-chat';
  if (deleting) {
    await store.requireAdmin(actor);
    if (!/^ses_[A-Za-z0-9]+$/.test(input.sessionId || '') || input.confirmation !== input.sessionId) throw new CollaborationError('Confirm the selected chat before deleting it.');
  }
  const lock = await store.lock(id);
  if (!lock) throw new CollaborationError('Another channel operation is running. Retry shortly.', 409);
  const lease = channelLease(store, id, lock);
  try {
    const runtime = await store.read(`runtime:${id}`);
    if (!runtime?.name) { if (deleting) throw new CollaborationError('Chat not found.', 404); return []; }
    if (runtime.repositorySwitch) throw new CollaborationError('Finish the repository switch before managing chats.', 409);
    const sandbox = await getSandbox(runtime.name);
    await sandbox.extendTimeout(30 * 60 * 1000);
    await ensureOpenChamber(sandbox);
    if (deleting) {
      const gateway = await sandbox.asUser('root').runCommand({ cmd: 'node', args: ['-e', ensureChatGatewayScript], timeoutMs: 60000 });
      if (gateway.exitCode !== 0) throw new CollaborationError('The workspace gateway could not resume. Reopen the workspace and retry.', 503);
    }
    await store.channel(actor, id);
    if (deleting) await store.requireAdmin(actor);
    await lease.check();
    const command = await sandbox.asUser(deleting ? 'root' : 'builder').runCommand({ cmd: 'node', args: ['-e', channelChatsScript, JSON.stringify({ action: deleting ? 'delete-chat' : 'list', sessionId: input.sessionId })], timeoutMs: 120000 });
    let result;
    try { result = resultSchema.parse(JSON.parse(await command.stdout())); }
    catch { throw new CollaborationError('Could not read the workspace chats. Reopen the workspace and retry.', 502); }
    if (result.error === 'busy') throw new CollaborationError('An agent or request is still active in this chat. Wait for it to finish before deleting.', 409);
    if (result.error || command.exitCode !== 0) throw new CollaborationError('Could not finish the chat request. Reopen the workspace and retry.', 502);
    if (deleting) { if (!result.ok) throw new CollaborationError('Chat deletion was not confirmed by the workspace.', 502); return; }
    if (!result.chats) throw new CollaborationError('Could not read the workspace chats.', 502);
    return result.chats;
  } finally { lease.close(); await store.unlock(id, lock); }
}
