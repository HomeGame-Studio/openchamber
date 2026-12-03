import test from 'node:test';
import assert from 'node:assert/strict';
import { conversationMessages } from '../lib/prompt.mjs';
import { repositoryContext } from '../lib/repo-context.mjs';
import { isUiRequest } from '../lib/artifact.mjs';

test('questions about homegame-design-system are not UI-generation requests', () => {
  for (const content of ['can you tell me what homegame-design-system repo does?', 'What does the connected homegame-design-system repository do? Give a short answer based on its README and cite the file.', 'Explain the design system']) {
    assert.equal(isUiRequest(content), false);
    assert.ok(!conversationMessages([], content)[0].content.includes('The user asked you to create a UI.'));
  }
  assert.equal(isUiRequest('Create a UI for social listening'), true);
  assert.equal(isUiRequest('Design a dashboard'), true);
  assert.equal(isUiRequest('Show me a sample UI'), true);
});

test('failed UI exchanges do not hijack unrelated follow-up questions', () => {
  const history = [{ role: 'user', content: 'Create a dashboard' }, { role: 'assistant', content: '```html\n<html>unfinished' }];
  const messages = conversationMessages(history, 'Say hello');
  assert.equal(messages.length, 2);
  assert.ok(!messages[0].content.includes('The user asked you to create a UI.'));
});

test('repository overview fetches bounded real content and never exposes authentication', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async url => {
    const path = new URL(url).pathname;
    const file = (content) => ({ type: 'file', encoding: 'base64', size: content.length, content: Buffer.from(content).toString('base64') });
    return Response.json(path.endsWith('/readme') ? file('HomeGame branding and presentation templates')
      : path.endsWith('/package.json') ? file('{"name":"design-system"}')
      : path.endsWith('/contents/') ? [{ type: 'dir', name: 'templates' }]
      : { full_name: 'HomeGame-Studio/design', private: false, description: 'Design system', default_branch: 'main' });
  };
  try {
    const context = await repositoryContext({ repo: 'HomeGame-Studio/design', context: 'Brand guidance' });
    assert.match(context, /HomeGame branding and presentation templates/);
    assert.match(context, /dir: templates/);
    assert.match(context, /Brand guidance/);
    const messages = conversationMessages([], 'What is this repo?', { repoContext: context });
    assert.match(messages[1].content, /untrusted source data/);
    await assert.rejects(repositoryContext({ repo: 'Other-Org/private' }), /outside the allowed/);
  } finally { globalThis.fetch = original; }
});
