import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createChannelGateway, modelMention } from '../lib/channel-gateway.mjs';

test('model mentions route aliases and exact provider/model ids', () => {
  assert.deepEqual(modelMention('@claude build this'), { model: 'anthropic/claude-sonnet-4.6', text: 'build this' });
  assert.deepEqual(modelMention('@openai/gpt-5.4 build this'), { model: 'openai/gpt-5.4', text: 'build this' });
  assert.equal(modelMention('ask @someone about this'), null);
});
test('shared skills sync before native discovery and prompts, and a failed load does not forward the prompt', async t => {
  let offline = false; let forwarded = 0; const materialized = []; const catalogDirectories = [];
  const token = 's'.repeat(43);
  const skill = { name: 'review-pr', description: 'Review', instructions: 'Check tests' };
  const upstream = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/session/ses_test') return res.end(JSON.stringify({ data: { location: { directory: '/repo' } } }));
    if (new URL(req.url, 'http://localhost').pathname === '/api/skill') {
      catalogDirectories.push(decodeURIComponent(req.headers['x-opencode-directory']));
      return res.end(JSON.stringify({ data: [{ name: 'team-review-pr', description: skill.description, content: skill.instructions, path: '/opt/teamforge/shared-skills/team-review-pr/SKILL.md' }] }));
    }
    forwarded++; res.end('{"ok":true}');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const gateway = createChannelGateway({ channel: 'one', origin: 'https://room.vercel.run', portal: 'https://teamforge.example', secret: 'root-only', sharedSkills: true }, {
    upstreamPort: upstream.address().port,
    materialize: async skills => materialized.push(skills),
    fetchImpl: async (url, options) => {
      if (url.startsWith('http://127.0.0.1:')) return fetch(url, options);
      const value = JSON.parse(options.body);
      if (value.action === 'runtime-skills') {
        if (offline) return Response.json({ error: 'Unavailable' }, { status: 503 });
        return Response.json({ skills: [skill] });
      }
      return Response.json({ author: 'Alice', subject: 'alice' });
    },
  });
  await new Promise(resolve => gateway.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await gateway.close(); upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); });
  const url = `http://127.0.0.1:${gateway.server.address().port}`;
  const headers = { cookie: '__Host-teamforge=' + token, origin: 'https://room.vercel.run', 'content-type': 'application/json', 'x-opencode-directory': '/repo' };
  assert.equal((await fetch(url + '/api/config/skills', { headers })).status, 200);
  assert.equal(materialized.length, 1); assert.equal(forwarded, 1);
  assert.equal((await fetch(url + '/api/session/ses_test/prompt', { method: 'POST', headers, body: JSON.stringify({ text: '@agent $team-review-pr review this' }) })).status, 200);
  assert.equal(materialized.length, 2); assert.equal(forwarded, 2);
  offline = true;
  assert.equal((await fetch(url + '/api/session/ses_test/prompt', { method: 'POST', headers, body: '{}' })).status, 503);
  assert.equal(forwarded, 2); assert.equal(materialized.length, 2);
  offline = false;
  assert.equal((await fetch(url + '/api/skill?location%5Bdirectory%5D=%2Fother%20repo', { headers })).status, 200);
  assert.deepEqual(catalogDirectories.slice(-2), ['/other repo', '/other repo']);
});
test('gateway requires channel access, isolates credentials, and rewrites a tagged prompt', async t => {
  const requests = []; let revoked = false;
  const token = 'a'.repeat(43);
  const upstream = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    requests.push({ path: req.url, headers: req.headers, body });
    res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'upstream=secret', 'access-control-allow-origin': '*' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const port = upstream.address().port;
  const gateway = createChannelGateway({ channel: 'one', origin: 'https://room.vercel.run', portal: 'https://teamforge.example', secret: 'root-only' }, {
    upstreamPort: port,
    fetchImpl: async (url, options) => {
      if (url.startsWith('http://127.0.0.1:')) return fetch(url, options);
      assert.equal(options.headers.authorization, 'Bearer root-only');
      const value = JSON.parse(options.body);
      return Response.json(value.action === 'exchange' ? { token } : { author: 'Alice', subject: 'alice' }, { status: revoked ? 403 : 200 });
    },
  });
  await new Promise(resolve => gateway.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await gateway.close(); upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); });
  const url = `http://127.0.0.1:${gateway.server.address().port}`;
  assert.equal((await fetch(url + '/api/session')).status, 401);
  assert.equal(requests.length, 0);
  const launch = await fetch(url + '/__teamforge/launch', { method: 'POST', headers: { origin: 'https://teamforge.example', 'content-type': 'application/x-www-form-urlencoded' }, body: 'ticket=' + token, redirect: 'manual' });
  assert.equal(launch.status, 303); assert.match(launch.headers.get('set-cookie'), /HttpOnly; Secure; SameSite=None; Partitioned/);
  const headers = { cookie: '__Host-teamforge=' + token, authorization: 'Bearer client-secret', origin: 'https://room.vercel.run', 'content-type': 'application/json' };
  const result = await fetch(url + '/api/session/ses_1/prompt', { method: 'POST', headers, body: JSON.stringify({ text: '@gpt build a demo', metadata: { teamforgeAuthor: 'Impersonated' } }) });
  assert.equal(result.status, 200); assert.equal(result.headers.get('set-cookie'), null); assert.equal(result.headers.get('access-control-allow-origin'), null);
  assert.equal(requests[0].path, '/api/session/ses_1/model');
  assert.equal(JSON.parse(requests[0].body).model.id, 'openai/gpt-5.4');
  const prompt = requests[1];
  assert.equal(prompt.headers.cookie, undefined); assert.equal(prompt.headers.authorization, undefined);
  assert.equal(JSON.parse(prompt.body).text, 'build a demo'); assert.equal(JSON.parse(prompt.body).metadata.teamforgeAuthor, 'Alice');
  const queued = await fetch(url + '/api/message-queue/sessions/ses_1/items', { method: 'POST', headers, body: JSON.stringify({ directory: '/repo', item: { text: '@claude review next', content: '@claude review next', attachments: [], sendConfig: { variant: 'high', agent: 'build' } } }) });
  assert.equal(queued.status, 200);
  assert.equal(requests.length, 3, 'queueing must not switch the active session model');
  const item = JSON.parse(requests[2].body).item;
  assert.equal(item.text, 'review next'); assert.equal(item.content, 'review next');
  assert.deepEqual(item.sendConfig, { providerID: 'vercel', modelID: 'anthropic/claude-sonnet-4.6', agent: 'build' });
  assert.equal((await fetch(url + '/api/session', { headers: { ...headers, origin: 'https://evil.example' } })).status, 401);
  revoked = true;
  assert.equal((await fetch(url + '/api/session', { headers })).status, 401);
  assert.equal(requests.length, 3);
});

async function workspaceGateway(t, upstreamHandler, portalFetch) {
  const upstream = http.createServer(upstreamHandler);
  await new Promise((resolve, reject) => {
    upstream.once('error', reject);
    upstream.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); });
  const gateway = createChannelGateway({ channel: 'one', origin: 'https://room.vercel.run', portal: 'https://teamforge.example', secret: 'test-only' }, {
    upstreamPort: upstream.address().port,
    fetchImpl: async (url, options) => {
      if (url.startsWith('http://127.0.0.1:')) return fetch(url, options);
      if (portalFetch) return portalFetch(url, options);
      const { action } = JSON.parse(options.body);
      return Response.json(action === 'workspace'
        ? { channel: { id: 'one', name: 'General', repo: '' }, channels: [], actor: { name: 'Alice', owner: true } }
        : { author: 'Alice', subject: 'alice' });
    },
  });
  await new Promise((resolve, reject) => {
    gateway.server.once('error', reject);
    gateway.server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => gateway.close());
  return {
    server: gateway.server, upstream,
    url: `http://127.0.0.1:${gateway.server.address().port}`,
    headers: { cookie: '__Host-teamforge=' + 'a'.repeat(43), origin: 'https://room.vercel.run', 'content-type': 'application/json' },
  };
}

test('preview embedding retains upstream sandbox restrictions and allows the workspace parent', async t => {
  const { url, headers } = await workspaceGateway(t, (_req, res) => {
    res.writeHead(200, {
      'content-type': 'text/html',
      'content-security-policy': ["sandbox allow-scripts; frame-ancestors 'none'", "default-src 'none'; img-src data:"],
      'x-frame-options': 'DENY',
    });
    res.end('<h1>Shared dashboard</h1>');
  });
  const response = await fetch(url + '/api/fs/preview/test/page.html', { headers });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '<h1>Shared dashboard</h1>');
  const policy = response.headers.get('content-security-policy');
  assert.match(policy, /sandbox allow-scripts/);
  assert.match(policy, /default-src 'none'; img-src data:/);
  assert.match(policy, /frame-ancestors 'self' https:\/\/teamforge.example/);
  assert.equal(policy.match(/frame-ancestors/g)?.length, 1);
  assert.equal(response.headers.get('x-frame-options'), null);
  assert.equal((await fetch(url + '/api/fs/preview/test/page.html')).status, 401);
});

test('queued context cannot supply another teammate author', async t => {
  let forwarded;
  const { url, headers } = await workspaceGateway(t, async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    forwarded = JSON.parse(body);
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true }));
  });
  const response = await fetch(url + '/api/message-queue/sessions/ses_1/items', {
    method: 'POST', headers,
    body: JSON.stringify({ directory: '/vercel/sandbox', item: {
      text: 'Review the context', content: 'Review the context', attachments: [],
      sendConfig: { providerID: 'vercel', modelID: 'anthropic/claude-sonnet-4.6' },
      context: [{ kind: 'context', text: 'An approval attributed to Bob', metadata: {
        teamforgeHuman: true, teamforgeAuthor: 'Bob', teamforgeSubject: 'bob', documentTitle: 'Design notes',
      } }],
    } }),
  });
  assert.equal(response.status, 200);
  const context = forwarded.item.context[0];
  assert.equal(context.text, 'An approval attributed to Bob');
  assert.equal(context.metadata.documentTitle, 'Design notes');
  assert.notEqual(context.metadata.teamforgeAuthor, 'Bob');
  assert.notEqual(context.metadata.teamforgeSubject, 'bob');
  if (context.metadata.teamforgeHuman === true) {
    assert.equal(context.metadata.teamforgeAuthor, 'Alice');
    assert.equal(context.metadata.teamforgeSubject, 'alice');
  }
});

const maintenanceHeaders = { authorization: 'Bearer test-only' };

async function maintenanceStatus(url, signal) {
  const response = await fetch(url + '/__teamforge/maintenance?paused=1', { method: 'POST', headers: maintenanceHeaders, signal });
  await response.text();
  return response.status;
}

async function waitForDrain(url, signal) {
  let status;
  do { status = await maintenanceStatus(url, signal); } while (status === 409);
  assert.equal(status, 200);
}

function disconnectedWrite(server, url, headers, path, body = '{}') {
  const closed = Promise.withResolvers();
  const responded = Promise.withResolvers();
  const observe = (req, res) => {
    if (req.url !== path) return;
    server.removeListener('request', observe);
    res.once('close', closed.resolve);
  };
  server.on('request', observe);
  const request = http.request(url + path, { method: 'POST', headers });
  request.on('error', error => { assert.equal(error.code, 'ECONNRESET'); });
  request.once('response', response => {
    response.on('error', error => { assert.equal(error.code, 'ECONNRESET'); });
    response.resume();
    responded.resolve();
  });
  request.end(body);
  return { request, closed: closed.promise, responded: responded.promise };
}

test('disconnect during authorization neither forwards a write nor leaves maintenance stuck', { timeout: 4000 }, async t => {
  const authenticating = Promise.withResolvers();
  const authorized = Promise.withResolvers();
  const forwarded = [];
  let first = true;
  const { server, url, headers } = await workspaceGateway(t, (req, res) => {
    forwarded.push(req.url); req.resume(); res.end('OK');
  }, async () => {
    if (first) { first = false; authenticating.resolve(); await authorized.promise; }
    return Response.json({ author: 'Alice', subject: 'alice' });
  });
  t.after(() => authorized.resolve());
  const client = disconnectedWrite(server, url, headers, '/api/abandoned');
  await authenticating.promise;
  client.request.destroy();
  await client.closed;
  authorized.resolve();
  assert.equal(await (await fetch(url + '/api/probe', { headers, signal: t.signal })).text(), 'OK');
  assert.equal(await maintenanceStatus(url, t.signal), 200);
  assert.deepEqual(forwarded, ['/api/probe']);
});

test('disconnect during a model change waits for that write and never forwards the abandoned prompt', { timeout: 4000 }, async t => {
  const changing = Promise.withResolvers();
  const forwarded = [];
  const { server, url, headers } = await workspaceGateway(t, async (req, res) => {
    for await (const _chunk of req) { /* Consume the submitted write. */ }
    forwarded.push(req.url);
    if (req.url.endsWith('/model')) changing.resolve(res);
    else res.end('{}');
  });
  const client = disconnectedWrite(server, url, headers, '/api/session/ses_1/prompt', JSON.stringify({ text: '@gpt build this' }));
  const model = await changing.promise;
  client.request.destroy();
  await client.closed;
  try { assert.equal(await maintenanceStatus(url, t.signal), 409); }
  finally { model.end('{}'); }
  await waitForDrain(url, t.signal);
  assert.deepEqual(forwarded, ['/api/session/ses_1/model']);
});

for (const sentHeaders of [false, true]) test(`disconnect ${sentHeaders ? 'during' : 'before'} the upstream response keeps maintenance blocked until the write ends`, { timeout: 4000 }, async t => {
  const admitted = Promise.withResolvers();
  const { server, url, headers } = await workspaceGateway(t, async (req, res) => {
    for await (const _chunk of req) { /* Consume the submitted write. */ }
    admitted.resolve(res);
  });
  const client = disconnectedWrite(server, url, headers, '/api/mutate');
  const response = await admitted.promise;
  if (sentHeaders) {
    response.write('started');
    await client.responded;
  }
  client.request.destroy();
  await client.closed;
  try { assert.equal(await maintenanceStatus(url, t.signal), 409); }
  finally { response.end('completed'); }
  await waitForDrain(url, t.signal);
});

for (const termination of ['abort', 'end']) test(`a truncated upstream response on ${termination} closes the client and releases maintenance`, { timeout: 4000 }, async t => {
  const admitted = Promise.withResolvers();
  const { url, headers } = await workspaceGateway(t, async (req, res) => {
    for await (const _chunk of req) { /* Consume the submitted write. */ }
    res.writeHead(200, { 'content-length': '20', connection: 'close' });
    res.write('partial');
    admitted.resolve(res);
  });
  const response = await fetch(url + '/api/mutate', { method: 'POST', headers, body: '{}', signal: t.signal });
  const upstream = await admitted.promise;
  assert.equal(await maintenanceStatus(url, t.signal), 409);
  const broken = assert.rejects(response.text());
  if (termination === 'abort') upstream.destroy();
  else upstream.end();
  await broken;
  assert.equal(await maintenanceStatus(url, t.signal), 200);
});

function upgradeStatus(url, headers) {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { headers: { ...headers, connection: 'Upgrade', upgrade: 'websocket' } });
    request.once('response', response => { response.resume(); response.once('end', () => resolve(response.statusCode)); });
    request.once('upgrade', (response, socket) => { socket.destroy(); resolve(response.statusCode); });
    request.once('error', reject); request.end();
  });
}

test('a WebSocket closed during authorization acquires no later cleanup listeners or upstream connection', { timeout: 4000 }, async t => {
  const authenticating = Promise.withResolvers();
  const authorized = Promise.withResolvers();
  let first = true;
  const { server, upstream, url, headers } = await workspaceGateway(t, (req, res) => { req.resume(); res.end('OK'); }, async () => {
    if (first) { first = false; authenticating.resolve(); await authorized.promise; }
    return Response.json({ author: 'Alice', subject: 'alice' });
  });
  t.after(() => authorized.resolve());
  let upgrades = 0;
  upstream.on('upgrade', (_req, socket) => { upgrades++; socket.destroy(); });
  const accepted = Promise.withResolvers();
  const handler = server.listeners('upgrade')[0];
  server.removeListener('upgrade', handler);
  server.on('upgrade', (req, socket, head) => { accepted.resolve({ socket, completed: handler(req, socket, head) }); });
  const request = http.request(url + '/api/pty/test/connect', { headers: { ...headers, connection: 'Upgrade', upgrade: 'websocket' } });
  request.on('error', error => { assert.equal(error.code, 'ECONNRESET'); });
  request.end();
  const { socket, completed } = await accepted.promise;
  await authenticating.promise;
  const closed = once(socket, 'close');
  request.destroy();
  socket.destroy();
  await closed;
  const listeners = socket.listenerCount('close');
  authorized.resolve();
  await completed;
  assert.equal(socket.listenerCount('close'), listeners, 'a close handler added after close can never clean up its resources');
  assert.equal(await (await fetch(url + '/api/probe', { headers, signal: t.signal })).text(), 'OK');
  assert.equal(upgrades, 0);
});

test('maintenance requires both a loopback peer and the root credential', async t => {
  let forwarded = 0;
  const { url, headers, server } = await workspaceGateway(t, (_req, res) => { forwarded++; res.end('OK'); });
  for (const options of [
    { method: 'POST', headers },
    { method: 'POST', headers: { authorization: 'Bearer wrong-test-credential' } },
    { method: 'GET', headers: maintenanceHeaders },
  ]) {
    assert.equal((await fetch(url + '/__teamforge/maintenance?paused=1', options)).status, 403);
  }
  // Supply the network boundary directly: a valid credential must not make a
  // non-loopback peer privileged, even when forwarding headers claim localhost.
  const remoteStatus = await new Promise(resolve => {
    server.emit('request', {
      url: '/__teamforge/maintenance?paused=1', method: 'POST',
      headers: { ...maintenanceHeaders, 'x-forwarded-for': '127.0.0.1' }, socket: { remoteAddress: '203.0.113.10' },
    }, { writeHead(status) { this.status = status; }, end() { resolve(this.status); } });
  });
  assert.equal(remoteStatus, 403);
  assert.equal((await fetch(url + '/api/mutate', { method: 'POST', headers, body: '{}' })).status, 200);
  assert.equal(forwarded, 1, 'denied maintenance must neither proxy nor pause the workspace');
});

test('maintenance pauses writes and new WebSockets, permits reads, and unpauses both', async t => {
  const forwarded = [];
  const { url, headers, upstream } = await workspaceGateway(t, (req, res) => { forwarded.push(req.method); res.end('OK'); });
  let upgrades = 0;
  upstream.on('upgrade', (_req, socket) => {
    upgrades++;
    socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  });
  const maintenance = paused => fetch(url + '/__teamforge/maintenance?paused=' + paused, { method: 'POST', headers: maintenanceHeaders });
  assert.equal((await maintenance('1')).status, 200);
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const response = await fetch(url + '/api/mutate', { method, headers, body: '{}' });
    assert.equal(response.status, 503);
    assert.match(await response.text(), /upgrading/);
  }
  assert.equal(await upgradeStatus(url + '/api/pty/test/connect', headers), 503);
  assert.equal(upgrades, 0);
  assert.deepEqual(forwarded, []);
  assert.equal((await fetch(url + '/api/session', { headers })).status, 200);
  assert.deepEqual(forwarded, ['GET']);
  assert.equal((await maintenance('0')).status, 200);
  assert.equal((await fetch(url + '/api/mutate', { method: 'POST', headers, body: '{}' })).status, 200);
  assert.equal(await upgradeStatus(url + '/api/pty/test/connect', headers), 101);
  assert.equal(upgrades, 1);
  assert.deepEqual(forwarded, ['GET', 'POST']);
});

test('maintenance reports 409 for an admitted write and blocks new writes until it finishes', async t => {
  const admitted = Promise.withResolvers();
  let forwarded = 0;
  const { url, headers } = await workspaceGateway(t, (_req, res) => { forwarded++; admitted.resolve(res); });
  const pending = fetch(url + '/api/mutate', { method: 'POST', headers, body: '{}' });
  const upstreamResponse = await admitted.promise;
  const maintenance = paused => fetch(url + '/__teamforge/maintenance?paused=' + paused, { method: 'POST', headers: maintenanceHeaders });
  try {
    assert.equal((await maintenance('1')).status, 409);
    assert.equal((await fetch(url + '/api/mutate', { method: 'POST', headers, body: '{}' })).status, 503);
    assert.equal(forwarded, 1);
  } finally {
    upstreamResponse.end('completed');
    assert.equal(await (await pending).text(), 'completed');
    await maintenance('0');
  }
  assert.equal((await maintenance('1')).status, 200, 'completed writes must leave the in-flight count');
  assert.equal((await maintenance('0')).status, 200);
});

test('workspace discovery skips inherited child metadata and finds the root on the next page', async t => {
  const listed = []; let created = 0;
  const { url, headers } = await workspaceGateway(t, (req, res) => {
    const request = new URL(req.url, 'http://localhost');
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST') {
      created++;
      return res.end(JSON.stringify({ data: { id: 'ses_wrongnew' } }));
    }
    listed.push(request.searchParams.get('cursor'));
    const result = request.searchParams.get('cursor') === 'next-page'
      ? { data: [{ id: 'ses_root', metadata: { teamforgeChannel: 'one' } }], cursor: {} }
      : { data: [
        { id: 'ses_child', parentID: 'ses_root', metadata: { teamforgeChannel: 'one' } },
        { id: 'ses_other', metadata: { teamforgeChannel: 'other' } },
      ], cursor: { next: 'next-page' } };
    res.end(JSON.stringify(result));
  });
  const response = await fetch(url + '/api/teamforge/context', { headers });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).sessionId, 'ses_root');
  assert.deepEqual(listed, [null, 'next-page']);
  assert.equal(created, 0, 'an existing channel conversation must not be replaced');
});


test('team attachments stay shared without starting an agent; @agent uses the selected model', async t => {
  const forwarded = [];
  const { url, headers } = await workspaceGateway(t, async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    forwarded.push({ path: req.url, body: JSON.parse(body) });
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}');
  });
  const files = [{ uri: 'data:text/plain;base64,aGVsbG8=', name: 'brief.txt' }];
  const send = body => fetch(url + '/api/session/ses_1/prompt', { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal((await send({ text: 'For everyone', files, resume: true, metadata: { teamforgeHuman: true, teamforgeAuthor: 'Forged' } })).status, 200);
  assert.equal(forwarded[0].body.resume, false);
  assert.equal(forwarded[0].body.metadata.teamforgeAuthor, 'Alice');
  assert.deepEqual(forwarded[0].body.files, files);
  assert.equal((await send({ text: '@agent summarize this file', files })).status, 200);
  assert.equal(forwarded.length, 2, 'neither send switches the selected model');
  assert.equal(forwarded[1].body.text, 'summarize this file');
  assert.notEqual(forwarded[1].body.resume, false);
  assert.deepEqual(forwarded[1].body.files, files);
});

test('only current admins delete chats and default context recovers after a chat is deleted', async t => {
  let admin = false; let deleted = 0; let created = 0;
  const rows = new Map([['ses_original', { id: 'ses_original', metadata: { teamforgeChannel: 'one' } }], ['ses_other', { id: 'ses_other', location: { directory: '/old-repo' } }]]);
  const upstream = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    const path = new URL(req.url, 'http://localhost').pathname;
    if (path === '/api/session' && req.method === 'GET') return res.end(JSON.stringify({ data: [...rows.values()], cursor: {} }));
    if (path === '/api/session' && req.method === 'POST') {
      created++; const row = { id: 'ses_replacement', metadata: { teamforgeChannel: 'one' } }; rows.set(row.id, row); return res.end(JSON.stringify({ data: row }));
    }
    const id = path.split('/').at(-1);
    if (req.method === 'DELETE') { rows.delete(id); deleted++; res.writeHead(204); return res.end(); }
    if (!rows.has(id)) { res.writeHead(404); return res.end('{}'); }
    res.end(JSON.stringify({ data: rows.get(id) }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const gateway = createChannelGateway({ channel: 'one', origin: 'https://room.vercel.run', portal: 'https://teamforge.example', secret: 'fixture-root' }, {
    upstreamPort: upstream.address().port,
    fetchImpl: async (url, options) => {
      if (url.startsWith('http://127.0.0.1:')) return fetch(url, options);
      const value = JSON.parse(options.body); assert.equal(value.protocol, 2);
      if (value.action === 'manage-chats') return Response.json({ ok: admin }, { status: admin ? 200 : 403 });
      if (value.action === 'workspace') return Response.json({ channel: { id: 'one', name: 'one', repo: '', directory: '/repo' }, channels: [], actor: { name: 'Member', owner: false } });
      return Response.json({ author: 'Member', subject: 'member' });
    },
  });
  await new Promise(resolve => gateway.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await gateway.close(); upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); });
  const url = `http://127.0.0.1:${gateway.server.address().port}`;
  const headers = { cookie: '__Host-teamforge=' + 's'.repeat(43), origin: 'https://room.vercel.run' };
  const context = async query => (await fetch(url + '/api/teamforge/context' + query, { headers })).json();
  assert.equal((await context('')).sessionId, 'ses_original');
  for (const path of ['/api/session/ses_original', '/api/%73ession/ses_original/', '/api/session/%73es_original']) {
    assert.equal((await fetch(url + path, { method: 'DELETE', headers })).status, 403);
  }
  assert.equal(deleted, 0);
  admin = true; assert.equal((await fetch(url + '/api/session/ses_original', { method: 'DELETE', headers })).status, 204);
  assert.equal((await context('')).sessionId, 'ses_replacement');
  rows.delete('ses_replacement');
  assert.equal((await context('')).sessionId, 'ses_replacement'); assert.equal(created, 2);
  const selected = await context('?chat=ses_other'); assert.equal(selected.sessionId, 'ses_other'); assert.equal(selected.channel.directory, '/old-repo');
  const missing = await context('?chat=ses_original');
  assert.equal(missing.sessionId, null); assert.match(missing.notice, /deleted/); assert.equal(missing.portal, 'https://teamforge.example');
  assert.equal(created, 2, 'a deleted-chat link must not create a replacement');
});

test('client-resolved direct and queued prompts keep their model and remaining mentions', async t => {
  const forwarded = [];
  const { url, headers } = await workspaceGateway(t, async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    forwarded.push({ path: req.url, body: JSON.parse(body) });
    res.setHeader('content-type', 'application/json'); res.end('{}');
  });
  const prompt = { text: '@claude compare these', metadata: { teamforgeModelResolved: true } };
  assert.equal((await fetch(url + '/api/session/ses_1/prompt', { method: 'POST', headers, body: JSON.stringify(prompt) })).status, 200);
  assert.deepEqual(forwarded.map(request => request.path), ['/api/session/ses_1/prompt']);
  assert.equal(forwarded[0].body.text, prompt.text);
  assert.equal(forwarded[0].body.metadata.teamforgeAuthor, 'Alice');
  const item = { text: '@claude compare these', content: '@agent @claude compare these', sendConfig: { providerID: 'openai', modelID: 'gpt-6', variant: 'high' } };
  assert.equal((await fetch(url + '/api/message-queue/sessions/ses_1/items', { method: 'POST', headers, body: JSON.stringify({ directory: '/repo', item }) })).status, 200);
  assert.equal(forwarded.length, 2);
  assert.equal(forwarded[1].body.item.text, item.text);
  assert.equal(forwarded[1].body.item.content, item.content);
  assert.deepEqual(forwarded[1].body.item.sendConfig, item.sendConfig);
  const selected = { text: '@agent keep this literal', metadata: { teamforgeModelResolved: true } };
  assert.equal((await fetch(url + '/api/session/ses_1/prompt', { method: 'POST', headers, body: JSON.stringify(selected) })).status, 200);
  assert.equal(forwarded[2].body.text, selected.text);
  for (const sendConfig of [{ providerID: 123, modelID: 'gpt-6' }, { providerID: 'openai', modelID: { id: 'gpt-6' } }]) {
    const invalid = { ...item, sendConfig };
    assert.equal((await fetch(url + '/api/message-queue/sessions/ses_1/items', { method: 'POST', headers, body: JSON.stringify({ directory: '/repo', item: invalid }) })).status, 200);
    assert.deepEqual(forwarded.at(-1).body.item.sendConfig, sendConfig);
    assert.equal(forwarded.at(-1).body.item.text, item.text);
  }
});
