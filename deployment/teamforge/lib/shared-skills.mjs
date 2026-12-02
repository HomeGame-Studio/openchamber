import { mkdir, lstat, readFile, writeFile, rename, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

export const sharedSkillsDirectory = '/opt/teamforge/shared-skills';
const validName = /^(?=.{1,55}$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export function parseSharedSkills(input) {
  assert.ok(Array.isArray(input) && input.length <= 100, 'Invalid shared skills response.');
  return input.map(skill => {
    assert.match(skill.name, validName);
    assert.match(skill.description, /^[\s\S]{1,500}$/);
    assert.match(skill.instructions, /^[\s\S]{1,32000}$/);
    return { name: skill.name, description: skill.description, instructions: skill.instructions };
  });
}
export function skillMarkdown(skill) {
  return `---\nname: ${JSON.stringify('team-' + skill.name)}\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${skill.instructions}\n`;
}
async function protectedDirectory(path) {
  await mkdir(path, { mode: 0o755 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o022)) throw new Error('Shared skills directory is not protected.');
}
export async function materializeSkills(input, root = sharedSkillsDirectory) {
  const skills = parseSharedSkills(input);
  await protectedDirectory(root);
  const wanted = new Set();
  for (const skill of skills) {
    const name = 'team-' + skill.name; wanted.add(name);
    const folder = join(root, name); await protectedDirectory(folder);
    const path = join(folder, 'SKILL.md'); const content = skillMarkdown(skill);
    const previous = await readFile(path, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    if (previous === content) continue;
    const temp = join(folder, randomUUID() + '.tmp');
    try { await writeFile(temp, content, { flag: 'wx', mode: 0o644 }); await rename(temp, path); }
    finally { await rm(temp, { force: true }); }
  }
  for (const name of await readdir(root)) {
    if (!/^team-[a-z0-9-]+$/.test(name) || wanted.has(name)) continue;
    const folder = join(root, name); await protectedDirectory(folder);
    await rm(folder, { recursive: true });
  }
}

export function sharedSkillSync(load, materialize = materializeSkills) {
  let pending = Promise.resolve();
  return (token, verify = async () => {}) => {
    const next = pending.then(async () => { const { skills } = await load(token); await materialize(skills); await verify(skills); });
    pending = next.catch(() => {});
    return next;
  };
}

export async function waitForSkillCatalog(skills, read, root = sharedSkillsDirectory) {
  const expected = parseSharedSkills(skills);
  const deadline = performance.now() + 4000;
  while (performance.now() < deadline) {
    const remaining = Math.max(1, Math.ceil(deadline - performance.now()));
    const result = await read(AbortSignal.timeout(remaining)); const list = result.data || result;
    if (!Array.isArray(list)) throw new Error('Invalid native skills response.');
    const managed = list.filter(skill => skill.path?.startsWith(root + '/'));
    if (managed.length === expected.length && expected.every(skill => managed.some(item =>
      item.name === 'team-' + skill.name && item.description === skill.description && item.content?.trim() === skill.instructions.trim()))) return;
    await delay(Math.min(100, Math.max(0, deadline - performance.now())));
  }
  throw new Error('The agent is still refreshing shared skills. Retry shortly.');
}
