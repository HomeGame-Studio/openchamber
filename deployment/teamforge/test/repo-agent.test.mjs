import test from 'node:test';
import assert from 'node:assert/strict';
import { validateRepoBinding } from '../lib/repo-binding.mjs';
import { parseAgentEvents } from '../lib/agent-runner.mjs';
import { claimRunSlot, releaseRunSlot } from '../lib/run-store.mjs';

test('accepts one HomeGame repository and bounded channel context', () => {
  const binding = validateRepoBinding({ repo: 'HomeGame-Studio/teamforge', context: ' Run tests. ' });
  assert.equal(binding.repo, 'HomeGame-Studio/teamforge');
  assert.equal(binding.context, 'Run tests.');
  assert.ok(binding.updatedAt);
  assert.equal(validateRepoBinding({ repo: 'https://github.com/HomeGame-Studio/teamforge.git/' }).repo, 'HomeGame-Studio/teamforge');
});

test('rejects arbitrary repository URLs and other organizations', () => {
  assert.throws(() => validateRepoBinding({ repo: 'https://github.com.evil.test/HomeGame-Studio/teamforge' }));
  assert.throws(() => validateRepoBinding({ repo: 'https://github.com/HomeGame-Studio/teamforge/tree/main' }));
  assert.throws(() => validateRepoBinding({ repo: 'Other-Org/private' }));
  assert.throws(() => validateRepoBinding({ repo: 'HomeGame-Studio/../secret' }));
  assert.throws(() => validateRepoBinding({ repo: 'HomeGame-Studio/teamforge', context: 'x'.repeat(8001) }));
});

test('parses OpenCode text and tool events without surfacing raw JSON', () => {
  const output = [
    JSON.stringify({ type: 'tool_use', sessionID: 'ses_example123', part: { tool: 'edit', state: { title: 'Changed app.js', status: 'completed' } } }),
    JSON.stringify({ type: 'text', sessionID: 'ses_example123', part: { text: 'Implemented the feature.' } }),
    'not-json',
  ].join('\n');
  const parsed = parseAgentEvents(output);
  assert.equal(parsed.summary, 'Implemented the feature.');
  assert.equal(parsed.sessionId, 'ses_example123');
  assert.deepEqual(parsed.events, [{ tool: 'edit', title: 'Changed app.js', status: 'completed' }]);
});

test('allows only one active run per channel', async () => {
  assert.equal(await claimRunSlot('test-room', 'run-a'), true);
  assert.equal(await claimRunSlot('test-room', 'run-b'), false);
  await releaseRunSlot('test-room', 'run-a');
  assert.equal(await claimRunSlot('test-room', 'run-b'), true);
  await releaseRunSlot('test-room', 'run-b');
});
