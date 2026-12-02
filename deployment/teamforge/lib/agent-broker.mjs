import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const limit = 2 * 1024 * 1024;
export function createAgentBroker(config, { fetchImpl = fetch } = {}) {
  const portal = new URL(config.portal);
  if (portal.protocol !== 'https:') throw new Error('Invalid portal.');
  let busy = false;
  const reply = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  return http.createServer(async (req, res) => {
    if (req.headers.origin || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) return reply(res, 403, { error: 'Local agent access only.' });
    if (req.url === '/health' && req.method === 'GET') return reply(res, 200, { ok: true });
    if (req.method !== 'POST' || req.url !== '/github') return reply(res, 404, { error: 'Unknown agent tool.' });
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') return reply(res, 415, { error: 'Send a JSON request.' });
    if (busy) return reply(res, 409, { error: 'Another publish is running. Retry after it finishes.' });
    busy = true;
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > limit) return reply(res, 413, { error: 'Publish is limited to 1 MB of changed files.' });
        chunks.push(chunk);
      }
      let input;
      try { input = JSON.parse(Buffer.concat(chunks).toString()); }
      catch { return reply(res, 400, { error: 'Invalid publish request.' }); }
      if (!input || !['push', 'pr'].includes(input.action)) return reply(res, 400, { error: 'Choose push or pr.' });
      const response = await fetchImpl(new URL('/api/collaboration', portal), {
        method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${config.secret}` },
        body: JSON.stringify({ action: 'github-publish', channel: config.channel, input }),
        signal: AbortSignal.timeout(180000),
      });
      const result = await response.json();
      if (!response.ok) {
        const failure = { error: result.error || 'GitHub publish failed. Retry from the channel.' };
        if (/^teamforge\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(result.branch || '') && /^[a-f0-9]{40}$/.test(result.commit || '')) {
          failure.branch = result.branch;
          failure.commit = result.commit;
        }
        return reply(res, response.status, failure);
      }
      return reply(res, 200, { branch: result.branch, commit: result.commit, prUrl: result.prUrl });
    } catch {
      return reply(res, 502, { error: 'GitHub publish could not finish. Check the connection and retry.' });
    } finally { busy = false; }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = JSON.parse(await readFile('/root/teamforge/config.json', 'utf8'));
  createAgentBroker(config).listen(1023, '127.0.0.1');
}
