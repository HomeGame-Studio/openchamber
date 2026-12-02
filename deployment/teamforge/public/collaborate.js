const $ = selector => document.querySelector(selector);
const state = { clerk: null, actor: null, channels: [], channel: null, poll: null, opening: false, messages: '' };
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
function notice(message, error = false) { $('#notice').textContent = message; $('#notice').className = error ? 'error' : ''; $('#notice').hidden = !message; }
async function api(action, data = {}, method = 'POST') {
  const token = await state.clerk.session?.getToken();
  if (!token) throw new Error('Your session expired. Sign in again.');
  const options = {
    method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    signal: AbortSignal.timeout(action === 'launch' ? 300000 : 30000),
  };
  if (method !== 'GET') options.body = JSON.stringify({ action, ...data });
  const response = await fetch('/api/collaboration' + (method === 'GET' ? '?' + new URLSearchParams({ action, ...data }) : ''), options);
  const result = await response.json().catch(() => ({ error: `Workspace request failed (${response.status}).` }));
  if (!response.ok) { const error = new Error(result.error); error.code = result.code; throw error; }
  return result;
}
function dialog(title, content) { $('#dialog-title').textContent = title; $('#dialog-content').innerHTML = content; $('#dialog').showModal(); }
function renderChannels() {
  $('#channels').innerHTML = state.channels.map(channel => `<button data-channel="${channel.id}" class="${channel.id === state.channel?.id ? 'active' : ''}">${escape(channel.name)}</button>`).join('');
  $('#mobile-channels').innerHTML = '<option value="">Choose a channel</option>' + state.channels.map(channel => `<option value="${channel.id}">${escape(channel.name)}</option>`).join('');
  $('#mobile-channels').value = state.channel?.id || '';
}
async function selectChannel(id) {
  const channel = state.channels.find(row => row.id === id);
  if (!channel) return;
  clearTimeout(state.poll); state.channel = channel; state.messages = ''; renderChannels(); notice('');
  $('#channel-title').textContent = '# ' + channel.name;
  $('#channel-description').textContent = channel.repo || 'Shared scratch workspace';
  $('#empty-copy').textContent = channel.context || 'Open the workspace to chat with agents, edit files, and review changes together.';
  $('#workspace').hidden = true; $('#empty').hidden = false;
  $('#empty-create').hidden = true; $('#open-workspace').disabled = false; $('#members').disabled = false;
  $('#invite').hidden = !state.actor.owner;
  $('#messages').textContent = 'Loading messages…';
  await refreshMessages(id);
}
async function refreshMessages(id) {
  if (state.channel?.id !== id) return;
  try {
    const result = await api('messages', { channel: id }, 'GET');
    if (state.channel?.id !== id) return;
    const serialized = JSON.stringify(result.messages);
    if (serialized !== state.messages) {
      const log = $('#messages'); const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 70;
      log.innerHTML = result.messages.length ? result.messages.map(message => `<article class="message"><span class="author">${escape(message.author)}</span><time>${new Date(message.createdAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</time><p dir="auto">${escape(message.content)}</p></article>`).join('') : '<p class="muted">No earlier notes. Open the workspace to start the conversation.</p>';
      if (atBottom || !state.messages) log.scrollTop = log.scrollHeight;
      state.messages = serialized;
    }
    $('#sync').textContent = 'Synced';
  } catch (error) { if (state.channel?.id === id) { $('#sync').textContent = 'Reconnecting'; notice(error.message, true); } }
  if (state.channel?.id === id) state.poll = setTimeout(() => refreshMessages(id), document.hidden ? 15000 : 3000);
}
async function launch() {
  if (!state.channel || state.opening) return;
  const id = state.channel.id;
  state.opening = true; $('#open-workspace').disabled = true; $('#open-workspace').textContent = 'Starting…';
  notice('Opening your shared workspace. The first launch installs OpenChamber and can take a few minutes.');
  try {
    const result = await api('launch', { channel: id });
    if (state.channel?.id !== id) return;
    const destination = new URL(result.action);
    if (destination.protocol !== 'https:' || !destination.hostname.endsWith('.vercel.run') || destination.pathname !== '/__teamforge/launch') throw new Error('The workspace returned an invalid launch address.');
    const form = document.createElement('form'); form.method = 'POST'; form.action = result.action; form.target = '_self';
    const ticket = document.createElement('input'); ticket.name = 'ticket'; ticket.value = result.ticket; ticket.type = 'hidden'; form.append(ticket);
    document.body.append(form); $('#workspace').hidden = false; $('#empty').hidden = true; form.submit(); form.remove();
    notice('');
  } catch (error) { notice(error.message, true); }
  finally { state.opening = false; $('#open-workspace').disabled = !state.channel; $('#open-workspace').textContent = 'Reopen workspace'; }
}
function createChannel() {
  dialog('Create a channel', `<p>Everyone you invite to this channel shares its repository, agent sessions, and files.</p><form id="create-form"><label>Channel name<input name="name" required pattern="[a-z0-9][a-z0-9-]*" maxlength="60" placeholder="website-build"></label><label>GitHub repository <span class="muted">· optional</span><input name="repo" placeholder="https://github.com/HomeGame-Studio/repository"></label><label>Repository context<textarea name="context" rows="4" maxlength="16000" placeholder="What are we building? What should agents know?"></textarea></label><p class="error" id="create-error"></p><button class="primary">Create channel</button></form>`);
  $('#create-form').onsubmit = async event => {
    event.preventDefault(); const button = event.currentTarget.querySelector('button'); button.disabled = true;
    try { const result = await api('create', Object.fromEntries(new FormData(event.currentTarget))); state.channels.push(result.channel); $('#dialog').close(); await selectChannel(result.channel.id); }
    catch (error) { $('#create-error').textContent = error.message; if (error.code?.startsWith('github_')) { const link = document.createElement('a'); link.href = '/'; link.target = '_blank'; link.rel = 'noopener'; link.textContent = ' Connect GitHub in your existing Teamforge workspace, then return here.'; $('#create-error').append(link); } }
    finally { button.disabled = false; }
  };
}
$('#channels').onclick = event => { const button = event.target.closest('[data-channel]'); if (button) selectChannel(button.dataset.channel); };
$('#mobile-channels').onchange = event => selectChannel(event.target.value);
$('#add-channel').onclick = createChannel; $('#empty-create').onclick = createChannel; $('#open-workspace').onclick = launch;
$('#sign-out').onclick = () => state.clerk.signOut({ redirectUrl: '/collaborate.html' });
$('#invite').onclick = () => {
  const channel = state.channel;
  dialog(`Invite to #${channel.name}`, `<p>The invitation grants access to this channel. Other channels stay private.</p><form id="invite-form"><label>Teammate's email<input type="email" name="email" required autocomplete="email"></label><p id="invite-result"></p><button class="primary">Create invitation</button></form>`);
  $('#invite-form').onsubmit = async event => {
    event.preventDefault(); const button = event.currentTarget.querySelector('button'); button.disabled = true;
    try { const result = await api('invite', { channel: channel.id, email: new FormData(event.currentTarget).get('email') }); $('#invite-result').innerHTML = `${result.emailSent ? 'Sign-up email sent.' : 'Your teammate already has an account.'} Share this channel invitation:<br><a href="${escape(result.url)}">Open invitation</a><label>Invitation link<input readonly value="${escape(result.url)}"></label>`; }
    catch (error) { $('#invite-result').textContent = error.message; }
    finally { button.disabled = false; }
  };
};
$('#members').onclick = async () => {
  const id = state.channel.id; dialog('Channel members', '<p>Loading members…</p>');
  try { const { members } = await api('members', { channel: id }, 'GET'); $('#dialog-content').innerHTML = '<p>The workspace owner can access every channel.</p>' + members.map(member => `<div class="member"><span>${escape(member.name)}</span>${state.actor.owner ? `<button data-remove="${escape(member.id)}">Remove</button>` : ''}</div>`).join('');
    $('#dialog-content').onclick = async event => { const button = event.target.closest('[data-remove]'); if (!button) return; button.disabled = true; try { await api('revoke', { channel: id, member: button.dataset.remove }); button.parentElement.remove(); } catch (error) { notice(error.message, true); button.disabled = false; } };
  } catch (error) { $('#dialog-content').textContent = error.message; }
};
async function boot() {
  try {
    const config = await (await fetch('/api/config')).json();
    if (!config.clerkPublishableKey) throw new Error('Workspace sign-in is not configured.');
    const domain = atob(config.clerkPublishableKey.split('_')[2]).replace(/\$$/, '');
    await new Promise((resolve, reject) => { const script = document.createElement('script'); script.src = `https://${domain}/npm/@clerk/ui@1/dist/ui.browser.js`; script.crossOrigin = 'anonymous'; script.onload = resolve; script.onerror = () => reject(new Error('Sign-in failed to load. Refresh to retry.')); document.head.append(script); });
    const { Clerk } = await import('https://esm.sh/@clerk/clerk-js@6?bundle'); state.clerk = new Clerk(config.clerkPublishableKey);
    await state.clerk.load({ ui: { ClerkUI: window.__internal_ClerkUICtor } });
    if (!state.clerk.isSignedIn) { $('#sign-in').textContent = ''; state.clerk.mountSignIn($('#sign-in'), { routing: 'hash', forceRedirectUrl: location.href.split('#')[0] }); return; }
    const result = await api('bootstrap', {}, 'GET'); state.actor = result.actor; state.channels = result.channels;
    const invite = new URL(location.href).searchParams.get('invite');
    if (invite) { const accepted = await api('accept', { token: invite }); if (!state.channels.some(row => row.id === accepted.channel.id)) state.channels.push(accepted.channel); history.replaceState({}, '', '/collaborate.html'); }
    $('#auth').hidden = true; $('#app').hidden = false; $('#user').textContent = state.actor.name;
    $('#add-channel').hidden = !state.actor.owner; $('#empty-create').hidden = !state.actor.owner;
    renderChannels(); if (state.channels.length) {
      const query = new URL(location.href).searchParams;
      const selected = state.channels.find(row => row.id === query.get('channel')) || state.channels[0];
      await selectChannel(selected.id);
      if (query.get('open') === '1') await launch();
    }
    else if (!state.actor.owner) $('#empty-copy').textContent = 'Ask the workspace owner for a channel invitation.';
  } catch (error) { $('#sign-in').textContent = error.message; notice(error.message, true); }
}
boot();
