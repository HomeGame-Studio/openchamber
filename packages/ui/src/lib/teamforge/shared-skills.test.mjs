import test from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import { channelSkillsDialog } from '../../../../../deployment/teamforge/public/collaborate-skills.js';

test('members create, edit, and explicitly share skills; failed saves preserve their draft', async t => {
  const window = new Window(); const original = globalThis.FormData; globalThis.FormData = window.FormData;
  t.after(async () => { globalThis.FormData = original; await window.happyDOM.close(); });
  const document = window.document; document.body.innerHTML = '<h2></h2><div id="content"></div>';
  const container = document.querySelector('#content'); const calls = []; let skill; let failSave = false;
  const channel = { id: 'a', name: 'alpha' };
  await channelSkillsDialog({ channel, channels: [channel, { id: 'b', name: 'beta' }], container,
    dialog(title, html) { document.querySelector('h2').textContent = title; container.innerHTML = html; },
    api: async (action, input) => {
      calls.push({ action, input });
      if (action === 'skills') return { skills: [] };
      if (action === 'save-skill') {
        if (failSave) throw Error('A teammate changed this skill. Reload it before saving.');
        skill = { ...input.skill, id: 'skill-a', revision: (input.skill.revision || 0) + 1, updatedBy: 'Alice' }; return { skill };
      }
      if (action === 'share-skill') return { skill: { ...skill, id: 'copy' } };
      assert.fail(action);
    },
  });
  container.querySelector('[data-new]').click();
  let form = container.querySelector('[data-editor]');
  form.elements.name.value = 'review-pr'; form.elements.description.value = 'Review changes'; form.elements.instructions.value = 'Run tests.';
  await form.onsubmit({ preventDefault() {} });
  assert.match(container.textContent, /Saved/);
  assert.equal(container.querySelector('[aria-label="Skill invocation"]').value, '@agent $team-review-pr your task here');
  form = container.querySelector('[data-editor]'); failSave = true; form.elements.instructions.value = 'My unsaved draft';
  await form.onsubmit({ preventDefault() {} });
  assert.equal(form.elements.instructions.value, 'My unsaved draft'); assert.match(container.textContent, /teammate changed/);
  container.querySelector('[data-target]').value = 'b';
  const share = container.querySelector('[data-share]'); await share.onclick({ currentTarget: share });
  assert.match(container.textContent, /Shared with #beta/);
  assert.deepEqual(calls.at(-1), { action: 'share-skill', input: { channel: 'a', id: 'skill-a', revision: 1, target: 'b' } });
});
