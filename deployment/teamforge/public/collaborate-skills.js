const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

export function channelSkillsDialog({ channel, channels, api, dialog, container }) {
  let entries = [];
  const show = html => { dialog(`Skills in #${channel.name}`, `<section class="shared-skills">${html}</section>`); return container.querySelector('.shared-skills'); };
  const report = (root, message) => { if (root.isConnected) root.querySelector('[role="status"]').textContent = message; };
  async function list(message = '') {
    const root = show('<p role="status">Loading skills…</p>');
    try {
      const result = await api('skills', { channel: channel.id }, 'GET');
      if (!root.isConnected) return;
      entries = result.skills;
      root.innerHTML = `<p>Reusable instructions for everyone in this channel. Use <code>@agent $team-skill-name</code> in chat.</p>
        <button data-new class="primary">Create skill</button><p role="status">${escape(message)}</p>
        <div class="skill-list">${entries.length ? entries.map(skill => `<article class="skill-row"><div><strong>${escape(skill.name)}</strong><p>${escape(skill.description)}</p><small>Updated by ${escape(skill.updatedBy)} · version ${skill.revision}</small></div><button data-edit="${escape(skill.id)}">Open</button></article>`).join('') : '<p>No shared skills yet. Add a workflow your team uses often, such as reviewing a PR or preparing a presentation.</p>'}</div>`;
      root.querySelector('[data-new]').onclick = () => edit();
      root.querySelectorAll('[data-edit]').forEach(button => { button.onclick = () => edit(entries.find(skill => skill.id === button.dataset.edit)); });
    } catch (error) {
      if (!root.isConnected) return;
      root.innerHTML = `<p role="status">${escape(error.message)}</p><button data-retry>Retry</button>`;
      root.querySelector('[data-retry]').onclick = () => list();
    }
  }
  function edit(skill) {
    const otherChannels = channels.filter(item => item.id !== channel.id);
    const root = show(`<button data-back type="button">All skills</button>
      <form data-editor><label>Name<input name="name" required maxlength="55" pattern="[a-z][a-z0-9]*(-[a-z0-9]+)*" placeholder="review-pr" value="${escape(skill?.name || '')}"></label>
      <label>When should the agent use it?<input name="description" required maxlength="500" placeholder="Review a pull request for bugs, security issues, and missing tests." value="${escape(skill?.description || '')}"></label>
      <label>Instructions<textarea name="instructions" required maxlength="32000" rows="12" placeholder="Describe the steps, tools, checks, and expected output…">${escape(skill?.instructions || '')}</textarea></label>
      <p>Channel members can use and edit these instructions. Skills use the agent’s existing tools and access.</p><p role="status" aria-live="polite"></p>
      <button class="primary" type="submit">${skill ? 'Save changes' : 'Create skill'}</button></form>
      ${skill ? `<label>Use in chat<input readonly aria-label="Skill invocation" value="@agent $team-${escape(skill.name)} your task here"></label>
      <div class="skill-actions"><button data-export>Download SKILL.md</button><button data-delete>Delete skill</button></div>
      <label>Share a copy with another channel<select data-target><option value="">Choose a channel</option>${otherChannels.map(item => `<option value="${escape(item.id)}">#${escape(item.name)}</option>`).join('')}</select></label>
      <p>The destination’s members will see this skill. Future edits stay separate.</p><button data-share ${otherChannels.length ? '' : 'disabled'}>Share copy</button>` : ''}`);
    root.querySelector('[data-back]').onclick = () => list();
    const form = root.querySelector('form[data-editor]');
    form.onsubmit = async event => {
      event.preventDefault(); const button = form.querySelector('button[type="submit"]'); button.disabled = true;
      report(root, 'Saving…');
      try {
        const value = Object.fromEntries(new FormData(form));
        const result = await api('save-skill', { channel: channel.id, skill: { ...value, id: skill?.id, revision: skill?.revision } });
        if (!root.isConnected) return;
        edit(result.skill); report(container.querySelector('.shared-skills'), 'Saved. Type $ in the workspace to find this skill.');
      } catch (error) { report(root, error.message); }
      finally { button.disabled = false; }
    };
    if (!skill) return;
    root.querySelector('[data-export]').onclick = () => {
      const content = `---\nname: ${JSON.stringify('team-' + skill.name)}\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${skill.instructions}\n`;
      const url = URL.createObjectURL(new Blob([content], { type: 'text/markdown;charset=utf-8' }));
      const link = document.createElement('a'); link.href = url; link.download = 'SKILL.md'; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    };
    root.querySelector('[data-delete]').onclick = async event => {
      if (!confirm(`Delete ${skill.name} from this channel? Copies shared to other channels will remain.`)) return;
      const button = event.currentTarget; button.disabled = true;
      try { await api('delete-skill', { channel: channel.id, id: skill.id, revision: skill.revision }); if (root.isConnected) await list('Skill deleted.'); }
      catch (error) { report(root, error.message); button.disabled = false; }
    };
    root.querySelector('[data-share]').onclick = async event => {
      const target = root.querySelector('[data-target]').value;
      if (!target) return report(root, 'Choose a destination channel.');
      const button = event.currentTarget; button.disabled = true; report(root, 'Sharing…');
      try { await api('share-skill', { channel: channel.id, id: skill.id, revision: skill.revision, target }); report(root, `Shared with #${otherChannels.find(item => item.id === target).name}.`); }
      catch (error) { report(root, error.message); }
      finally { button.disabled = false; }
    };
  }
  return list();
}
