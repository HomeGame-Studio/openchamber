const escape = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

export async function channelMembersDialog({ channel, actor, api, dialog, container }) {
  dialog(`Members of #${channel.name}`, '<p>Loading members…</p>');
  try {
    const { members, canManage } = await api('members', { channel: channel.id }, 'GET');
    container.innerHTML = `<p>Admins can connect their GitHub, create channels, and manage repositories and members in channels they can access. Promoting someone does not add them to other private channels.</p><p>The workspace owner always has access to every channel.</p><p class="error" role="alert" id="members-error"></p>` + members.map(member => {
      const editable = canManage && member.id !== actor.id && member.role !== 'owner';
      return `<div class="member"><span>${escape(member.name || member.email || member.id)}</span>${editable ? `<label>Workspace role<select aria-label="Role for ${escape(member.name || member.email)}" data-role="${escape(member.id)}"><option value="member" ${member.role === 'member' ? 'selected' : ''}>Member</option><option value="admin" ${member.role === 'admin' ? 'selected' : ''}>Admin</option></select></label>${channel.systemKind === 'welcome' ? '' : `<button data-remove="${escape(member.id)}">Remove from channel</button>`}` : `<span>${member.role === 'owner' ? 'Owner' : member.role === 'admin' ? 'Admin' : 'Member'}${member.id === actor.id ? ' · You' : ''}</span>`}</div>`;
    }).join('');
    container.onchange = async event => {
      const select = event.target.closest('[data-role]'); if (!select) return;
      const member = members.find(row => row.id === select.dataset.role);
      const controls = [...select.closest('.member').querySelectorAll('button,select')];
      controls.forEach(control => { control.disabled = true; });
      container.querySelector('#members-error').textContent = '';
      try { const result = await api('set-role', { channel: channel.id, member: member.id, role: select.value }); member.role = result.member.role; }
      catch (error) { select.value = member.role; container.querySelector('#members-error').textContent = error.message; }
      finally { controls.forEach(control => { control.disabled = false; }); }
    };
    container.onclick = async event => {
      const button = event.target.closest('[data-remove]'); if (!button) return;
      const row = button.closest('.member'); const controls = [...row.querySelectorAll('button,select')];
      controls.forEach(control => { control.disabled = true; });
      try { await api('revoke', { channel: channel.id, member: button.dataset.remove }); row.remove(); }
      catch (error) { container.querySelector('#members-error').textContent = error.message; controls.forEach(control => { control.disabled = false; }); }
    };
  } catch (error) { container.textContent = error.message; }
}
