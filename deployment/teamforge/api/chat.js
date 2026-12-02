import { authorizeChannel } from '../lib/channel-access.mjs';
import { complete, streamComplete } from '../lib/gateway.mjs';
import { appendMessage, listMessages, getRepoBinding } from '../lib/store.mjs';
import { repositoryContext } from '../lib/repo-context.mjs';
import { conversationMessages } from '../lib/prompt.mjs';
import { splitHtmlArtifact } from '../lib/artifact.mjs';
import { attachmentSummary, modelContent, resolveAttachments } from '../lib/attachments.mjs';

function message({ role, content, auth, authorName, model, attachments = [] }) {
  const result = {
    id: `${role}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    role,
    content,
    authorId: auth.userId,
    authorName: String(authorName || 'Teammate').slice(0, 80),
    model: model || null,
    createdAt: new Date().toISOString(),
  };
  if (attachments.length) result.attachments = attachments;
  return result;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const payload = req.body || {};
  const channel = payload.channel || 'general';
  const auth = await authorizeChannel(req, channel);
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
  let userMessage;
  let heartbeat;
  const streaming = payload.stream === true || String(req.headers?.accept || '').includes('application/x-ndjson');
  try {
    const content = String(payload.content || '').trim();
    const files = await resolveAttachments(payload.attachments || [], channel);
    if (!content && !files.length) return res.status(400).json({ error: 'Write a message or attach a file before sending.' });
    if (content.length > 12000) return res.status(400).json({ error: 'Messages are limited to 12,000 characters.' });
    const model = String(payload.model || 'anthropic/claude-sonnet-4.6');
    const userContent = content || 'Please review the attached files.';
    userMessage = message({ role: 'user', content: userContent, auth, authorName: payload.authorName, model, attachments: files.map(attachmentSummary) });
    const history = await listMessages(channel);
    await appendMessage(channel, userMessage);
    const attachedContent = modelContent(userContent, files);
    // Start the response before repository lookup so the user sees progress immediately.
    const emit = (event) => { if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(event)}\n`); };
    if (streaming) {
      res.setHeader('content-type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('cache-control', 'no-store, no-transform');
      res.flushHeaders?.();
      emit({ type: 'user', message: userMessage });
      heartbeat = setInterval(() => emit({ type: 'status', message: 'Working on your response…' }), 10000);
    }
    const repoContext = await repositoryContext(await getRepoBinding(channel));
    const messages = conversationMessages(history, userContent, { attachedContent, repoContext });
    const uiMode = messages[0].content.includes('The user asked you to create a UI.');
    let result;
    if (streaming) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 210000);
      res.on('close', () => controller.abort());
      try {
        result = await streamComplete({ model, messages }, (delta) => emit({ type: 'delta', delta, attempt: 1 }), controller.signal);
        if (uiMode && (result.finish_reason === 'length' || !splitHtmlArtifact(result.message).html)) {
          emit({ type: 'delta', delta: '', reset: true, attempt: 2 });
          result = await streamComplete({ model, messages: conversationMessages(history, userContent, { compact: true, attachedContent, repoContext }) }, (delta) => emit({ type: 'delta', delta, attempt: 2 }), controller.signal);
          if (!splitHtmlArtifact(result.message).html) throw new Error('The model could not finish a preview. Please try a simpler UI request.');
        }
      } finally { clearTimeout(timer); }
      const assistantMessage = message({ role: 'assistant', content: result.message, auth, authorName: 'Agent', model: result.model || model });
      assistantMessage.requestId = userMessage.id;
      await appendMessage(channel, assistantMessage);
      emit({ type: 'assistant', message: assistantMessage, finish_reason: result.finish_reason });
      emit({ type: 'done', finish_reason: result.finish_reason });
      return res.end();
    }
    result = await complete({ model, messages });
    if (uiMode && (result.finish_reason === 'length' || !splitHtmlArtifact(result.message).html)) {
      result = await complete({ model, messages: conversationMessages(history, userContent, { compact: true, attachedContent, repoContext }) });
      if (!splitHtmlArtifact(result.message).html) throw new Error('The model could not finish a preview. Please try a simpler UI request.');
    }
    const assistantMessage = message({ role: 'assistant', content: result.message, auth, authorName: 'Agent', model: result.model || model });
    assistantMessage.requestId = userMessage.id;
    await appendMessage(channel, assistantMessage);
    return res.status(200).json({ ...result, messages: [userMessage, assistantMessage] });
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'Agent request failed';
    const errorMessage = error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'The model took too long. Your message was saved; please try again.' : detail;
    let failedMessage;
    if (userMessage) {
      failedMessage = { ...message({ role: 'assistant', content: '', auth, authorName: 'Agent', model: userMessage.model }), failed: errorMessage, requestContent: userMessage.content, requestId: userMessage.id };
      await appendMessage(channel, failedMessage).catch(() => {});
    }
    console.error('Chat request failed', { name: error?.name, code: error?.code, channel });
    if (res.headersSent) {
      if (!res.writableEnded && !res.destroyed) {
        res.write(`${JSON.stringify({ type: 'error', error: errorMessage, message: failedMessage, messages: userMessage ? [userMessage, failedMessage].filter(Boolean) : [] })}\n`);
        res.end();
      }
      return;
    }
    return res.status(502).json({ error: errorMessage, messages: userMessage ? [userMessage, failedMessage].filter(Boolean) : [] });
  } finally { clearInterval(heartbeat); }
}
