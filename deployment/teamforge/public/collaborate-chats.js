const escape = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

export function removeChannelDialog({ channel, api, dialog, container, onChanged }) {
  dialog(`Remove #${channel.name}`, `<p>Remove this channel from Channels. Its chats, files, skills, and member access stay available under <strong>Saved chats</strong>. You can restore the channel later.</p><p>Deleting chats is a separate action in Chats and requires its own confirmation.</p><form id="remove-channel-form"><label>Type ${escape(channel.name)} to confirm<input name="confirmation" required autocomplete="off"></label><p class="error" role="alert"></p><button class="danger">Remove channel, keep chats</button></form>`);
  const form = container.querySelector('form');
  form.onsubmit = async event => {
    event.preventDefault(); const button = form.querySelector('button'); button.disabled = true;
    try { const result = await api('remove-channel', { channel: channel.id, confirmation: form.elements.confirmation.value }); await onChanged(result.channel); }
    catch (error) { form.querySelector('[role="alert"]').textContent = error.message; }
    finally { button.disabled = false; }
  };
}

export async function chatsDialog({ channel, api, dialog, container, openChat }) {
  dialog(`Chats from #${channel.name}`, '<p>Loading chats. An idle workspace may need a moment to wake up.</p>');
  let chats, canDelete;
  try { ({ chats, canDelete } = await api('chats', { channel: channel.id }, 'GET')); }
  catch (error) { container.textContent = error.message; return; }
  const render = () => {
    container.innerHTML = '<p>These chats belong to the same workspace. Removing its channel keeps them here. Deleting a chat removes it for everyone.</p>' + (chats.length ? chats.map(chat => `<div class="member"><span>${escape(chat.title)}${chat.parentId ? ' · Agent subchat' : ''}</span><button data-open="${escape(chat.id)}">Open</button>${canDelete ? `<button class="danger" data-delete="${escape(chat.id)}">Delete chat</button>` : ''}</div>`).join('') : '<p>No chats yet. Open the workspace to start one.</p>');
    container.onclick = event => {
      const open = event.target.closest('[data-open]'); if (open) { void openChat(open.dataset.open); return; }
      const button = event.target.closest('[data-delete]'); if (!button) return;
      const chat = chats.find(row => row.id === button.dataset.delete);
      container.innerHTML = `<h3>Delete ${escape(chat.title)}?</h3><p>This permanently deletes this chat and its agent subchats for everyone. Other chats, the channel, and repository files remain.</p><form id="delete-chat-form"><label><input type="checkbox" name="confirmed" required> I approve deleting this chat and its agent subchats.</label><p class="error" role="alert"></p><button class="danger">Permanently delete chat</button><button type="button" id="cancel-delete">Cancel</button></form>`;
      container.onclick = null;
      container.querySelector('#cancel-delete').onclick = render;
      const form = container.querySelector('form');
      form.onsubmit = async event => {
        event.preventDefault(); if (!form.elements.confirmed.checked) return;
        const controls = [...form.querySelectorAll('button,input')]; controls.forEach(control => { control.disabled = true; });
        try {
          await api('delete-chat', { channel: channel.id, sessionId: chat.id, confirmation: chat.id });
          const deleted = new Set([chat.id]);
          for (let previous = -1; previous !== deleted.size;) { previous = deleted.size; for (const row of chats) if (deleted.has(row.parentId)) deleted.add(row.id); }
          chats = chats.filter(row => !deleted.has(row.id)); render();
        } catch (error) { form.querySelector('[role="alert"]').textContent = error.message; controls.forEach(control => { control.disabled = false; }); }
      };
    };
  };
  render();
}
