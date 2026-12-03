import { afterAll, expect, test } from 'bun:test';
import { installDom } from '@/components/chat/engine/native/testing/dom';

const dom = installDom();
const { useTeamforge } = await import('./context');
const { getRuntimeKey } = await import('@/lib/runtime-switch');
const { resolveTeamComposerModel, teamModelTag } = await import('./submission');
afterAll(() => dom.restore());
useTeamforge.setState({ runtime: getRuntimeKey(), data: {
    channel: { id: 'room', name: 'room', repo: '' }, channels: [],
    actor: { name: 'Alice', owner: false }, portal: 'https://example.com', sessionId: 'ses_room',
} });
test('plain sends use the selected model instead of a human-only post', () => {
    expect(resolveTeamComposerModel('Help with this task', { providerId: 'openai', modelId: 'gpt-6' }, 'normal')).toEqual({ text: 'Help with this task', model: { providerId: 'openai', modelId: 'gpt-6' }, modelChosen: true });
});
for (const tag of ['glm', 'gpt-6']) test(`recognizes @${tag} as a model request`, () => {
    expect(teamModelTag(`@${tag} Help with this task`)).toBe(tag);
});

test('shell and retired runtime contexts preserve native text and selection behavior', () => {
    const model = { providerId: 'openai', modelId: 'gpt-6' };
    expect(resolveTeamComposerModel('@glm task', model, 'shell')).toEqual({ text: '@glm task', model, modelChosen: false });
    const state = useTeamforge.getState();
    try {
        useTeamforge.setState({ runtime: 'retired' });
        expect(teamModelTag('@glm task')).toBeNull();
        expect(resolveTeamComposerModel('@glm task', model, 'normal')).toEqual({ text: '@glm task', model, modelChosen: false });
        useTeamforge.setState({ runtime: getRuntimeKey(), data: null });
        expect(resolveTeamComposerModel('@gpt-6 task', model, 'normal')).toEqual({ text: '@gpt-6 task', model, modelChosen: false });
    } finally { useTeamforge.setState(state); }
});
