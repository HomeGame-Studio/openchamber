// Runs as root inside a channel microVM. OpenChamber and its shell run as builder.
// No Clerk, GitHub, Redis, Vercel, or model credentials are stored in this process.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { sharedSkillSync, materializeSkills, waitForSkillCatalog } from './shared-skills.mjs';

const cookieName = '__Host-teamforge';
const hop = new Set(['host', 'authorization', 'cookie', 'origin', 'connection', 'upgrade', 'proxy-authorization', 'proxy-connection', 'forwarded', 'expect']);
export function modelMention(text) {
  const match = /^\s*@(claude|gpt|gemini|[a-z0-9._-]+\/[a-z0-9/._:-]+)(?=\s|$)/i.exec(text || '');
  if (!match) return null;
  const aliases = { claude: 'anthropic/claude-sonnet-4.6', gpt: 'openai/gpt-5.4', gemini: 'google/gemini-2.5-pro' };
  return { model: aliases[match[1].toLowerCase()] || match[1], text: text.slice(match[0].length).trim() };
}
export function upstreamHeaders(headers, websocket = false) {
  const output = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!hop.has(name) && !name.startsWith('x-forwarded-') && !name.startsWith('x-teamforge-') && !name.startsWith('sec-fetch-')) output[name] = value;
  }
  output.host = '127.0.0.1:3000';
  output.origin = 'http://127.0.0.1:3000';
  if (websocket) { output.connection = 'Upgrade'; output.upgrade = 'websocket'; }
  return output;
}
function sessionToken(request) {
  return String(request.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith(cookieName + '='))?.slice(cookieName.length + 1) || '';
}
export function createChannelGateway(config, { fetchImpl = fetch, upstreamPort = 3000, materialize = materializeSkills } = {}) {
  const origin = new URL(config.origin).origin;
  const portal = new URL(config.portal).origin;
  const sockets = new Set();
  let pausedUntil = 0;
  let mutations = 0;
  const paused = () => pausedUntil > Date.now();
  let sharedSession;
  const syncSkills = sharedSkillSync(token => authorize('runtime-skills', token), materialize);
  async function channelSession(channel) {
    if (sharedSession) {
      const current = sharedSession;
      const response = await fetchImpl(`http://127.0.0.1:${upstreamPort}/api/session/${await current}`);
      if (response.status === 404) { if (sharedSession === current) sharedSession = undefined; }
      else if (!response.ok) throw new Error('Could not load the channel conversation.');
    }
    if (!sharedSession) sharedSession = (async () => {
      let cursor;
      do {
        const url = new URL(`http://127.0.0.1:${upstreamPort}/api/session`);
        if (cursor) url.searchParams.set('cursor', cursor);
        const response = await fetchImpl(url.href);
        if (!response.ok) throw new Error('Could not load channel conversations.');
        const result = await response.json();
        const sessions = Array.isArray(result) ? result : result.data;
        const existing = sessions?.find(row => !row.parentID && row.metadata?.teamforgeChannel === config.channel);
        if (existing) return existing.id;
        const next = result.cursor?.next;
        if (next && next === cursor) throw new Error('Invalid conversation page.');
        cursor = next;
      } while (cursor);
      const created = await fetchImpl(`http://127.0.0.1:${upstreamPort}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: '#' + channel.name, agent: 'build', model: { providerID: 'vercel', id: 'anthropic/claude-sonnet-4.6' }, location: { directory: channel.directory || '/vercel/sandbox' }, metadata: { teamforgeChannel: config.channel } }) });
      if (!created.ok) throw new Error('Could not create the channel conversation.');
      const saved = await created.json(); return saved.id || saved.data?.id;
    })().catch(error => { sharedSession = undefined; throw error; });
    return sharedSession;
  }
  async function authorize(action, token) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token || '')) throw new Error('Open this workspace from Teamforge.');
    const response = await fetchImpl(`${portal}/api/collaboration`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${config.secret}` },
      body: JSON.stringify({ action, channel: config.channel, token, protocol: 2 }), signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error('Your workspace access expired. Reopen it from Teamforge.');
    return response.json();
  }
  function checkOrigin(req) {
    if (req.headers.origin && req.headers.origin !== origin) throw new Error('Workspace origin mismatch.');
    if (!['GET', 'HEAD'].includes(req.method) && req.headers.origin !== origin) throw new Error('Workspace origin required.');
  }
  function fail(res, status, message) {
    if (res.destroyed) return;
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); res.end(message);
  }
  const server = http.createServer(async (req, res) => {
    let mutation = false;
    let upstream;
    let upstreamResponse;
    let timer;
    const finish = () => {
      clearInterval(timer);
      if (mutation) { mutation = false; mutations--; }
    };
    const upstreamFailed = () => {
      finish();
      if (!res.headersSent) fail(res, 502, 'The workspace is starting. Reopen it in a moment.');
      else res.destroy();
    };
    try {
      if (req.url.startsWith('/__teamforge/maintenance')) {
        if (req.method !== 'POST' || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) || req.headers.authorization !== `Bearer ${config.secret}`) return fail(res, 403, 'Forbidden');
        pausedUntil = new URL(req.url, origin).searchParams.get('paused') === '1' ? Date.now() + 120000 : 0;
        return fail(res, paused() && mutations ? 409 : 200, paused() && mutations ? 'Requests are still finishing.' : 'OK');
      }
      if (new URL(req.url, origin).pathname === '/__teamforge/launch' && req.method === 'POST') {
        if (req.headers.origin !== portal) return fail(res, 403, 'Open this workspace from Teamforge.');
        let body = '';
        for await (const chunk of req) { body += chunk; if (body.length > 2048) return fail(res, 413, 'Invalid launch request.'); }
        const result = await authorize('exchange', new URLSearchParams(body).get('ticket'));
        console.info('Workspace launch authenticated');
        const chat = new URL(req.url, origin).searchParams.get('chat');
        res.writeHead(303, {
          location: /^ses_[A-Za-z0-9]+$/.test(chat || '') ? '/?chat=' + encodeURIComponent(chat) : '/', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
          'set-cookie': `${cookieName}=${result.token}; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=28800`,
        }); return res.end();
      }
      checkOrigin(req);
      res.once('close', () => {
        if (mutation && upstream && req.complete) {
          upstreamResponse?.unpipe(res);
          upstreamResponse?.resume();
        } else {
          clearInterval(timer);
          upstream?.destroy();
        }
      });
      const token = sessionToken(req);
      const identity = await authorize('authorize', token);
      if (res.destroyed) return;
      const pathname = new URL(req.url, origin).pathname;
      let upstreamPath = req.url;
      let skillsDirectory;
      if (config.sharedSkills && ((req.method === 'GET' && (pathname.startsWith('/api/config/skills') || pathname === '/api/skill')) ||
        (req.method === 'POST' && (/^\/api\/session\/[^/]+\/prompt$/.test(pathname) || /^\/api\/message-queue\/sessions\/[^/]+\/items$/.test(pathname))))) {
        try {
          const session = /^\/api\/(?:session|message-queue\/sessions)\/([^/]+)\//.exec(pathname);
          const requested = new URL(req.url, origin);
          let directory = requested.searchParams.get('location[directory]') || req.headers['x-opencode-directory'] || requested.searchParams.get('directory');
          if (session) {
            const response = await fetchImpl(`http://127.0.0.1:${upstreamPort}/api/session/${session[1]}`, { signal: AbortSignal.timeout(8000) });
            if (!response.ok) throw new Error('Session unavailable');
            const value = await response.json(); directory = (value.data || value).location?.directory;
          }
          if (!directory) directory = (await authorize('workspace', token)).channel.directory || '/vercel/sandbox';
          else if (!directory.startsWith('/')) directory = decodeURIComponent(directory);
          if (req.method === 'GET') {
            skillsDirectory = directory;
            requested.searchParams.set('directory', directory);
            requested.searchParams.set('location[directory]', directory);
            upstreamPath = requested.pathname + requested.search;
          }
          await syncSkills(token, skills => waitForSkillCatalog(skills, async signal => {
            const response = await fetchImpl(`http://127.0.0.1:${upstreamPort}/api/skill`, { headers: { 'x-opencode-directory': encodeURIComponent(directory) }, signal });
            if (!response.ok) throw new Error('Skill catalog unavailable');
            return response.json();
          }));
        }
        catch { return fail(res, 503, 'Shared skills could not be loaded. Your draft is preserved; retry shortly.'); }
      }
      const decodedPath = new URL(decodeURIComponent(pathname), origin).pathname.replace(/\/{2,}/g, '/');
      if (req.method === 'DELETE' && /^\/api\/session\/[^/]+\/?$/.test(decodedPath)) {
        try { await authorize('manage-chats', token); }
        catch { return fail(res, 403, 'Only workspace admins can delete shared chats.'); }
        sharedSession = undefined;
      }
      if (pathname === '/api/teamforge/context' && req.method === 'GET') {
        const workspace = await authorize('workspace', token);
        const project = row => ({ id: row.id, name: row.name, repo: row.repo, directory: row.directory });
        const requested = new URL(req.url, origin).searchParams.get('chat');
        let sessionId; let notice;
        if (requested) {
          if (!/^ses_[A-Za-z0-9]+$/.test(requested)) return fail(res, 400, 'Choose a valid chat.');
          const selected = await fetchImpl(`http://127.0.0.1:${upstreamPort}/api/session/${requested}`);
          if (selected.status === 404) { sessionId = null; notice = 'This chat was deleted. Choose another chat or go back to channels.'; }
          else {
          if (!selected.ok) return fail(res, 502, 'Could not open this chat. Retry shortly.');
          const value = await selected.json();
          workspace.channel.directory = (value.data || value).location?.directory || workspace.channel.directory;
          sessionId = requested;
          }
        } else sessionId = await channelSession(workspace.channel);
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ channel: project(workspace.channel), channels: workspace.channels.map(project), actor: workspace.actor, portal, sessionId, notice }));
      }
      if (paused() && !['GET', 'HEAD'].includes(req.method)) return fail(res, 503, 'This workspace is upgrading. Retry in a moment; your draft is preserved.');
      if (!['GET', 'HEAD'].includes(req.method)) { mutations++; mutation = true; }
      const headers = upstreamHeaders(req.headers);
      if (skillsDirectory) headers['x-opencode-directory'] = encodeURIComponent(skillsDirectory);
      headers.host = `127.0.0.1:${upstreamPort}`;
      headers.origin = `http://127.0.0.1:${upstreamPort}`;
      let promptBody;
      const promptPath = /^\/api\/session\/([^/]+)\/prompt(?:\?|$)/.exec(req.url);
      const syntheticPath = /^\/api\/session\/[^/]+\/synthetic(?:\?|$)/.test(req.url);
      const queuePath = /^\/api\/message-queue\/sessions\/[^/]+\/items(?:\?|$)/.test(req.url);
      if (req.method === 'POST' && (promptPath || queuePath || syntheticPath)) {
        let body = '';
        for await (const chunk of req) { body += chunk; if (body.length > 10 * 1024 * 1024) return fail(res, 413, 'Attachments exceed the message size limit.'); }
        if (res.destroyed) return;
        const value = JSON.parse(body);
        const item = queuePath ? value.item : value;
        const hasExplicitModel = item?.metadata?.teamforgeModelResolved === true || Boolean(queuePath
          && item?.sendConfig?.providerID && item.sendConfig.modelID);
        const mention = hasExplicitModel ? null : modelMention(item?.text);
        const human = item?.metadata?.teamforgeHuman === true;
        if (mention && !syntheticPath && !human) {
          if (!mention.text && !(item.files || item.attachments)?.length) return fail(res, 400, 'Write a task after the model mention.');
          if (queuePath) {
            // Change the queued item's model, never the currently running task.
            item.sendConfig = { ...item.sendConfig, providerID: 'vercel', modelID: mention.model };
            delete item.sendConfig.variant;
            item.text = mention.text;
            item.content = modelMention(item.content)?.text || item.content;
          } else {
          const change = await fetchImpl(`http://127.0.0.1:${upstreamPort}/api/session/${encodeURIComponent(decodeURIComponent(promptPath[1]))}/model`, {
            method: 'POST', headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${upstreamPort}` },
            body: JSON.stringify({ model: { providerID: 'vercel', id: mention.model } }), signal: AbortSignal.timeout(15000),
          });
          if (res.destroyed) return;
          if (!change.ok) return fail(res, 400, 'That model is unavailable. Choose an available Gateway model and retry.');
          value.text = mention.text;
          }
        }
        if ((syntheticPath || promptPath) && human) value.resume = false;
        if (promptPath && !human && !hasExplicitModel) value.text = (value.text || '').replace(/^\s*@agent(?=\s|$)/i, '').trim();
        value.metadata = { ...value.metadata, teamforgeAuthor: identity.author, teamforgeSubject: identity.subject };
        if (queuePath && item) {
          item.metadata = { ...item.metadata, teamforgeAuthor: identity.author, teamforgeSubject: identity.subject };
        }
        if (Array.isArray(item?.context)) for (const context of item.context) {
          context.metadata = { ...context.metadata, teamforgeAuthor: identity.author, teamforgeSubject: identity.subject };
        }
        promptBody = Buffer.from(JSON.stringify(value));
        headers['content-length'] = String(promptBody.length); delete headers['transfer-encoding'];
      }
      upstream = http.request({ hostname: '127.0.0.1', port: upstreamPort, path: upstreamPath, method: req.method, headers }, response => {
        upstreamResponse = response;
        response.once('end', finish);
        response.once('aborted', upstreamFailed);
        response.once('error', upstreamFailed);
        response.once('close', () => { if (!response.complete) upstreamFailed(); });
        if (res.destroyed) { response.resume(); return; }
        const outgoing = { ...response.headers, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
        delete outgoing['set-cookie']; delete outgoing['x-frame-options'];
        for (const name of Object.keys(outgoing)) if (name.startsWith('access-control-')) delete outgoing[name];
        // The cloud portal and workspace can embed this response. Keep all other
        // upstream policies, especially the opaque-origin sandbox on HTML previews.
        const policies = [outgoing['content-security-policy'] || ''].flat()
          .flatMap(policy => policy.split(','))
          .map(policy => policy.split(';').filter(directive => !/^\s*frame-ancestors(?:\s|$)/i.test(directive)).join(';').trim())
          .filter(Boolean);
        outgoing['content-security-policy'] = [...policies, `frame-ancestors 'self' ${portal}`];
        res.writeHead(response.statusCode, outgoing); response.pipe(res);
      });
      upstream.once('error', upstreamFailed);
      upstream.once('close', () => { if (!upstreamResponse) finish(); });
      timer = setInterval(() => { authorize('authorize', token).catch(() => { clearInterval(timer); res.destroy(); }); }, 15000);
      timer.unref();
      if (promptBody) upstream.end(promptBody); else req.pipe(upstream);
    } catch (error) {
      console.warn('Workspace request rejected', { phase: req.url === '/__teamforge/launch' ? 'launch' : 'workspace', hasCookie: Boolean(sessionToken(req)), origin: req.headers.origin === portal ? 'portal' : req.headers.origin === origin ? 'workspace' : req.headers.origin ? 'other' : 'absent' });
      if (!res.headersSent) fail(res, 401, error.message); else res.destroy();
    } finally { if (!upstream) finish(); }
  });
  server.on('upgrade', async (req, socket, head) => {
    try {
      checkOrigin(req);
      const token = sessionToken(req); await authorize('authorize', token);
      if (socket.destroyed) return;
      if (paused()) { socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); return; }
      const headers = upstreamHeaders(req.headers, true);
      headers.host = `127.0.0.1:${upstreamPort}`; headers.origin = `http://127.0.0.1:${upstreamPort}`;
      const request = http.request({ hostname: '127.0.0.1', port: upstreamPort, path: req.url, headers });
      let remote;
      const close = () => { request.destroy(); remote?.destroy(); socket.destroy(); };
      const timer = setInterval(() => { authorize('authorize', token).catch(close); }, 15000); timer.unref();
      sockets.add(socket); socket.on('close', () => { clearInterval(timer); sockets.delete(socket); request.destroy(); remote?.destroy(); });
      request.on('upgrade', (response, peer, upstreamHead) => {
        remote = peer;
        if (socket.destroyed) return peer.destroy();
        const lines = ['HTTP/1.1 101 Switching Protocols'];
        for (const [name, value] of Object.entries(response.headers)) {
          if (name !== 'set-cookie' && !name.startsWith('access-control-')) lines.push(`${name}: ${value}`);
        }
        socket.write(lines.join('\r\n') + '\r\n\r\n');
        if (head.length) peer.write(head); if (upstreamHead.length) socket.write(upstreamHead);
        peer.on('error', close); peer.on('close', close); socket.on('error', close);
        socket.pipe(peer).pipe(socket);
      });
      request.on('response', close); request.on('error', close); request.end();
    } catch { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); }
  });
  return { server, close: () => { for (const socket of sockets) socket.destroy(); server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); } };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = JSON.parse(await readFile('/root/teamforge/config.json', 'utf8'));
  createChannelGateway(config).server.listen(1024, '0.0.0.0');
}
