import { afterEach, expect, test } from 'bun:test';
import { clearTeamDraft, setTeamDraft, teamDraftKey, useTeamDrafts } from './drafts';

afterEach(() => useTeamDrafts.setState({ drafts: {} }));

test('drafts are isolated by runtime, channel and session', () => {
    const scopes = [
        ['runtime-a', 'channel-a', 'ses_A'], ['runtime-a', 'channel-a', 'ses_B'],
        ['runtime-a', 'channel-b', 'ses_A'], ['runtime-b', 'channel-a', 'ses_A'],
        ['a:b', 'c', 'd'], ['a', 'b:c', 'd'],
    ];
    const keys = scopes.map(([runtime, channel, session]) => teamDraftKey(runtime, channel, session));
    expect(new Set(keys).size).toBe(keys.length);
    keys.forEach((key, index) => setTeamDraft(key, `draft ${index}`));
    keys.forEach((key, index) => expect(useTeamDrafts.getState().drafts[key]).toBe(`draft ${index}`));
});

test('a delayed send clears only the matching submitted draft and preserves edits and other sessions', () => {
    const a = teamDraftKey('runtime', 'channel', 'ses_A');
    const b = teamDraftKey('runtime', 'channel', 'ses_B');
    setTeamDraft(a, 'submitted'); setTeamDraft(b, 'other session');
    setTeamDraft(a, 'typed while sending');
    clearTeamDraft(a, 'submitted');
    expect(useTeamDrafts.getState().drafts[a]).toBe('typed while sending');
    expect(useTeamDrafts.getState().drafts[b]).toBe('other session');
    clearTeamDraft(a, 'typed while sending');
    expect(useTeamDrafts.getState().drafts[a] ?? '').toBe('');
    expect(useTeamDrafts.getState().drafts[b]).toBe('other session');
});
