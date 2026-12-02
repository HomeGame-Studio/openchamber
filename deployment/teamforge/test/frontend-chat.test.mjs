import test from 'node:test';
import assert from 'node:assert/strict';
import { CHAT_REQUEST_TIMEOUT_MS, reconcileMessages } from '../public/chat-state.mjs';

function message(id, overrides = {}) {
  return { id, role: 'assistant', content: '', model: 'openai/gpt-5.4', createdAt: '2026-11-30T12:00:00.000Z', ...overrides };
}

test('reconciliation keeps a live stream when a stale poll omits it', () => {
  const user = message('local-request-user', { role: 'user', content: 'Create a dashboard', authorId: 'local-user' });
  const assistant = message('local-request-assistant', { content: '```html\n<!doctype html><html><body>Partial', pending: true, requestContent: user.content });
  const activeRequest = { userMessage: user, assistantMessage: assistant, completed: false };

  const merged = reconcileMessages([
    message('history', { content: 'Earlier answer' }),
    user,
    assistant,
  ], [
    message('server-user', { role: 'user', content: user.content, authorId: user.authorId, createdAt: user.createdAt }),
    message('history', { content: 'Earlier answer' }),
  ], { activeRequest });

  assert.deepEqual(merged.map(({ id }) => id), ['server-user', 'history', 'local-request-assistant']);
  assert.equal(merged.at(-1), assistant);
  assert.equal(assistant.content, '```html\n<!doctype html><html><body>Partial');
  assert.equal(assistant.pending, true);
});

test('reconciliation replaces the optimistic assistant with one persisted failure', () => {
  const user = message('local-request-user', { role: 'user', content: 'Create a dashboard', authorId: 'local-user' });
  const assistant = message('local-request-assistant', { pending: true, requestContent: user.content });
  const activeRequest = { userMessage: user, assistantMessage: assistant, completed: true };
  const failed = message('assistant-server', { failed: 'The model failed', requestContent: user.content });

  const merged = reconcileMessages([user, assistant], [
    message('user-server', { role: 'user', content: user.content, authorId: user.authorId, createdAt: user.createdAt }),
    failed,
  ], { activeRequest });
  const polledAgain = reconcileMessages(merged, [
    message('user-server', { role: 'user', content: user.content, authorId: user.authorId, createdAt: user.createdAt }),
    failed,
  ]);

  assert.deepEqual(merged.map(({ id }) => id), ['user-server', 'assistant-server']);
  assert.equal(merged.filter((item) => item.role === 'assistant').length, 1);
  assert.equal(merged[1].failed, 'The model failed');
  assert.deepEqual(polledAgain.map(({ id }) => id), ['user-server', 'assistant-server']);
});

test('an unrelated historical failure cannot replace the active reply', () => {
  const user = message('user-current', { role: 'user', content: 'hello' });
  const assistant = message('local-current-assistant', { pending: true, requestContent: 'hello' });
  const activeRequest = { userMessage: user, assistantMessage: assistant, completed: false };
  const old = message('old-failure', { failed: 'old error', requestId: 'user-old', requestContent: 'hello' });
  const merged = reconcileMessages([user, assistant], [old], { activeRequest, snapshot: false });
  assert.equal(assistant.id, 'local-current-assistant');
  assert.equal(assistant.pending, true);
  assert.equal(merged.length, 3);
});

test('partial stream events retain earlier chat history', () => {
  const old = message('history', { content: 'Earlier answer' });
  const result = reconcileMessages([old], [message('new-error', { failed: 'error' })], { snapshot: false });
  assert.deepEqual(result.map(x => x.id), ['history', 'new-error']);
});

class ClassList {
  constructor() { this.values = new Set(); }
  add(value) { this.values.add(value); }
  remove(value) { this.values.delete(value); }
  toggle(value, force) { if (force === undefined ? !this.values.delete(value) : force) this.values.add(value); else this.values.delete(value); }
}

class Element {
  constructor(id = '', owner = null) {
    this.id = id;
    this.owner = owner;
    this.children = [];
    this.dataset = {};
    this.classList = new ClassList();
    this.style = {};
    this.hidden = false;
    this.value = '';
    this.textContent = '';
    this.innerHTML = '';
    this.scrollHeight = 0;
    this.scrollTop = 0;
    this.clientHeight = 0;
  }

  set innerHTML(value) {
    this._innerHTML = String(value);
    if (this.id !== 'message-list') return;
    this.children = [...this._innerHTML.matchAll(/<section[^>]*data-message-id="([^"]+)"/g)].map((match) => {
      const child = new Element('', this.owner);
      child.dataset.messageId = match[1];
      child.parent = this;
      return child;
    });
  }

  get innerHTML() { return this._innerHTML; }

  set outerHTML(value) {
    const replacement = [...String(value).matchAll(/<section[^>]*data-message-id="([^"]+)"/g)].map((match) => {
      const child = new Element('', this.owner);
      child.dataset.messageId = match[1];
      child.parent = this.parent;
      return child;
    })[0];
    if (!replacement || !this.parent) return;
    const index = this.parent.children.indexOf(this);
    this.parent.children.splice(index, 1, replacement);
  }

  querySelectorAll(selector) {
    if (selector === '.artifact-card') return [];
    return [];
  }

  querySelector(selector) {
    if (selector === 'button[type="submit"]') return new Element();
    return null;
  }

  closest() { return this.closestTarget || this; }
  setAttribute() {}
  append() {}
  click() {}
  addEventListener() {}
}

class Document {
  constructor() {
    this.elements = new Map();
    this.handlers = new Map();
    for (const id of [
      'toast', 'modal-title', 'modal-copy', 'modal-content', 'modal', 'pending-files', 'file-input',
      'connection-pill', 'model-select', 'custom-model', 'channel-list', 'channel-title', 'channel-description',
      'message-input', 'context-channel', 'empty-chat-title', 'empty-chat-copy', 'message-list', 'chat-scroll',
      'empty-chat', 'sync-status', 'agent-state', 'agent-label', 'agent-detail', 'agent-model', 'agent-task',
      'repo-name', 'repo-context', 'repo-settings', 'typing-indicator', 'storage-label', 'storage-copy',
      'auth-gate', 'sign-in', 'user-name', 'user-avatar', 'workspace-subtitle', 'context-copy', 'progress-bar',
    ]) this.elements.set(id, new Element(id, this));
    this.elements.get('message-input').value = '';
  }

  querySelector(selector) {
    if (selector.startsWith('#')) return this.elements.get(selector.slice(1)) || null;
    if (selector === '.repo-run-button') return new Element();
    return null;
  }

  createElement() { return new Element('', this); }
  addEventListener(type, handler) { this.handlers.set(type, handler); }
}

function ndjsonResponse(events) {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(events.map((event) => JSON.stringify(event)).join('\n') + '\n'));
      controller.close();
    },
  });
  return new Response(body, { headers: { 'content-type': 'application/x-ndjson; charset=utf-8' } });
}

test('app keeps one persisted failure through a delayed polling race', { timeout: 5000 }, async () => {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  const originalFetch = globalThis.fetch;
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const document = new Document();
  const intervalCallbacks = [];
  const timeoutDelays = [];
  const timers = new Map();
  let nextTimer = 0;
  const booted = Promise.withResolvers();
  const pollStarted = Promise.withResolvers();
  let messageReads = 0;
  let releasePoll;
  const delayedPoll = new Promise((resolve) => { releasePoll = resolve; });

  const window = {
    location: { hostname: 'localhost' },
    setTimeout(callback, delay) { timeoutDelays.push(delay); timers.set(++nextTimer, callback); return nextTimer; },
    clearTimeout(timer) { timers.delete(timer); },
    setInterval(callback) { intervalCallbacks.push(callback); booted.resolve(); return intervalCallbacks.length; },
    clearInterval() {},
    addEventListener() {},
  };

  globalThis.document = document;
  globalThis.window = window;
  Object.defineProperty(globalThis, 'location', { configurable: true, value: window.location });
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: { getItem: () => null, removeItem() {} } });
  globalThis.fetch = async (url) => {
    if (url === '/api/config') return Response.json({ channels: [{ name: 'general', description: 'General' }], models: ['openai/gpt-5.4'], storage: 'memory' });
    if (String(url).startsWith('/api/repo')) return Response.json({ binding: null, owner: false });
    if (String(url).startsWith('/api/messages')) {
      messageReads += 1;
      if (messageReads === 1) return Response.json({ messages: [] });
      pollStarted.resolve();
      return delayedPoll;
    }
    if (url === '/api/chat') {
      return ndjsonResponse([
        { type: 'user', message: { id: 'user-server', role: 'user', content: 'hello', authorId: 'local-user', authorName: 'You', model: 'openai/gpt-5.4', createdAt: '2026-11-30T12:00:00.000Z' } },
        { type: 'error', error: 'The model failed', message: { id: 'assistant-server', role: 'assistant', content: '', model: 'openai/gpt-5.4', createdAt: '2026-11-30T12:00:01.000Z', failed: 'The model failed', requestContent: 'hello', requestId: 'user-server' } },
      ]);
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  try {
    await import('../public/app.js?frontend-chat-test');
    await booted.promise;
    document.elements.get('message-input').value = 'hello';
    const sendButton = new Element();
    sendButton.dataset.action = 'send-message';
    sendButton.closestTarget = sendButton;
    const sending = document.handlers.get('click')({ target: sendButton });
    await pollStarted.promise;
    assert.ok(timeoutDelays.includes(CHAT_REQUEST_TIMEOUT_MS));
    assert.equal(document.elements.get('message-list').children.length, 2);
    assert.match(document.elements.get('message-list').innerHTML, /The model failed/);
    releasePoll(Response.json({ messages: [] }));
    await sending;
    assert.deepEqual(document.elements.get('message-list').children.map((child) => child.dataset.messageId), ['user-server', 'assistant-server']);
  } finally {
    globalThis.document = originalDocument;
    globalThis.window = originalWindow;
    globalThis.fetch = originalFetch;
    if (originalLocation) Object.defineProperty(globalThis, 'location', originalLocation);
    else delete globalThis.location;
    if (originalStorage) Object.defineProperty(globalThis, 'sessionStorage', originalStorage);
    else delete globalThis.sessionStorage;
  }
});
