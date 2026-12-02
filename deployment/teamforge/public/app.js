import { CHAT_REQUEST_TIMEOUT_MS, reconcileMessages } from './chat-state.mjs';

const $ = (selector, parent = document) => parent.querySelector(selector);
const state = { channel: 'general', channels: [], messages: [], runs: new Map(), binding: null, repoOwner: false, pendingFiles: [], uploadedFiles: new Map(), running: false, startingRun: false, activeRequest: null, config: null, user: { name: 'You', id: 'local-user' } };
const authState = { enabled: false, clerk: null };
const fallbackModels = ['anthropic/claude-sonnet-4.6', 'openai/gpt-5.4', 'google/gemini-2.5-pro', 'meta/llama-4-maverick'];
const pendingRepoKey = 'teamforge:pending-repo-authorization';

function toast(message) {
  const element = $('#toast');
  element.textContent = message;
  element.classList.add('show');
  window.clearTimeout(toast.timer);
  toast.timer = window.setTimeout(() => element.classList.remove('show'), 3200);
}

function openModal(title, copy, content = '') {
  $('#modal-title').textContent = title;
  $('#modal-copy').textContent = copy;
  $('#modal-content').innerHTML = content;
  $('#modal').hidden = false;
}

function closeModal() { $('#modal').hidden = true; }

function escapeHtml(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#039;');
}

function renderText(value) {
  const lines = String(value || '').split('\n');
  const blocks = [];
  let code = null;
  let paragraph = [];
  const inline = (text) => escapeHtml(text).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  const flush = () => { if (paragraph.length) { blocks.push(`<p>${paragraph.map(inline).join('<br>')}</p>`); paragraph = []; } };
  for (const line of lines) {
    if (line.startsWith('```')) {
      flush();
      if (code) { blocks.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`); code = null; }
      else code = [];
      continue;
    }
    if (code) { code.push(line); continue; }
    if (!line.trim()) { flush(); continue; }
    const heading = /^(#{1,3})\s+(.+)$/.exec(line);
    if (heading) { flush(); blocks.push(`<h${heading[1].length + 2}>${inline(heading[2])}</h${heading[1].length + 2}>`); continue; }
    const bullet = /^\s*[-*]\s+(.+)$/.exec(line);
    if (bullet) { flush(); blocks.push(`<div class="markdown-bullet"><span>•</span><span>${inline(bullet[1])}</span></div>`); continue; }
    paragraph.push(line);
  }
  flush();
  if (code) blocks.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
  return blocks.join('');
}

function splitHtmlArtifact(content) {
  const text = String(content || '');
  const match = /```(?:html|htm)\s*\n([\s\S]*?)\n```/i.exec(text);
  if (!match) {
    const unfinished = /```(?:html|htm)\s*\n/i.exec(text);
    if (unfinished) return { summary: text.slice(0, unfinished.index).trim(), html: null, incomplete: true };
    return { summary: text, html: null, incomplete: false };
  }
  const html = match[1].trim();
  if (!/<(?:!doctype\s+html|html|style|main|section|div)\b/i.test(html)) return { summary: text, html: null, incomplete: false };
  const summary = [text.slice(0, match.index).trim(), text.slice(match.index + match[0].length).trim()].filter(Boolean).join('\n\n');
  if (/<(?:!doctype\s+html|html)\b/i.test(html) && !/<\/html\s*>/i.test(html)) return { summary, html: null, incomplete: true };
  return { summary, html, incomplete: false };
}

function initials(name) {
  const parts = String(name || 'You').trim().split(/\s+/).filter(Boolean);
  return (parts.length > 1 ? `${parts[0][0]}${parts.at(-1)[0]}` : parts[0]?.slice(0, 2) || 'YOU').toUpperCase();
}

function tokenHeaders() {
  return authState.clerk?.session ? authState.clerk.session.getToken().then((token) => token ? { authorization: `Bearer ${token}` } : {}) : Promise.resolve({});
}

function renderPendingFiles() {
  const list = $('#pending-files');
  list.hidden = !state.pendingFiles.length;
  list.innerHTML = state.pendingFiles.map((file, index) => `<span class="file-chip"><span title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</span><button type="button" data-action="remove-file" data-index="${index}" aria-label="Remove ${escapeHtml(file.name)}">×</button></span>`).join('');
}

function clearPendingFiles() {
  state.pendingFiles = [];
  state.uploadedFiles.clear();
  $('#file-input').value = '';
  renderPendingFiles();
}

async function fileBase64(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

async function uploadPendingFiles() {
  const files = [];
  for (const file of state.pendingFiles) {
    let uploaded = state.uploadedFiles.get(file);
    if (!uploaded) {
      const response = await fetch('/api/attachment', { method: 'POST', headers: { 'content-type': 'application/json', ...(await tokenHeaders()) }, body: JSON.stringify({ channel: state.channel, name: file.name, type: file.type || 'application/octet-stream', base64: await fileBase64(file) }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || `Could not upload ${file.name}.`);
      uploaded = data.file;
      state.uploadedFiles.set(file, uploaded);
    }
    files.push(uploaded);
  }
  return { files, ids: files.map((file) => file.id) };
}

function setConnection(status, tone = '') {
  const pill = $('#connection-pill');
  pill.className = `connection-pill ${tone}`;
  pill.innerHTML = `<i></i> ${escapeHtml(status)}`;
}

function renderModels() {
  const select = $('#model-select');
  const models = state.config?.models?.length ? state.config.models : fallbackModels;
  select.innerHTML = models.map((model) => `<option value="${escapeHtml(model)}">${escapeHtml(model)}</option>`).join('') + '<option value="__custom__">Custom provider/model…</option>';
  select.value = models[0];
  $('#custom-model').hidden = true;
}

function renderChannels() {
  const list = $('#channel-list');
  list.innerHTML = state.channels.map((channel) => `<button class="channel ${channel.name === state.channel ? 'active' : ''}" data-channel="${escapeHtml(channel.name)}"><span>#</span><span>${escapeHtml(channel.name)}</span>${channel.visibility === 'private' ? '<em>private</em>' : ''}</button>`).join('');
}

function currentChannel() { return state.channels.find((channel) => channel.name === state.channel) || { name: state.channel, description: '' }; }

function modelFromMention(text, fallback) {
  const match = text.match(/@([a-z0-9_-]+\/[a-z0-9._-]+|claude|gpt|gemini|llama)\b/i);
  if (!match) return fallback;
  const mention = match[1].toLowerCase();
  if (mention.includes('/')) return match[1];
  const models = state.config?.models || fallbackModels;
  const alias = { claude: 'anthropic/', gpt: 'openai/', gemini: 'google/', llama: 'meta/' }[mention];
  return models.find((model) => model.toLowerCase().startsWith(alias)) || fallback;
}

function renderHeader() {
  const channel = currentChannel();
  $('#channel-title').textContent = channel.name;
  $('#channel-description').textContent = channel.description || 'A shared channel for your team';
  $('#message-input').placeholder = `Message #${channel.name}`;
  $('#context-channel').textContent = `#${channel.name}`;
  $('#empty-chat-title').textContent = `Start #${channel.name}`;
  $('#empty-chat-copy').textContent = channel.visibility === 'private' ? 'This is a private channel. Send the first message or invite a teammate with access.' : 'Send the first message to start building together in this channel.';
}

function renderMessage(message) {
  const isAgent = message.role === 'assistant';
  const author = isAgent ? 'Agent' : (message.authorName || 'Teammate');
  const avatar = isAgent ? '✦' : initials(author);
  const model = message.model ? `<span class="model-chip"><span class="model-dot ${isAgent ? 'purple-dot' : 'blue-dot'}"></span>${escapeHtml(message.model)}</span>` : '';
  const meta = isAgent ? '<span class="bot-chip">AGENT</span>' : (message.authorId === state.user.id ? '<span class="role-chip">YOU</span>' : '');
  const time = new Date(message.createdAt || Date.now()).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const artifact = isAgent ? splitHtmlArtifact(message.content) : { summary: message.content, html: null, incomplete: false };
  const summary = artifact.summary.trim();
  const content = summary ? `<div class="message-text">${renderText(summary)}</div>` : '';
  const preview = artifact.html ? `<div class="artifact-card" data-artifact-id="${escapeHtml(message.id)}"><div class="artifact-toolbar"><div><strong>UI preview</strong><span>Generated by ${escapeHtml(message.model || 'agent')} · static sandbox</span></div><div class="artifact-actions"><button type="button" class="artifact-tab active" data-action="preview-artifact" aria-pressed="true">Preview</button><button type="button" class="artifact-tab" data-action="show-artifact-code" aria-pressed="false">Code</button><button type="button" class="artifact-download" data-action="download-artifact">Download HTML</button></div></div><div class="artifact-preview"><iframe title="Generated UI preview" sandbox="" referrerpolicy="no-referrer" loading="lazy"></iframe></div><pre class="artifact-code" hidden><code>${escapeHtml(artifact.html)}</code></pre></div>` : '';
  const incomplete = artifact.incomplete ? `<div class="artifact-incomplete">${message.pending ? 'Building a preview…' : 'This UI response ended before the preview was complete.'} ${message.pending ? '' : `<button type="button" data-action="retry-artifact" data-message-id="${escapeHtml(message.id)}">Try again</button>`}</div>` : '';
  const waiting = message.pending && !message.content ? '<div class="message-waiting"><span class="typing-dots"><i></i><i></i><i></i></span> Connecting to the model…</div>' : '';
  const failed = message.failed ? `<div class="message-error">${escapeHtml(message.failed)} <button type="button" data-action="retry-message" data-message-id="${escapeHtml(message.id)}">Try again</button></div>` : '';
  const attachments = message.attachments?.length ? `<div class="message-attachments">${message.attachments.map((file) => `<button type="button" data-action="download-attachment" data-id="${escapeHtml(file.id)}">↧ ${escapeHtml(file.name)}</button>`).join('')}</div>` : '';
  const run = message.agentRunId ? renderRunCard(state.runs.get(message.agentRunId)) : '';
  return `<section class="message ${isAgent ? 'agent-message' : 'new-message'}" data-message-id="${escapeHtml(message.id)}"><div class="avatar ${isAgent ? 'avatar-green agent-avatar' : 'avatar-purple'}">${escapeHtml(avatar)}</div><div class="message-body"><div class="message-meta"><strong>${escapeHtml(author)}</strong>${meta}<span>${escapeHtml(time)}</span>${model}</div>${content}${attachments}${waiting}${preview}${incomplete}${failed}${run}</div></section>`;
}

function renderRunCard(run) {
  if (!run) return '<div class="run-card"><strong>Starting coding run…</strong><p>Preparing an isolated repository workspace.</p></div>';
  const label = { starting: 'Preparing sandbox', running: 'Working in repository', complete: 'Run complete — review changes', failed: 'Run failed', aborted: 'Run stopped' }[run.status] || run.status;
  const events = (run.events || []).slice(-8).map((item) => `<li>${escapeHtml(item.title || item.tool)}</li>`).join('');
  const summary = run.summary ? `<div class="message-text">${renderText(run.summary)}</div>` : '';
  const files = run.files ? `<details><summary>Changed files</summary><pre>${escapeHtml(run.files)}</pre></details>` : '';
  const diff = run.diff ? `<details><summary>Review diff</summary><pre>${escapeHtml(run.diff)}</pre></details>${run.diffTruncated ? '<p>The diff is too large to download as a complete patch.</p>' : `<button type="button" class="run-patch" data-action="download-patch" data-run-id="${escapeHtml(run.id)}">Download patch</button>`}` : '';
  const continueButton = run.status === 'complete' && run.sessionId ? `<button type="button" class="run-patch" data-action="continue-run" data-run-id="${escapeHtml(run.id)}">Continue in repo</button>` : '';
  const stop = run.status === 'running' ? `<button type="button" class="run-stop" data-action="stop-run" data-run-id="${escapeHtml(run.id)}">Stop run</button>` : '';
  return `<div class="run-card"><strong>${escapeHtml(label)} · ${escapeHtml(run.repo || '')}</strong>${run.error ? `<p>${escapeHtml(run.error)}</p>` : ''}${summary}${events ? `<ul>${events}</ul>` : ''}${files}${diff}${continueButton}${stop}</div>`;
}

function hydrateArtifacts(root) {
  for (const card of root.querySelectorAll('.artifact-card')) {
    const message = state.messages.find((item) => item.id === card.dataset.artifactId);
    const html = splitHtmlArtifact(message?.content).html;
    if (html) card.querySelector('iframe').srcdoc = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'">${html}`;
  }
}

function renderMessages() {
  const list = $('#message-list');
  const scroll = $('#chat-scroll');
  const wasNearBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 140;
  $('#empty-chat').hidden = state.messages.length > 0;
  list.innerHTML = state.messages.map(renderMessage).join('');
  hydrateArtifacts(list);
  if (wasNearBottom) scroll.scrollTop = scroll.scrollHeight;
}

function updateMessage(message, previousId = message.id) {
  const list = $('#message-list');
  const node = [...list.children].find((item) => item.dataset.messageId === previousId || item.dataset.messageId === message.id);
  const scroll = $('#chat-scroll');
  const wasNearBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 140;
  if (node) {
    node.outerHTML = renderMessage(message);
    const replacement = [...list.children].find((item) => item.dataset.messageId === message.id);
    if (replacement) hydrateArtifacts(replacement);
  } else renderMessages();
  if (wasNearBottom) scroll.scrollTop = scroll.scrollHeight;
}

function messageSignature(message) {
  return [message.id, message.role, message.content, message.pending, message.failed, message.requestContent, message.agentRunId].join('\u0000');
}

function mergeMessages(incoming, { snapshot = true } = {}) {
  const before = state.messages.map(messageSignature);
  state.messages = reconcileMessages(state.messages, incoming, { activeRequest: state.activeRequest, snapshot });
  const after = state.messages.map(messageSignature);
  if (before.length !== after.length || before.some((value, index) => value !== after[index])) renderMessages();
}

async function loadMessages({ quiet = false } = {}) {
  if (!quiet) setConnection('loading history');
  const channel = state.channel;
  const headers = await tokenHeaders();
  const response = await fetch(`/api/messages?channel=${encodeURIComponent(channel)}`, { headers });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Could not load this channel.');
  if (channel !== state.channel) return;
  mergeMessages(data.messages || []);
  if (!quiet) renderMessages();
  if (!quiet) setConnection('synced', 'ready');
  $('#sync-status').textContent = state.config?.storage === 'memory' ? 'Connected · ephemeral store' : 'Teamforge is synced';
  pollRuns().catch(() => {});
}

async function pollRuns() {
  const ids = [...new Set(state.messages.map((message) => message.agentRunId).filter(Boolean))];
  if (!ids.length) return refreshRunPanel();
  const headers = await tokenHeaders();
  for (const id of ids) {
    const previous = state.runs.get(id);
    if (previous && ['complete', 'failed', 'aborted'].includes(previous.status)) continue;
    const response = await fetch(`/api/run?id=${encodeURIComponent(id)}`, { headers });
    if (!response.ok) continue;
    const data = await response.json();
    if (!data.run) continue;
    state.runs.set(id, data.run);
    const message = state.messages.find((item) => item.agentRunId === id);
    if (message) updateMessage(message);
  }
  refreshRunPanel();
}

function refreshRunPanel() {
  if (state.running) return;
  const ids = state.messages.map((message) => message.agentRunId).filter(Boolean);
  const latest = state.runs.get(ids.at(-1));
  const active = ids.map((id) => state.runs.get(id)).find((run) => run && ['starting', 'running'].includes(run.status));
  const run = active || latest;
  const busy = Boolean(active);
  $('#agent-state').innerHTML = `<i></i> ${busy ? 'running' : 'idle'}`;
  $('#agent-state').classList.toggle('running', busy);
  $('#agent-label').textContent = busy ? 'Coding agent working' : run?.status === 'complete' ? 'Latest run complete' : 'No active run';
  $('#agent-detail').textContent = run?.repo || 'The next request will appear here.';
  $('#agent-model').textContent = run?.model || 'Select a model below';
  $('#agent-task').textContent = busy ? (run.events?.at(-1)?.title || 'Working in an isolated repository sandbox.') : run?.status === 'complete' ? 'Review the diff in the channel.' : 'Your messages and responses are saved to this channel.';
}

async function loadRepoBinding() {
  const channel = state.channel;
  const headers = await tokenHeaders();
  const response = await fetch(`/api/repo?channel=${encodeURIComponent(channel)}`, { headers });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Could not load repository settings.');
  if (channel !== state.channel) return;
  state.binding = data.binding;
  state.repoOwner = Boolean(data.owner);
  $('#repo-name').textContent = data.binding?.repo || 'No repository connected';
  $('#repo-context').textContent = data.binding?.context || 'The owner can connect one GitHub repository and instructions to this channel.';
  $('#repo-settings').hidden = !state.repoOwner;
}

async function loadGithubStatus() {
  const status = $('#github-status');
  if (!status) return;
  status.textContent = 'Checking GitHub connection…';
  try {
    const response = await fetch('/api/github', { headers: await tokenHeaders() });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not check GitHub.');
    if (!$('#github-status')) return;
    if (data.method === 'cli') {
      status.innerHTML = data.connected
        ? `<span class="github-ready">✓ GitHub connected as ${escapeHtml(data.login)}</span><span>You can connect repositories this account can access.</span><button type="button" data-action="disconnect-github">Disconnect GitHub</button>`
        : '<span>Connect your GitHub account to use private repositories. No token to copy or app to register.</span><button type="button" data-action="connect-github">Connect GitHub ↗</button>';
    }
    else if (data.connected) status.innerHTML = `<span class="github-ready">✓ ${escapeHtml(data.organization)} connected</span><span>Private repositories selected in the GitHub App are available.</span>${data.manageUrl ? `<a href="${escapeHtml(data.manageUrl)}" target="_blank" rel="noopener noreferrer">Add another repository on GitHub ↗</a>` : ''}`;
    else if (data.installUrl) status.innerHTML = `<span>Private repos need one-time GitHub approval.</span><a href="${escapeHtml(data.installUrl)}" target="_blank" rel="noopener noreferrer">Connect ${escapeHtml(data.organization)} on GitHub ↗</a><button type="button" data-action="check-github">I approved it — check again</button>`;
    else status.innerHTML = '<span>Public repo links work now. For private repos, the owner must first configure a Teamforge GitHub App with Contents: Read access.</span>';
  } catch (error) { if ($('#github-status')) status.textContent = error.message; }
}

let githubLoginActive = false;
async function connectGithub() {
  if (githubLoginActive) return;
  githubLoginActive = true;
  const status = $('#github-status');
  if (!status) { githubLoginActive = false; return; }
  status.textContent = 'Preparing secure GitHub sign-in…';
  try {
    const response = await fetch('/api/github', { method: 'POST', headers: await tokenHeaders() });
    if (!response.ok) { const data = await response.json(); throw new Error(data.error || 'Could not start GitHub sign-in.'); }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let completed = false;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        if (!line) continue;
        const event = JSON.parse(line);
        if (event.type === 'device') {
          status.innerHTML = `<span>Enter this one-time code on GitHub:</span><strong style="font-size:24px;letter-spacing:3px;color:var(--text)">${escapeHtml(event.code)}</strong><a href="https://github.com/login/device" target="_blank" rel="noopener noreferrer">Open GitHub to authorize ↗</a><span>GitHub will show GitHub CLI as the application. Approve access, then return here. Your repository details are saved in this form.</span>`;
          window.open('https://github.com/login/device', '_blank', 'noopener,noreferrer');
        }
        if (event.type === 'error') throw new Error(event.error);
        if (event.type === 'complete') completed = true;
      }
    }
    if (!completed) throw new Error('GitHub sign-in disconnected. Please try again.');
    await loadGithubStatus();
    const form = $('#repo-form');
    if (form?.elements.repo.value.trim()) await saveRepository(form, { redirectOnAuth: false });
    else toast('GitHub connected. Paste a repository link to continue.');
  } catch (error) {
    status.textContent = error.message;
    const retry = document.createElement('button'); retry.type = 'button'; retry.dataset.action = 'connect-github'; retry.textContent = 'Try GitHub sign-in again'; status.append(retry);
  } finally { githubLoginActive = false; }
}

function openRepoSettings(draft = {}) {
  openModal('Channel repository', 'Paste a GitHub link. Public repos work immediately; private repos open GitHub authorization.', `<div class="github-status" id="github-status">Checking GitHub connection…</div><form class="repo-form" id="repo-form"><label>GitHub repository<input name="repo" required placeholder="https://github.com/HomeGame-Studio/repo" value="${escapeHtml(draft.repo ?? state.binding?.repo ?? '')}"></label><label>Agent context<textarea name="context" placeholder="What is this repo for? How should the agent work?">${escapeHtml(draft.context ?? state.binding?.context ?? '')}</textarea></label><div class="repo-error" id="repo-error" role="alert" hidden></div><button type="submit">Save repository</button></form>`);
  return loadGithubStatus();
}

async function saveRepository(form, { redirectOnAuth = true } = {}) {
  const values = new FormData(form);
  const draft = { channel: state.channel, repo: String(values.get('repo') || ''), context: String(values.get('context') || '') };
  const button = form.querySelector('button[type="submit"]');
  const errorBox = $('#repo-error');
  button.disabled = true;
  if (errorBox) errorBox.hidden = true;
  try {
    const response = await fetch('/api/repo', { method: 'PUT', headers: { 'content-type': 'application/json', ...(await tokenHeaders()) }, body: JSON.stringify(draft) });
    const data = await response.json();
    if (!response.ok) {
      if (data.code === 'github_authorization_required' && redirectOnAuth) {
        if (data.installUrl) { sessionStorage.setItem(pendingRepoKey, JSON.stringify(draft)); window.location.assign(data.installUrl); }
        else await connectGithub();
        return;
      }
      if (errorBox) {
        errorBox.textContent = data.error || 'Could not save repository.';
        if (data.installUrl) {
          const link = document.createElement('a');
          link.href = data.installUrl;
          link.textContent = 'Continue on GitHub ↗';
          link.rel = 'noopener noreferrer';
          errorBox.append(' ', link);
        }
        errorBox.hidden = false;
      }
      throw new Error(data.error || 'Could not save repository.');
    }
    sessionStorage.removeItem(pendingRepoKey);
    closeModal();
    await loadRepoBinding();
    toast('Repository connected to this channel.');
  } catch (error) {
    if (errorBox && errorBox.hidden) { errorBox.textContent = error.message; errorBox.hidden = false; }
    toast(error.message);
  } finally { button.disabled = false; }
}

async function setChannel(name) {
  if (state.running) return toast('Wait for the current reply before switching channels.');
  if (name === state.channel && state.messages.length) return;
  state.channel = name;
  state.binding = null;
  state.repoOwner = false;
  state.messages = [];
  clearPendingFiles();
  renderChannels();
  renderHeader();
  renderMessages();
  $('#repo-name').textContent = 'Loading repository…';
  $('#repo-context').textContent = '';
  $('#repo-settings').hidden = true;
  try { await Promise.all([loadMessages(), loadRepoBinding()]); } catch (error) { toast(error.message); setConnection('access denied', 'error'); }
}

async function sendMessage() {
  const input = $('#message-input');
  const text = input.value.trim();
  if ((!text && !state.pendingFiles.length) || state.running) return;
  if (/^(?:@agent|\/run)\b/i.test(text)) return startAgentRun(true);
  const select = $('#model-select');
  const selectedModel = select.value === '__custom__' ? $('#custom-model').value.trim() : select.value;
  const model = modelFromMention(text, selectedModel);
  if (!model) return toast('Enter a provider/model ID first.');
  state.running = true;
  let uploaded;
  try { uploaded = await uploadPendingFiles(); }
  catch (error) { state.running = false; return toast(error.message); }
  const localId = `local-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const userMessage = { id: `${localId}-user`, role: 'user', authorId: state.user.id, authorName: state.user.name, model, content: text || 'Please review the attached files.', attachments: uploaded.files, createdAt: new Date().toISOString() };
  const assistantMessage = { id: `${localId}-assistant`, role: 'assistant', model, content: '', createdAt: new Date().toISOString(), pending: true, requestContent: text };
  state.messages.push(userMessage, assistantMessage);
  $('#typing-indicator').hidden = true;
  $('#agent-state').innerHTML = '<i></i> running';
  $('#agent-state').classList.add('running');
  $('#agent-label').textContent = 'Running request';
  $('#agent-detail').textContent = `Working in #${state.channel}`;
  $('#agent-model').textContent = `${model}${model !== selectedModel ? ' · tagged' : ''}`;
  $('#agent-task').textContent = 'The agent is receiving the recent channel context.';
  input.value = '';
  input.style.height = 'auto';
  renderMessages();
  $('#chat-scroll').scrollTop = $('#chat-scroll').scrollHeight;
  const controller = new AbortController();
  const request = state.activeRequest = { channel: state.channel, userMessage, assistantMessage, completed: false };
  const timeout = window.setTimeout(() => controller.abort(), CHAT_REQUEST_TIMEOUT_MS);
  let serverFailure = null;
  try {
    const headers = { 'content-type': 'application/json', accept: 'application/x-ndjson', ...(await tokenHeaders()) };
    const response = await fetch('/api/chat', { method: 'POST', headers, body: JSON.stringify({ channel: state.channel, model, content: text, attachments: uploaded.ids, authorName: state.user.name, stream: true }), signal: controller.signal });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      if (data.messages?.length) mergeMessages(data.messages, { snapshot: false });
      const error = new Error(data.error || `The model request failed (${response.status}).`);
      error.serverMessages = data.messages;
      throw error;
    }
    if (!response.headers.get('content-type')?.includes('application/x-ndjson')) {
      const data = await response.json();
      if (!data.messages?.length) throw new Error('The model returned no reply.');
      request.completed = true;
      mergeMessages(data.messages, { snapshot: false });
    } else {
      if (!response.body) throw new Error('The model stream was unavailable.');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let done = false;
      const handle = (line) => {
        if (!line.trim()) return;
        const event = JSON.parse(line);
        if (event.type === 'user' && event.message) {
          const previousId = userMessage.id;
          Object.assign(userMessage, event.message);
          updateMessage(userMessage, previousId);
        } else if (event.type === 'status') {
          $('#agent-task').textContent = event.message || 'Working on your response…';
        } else if (event.type === 'delta') {
          if (event.reset) assistantMessage.content = '';
          assistantMessage.content += event.delta ?? event.text ?? '';
          $('#agent-task').textContent = event.attempt > 1 ? 'Refining the preview so it fits.' : 'The response is arriving live.';
          updateMessage(assistantMessage);
        } else if (event.type === 'assistant' && event.message) {
          const previousId = assistantMessage.id;
          Object.assign(assistantMessage, event.message, { pending: false });
          request.completed = true;
          updateMessage(assistantMessage, previousId);
        } else if (event.type === 'error') {
          request.completed = true;
          if (event.message) {
            mergeMessages(event.messages?.length ? event.messages : [event.message], { snapshot: false });
            serverFailure = event.message;
          }
          const error = new Error(event.error || event.message?.failed || 'The model stopped unexpectedly.');
          error.serverMessage = event.message;
          throw error;
        } else if (event.type === 'done') {
          done = true;
        }
      };
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let newline;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          handle(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          if (done) break;
        }
        if (done) { await reader.cancel(); buffer = ''; break; }
      }
      buffer += decoder.decode();
      if (buffer.trim()) handle(buffer);
      if (!done) throw new Error('The response disconnected before it finished.');
      assistantMessage.pending = false;
      request.completed = true;
      await loadMessages();
    }
    clearPendingFiles();
  } catch (error) {
    const reason = error.name === 'AbortError' ? 'The model took too long to respond.' : error.message;
    request.completed = true;
    if (!assistantMessage.failed && !serverFailure && !error.serverMessage) {
      assistantMessage.pending = false;
      assistantMessage.failed = reason;
      assistantMessage.requestContent = text;
      updateMessage(assistantMessage);
    }
    try { await loadMessages(); } catch { /* Keep optimistic messages visible while offline. */ }
    renderMessages();
    toast(reason);
  } finally {
    window.clearTimeout(timeout);
    state.running = false;
    state.activeRequest = null;
    $('#typing-indicator').hidden = true;
    refreshRunPanel();
  }
}

async function startAgentRun(stripCommand = false, parentRunId = null) {
  const input = $('#message-input');
  const raw = input.value.trim();
  const prompt = stripCommand ? raw.replace(/^(?:@agent|\/run)\b\s*/i, '').trim() : raw;
  if (!prompt && !state.pendingFiles.length) return toast('Describe what the coding agent should do or attach a file.');
  if (!state.binding?.repo) return toast('Connect a repository to this channel first.');
  if (state.startingRun) return;
  const select = $('#model-select');
  const selectedModel = select.value === '__custom__' ? $('#custom-model').value.trim() : select.value;
  const model = modelFromMention(prompt, selectedModel);
  if (!model) return toast('Choose a model before starting a run.');
  state.startingRun = true;
  const button = document.querySelector('.repo-run-button');
  button.disabled = true;
  button.textContent = 'Starting…';
  try {
    const uploaded = await uploadPendingFiles();
    const response = await fetch('/api/run', { method: 'POST', headers: { 'content-type': 'application/json', ...(await tokenHeaders()) }, body: JSON.stringify({ channel: state.channel, prompt, model, attachments: uploaded.ids, parentRunId, authorName: state.user.name }) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'The coding run could not start.');
    state.runs.set(data.run.id, data.run);
    input.value = '';
    input.style.height = 'auto';
    clearPendingFiles();
    await loadMessages();
    toast('Coding agent started in an isolated sandbox.');
  } catch (error) { toast(error.message); }
  finally { state.startingRun = false; button.disabled = false; button.textContent = 'Run in repo'; }
}

function showUser(user) {
  const name = user?.fullName || user?.firstName || user?.primaryEmailAddress?.emailAddress || 'You';
  state.user = { id: user?.id || 'local-user', name };
  $('#user-name').textContent = name;
  $('#user-avatar').textContent = initials(name);
  $('#workspace-subtitle').textContent = authState.enabled ? 'Private workspace' : 'Local preview';
}

async function initAuth() {
  const gate = $('#auth-gate');
  const config = state.config || {};
  if (!config.clerkPublishableKey) {
    if (location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
      $('#sign-in').innerHTML = '<div class="auth-error">Authentication is not configured for this deployment yet.</div>';
      return false;
    }
    gate.hidden = true;
    showUser();
    return true;
  }
  try {
    const clerkDomain = atob(config.clerkPublishableKey.split('_')[2]).slice(0, -1);
    await new Promise((resolve, reject) => {
      if (window.__internal_ClerkUICtor) return resolve();
      const script = document.createElement('script');
      script.src = `https://${clerkDomain}/npm/@clerk/ui@1/dist/ui.browser.js`;
      script.async = true;
      script.crossOrigin = 'anonymous';
      script.onload = resolve;
      script.onerror = () => reject(new Error('Failed to load Clerk UI components.'));
      document.head.appendChild(script);
    });
    const { Clerk } = await import('https://esm.sh/@clerk/clerk-js@6?bundle');
    const clerk = new Clerk(config.clerkPublishableKey);
    await clerk.load({ ui: { ClerkUI: window.__internal_ClerkUICtor } });
    authState.enabled = true;
    authState.clerk = clerk;
    if (clerk.isSignedIn) { gate.hidden = true; showUser(clerk.user); return true; }
    clerk.mountSignIn($('#sign-in'), { routing: 'hash' });
    return false;
  } catch (error) {
    $('#sign-in').innerHTML = `<div class="auth-error">${escapeHtml(error.message)}</div>`;
    return false;
  }
}

async function boot() {
  try {
    const response = await fetch('/api/config');
    state.config = await response.json();
    state.channels = state.config.channels || [];
    state.channel = state.channels[0]?.name || 'general';
    renderModels();
    renderChannels();
    renderHeader();
    $('#storage-label').textContent = state.config.storage === 'redis' ? 'Shared history enabled' : state.config.storage === 'local' ? 'Local history enabled' : 'Ephemeral history';
    $('#storage-copy').textContent = state.config.storage === 'redis' ? 'Messages are shared across teammates and deployments.' : state.config.storage === 'local' ? 'Messages persist in the local development workspace.' : 'Add a Redis REST store to persist messages across Vercel instances.';
    if (!(await initAuth())) return;
    await Promise.all([loadMessages(), loadRepoBinding()]);
    const pending = sessionStorage.getItem(pendingRepoKey);
    if (pending) {
      sessionStorage.removeItem(pendingRepoKey);
      try {
        const draft = JSON.parse(pending);
        if (draft.channel && state.channels.some((channel) => channel.name === draft.channel)) await setChannel(draft.channel);
        await openRepoSettings(draft);
        await saveRepository($('#repo-form'), { redirectOnAuth: false });
      } catch { toast('Could not restore the repository connection. Please try Save repository again.'); }
    }
    window.setInterval(() => { if (!state.running && !state.startingRun) loadMessages({ quiet: true }).catch(() => {}); }, 5000);
  } catch (error) {
    setConnection('offline', 'error');
    toast(error.message || 'Teamforge could not load.');
  }
}

document.addEventListener('click', async (event) => {
  const target = event.target.closest('[data-action], [data-channel]');
  if (!target) return;
  if (target.dataset.channel) return setChannel(target.dataset.channel);
  const action = target.dataset.action;
  if (action === 'retry-artifact') {
    const index = state.messages.findIndex((item) => item.id === target.dataset.messageId);
    const request = state.messages.slice(0, index).reverse().find((item) => item.role === 'user');
    if (!request) return toast('Original request not found. Please send it again.');
    $('#message-input').value = `${request.content}\nPlease regenerate as a compact, complete self-contained HTML page.`;
    return sendMessage();
  }
  if (action === 'retry-message') {
    const failed = state.messages.find((item) => item.id === target.dataset.messageId);
    if (!failed?.requestContent) return;
    state.messages = state.messages.filter((item) => item.id !== failed.id);
    renderMessages();
    $('#message-input').value = failed.requestContent;
    return sendMessage();
  }
  if (action === 'preview-artifact' || action === 'show-artifact-code') {
    const card = target.closest('.artifact-card');
    const showCode = action === 'show-artifact-code';
    card.querySelector('.artifact-preview').hidden = showCode;
    card.querySelector('.artifact-code').hidden = !showCode;
    for (const button of card.querySelectorAll('.artifact-tab')) {
      const active = button === target;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    }
    return;
  }
  if (action === 'download-artifact') {
    const card = target.closest('.artifact-card');
    const message = state.messages.find((item) => item.id === card.dataset.artifactId);
    const html = splitHtmlArtifact(message?.content).html;
    if (!html) return;
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'teamforge-preview.html';
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    return;
  }
  if (action === 'send-message') return sendMessage();
  if (action === 'add-attachment') return $('#file-input').click();
  if (action === 'remove-file') {
    const [removed] = state.pendingFiles.splice(Number(target.dataset.index), 1);
    state.uploadedFiles.delete(removed);
    renderPendingFiles();
    return;
  }
  if (action === 'download-attachment') {
    try {
      const response = await fetch(`/api/attachment?channel=${encodeURIComponent(state.channel)}&id=${encodeURIComponent(target.dataset.id)}`, { headers: await tokenHeaders() });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not download the file.');
      const binary = atob(data.file.base64);
      const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = data.file.name;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) { toast(error.message); }
    return;
  }
  if (action === 'run-agent') return startAgentRun();
  if (action === 'continue-run') return startAgentRun(false, target.dataset.runId);
  if (action === 'download-patch') {
    const run = state.runs.get(target.dataset.runId);
    if (!run?.diff || run.diffTruncated) return toast('A complete patch is not available.');
    const url = URL.createObjectURL(new Blob([run.diff], { type: 'text/x-diff' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `${run.repo.split('/').pop()}-${run.id.slice(-8)}.patch`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    return;
  }
  if (action === 'stop-run') {
    const id = target.dataset.runId;
    const response = await fetch(`/api/run?id=${encodeURIComponent(id)}`, { method: 'DELETE', headers: await tokenHeaders() });
    const data = await response.json();
    if (!response.ok) return toast(data.error || 'Could not stop the run.');
    state.runs.set(id, data.run);
    const message = state.messages.find((item) => item.agentRunId === id);
    if (message) updateMessage(message);
    return toast('Coding run stopped.');
  }
  if (action === 'close-modal') return closeModal();
  if (action === 'invite') return openModal('Invite teammates', 'Add teammates in your Clerk dashboard. Once invited, they can sign in here and will see the channels their user ID is allowed to access.', '<div class="invite-note">Channel access is enforced on the server with TEAMFORGE_CHANNEL_ACCESS.</div>');
  if (action === 'repo-settings') {
    return openRepoSettings();
  }
  if (action === 'check-github') return loadGithubStatus();
  if (action === 'connect-github') return connectGithub();
  if (action === 'disconnect-github') {
    const response = await fetch('/api/github', { method: 'DELETE', headers: await tokenHeaders() });
    if (!response.ok) return toast('Could not disconnect GitHub.');
    return loadGithubStatus();
  }
  if (action === 'new-channel') return openModal('Channels are configured server-side', 'The MVP ships with general, build-room, and model-lab. Add or gate channels by updating the channel configuration in the workspace environment.');
  if (action === 'open-search') return openModal('Search', 'Search is the next iteration. For now, use browser find or switch channels from the left rail.');
  if (action === 'workspace-menu') return toast('Workspace settings are managed by the owner.');
  if (action === 'channel-menu') return toast('Channel access is enforced server-side.');
  if (action === 'settings') return toast('Profile settings are managed by Clerk.');
  if (action === 'close-context') return toast('The workspace panel stays open so run status is visible.');
  if (action === 'add-context') return toast('Recent messages in this channel are included automatically.');
  if (action === 'mention') { $('#message-input').value += '@'; $('#message-input').focus(); return; }
  if (action === 'command') { $('#message-input').value += '/'; $('#message-input').focus(); }
});

document.addEventListener('submit', async (event) => {
  if (event.target.id !== 'repo-form') return;
  event.preventDefault();
  await saveRepository(event.target);
});

$('#message-input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); sendMessage(); }
});
$('#file-input').addEventListener('change', (event) => {
  for (const file of event.target.files) {
    if (state.pendingFiles.length >= 3) { toast('Attach up to three files at a time.'); break; }
    if (file.size > 1024 * 1024) { toast(`${file.name} is over the 1 MB limit.`); continue; }
    if (file.size === 0) { toast(`${file.name} is empty.`); continue; }
    if (!state.pendingFiles.some((item) => item.name === file.name && item.size === file.size)) state.pendingFiles.push(file);
  }
  event.target.value = '';
  renderPendingFiles();
});
$('#message-input').addEventListener('input', (event) => { event.target.style.height = 'auto'; event.target.style.height = `${Math.min(event.target.scrollHeight, 140)}px`; });
$('#model-select').addEventListener('change', (event) => { $('#custom-model').hidden = event.target.value !== '__custom__'; if (event.target.value === '__custom__') $('#custom-model').focus(); });
$('#modal').addEventListener('click', (event) => { if (event.target.id === 'modal') closeModal(); });
window.addEventListener('keydown', (event) => { if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); openModal('Search', 'Search is the next iteration. For now, use browser find or switch channels from the left rail.'); } });
boot();
