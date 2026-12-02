import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, symlink, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { materializeSkills, sharedSkillSync, waitForSkillCatalog } from '../lib/shared-skills.mjs';

test('skills materialize as portable Markdown, update, delete, and refuse unsafe paths', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tf-skills-')); t.after(() => rm(root, { recursive: true, force: true }));
  const skill = { name: 'review-pr', description: 'Review "changes"\ncarefully', instructions: 'Check tests.' };
  await materializeSkills([skill], root);
  const path = join(root, 'team-review-pr', 'SKILL.md');
  assert.match(await readFile(path, 'utf8'), /name: "team-review-pr"/);
  assert.match(await readFile(path, 'utf8'), /Check tests/);
  await materializeSkills([{ ...skill, instructions: 'Also check access.' }], root);
  assert.match(await readFile(path, 'utf8'), /Also check access/);
  await assert.rejects(materializeSkills([{ ...skill, name: '../escape' }], root));
  await assert.rejects(materializeSkills(null, root));
  assert.match(await readFile(path, 'utf8'), /Also check access/);
  await materializeSkills([], root); assert.deepEqual(await readdir(root), []);
  const outside = join(root, 'outside'); await mkdir(outside);
  await symlink(outside, join(root, 'team-review-pr'));
  await assert.rejects(materializeSkills([skill], root), /not protected/);
  assert.deepEqual(await readdir(outside), []);
});

test('sync serializes reads with writes and preserves files when loading fails', async () => {
  let release; const blocked = new Promise(resolve => { release = resolve; });
  let reads = 0; const saved = [];
  const sync = sharedSkillSync(async token => { reads++; if (token === 'one') await blocked; if (token === 'failed') throw Error('Offline'); return { skills: [token] }; }, async skills => saved.push(skills));
  const first = sync('one'); const second = sync('two');
  await Promise.resolve(); assert.equal(reads, 1); release();
  await Promise.all([first, second]); assert.deepEqual(saved, [['one'], ['two']]);
  await assert.rejects(sync('failed'), /Offline/); assert.equal(saved.length, 2);
  await sync('three'); assert.deepEqual(saved.at(-1), ['three']);
});

test('catalog barrier waits for updated instructions and for deleted skills to disappear', async () => {
  const skill = { name: 'review', description: 'Review', instructions: 'New instructions' };
  const entry = { name: 'team-review', description: 'Review', content: 'Old instructions', path: '/opt/teamforge/shared-skills/team-review/SKILL.md' };
  let reads = 0;
  await waitForSkillCatalog([skill], async () => ({ data: [{ ...entry, content: ++reads === 1 ? 'Old instructions' : 'New instructions' }] }));
  assert.equal(reads, 2);
  reads = 0;
  await waitForSkillCatalog([], async () => ({ data: ++reads === 1 ? [entry] : [] }));
  assert.equal(reads, 2);
});

test('catalog reads receive the remaining deadline and propagate cancellation', async t => {
  const controller = new AbortController(); let budget;
  t.mock.method(AbortSignal, 'timeout', milliseconds => { budget = milliseconds; return controller.signal; });
  const pending = waitForSkillCatalog([], signal => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  assert.ok(budget > 0 && budget <= 4000);
  controller.abort(new DOMException('Deadline reached', 'TimeoutError'));
  await assert.rejects(pending, { name: 'TimeoutError' });
});
