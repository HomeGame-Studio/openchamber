export const CHAT_REQUEST_TIMEOUT_MS = 240000;

function isLocalId(id) {
  return String(id || '').startsWith('local-');
}

function sameTime(left, right) {
  const leftTime = Date.parse(left?.createdAt || '');
  const rightTime = Date.parse(right?.createdAt || '');
  return Number.isFinite(leftTime) && Number.isFinite(rightTime) && Math.abs(leftTime - rightTime) < 5 * 60 * 1000;
}

function sameUserRequest(local, incoming) {
  return local.role === 'user' && incoming.role === 'user' && isLocalId(local.id)
    && local.content === incoming.content
    && (!local.authorId || !incoming.authorId || local.authorId === incoming.authorId)
    && (!local.model || !incoming.model || local.model === incoming.model)
    && sameTime(local, incoming);
}

function requestContent(message, activeRequest) {
  if (message.requestContent) return message.requestContent;
  if (activeRequest?.userMessage && message === activeRequest.assistantMessage) return activeRequest.userMessage.content;
  return null;
}

function matchesRequest(local, incoming, activeRequest) {
  if (local.id === incoming.id) return true;
  if (activeRequest?.assistantMessage && local === activeRequest.assistantMessage && incoming.role === 'assistant') {
    if (incoming.requestId) return incoming.requestId === activeRequest.userMessage.id;
    return isLocalId(local.id) && sameTime(local, incoming) && local.model === incoming.model
      && Boolean(requestContent(local, activeRequest))
      && requestContent(incoming, activeRequest) === requestContent(local, activeRequest);
  }
  if (local.role !== incoming.role) return false;
  if (local.role === 'assistant' && (local.failed || incoming.failed)) {
    if (local.requestId && incoming.requestId) return local.requestId === incoming.requestId;
    return isLocalId(local.id) && sameTime(local, incoming) && local.model === incoming.model
      && Boolean(requestContent(local, activeRequest) && requestContent(local, activeRequest) === requestContent(incoming, activeRequest));
  }
  return sameUserRequest(local, incoming);
}

function preserveLocalMessage(message, activeRequest) {
  return Boolean(message.pending || message.failed
    || (activeRequest && (message === activeRequest.userMessage || message === activeRequest.assistantMessage)));
}

function replaceMessage(target, source) {
  for (const key of ['pending', 'failed', 'requestContent']) {
    if (!(key in source)) delete target[key];
  }
  Object.assign(target, source);
  return target;
}

/**
 * Merge a server snapshot into the rendered message list without dropping
 * optimistic messages that the server cannot see yet.
 */
export function reconcileMessages(current, incoming, { activeRequest = null, snapshot = true } = {}) {
  const localMessages = Array.isArray(current) ? current : [];
  const serverMessages = Array.isArray(incoming) ? incoming : [];
  const used = new Set();
  const merged = snapshot ? [] : [...localMessages];

  for (const serverMessage of serverMessages) {
    const index = localMessages.findIndex((localMessage, localIndex) => !used.has(localIndex)
      && matchesRequest(localMessage, serverMessage, activeRequest));
    if (index === -1) {
      merged.push(serverMessage);
      continue;
    }

    used.add(index);
    const localMessage = localMessages[index];
    const isLiveAssistant = activeRequest?.assistantMessage === localMessage
      && !activeRequest.completed
      && serverMessage.role === 'assistant'
      && !serverMessage.failed;
    if (!isLiveAssistant) replaceMessage(localMessage, serverMessage);
    if (snapshot) merged.push(localMessage);
  }

  if (snapshot) {
    localMessages.forEach((localMessage, index) => {
      if (!used.has(index) && preserveLocalMessage(localMessage, activeRequest)) merged.push(localMessage);
    });
  }

  const seenIds = new Set();
  return merged.filter((message) => {
    if (!message?.id || seenIds.has(message.id)) return false;
    seenIds.add(message.id);
    return true;
  });
}
