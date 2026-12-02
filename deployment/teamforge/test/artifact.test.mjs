import test from 'node:test';
import assert from 'node:assert/strict';
import { isUiRequest, splitHtmlArtifact } from '../lib/artifact.mjs';
import { conversationMessages, systemPrompt } from '../lib/prompt.mjs';

test('extracts a complete HTML artifact without displaying source in chat text', () => {
  const result = splitHtmlArtifact('Here is your dashboard.\n\n```html\n<!doctype html><html><body>Hello</body></html>\n```\nReady to preview.');
  assert.equal(result.summary, 'Here is your dashboard.\n\nReady to preview.');
  assert.equal(result.html, '<!doctype html><html><body>Hello</body></html>');
  assert.equal(result.incomplete, false);
});

test('marks cut-off HTML as incomplete instead of dumping source', () => {
  const result = splitHtmlArtifact('Sample UI:\n```html\n<!doctype html><style>body {');
  assert.equal(result.summary, 'Sample UI:');
  assert.equal(result.html, null);
  assert.equal(result.incomplete, true);
});

test('rejects a closed fence containing an unfinished HTML document', () => {
  const result = splitHtmlArtifact('Preview:\n```html\n<!doctype html><html><body>Still writing\n```');
  assert.equal(result.html, null);
  assert.equal(result.incomplete, true);
  assert.equal(result.summary, 'Preview:');
});

test('routes UI creation requests to a previewable artifact prompt', () => {
  assert.equal(isUiRequest('create and show a sample UI for social listening'), true);
  assert.match(systemPrompt('create and show a sample UI for social listening'), /self-contained HTML document/);
  assert.doesNotMatch(systemPrompt('what version are you?'), /self-contained HTML document/);
});

test('keeps the latest UI artifact available for follow-up edits', () => {
  const html = '<!doctype html><html><body>Sample</body></html>';
  const history = [{ role: 'assistant', content: `Preview:\n\n\`\`\`html\n${html}\n\`\`\`` }];
  const messages = conversationMessages(history, 'make the header purple');
  assert.match(messages[1].content, /Sample/);
  assert.equal(messages.at(-1).content, 'make the header purple');
});

test('retries an incomplete UI preview as a compact document without passing broken HTML back', () => {
  const history = [
    { role: 'user', content: 'Create a social listening dashboard UI' },
    { role: 'assistant', content: 'Here is the UI.\n```html\n<!doctype html><style>body {' },
  ];
  const messages = conversationMessages(history, 'Please show it again', { compact: true });
  assert.match(messages[0].content, /70 lines/);
  assert.equal(messages.some((item) => item.role === 'assistant'), false);
});
