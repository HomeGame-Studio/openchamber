import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createChannelGateway, modelMention } from '../lib/channel-gateway.mjs';

test('model mentions route aliases and exact provider/model ids', () => {
  assert.deepEqual(modelMention('@claude build this'), { model: 'anthropic/claude-sonnet-4.6', text: 'build this' });
  assert.deepEqual(modelMention('@openai/gpt-5.4 build this'), { model: 'openai/gpt-5.4', text: 'build this' });
  assert.equal(modelMention('ask @someone about this'), null);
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
  const queued = await fetch(url + '/api/message-queue/sessions/ses_1/items', { method: 'POST', headers, body: JSON.stringify({ directory: '/repo', item: { text: '@claude review next', content: '@claude review next', attachments: [], sendConfig: { providerID: 'old', modelID: 'old', variant: 'high', agent: 'build' } } }) });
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

async function workspaceGateway(t, upstreamHandler) {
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

function upgradeStatus(url, headers) {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { headers: { ...headers, connection: 'Upgrade', upgrade: 'websocket' } });
    request.once('response', response => { response.resume(); response.once('end', () => resolve(response.statusCode)); });
    request.once('upgrade', (response, socket) => { socket.destroy(); resolve(response.statusCode); });
    request.once('error', reject); request.end();
  });
}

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
