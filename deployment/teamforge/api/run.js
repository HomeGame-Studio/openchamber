import { randomUUID } from 'node:crypto';
import { authorizeChannel, isWorkspaceOwner } from '../lib/channel-access.mjs';
import { getRepoBinding, appendMessage, storageMode } from '../lib/store.mjs';
import { claimRunSlot, getRun, releaseRunSlot, saveRun } from '../lib/run-store.mjs';
import { abortSandboxRun, inspectSandboxRun, startSandboxRun } from '../lib/agent-runner.mjs';
import { attachmentSummary, resolveAttachments } from '../lib/attachments.mjs';

function publicRun(run) {
  const { sandboxName, commandId, ...safe } = run;
  return safe;
}

export default async function handler(req, res) {
  if (!['GET', 'POST', 'DELETE'].includes(req.method)) return res.status(405).json({ error: 'Method not allowed' });
  if (req.method === 'GET' || req.method === 'DELETE') {
    const id = new URL(req.url, 'http://localhost').searchParams.get('id');
    const run = await getRun(id);
    if (!run) return res.status(404).json({ error: 'Run not found.' });
    const auth = await authorizeChannel(req, run.channel);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
    try {
      if (req.method === 'DELETE') {
        if (auth.userId !== run.authorId && !(await isWorkspaceOwner(auth))) return res.status(403).json({ error: 'Only the requester or owner can stop this run.' });
        if (run.status === 'running') await abortSandboxRun(run);
        run.status = 'aborted';
        await saveRun(run);
        await releaseRunSlot(run.channel, run.id);
        return res.status(200).json({ run: publicRun(run) });
      }
      if (run.status === 'running') {
        const inspected = await inspectSandboxRun(run);
        const latest = await getRun(run.id);
        if (latest && ['complete', 'failed', 'aborted'].includes(latest.status)) return res.status(200).json({ run: publicRun(latest) });
        Object.assign(run, inspected);
        await saveRun(run);
        if (run.status !== 'running') await releaseRunSlot(run.channel, run.id);
      }
      if (run.status === 'starting' && Date.now() - Date.parse(run.createdAt) > 5 * 60 * 1000) {
        run.status = 'failed';
        run.error = 'The sandbox did not start in time. Please try again.';
        await saveRun(run);
        await releaseRunSlot(run.channel, run.id);
      }
      return res.status(200).json({ run: publicRun(run) });
    } catch (error) {
      return res.status(502).json({ error: 'Could not inspect the coding run. Please retry shortly.' });
    }
  }
  const channel = req.body?.channel;
  const auth = await authorizeChannel(req, channel || '');
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
  const binding = await getRepoBinding(channel);
  if (!binding) return res.status(400).json({ error: 'Connect a repository to this channel first.' });
  if (storageMode() !== 'redis' && process.env.VERCEL) return res.status(503).json({ error: 'Persistent storage is required for coding runs.' });
  if (!process.env.AI_GATEWAY_API_KEY) return res.status(503).json({ error: 'AI Gateway is not configured for coding runs.' });
  const prompt = String(req.body?.prompt || '').trim();
  let files;
  try { files = await resolveAttachments(req.body?.attachments || [], channel); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  const model = String(req.body?.model || '').trim();
  if ((!prompt && !files.length) || prompt.length > 8000) return res.status(400).json({ error: 'Describe a task or attach files (8,000 characters maximum).' });
  if (!/^[a-z0-9_-]+\/[a-z0-9._/-]+$/i.test(model) || model.length > 160) return res.status(400).json({ error: 'Choose a valid provider/model.' });
  const parent = req.body?.parentRunId ? await getRun(req.body.parentRunId) : null;
  if (req.body?.parentRunId && (!parent || parent.channel !== channel || parent.repo !== binding.repo || parent.status !== 'complete' || !parent.sessionId || !parent.sandboxName)) return res.status(400).json({ error: 'That coding session cannot be continued. Start a new run instead.' });
  if (parent && Date.now() - Date.parse(parent.createdAt) > 24 * 60 * 60 * 1000) return res.status(400).json({ error: 'This coding session has expired. Start a new run instead.' });
  const run = { id: `run_${randomUUID()}`, channel, repo: binding.repo, prompt: prompt || 'Review the attached files and propose a focused change.', attachments: files.map(attachmentSummary), model, parentRunId: parent?.id || null, authorId: auth.userId, authorName: String(req.body?.authorName || 'Teammate').slice(0, 80), status: 'starting', createdAt: new Date().toISOString(), events: [], summary: '' };
  if (!(await claimRunSlot(channel, run.id))) return res.status(409).json({ error: 'This channel already has a coding run in progress.' });
  try {
    await saveRun(run);
    await appendMessage(channel, { id: `message_${randomUUID()}`, role: 'user', content: run.prompt, attachments: run.attachments, authorId: auth.userId, authorName: run.authorName, model, agentRunId: run.id, createdAt: run.createdAt });
    const started = await startSandboxRun(run, binding, parent, files);
    Object.assign(run, started, { status: 'running' });
    await saveRun(run);
    return res.status(202).json({ run: publicRun(run) });
  } catch (error) {
    run.status = 'failed';
    run.error = /^(Connect the Teamforge GitHub App|The GitHub App does not have access)/.test(error?.message || '')
      ? error.message : 'Could not start the coding sandbox. Check repository access and Vercel Sandbox setup.';
    await saveRun(run).catch(() => {});
    await releaseRunSlot(channel, run.id).catch(() => {});
    return res.status(502).json({ error: run.error, run: publicRun(run) });
  }
}
