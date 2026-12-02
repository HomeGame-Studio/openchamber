import http from 'node:http';
import { readFile, access } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireAuth } from './lib/auth.mjs';
import { authorizeChannel, channelConfig } from './lib/channel-access.mjs';
import { listMessages, storageMode } from './lib/store.mjs';
import chatHandler from './api/chat.js';
import repoHandler from './api/repo.js';
import runHandler from './api/run.js';
import attachmentHandler from './api/attachment.js';
import githubHandler from './api/github.js';
import collaborationHandler from './api/collaboration.js';

const root = fileURLToPath(new URL('.', import.meta.url));
const publicDir = join(root, 'public');

try {
  await access(join(root, '.env'));
  const envFile = await readFile(join(root, '.env'), 'utf8');
  for (const line of envFile.split('\n')) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
  }
} catch {
  // Preview mode works without a .env file.
}

const port = Number(process.env.PORT || 4780);

const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

async function readBody(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 2 * 1024 * 1024) throw new Error('Request is too large.');
  }
  return body;
}

async function handleApi(req, res, handler) {
  try {
    req.body = JSON.parse(await readBody(req));
    res.status = (status) => { res.statusCode = status; return res; };
    res.json = (payload) => sendJson(res, res.statusCode || 200, payload);
    return await handler(req, res);
  } catch (error) {
    return sendJson(res, 400, { error: error instanceof Error ? error.message : 'Invalid request' });
  }
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(payload));
}

async function serve(req, res) {
  const requestPath = decodeURIComponent(new URL(req.url, `http://${req.headers.host}`).pathname);
  const requested = requestPath === '/' ? '/index.html' : requestPath;
  const safePath = normalize(join(publicDir, requested));
  if (!safePath.startsWith(publicDir)) return sendJson(res, 403, { error: 'Forbidden' });
  try {
    const data = await readFile(safePath);
    res.writeHead(200, { 'content-type': contentTypes[extname(safePath)] || 'application/octet-stream' });
    res.end(data);
  } catch {
    sendJson(res, 404, { error: 'Not found' });
  }
}

const server = http.createServer(async (req, res) => {
  if (req.url.startsWith('/api/collaboration')) {
    res.status = status => { res.statusCode = status; return res; };
    res.json = payload => sendJson(res, res.statusCode || 200, payload);
    if (req.method === 'POST') return handleApi(req, res, collaborationHandler);
    return collaborationHandler(req, res);
  }
  if (req.method === 'GET' && req.url === '/api/health') return sendJson(res, 200, { ok: true, gateway: Boolean(process.env.AI_GATEWAY_API_KEY), storage: storageMode(), auth: Boolean(process.env.CLERK_PUBLISHABLE_KEY && process.env.CLERK_SECRET_KEY) });
  if (req.method === 'GET' && req.url === '/api/config') return sendJson(res, 200, { clerkPublishableKey: process.env.CLERK_PUBLISHABLE_KEY || '', channels: channelConfig(), storage: storageMode(), models: ['anthropic/claude-sonnet-4.6', 'openai/gpt-5.4', 'google/gemini-2.5-pro', 'meta/llama-4-maverick'] });
  if (req.method === 'GET' && req.url.startsWith('/api/messages')) {
    const channel = new URL(req.url, `http://${req.headers.host}`).searchParams.get('channel') || '';
    const auth = await authorizeChannel(req, channel);
    if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });
    return sendJson(res, 200, { messages: await listMessages(channel) });
  }
  if (req.method === 'GET' && req.url.startsWith('/api/channel-access')) {
    const channel = new URL(req.url, `http://${req.headers.host}`).searchParams.get('channel');
    const auth = await authorizeChannel(req, channel || '');
    return sendJson(res, auth.ok ? 200 : auth.status, auth.ok ? { ok: true } : { error: auth.error });
  }
  if (req.method === 'POST' && req.url === '/api/chat') return handleApi(req, res, chatHandler);
  if (req.url.startsWith('/api/repo')) {
    res.status = (status) => { res.statusCode = status; return res; };
    res.json = (payload) => sendJson(res, res.statusCode || 200, payload);
    if (req.method === 'PUT') return handleApi(req, res, repoHandler);
    return repoHandler(req, res);
  }
  if (req.url.startsWith('/api/run')) {
    res.status = (status) => { res.statusCode = status; return res; };
    res.json = (payload) => sendJson(res, res.statusCode || 200, payload);
    if (req.method === 'POST') return handleApi(req, res, runHandler);
    return runHandler(req, res);
  }
  if (req.url.startsWith('/api/attachment')) {
    res.status = (status) => { res.statusCode = status; return res; };
    res.json = (payload) => sendJson(res, res.statusCode || 200, payload);
    if (req.method === 'POST') return handleApi(req, res, attachmentHandler);
    return attachmentHandler(req, res);
  }
  if (req.url.startsWith('/api/github')) {
    res.status = (status) => { res.statusCode = status; return res; };
    res.json = (payload) => sendJson(res, res.statusCode || 200, payload);
    return githubHandler(req, res);
  }
  if (req.method === 'GET') return serve(req, res);
  sendJson(res, 405, { error: 'Method not allowed' });
});

const host = process.env.HOST || '127.0.0.1';
server.listen(port, host, () => console.log(`Teamforge running at http://${host}:${port}`));
