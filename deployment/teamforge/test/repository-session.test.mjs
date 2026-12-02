import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { repositorySession } from '../lib/repository-session.mjs';

function fixture({ untrusted = '', moved = false } = {}) {
  const requests = []; let context = '# Previous context'; let location = moved ? '/b' : '/a'; let approved = false;
  const sandbox = { asUser(user) { return { async runCommand(command) {
    const output = []; const process = { argv: ['node', command.args[2]], exitCode: 0 };
    const fs = {
      readFileSync(file) {
        if (user === 'root') { assert.equal(file, '/root/teamforge/config.json'); return JSON.stringify({ secret: 'test-only' }); }
        assert.equal(file, '/home/builder/TEAMFORGE_CONTEXT.md'); return context;
      },
      writeFileSync(file, content) { assert.equal(user, 'builder'); assert.equal(file, '/home/builder/TEAMFORGE_CONTEXT.md'); context = content; },
    };
    await vm.runInNewContext(command.args[1], { process, require: name => { assert.equal(name, 'node:fs'); return fs; }, AbortSignal, setTimeout: callback => callback(), console: { log: value => output.push(value) }, fetch: async (raw, options) => {
      const url = new URL(raw); const body = options.body ? JSON.parse(options.body) : null; requests.push([url.pathname, body]);
      if (url.pathname === '/__teamforge/maintenance') return Response.json({});
      if (url.pathname === '/api/session/active') return Response.json({ data: {} });
      if (url.pathname === '/api/opencode/trust') {
        if (body) { assert.equal(body.directory, untrusted); assert.equal(body.fingerprint, 'hash'); approved = true; }
        return Response.json({ trusted: approved || url.searchParams.get('directory') !== untrusted, fingerprint: 'hash' });
      }
      if (url.pathname === '/api/session') return Response.json({ data: [{ id: 'chat', metadata: { teamforgeChannel: 'room' }, location: { directory: location } }] });
      if (url.pathname === '/api/session/chat') return Response.json({ data: { location: { directory: location } } });
      if (url.pathname === '/api/session/chat/move') { location = body.directory; return new Response(null, { status: 204 }); }
      if (url.pathname === '/api/projects/session-directory') return Response.json({ directory: body.directory });
      throw Error('Unexpected path ' + url.pathname);
    } });
    return { exitCode: process.exitCode, stdout: async () => output.join('\n') };
  } }; } };
  return { sandbox, requests, context: () => context };
}

test('source and destination trust is checked before movement, and owner approval uses its fingerprint', async () => {
  for (const untrusted of ['/a', '/b']) {
    const f = fixture({ untrusted });
    await assert.rejects(repositorySession(f.sandbox, { action: 'inspect', directory: '/a', destination: '/b' }), error => error.code === 'repository_trust_required' && error.directory === untrusted && error.fingerprint === 'hash');
    assert.ok(!f.requests.some(([path]) => path.endsWith('/move')));
    await repositorySession(f.sandbox, { action: 'inspect', directory: '/a', destination: '/b', trustApprovals: { [untrusted]: 'hash' } });
    assert.ok(f.requests.some(([path, body]) => path === '/api/opencode/trust' && body?.fingerprint === 'hash'));
  }
});

test('recovery registers an already moved project and writes context only as builder', async () => {
  const f = fixture({ moved: true });
  await repositorySession(f.sandbox, { action: 'move', sessions: [{ id: 'chat' }], previous: '/a', directory: '/b', name: 'room', repo: 'HomeGame-Studio/b', context: 'Use the new repository' });
  assert.ok(f.requests.some(([path]) => path === '/api/projects/session-directory'));
  assert.ok(!f.requests.some(([path]) => path.endsWith('/move')));
  assert.match(f.context(), /Work in \/b/); assert.match(f.context(), /Use the new repository/);
});
