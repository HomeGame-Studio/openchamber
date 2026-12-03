import { pendingChannelGrants } from './collaborate-grants.js';
import { removeChannelDialog, chatsDialog } from './collaborate-chats.js';
import { channelMembersDialog } from './collaborate-members.js';
import { githubConnection } from './collaborate-github.js';
import { channelSkillsDialog } from './collaborate-skills.js';
const $ = selector => document.querySelector(selector);
export const state = { clerk: null, actor: null, channels: [], removedChannels: [], pendingGrants: [], channel: null, poll: null, opening: false, messages: '' };
const canManage = () => Boolean(state.actor?.owner || state.actor?.admin);
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
function notice(message, error = false) { $('#notice').textContent = message; $('#notice').className = error ? 'error' : ''; $('#notice').hidden = !message; }
async function api(action, data = {}, method = 'POST') {
  const token = await state.clerk.session?.getToken(action === 'accept-grant' ? { skipCache: true } : undefined);
  if (!token) throw new Error('Your session expired. Sign in again.');
  const options = {
    method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    signal: AbortSignal.timeout(['launch', 'repository', 'chats', 'delete-chat'].includes(action) ? 580000 : 30000),
  };
  if (method !== 'GET') options.body = JSON.stringify({ action, ...data });
  const response = await fetch('/api/collaboration' + (method === 'GET' ? '?' + new URLSearchParams({ action, ...data }) : ''), options);
  const result = await response.json().catch(() => ({ error: `Workspace request failed (${response.status}).` }));
  if (!response.ok) { const error = new Error(result.error); error.code = result.code; error.fingerprint = result.fingerprint; error.directory = result.directory; throw error; }
  return result;
}
let githubPanel;
function dialog(title, content) { $('#dialog-content').onclick = null; $('#dialog-content').onchange = null; githubPanel?.close(); githubPanel = undefined; $('#dialog-title').textContent = title; $('#dialog-content').innerHTML = content; $('#dialog').showModal(); }
function renderChannels() {
  $('#channels').innerHTML = state.channels.map(channel => `<button data-channel="${channel.id}" class="${channel.id === state.channel?.id ? 'active' : ''}">${escape(channel.name)}</button>`).join('');
  $('#mobile-channels').innerHTML = '<option value="">Choose a channel</option>' + state.channels.map(channel => `<option value="${channel.id}">${escape(channel.name)}</option>`).join('');
  $('#saved-channels').innerHTML = state.removedChannels.map(channel => `<button data-channel="${channel.id}" class="${channel.id === state.channel?.id ? 'active' : ''}">${escape(channel.name)}</button>`).join('') || '<p class="muted">No removed channels</p>';
  $('#mobile-channels').innerHTML += '<optgroup label="Saved chats">' + state.removedChannels.map(channel => `<option value="${channel.id}">${escape(channel.name)}</option>`).join('') + '</optgroup>';
  $('#mobile-channels').value = state.channel?.id || '';
}
async function selectChannel(id) {
  const channel = [...state.channels, ...state.removedChannels].find(row => row.id === id);
  if (!channel) return;
  clearTimeout(state.poll); state.channel = channel; state.messages = ''; renderChannels(); notice('');
  $('#channel-title').textContent = (channel.removedAt ? 'Saved chats · #' : '# ') + channel.name;
  $('#channel-description').textContent = channel.repo || 'Shared scratch workspace';
  $('#empty-copy').textContent = channel.context || 'Open the workspace to chat with agents, edit files, and review changes together.';
  $('#workspace').hidden = true; $('#empty').hidden = false;
  $('#empty-create').hidden = true; $('#open-workspace').disabled = false; $('#members').disabled = false;
  $('#invite').hidden = !canManage() || Boolean(channel.removedAt) || channel.systemKind === 'welcome'; $('#repository').hidden = $('#invite').hidden;
  $('#remove-channel').hidden = !canManage() || channel.systemKind === 'welcome'; $('#remove-channel').textContent = channel.removedAt ? 'Restore channel' : 'Remove channel';
  $('#chats').disabled = false;
  $('#skills').disabled = false;
  $('#onboarding').hidden = channel.systemKind !== 'welcome';
  if (channel.systemKind === 'welcome') renderPendingGrants();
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
async function launch(sessionId) {
  if (!state.channel || state.opening) return;
  const id = state.channel.id;
  state.opening = true; $('#open-workspace').disabled = true; $('#open-workspace').textContent = 'Starting…';
  notice('Opening your shared workspace. The first launch installs OpenChamber and can take a few minutes.');
  try {
    const result = await api('launch', { channel: id, sessionId });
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
  dialog('Create a channel', `<p>Everyone you invite to this channel shares its repository, agent sessions, and files.</p><div class="github-connection" id="github-connection"></div><form id="create-form"><label>Channel name<input name="name" required pattern="[a-z0-9][a-z0-9-]*" maxlength="60" placeholder="website-build"></label><label>GitHub repository <span class="muted">· optional</span><input name="repo" placeholder="https://github.com/HomeGame-Studio/repository"></label><label>Repository context<textarea name="context" rows="4" maxlength="16000" placeholder="What are we building? What should agents know?"></textarea></label><p class="error" id="create-error"></p><button class="primary">Create channel</button></form>`);
  let retryCreate = false;
  githubPanel = githubConnection($('#github-connection'), () => state.clerk.session?.getToken(), () => { if (retryCreate) { retryCreate = false; $('#create-form')?.requestSubmit(); } });
  $('#create-form').onsubmit = async event => {
    event.preventDefault(); const button = event.currentTarget.querySelector('button'); button.disabled = true;
    try { const result = await api('create', Object.fromEntries(new FormData(event.currentTarget))); state.channels.push(result.channel); $('#dialog').close(); await selectChannel(result.channel.id); }
    catch (error) { $('#create-error').textContent = error.message; if (error.code === 'github_authorization_required') { retryCreate = true; void githubPanel.start(); } }
    finally { button.disabled = false; }
  };
}
function repositorySettings() {
  const channel = state.channel;
  if (!channel || !canManage() || channel.systemKind === 'welcome') return;
  dialog(`Repository for #${channel.name}`, `<div class="github-connection" id="github-connection"></div><p>${channel.githubUserId === state.actor.id ? "This channel uses your GitHub connection." : "This channel was configured by another admin."}</p><p>Each channel has its own checkout. Multiple channels can use the same GitHub repository. Saving uses your GitHub connection for this channel, replacing its previous connection. Other channels keep their own connections.</p><form id="repository-form"><label>GitHub repository<input name="repo" required placeholder="https://github.com/HomeGame-Studio/repository" value="${escape(channel.repo)}"></label><label>Repository context<textarea name="context" rows="4" maxlength="16000">${escape(channel.context || '')}</textarea></label><p class="muted">Switching keeps this channel’s conversation and saves each repository’s files separately. Switch back to continue earlier work. Wait for active agents to finish before switching.</p><p id="repository-error" class="error" role="alert"></p><button class="primary">Save repository</button></form>`);
  let retrySave = false; const trustApprovals = {};
  githubPanel = githubConnection($('#github-connection'), () => state.clerk.session?.getToken(), () => { if (retrySave) { retrySave = false; $('#repository-form')?.requestSubmit(); } });
  $('#repository-form').onsubmit = async event => {
    event.preventDefault();
    const form = event.currentTarget; const button = form.querySelector('button'); button.disabled = true; button.textContent = 'Saving…';
    const errorElement = $('#repository-error'); errorElement.textContent = '';
    try {
      const result = await api('repository', { channel: channel.id, expectedRepo: channel.repo, trustApprovals, ...Object.fromEntries(new FormData(form)) });
      state.channels = state.channels.map(row => row.id === result.channel.id ? result.channel : row);
      if (form.isConnected) $('#dialog').close();
      if (state.channel?.id === channel.id) await selectChannel(channel.id);
      notice('Repository saved. Open the workspace to continue.');
    } catch (error) {
      if (!form.isConnected) return;
      errorElement.textContent = error.message;
      if (error.code === 'repository_trust_required') {
        const trust = document.createElement('button'); trust.type = 'button'; trust.textContent = 'Trust repository plugins and commands, then save';
        trust.onclick = () => { trustApprovals[error.directory] = error.fingerprint; form.requestSubmit(); }; errorElement.append(trust);
      }
      if (error.code === 'github_authorization_required') { retrySave = true; void githubPanel.start(); }
    } finally { button.disabled = false; button.textContent = 'Save repository'; }
  };
}
$('#dialog').addEventListener('close', () => githubPanel?.close());
$('#repository').onclick = repositorySettings;
const openSkills = () => channelSkillsDialog({ channel: state.channel, channels: state.channels, api, dialog, container: $('#dialog-content') });
$('#skills').onclick = openSkills;
$('#github-account').onclick = () => {
  dialog('GitHub connection', '<div class="github-connection" id="github-connection"></div>');
  githubPanel = githubConnection($('#github-connection'), () => state.clerk.session?.getToken());
};
$('#channels').onclick = event => { const button = event.target.closest('[data-channel]'); if (button) selectChannel(button.dataset.channel); };
$('#saved-channels').onclick = $('#channels').onclick;
$('#mobile-channels').onchange = event => selectChannel(event.target.value);
$('#add-channel').onclick = createChannel; $('#empty-create').onclick = createChannel; $('#open-workspace').onclick = () => launch();
$('#sign-out').onclick = () => state.clerk.signOut({ redirectUrl: '/collaborate.html' });
$('#invite').onclick = () => {
  const channel = state.channel;
  dialog(`Invite to #${channel.name}`, `<p>Add an approved teammate's email. They can accept from the welcome channel with an email code. Other channels stay private.</p><form id="invite-form"><label>Teammate's email<input type="email" name="email" required autocomplete="email"></label><p id="invite-result"></p><button class="primary">Add pending invitation</button></form>`);
  $('#invite-form').onsubmit = async event => {
    event.preventDefault(); const button = event.currentTarget.querySelector('button'); button.disabled = true;
    try { await api('invite', { channel: channel.id, email: new FormData(event.currentTarget).get('email') }); $('#invite-result').textContent = 'Invitation added for 24 hours. Your teammate can send themselves an email code from the welcome channel. New teammates must first be approved for this workspace.'; }
    catch (error) { $('#invite-result').textContent = error.message; }
    finally { button.disabled = false; }
  };
};
const changedChannel = async channel => {
  state.channels = state.channels.filter(row => row.id !== channel.id);
  state.removedChannels = state.removedChannels.filter(row => row.id !== channel.id);
  (channel.removedAt ? state.removedChannels : state.channels).push(channel);
  $('#dialog').close(); await selectChannel(channel.id);
  notice(channel.removedAt ? 'Channel removed. Its chats and files are preserved under Saved chats.' : 'Channel restored.');
};
$('#remove-channel').onclick = async () => {
  const channel = state.channel;
  if (!channel || !canManage() || channel.systemKind === 'welcome') return;
  if (channel.removedAt) {
    try { await changedChannel((await api('restore-channel', { channel: channel.id })).channel); }
    catch (error) { notice(error.message, true); }
    return;
  }
  removeChannelDialog({ channel, api, dialog, container: $('#dialog-content'), onChanged: changedChannel });
};
$('#chats').onclick = () => chatsDialog({ channel: state.channel, api, dialog, container: $('#dialog-content'), openChat: sessionId => { $('#dialog').close(); return launch(sessionId); } });
$('#members').onclick = () => channelMembersDialog({ channel: state.channel, actor: state.actor, api, dialog, container: $('#dialog-content') });
function renderPendingGrants() {
  pendingChannelGrants({ container: $('#pending-grants'), grants: state.pendingGrants, clerk: state.clerk, api,
    onAccepted: async (channel, grantId) => {
      state.pendingGrants = state.pendingGrants.filter(grant => grant.id !== grantId);
      if (!state.channels.some(row => row.id === channel.id)) state.channels.push(channel);
      await selectChannel(channel.id); notice('Channel access confirmed.');
    } });
}
$('#refresh-grants').onclick = async event => {
  const button = event.currentTarget; button.disabled = true;
  try { state.pendingGrants = (await api('pending-grants', {}, 'GET')).grants; renderPendingGrants(); notice(''); }
  catch (error) { notice(error.message, true); }
  finally { button.disabled = false; }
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
    const result = await api('bootstrap', {}, 'GET'); state.actor = result.actor; state.channels = result.channels; state.removedChannels = result.removedChannels || []; state.pendingGrants = result.pendingGrants || [];
    const invite = new URL(location.href).searchParams.get('invite');
    if (invite) { const accepted = await api('accept', { token: invite }); const destination = accepted.channel.removedAt ? state.removedChannels : state.channels; if (!destination.some(row => row.id === accepted.channel.id)) destination.push(accepted.channel); history.replaceState({}, '', '/collaborate.html'); }
    $('#auth').hidden = true; $('#app').hidden = false; $('#user').textContent = state.actor.name;
    $('#github-account').hidden = false; $('#add-channel').hidden = !canManage(); $('#empty-create').hidden = !canManage();
    renderChannels(); if (state.channels.length || state.removedChannels.length) {
      const query = new URL(location.href).searchParams;
      const selected = [...state.channels, ...state.removedChannels].find(row => row.id === query.get('channel')) || state.channels.find(row => row.systemKind === 'welcome') || state.channels[0] || state.removedChannels[0];
      await selectChannel(selected.id);
      if (query.get('skills') === '1') await openSkills();
      if (query.get('open') === '1') await launch();
    }
    else if (!canManage()) $('#empty-copy').textContent = 'Ask a workspace admin for a channel invitation.';
  } catch (error) { $('#sign-in').textContent = error.message; notice(error.message, true); }
}
boot();
