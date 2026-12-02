import { z } from 'zod';
const gatewayUrl = 'https://ai-gateway.vercel.sh/v1/chat/completions';

export function previewResponse(model, message) {
  return {
    id: `mock_${Date.now()}`,
    model,
    mock: true,
    message: `I’m running in preview mode because AI_GATEWAY_API_KEY is not configured yet.\n\nFor “${message.slice(0, 120)}”, I’d start by splitting the work into a small vertical slice, then I’d open a branch, make the first change, and post a diff back here for review.\n\nAdd a Gateway key to .env to let this teammate call ${model}.`,
  };
}

function validModel(model) {
  return /^[^\s/]+\/.+/.test(model) && model.length <= 160;
}

export async function complete(payload) {
  const model = String(payload.model || 'anthropic/claude-sonnet-4.6');
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const latestContent = messages.at(-1)?.content || 'Help us move this project forward.';
  const latest = z.string().safeParse(latestContent).data ?? z.array(z.object({ type: z.string(), text: z.string().optional() })).safeParse(latestContent).data?.find(part => part.type === 'text')?.text ?? 'Help us move this project forward.';
  if (!validModel(model)) throw new Error('Choose a model in provider/model format, for example anthropic/claude-sonnet-4.6.');
  if (!process.env.AI_GATEWAY_API_KEY) {
    if (process.env.VERCEL || process.env.NODE_ENV === 'production') throw new Error('AI Gateway is not configured for this deployment.');
    return previewResponse(model, latest);
  }

  const response = await fetch(gatewayUrl, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.AI_GATEWAY_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages, temperature: 0.35, max_tokens: 8000 }),
    signal: AbortSignal.timeout(180000),
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`AI Gateway returned ${response.status}: ${body.slice(0, 500)}`);
  const data = JSON.parse(body);
  return { id: data.id, model: data.model || model, mock: false, message: data.choices?.[0]?.message?.content || 'The model returned no text.', finish_reason: data.choices?.[0]?.finish_reason || null, usage: data.usage || null };
}

export async function streamComplete(payload, onDelta = () => {}, signal = AbortSignal.timeout(180000)) {
  const model = String(payload.model || 'anthropic/claude-sonnet-4.6');
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  if (!validModel(model)) throw new Error('Choose a model in provider/model format, for example anthropic/claude-sonnet-4.6.');
  if (!process.env.AI_GATEWAY_API_KEY) {
    if (process.env.VERCEL || process.env.NODE_ENV === 'production') throw new Error('AI Gateway is not configured for this deployment.');
    const preview = previewResponse(model, messages.at(-1)?.content || '');
    onDelta(preview.message);
    return { ...preview, finish_reason: 'stop' };
  }

  const response = await fetch(gatewayUrl, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.AI_GATEWAY_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages, temperature: 0.35, max_tokens: 8000, stream: true }),
    signal,
  });
  if (!response.ok) throw new Error(`AI Gateway returned ${response.status}: ${(await response.text()).slice(0, 500)}`);
  if (!response.body) throw new Error('AI Gateway returned no response stream.');
  let buffer = '';
  let content = '';
  let finishReason = null;
  let actualModel = model;
  let done = false;
  const decoder = new TextDecoder();
  const processLine = (line) => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (data === '[DONE]') { done = true; return; }
    if (!data) return;
    const chunk = JSON.parse(data);
    if (chunk.error) throw new Error(chunk.error.message || 'AI Gateway stream failed.');
    actualModel = chunk.model || actualModel;
    const choice = chunk.choices?.[0];
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    const delta = z.string().safeParse(choice?.delta?.content).data;
    if (delta) { content += delta; onDelta(delta); }
  };
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      processLine(buffer.slice(0, newline).trimEnd());
      buffer = buffer.slice(newline + 1);
      if (done) break;
    }
    // DONE is the protocol terminator; do not wait for a provider to close its socket.
    if (done) { buffer = ''; break; }
  }
  buffer += decoder.decode();
  if (buffer.trim()) processLine(buffer.trim());
  if (!done || !content.trim()) throw new Error('The model stream ended before a complete reply arrived.');
  return { model: actualModel, mock: false, message: content, finish_reason: finishReason };
}
