import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { channelChatsScript } from '../lib/channel-chats.mjs';

function fixture() {
  const rows = new Map([
    ['ses_parent', { id: 'ses_parent', title: 'Shared chat' }],
    ['ses_child', { id: 'ses_child', title: 'Agent task', parentID: 'ses_parent' }],
    ['ses_fork', { id: 'ses_fork', title: 'Independent fork', fork: { sessionID: 'ses_parent' } }],
  ]);
  let busy = false, fail = false, paused = false;
  const deleted = [];
  return {
    rows, deleted, busy: () => { busy = true; }, fail: value => { fail = value; }, paused: () => paused,
    async run(input) {
      const output = []; const process = { argv: ['node', JSON.stringify(input)], exitCode: 0 };
      await vm.runInNewContext(channelChatsScript, {
        process, console: { log: text => output.push(JSON.parse(text)) }, AbortSignal, URL, Map, Set,
        require: name => { assert.equal(name, 'node:fs'); return { readFileSync: () => JSON.stringify({ secret: 'fixture-only' }) }; },
        fetch: async (url, options) => {
          const path = new URL(url);
          if (path.pathname === '/__teamforge/maintenance') { paused = path.searchParams.get('paused') === '1'; return new Response('OK'); }
          if (path.pathname === '/api/session') {
            const cursor = path.searchParams.get('cursor');
            return Response.json(cursor ? { data: [...rows.values()].slice(1), cursor: {} } : { data: [...rows.values()].slice(0, 1), cursor: { next: 'page-two' } });
          }
          if (path.pathname === '/api/session/active') return Response.json({ data: busy ? { ses_child: { status: 'running' } } : {} });
          assert.equal(options.method, 'DELETE'); assert.equal(paused, true);
          const id = path.pathname.split('/').at(-1);
          if (fail && id === 'ses_child') return new Response('Failed', { status: 500 });
          const existed = rows.delete(id); deleted.push(id);
          return new Response(null, { status: existed ? 204 : 404 });
        },
      });
      return { status: process.exitCode, output };
    },
  };
}

test('chat listing includes all pages without creating or deleting a chat', async () => {
  const f = fixture(); const result = await f.run({ action: 'list' });
  assert.equal(result.status, 0); assert.equal(result.output[0].chats.length, 3); assert.deepEqual(f.deleted, []);
});
test('deletion removes child chats first and preserves independent forks', async () => {
  const f = fixture(); const result = await f.run({ action: 'delete-chat', sessionId: 'ses_parent' });
  assert.equal(result.status, 0); assert.deepEqual(f.deleted, ['ses_child', 'ses_parent']);
  assert.ok(f.rows.has('ses_fork')); assert.equal(f.paused(), false);
});
test('an active child blocks deletion and a failed child remains retryable with its parent', async () => {
  const active = fixture(); active.busy();
  assert.equal((await active.run({ action: 'delete-chat', sessionId: 'ses_parent' })).output[0].error, 'busy');
  assert.deepEqual(active.deleted, []); assert.equal(active.paused(), false);
  const f = fixture(); f.fail(true);
  assert.equal((await f.run({ action: 'delete-chat', sessionId: 'ses_parent' })).status, 1);
  assert.ok(f.rows.has('ses_parent')); assert.ok(f.rows.has('ses_child')); assert.equal(f.paused(), false);
  f.fail(false); assert.equal((await f.run({ action: 'delete-chat', sessionId: 'ses_parent' })).status, 0);
});

test('a stopped deletion gateway resumes before maintenance, while a healthy one is reused', async () => {
  const { ensureChatGatewayScript } = await import('../lib/channel-chats.mjs');
  for (const initiallyRunning of [true, false]) {
    let running = initiallyRunning; let starts = 0;
    const process = { execPath: 'node', exitCode: 0 };
    await vm.runInNewContext(ensureChatGatewayScript, {
      process, AbortSignal,
      require: name => name === 'node:fs' ? { openSync: () => 7, closeSync() {} } : {
        spawn: (command, args) => { assert.equal(command, 'node'); assert.deepEqual(Array.from(args), ['/root/teamforge/gateway.mjs']); starts++; running = true; return { unref() {} }; },
      },
      fetch: async () => { if (running) return new Response('', { status: 401 }); throw Object.assign(Error('Offline'), { cause: { code: 'ECONNREFUSED' } }); },
    });
    assert.equal(process.exitCode, 0); assert.equal(starts, initiallyRunning ? 0 : 1);
  }
});
