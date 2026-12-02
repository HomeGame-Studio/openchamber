import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { configureImageGeneration, configureImageSettings, DEFAULT_IMAGE_MODEL } from '../lib/image-generation.mjs';

function fixture(initial = {}) {
  const settings = structuredClone(initial);
  const writes = [];
  const calls = [];
  const models = [{ providerID: 'vercel', modelID: 'bfl/flux-2-klein-4b', type: 'image' }];
  let failure;
  let ignoreWrite = false;
  const fetchImpl = async (url, options) => {
    assert.equal(new URL(url).origin, 'http://127.0.0.1:3000');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.authorization, undefined);
    assert.equal(options.headers['x-opencode-directory'], '/vercel/sandbox');
    calls.push({ url, method: options.method || 'GET' });
    if (failure) return failure();
    if (url.endsWith('/api/model?types=image')) return Response.json({ data: models });
    assert.ok(url.endsWith('/api/config/settings'));
    if (options.method === 'PUT') {
      const changes = JSON.parse(options.body);
      writes.push(changes);
      if (!ignoreWrite) Object.assign(settings, changes);
    }
    return Response.json(settings);
  };
  return { settings, writes, calls, models, fetchImpl,
    fail: fn => { failure = fn; }, ignoreWrite: () => { ignoreWrite = true; } };
}

test('seeds the available Gateway image model through a minimal settings update and verifies persistence', async () => {
  const f = fixture({ theme: 'dark', projects: [{ id: 'one', path: '/vercel/sandbox' }], agentWebToolEnabled: false });
  const result = await configureImageSettings({ fetchImpl: f.fetchImpl });
  assert.deepEqual(result, { enabled: true, model: DEFAULT_IMAGE_MODEL, changed: true });
  assert.deepEqual(f.writes, [{ agentImageToolEnabled: true, agentImageModel: DEFAULT_IMAGE_MODEL }]);
  assert.equal(f.settings.theme, 'dark');
  assert.equal(f.settings.agentWebToolEnabled, false);
  assert.deepEqual(f.settings.projects, [{ id: 'one', path: '/vercel/sandbox' }]);
  assert.deepEqual(await configureImageSettings({ fetchImpl: f.fetchImpl }), { enabled: true, model: DEFAULT_IMAGE_MODEL, changed: false });
  assert.equal(f.writes.length, 1);
});

test('keeps the selected model and an explicit disabled preference on ordinary startup', async () => {
  const f = fixture({ agentImageToolEnabled: false, agentImageModel: 'vercel/recraft/recraft-v3', fontSize: 16 });
  assert.deepEqual(await configureImageSettings({ fetchImpl: f.fetchImpl }), { enabled: false, model: 'vercel/recraft/recraft-v3', changed: false });
  assert.equal(f.calls.length, 1);
  assert.equal(f.writes.length, 0);
  assert.deepEqual(await configureImageSettings({ fetchImpl: f.fetchImpl, enable: true }), { enabled: true, model: 'vercel/recraft/recraft-v3', changed: true });
  assert.deepEqual(f.writes, [{ agentImageToolEnabled: true }]);
  assert.equal(f.settings.fontSize, 16);
});

test('explicit activation can enable a workspace with no selected model', async () => {
  const f = fixture({ agentImageToolEnabled: false });
  await configureImageSettings({ fetchImpl: f.fetchImpl, enable: true });
  assert.deepEqual(f.writes, [{ agentImageToolEnabled: true, agentImageModel: DEFAULT_IMAGE_MODEL }]);
});

for (const kind of ['absent', 'chat', 'other-provider']) test(`does not enable an unusable ${kind} default model`, async () => {
  const f = fixture();
  if (kind === 'absent') f.models.length = 0;
  if (kind === 'chat') f.models[0].type = 'chat';
  if (kind === 'other-provider') f.models[0].providerID = 'another';
  await assert.rejects(configureImageSettings({ fetchImpl: f.fetchImpl, waitImpl: async () => {} }), /not available/);
  assert.equal(f.writes.length, 0);
  assert.equal(f.calls.filter(call => call.url.endsWith('/api/model?types=image')).length, 20);
});

test('waits for the image catalog on cold startup before enabling the tool', async () => {
  const f = fixture();
  const model = f.models.pop();
  let waits = 0;
  const result = await configureImageSettings({ fetchImpl: f.fetchImpl, waitImpl: async ms => {
    assert.equal(ms, 250);
    assert.equal(f.writes.length, 0);
    if (++waits === 2) f.models.push(model);
  } });
  assert.equal(waits, 2);
  assert.deepEqual(result, { enabled: true, model: DEFAULT_IMAGE_MODEL, changed: true });
});

test('failed and malformed reads never overwrite preferences; failed readback is not success', async () => {
  const f = fixture();
  f.fail(() => Response.json({ error: 'fixture' }, { status: 503 }));
  await assert.rejects(configureImageSettings({ fetchImpl: f.fetchImpl }), /HTTP 503/);
  f.fail(() => new Response('invalid JSON'));
  await assert.rejects(configureImageSettings({ fetchImpl: f.fetchImpl }), /invalid JSON/);
  f.fail(() => Response.json([]));
  await assert.rejects(configureImageSettings({ fetchImpl: f.fetchImpl }), /unavailable/);
  assert.equal(f.writes.length, 0);
  f.fail(null);
  f.ignoreWrite();
  await assert.rejects(configureImageSettings({ fetchImpl: f.fetchImpl }), /verified/);
});

test('the exact sandbox program executes as builder without needing credentials or external dependencies', async () => {
  const f = fixture();
  const sandbox = {
    asUser(user) {
      assert.equal(user, 'builder');
      return { async runCommand(command) {
        assert.equal(command.cmd, 'node');
        assert.equal(command.args[0], '-e');
        let output = '';
        const process = { argv: ['node', command.args[2]], exitCode: 0 };
        await vm.runInNewContext(command.args[1], {
          process, fetch: f.fetchImpl, AbortSignal,
          // Response.json() parses in its own realm; use this realm's builtins
          // to match a real node process running the generated function.
          Object, Array, String, JSON,
          console: { log: value => { output += value; }, error: () => {} },
        });
        return { exitCode: process.exitCode, stdout: async () => output };
      } };
    },
  };
  assert.deepEqual(await configureImageGeneration(sandbox, { enable: true }), { enabled: true, model: DEFAULT_IMAGE_MODEL, changed: true });
  f.settings.agentImageToolEnabled = false;
  assert.deepEqual(await configureImageGeneration(sandbox), { enabled: false, model: DEFAULT_IMAGE_MODEL, changed: false });
});

test('sandbox failures do not expose SDK credentials or report success', async () => {
  for (const kind of ['sdk-error', 'failed-command', 'invalid-result']) {
    const sandbox = { asUser() { return { async runCommand() {
      if (kind === 'sdk-error') throw new Error('fixture-sensitive-sdk-detail');
      return { exitCode: kind === 'failed-command' ? 1 : 0, stdout: async () => 'invalid' };
    } }; } };
    await assert.rejects(configureImageGeneration(sandbox), error => {
      assert.equal(error.status, 503);
      assert.match(error.message, /Gateway image catalog/);
      assert.ok(!error.message.includes('fixture-sensitive-sdk-detail'));
      return true;
    });
  }
});
