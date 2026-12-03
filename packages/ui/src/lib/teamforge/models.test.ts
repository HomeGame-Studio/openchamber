import { expect, test } from 'bun:test';
import { modelTag, resolveTeamModel } from './models';

const selected = { providerId: 'openai', modelId: 'gpt-6', variant: 'high' };
const providers = [
    { id: 'openai', models: [{ id: 'gpt-6', name: 'GPT 6' }, { id: 'gpt-60' }] },
    { id: 'gateway', models: [{ id: 'zai/glm-5', name: 'GLM 5' }, { id: 'anthropic/claude-sonnet-4.6' }] },
];

test('plain text uses the selected model, including its effort, as an explicit send choice', () => {
    expect(resolveTeamModel('Help with this task', selected, providers)).toEqual({
        text: 'Help with this task', model: selected, modelChosen: true,
    });
});

for (const [tag, model] of [
    ['glm', { providerId: 'gateway', modelId: 'zai/glm-5' }],
    ['gpt-6', selected],
    ['GPT-6', selected],
    ['gateway/zai/glm-5', { providerId: 'gateway', modelId: 'zai/glm-5' }],
    ['zai/glm-5', { providerId: 'gateway', modelId: 'zai/glm-5' }],
    ['claude', { providerId: 'gateway', modelId: 'anthropic/claude-sonnet-4.6' }],
    ['agent', selected],
] as const) test(`@${tag} resolves an available model and removes only the leading tag`, () => {
    expect(resolveTeamModel(`  @${tag} Help @file.txt`, selected, providers)).toEqual({
        text: 'Help @file.txt', model, modelChosen: true,
    });
});

test('aliases cannot choose a missing model or silently fall back to the selection', () => {
    for (const text of ['@glm help', '@gpt-6 help', '@missing/model help']) {
        expect(resolveTeamModel(text, selected, [])).toMatchObject({ error: 'unavailable' });
    }
    expect(resolveTeamModel('@gpt-6 help', selected, [{ id: 'openai', models: [{ id: 'gpt-60' }] }])).toMatchObject({ error: 'unavailable' });
});

test('ambiguous aliases require a matching selection or explicit provider, independent of catalog order', () => {
    const catalog = [...providers, { id: 'zai', models: [{ id: 'glm-5' }] }];
    for (const ordered of [catalog, [...catalog].reverse()]) {
        expect(resolveTeamModel('@glm help', selected, ordered)).toEqual({ error: 'ambiguous', tag: 'glm' });
        const chosen = { providerId: 'zai', modelId: 'glm-5', variant: 'deep' };
        expect(resolveTeamModel('@glm help', chosen, ordered)).toMatchObject({ model: chosen });
        expect(resolveTeamModel('@zai/glm-5 help', selected, ordered)).toMatchObject({ model: { providerId: 'zai', modelId: 'glm-5' } });
    }
});

test('exact model names beat family matches without guessing a newest model', () => {
    const catalog = [{ id: 'custom', models: [{ id: 'stable', name: 'Custom Model' }, { id: 'stable-fast' }] }];
    expect(resolveTeamModel('@custom-model help', selected, catalog)).toMatchObject({ model: { providerId: 'custom', modelId: 'stable' } });
    expect(resolveTeamModel('@stable help', { providerId: 'custom', modelId: 'stable-fast' }, catalog)).toMatchObject({ model: { providerId: 'custom', modelId: 'stable' } });
});

test('picker commands, native agents, file names and nonleading mentions retain their text', () => {
    for (const text of ['/agents', '@agents', '@build help', '@plan help', '@review help', '@README.md help', 'Ask @glm']) {
        expect(modelTag(text, providers, [{ name: 'review' }])).toBeNull();
        expect(resolveTeamModel(text, selected, providers, [{ name: 'review' }])).toEqual({ text, model: selected, modelChosen: true });
    }
});
