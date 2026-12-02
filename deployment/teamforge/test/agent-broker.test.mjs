import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createAgentBroker } from '../lib/agent-broker.mjs';
import { agentNetworkPolicy } from '../lib/agent-network.mjs';

const config = { portal: 'https://portal.example', channel: 'channel-a', secret: 'disposable-broker-secret' };
async function fixture(t, fetchImpl) {
  const server = createAgentBroker(config, { fetchImpl });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return 'http://127.0.0.1:' + server.address().port;
}
const post = (url, body, headers = {}) => fetch(url + '/github', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('broker keeps runtime credential server-side and fixes channel and portal', async t => {
  let called = false;
  const url = await fixture(t, async (url, options) => {
    called = true;
    assert.equal(String(url), 'https://portal.example/api/collaboration');
    assert.equal(options.headers.authorization, 'Bearer ' + config.secret);
    assert.equal(options.redirect, 'error');
    const body = JSON.parse(options.body);
    assert.equal(body.channel, 'channel-a');
    assert.equal(body.action, 'github-publish');
    return Response.json({ branch: 'teamforge/test', commit: 'a'.repeat(40), prUrl: 'https://github.com/HomeGame-Studio/test/pull/1', token: config.secret });
  });
  const response = await post(url, { action: 'pr', channel: 'another', repo: 'another/repo' });
  assert.equal(response.status, 200);
  assert.ok(called);
  assert.deepEqual(Object.keys(await response.json()).sort(), ['branch', 'commit', 'prUrl']);
});

test('browser-origin requests and unknown operations never reach the publisher', async t => {
  const url = await fixture(t, () => { throw new Error('Must not cross boundary'); });
  assert.equal((await post(url, { action: 'pr' }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await post(url, { action: 'delete-repo' })).status, 400);
  assert.equal((await fetch(url + '/github')).status, 404);
  assert.equal((await fetch(url + '/health')).status, 200);
});

test('unexpected upstream failures do not reveal credentials', async t => {
  const url = await fixture(t, () => { throw new Error(config.secret); });
  const response = await post(url, { action: 'pr' });
  assert.equal(response.status, 502);
  assert.ok(!(await response.text()).includes(config.secret));
});

test('public-domain access retains hidden model credentials and denies private ranges', () => {
  const policy = agentNetworkPolicy('https://portal.example', 'disposable-key');
  assert.deepEqual(policy.allow['*'], []);
  assert.equal(policy.allow['ai-gateway.vercel.sh'][0].transform[0].headers.authorization, 'Bearer disposable-key');
  assert.ok(policy.subnets.deny.includes('169.254.0.0/16'));
  assert.ok(policy.subnets.deny.includes('10.0.0.0/8'));
  assert.ok(policy.subnets.deny.includes('fc00::/7'));
  assert.equal(agentNetworkPolicy('https://portal.example', 'key', { webEnabled: false }).allow['*'], undefined);
});
