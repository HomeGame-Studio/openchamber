import { afterAll, expect, test } from 'bun:test';
import type { ChatMessageEntry } from '../chat/lib/turns/types';
import type { TimelineRowContextValue } from '../chat/timeline/timelineRowContext';
import { installDom } from '../chat/engine/native/testing/dom';

const dom = installDom();
const { ParityHarness } = await import('../chat/engine/native/testing/parity');
const { useTeamforge } = await import('@/lib/teamforge/context');
const { RowView } = await import('../chat/engine/native/rows/rowView');
const { projectInboxMessage } = await import('@/lib/opencode/projection');
const { holdPendingSynthetic } = await import('../chat/lib/holdPendingSynthetic');
const { projectTurnRecords } = await import('../chat/lib/turns/projectTurnRecords');
const { buildTimelineRows } = await import('../chat/lib/turns/timelineRows');
const { createLiveTailStore } = await import('../chat/timeline/liveTailStore');

afterAll(() => dom.restore());

for (const type of ['synthetic', 'user'] as const) test(`an undelivered ${type} team message renders immediately without agent activity`, async () => {
    const payload = { text: 'Hello teammates', metadata: { teamforgeHuman: true, teamforgeAuthor: 'Alice', teamforgeSubject: 'alice' } };
    const item = type === 'synthetic' ? { type, payload } : { type, payload: { ...payload, files: [{ data: 'aGVsbG8=', source: { type: 'uri' as const, uri: 'data:text/plain;base64,aGVsbG8=' }, mime: 'text/plain', name: 'brief.txt' }] } };
    const projected = projectInboxMessage({ ...item, delivery: 'steer' }, { sessionID: 'ses_team', messageID: 'msg_human', created: 1000 });
    if (!projected) throw new Error('Human inbox item was not projected');
    expect(projected.info).toMatchObject({ role: type, pending: true });
    const messages: ChatMessageEntry[] = [{ info: projected.info, parts: projected.parts ?? [] }];
    expect(holdPendingSynthetic(messages)).toEqual(messages);
    const projection = projectTurnRecords(messages);
    expect(projection.turns).toHaveLength(1);
    expect(projection.turns[0].stream.isStreaming).toBe(false);
    expect(projection.turns[0].assistantMessages).toHaveLength(0);
    const rows = buildTimelineRows(projection.turns.map(turn => ({ kind: 'turn', key: turn.turnId, turn, isLastTurn: true })), {
        collapsedActivity: true, groupedActivity: true, working: false,
        expandedTurns: new Map(), showReasoningTraces: true,
    }, []);
    expect(rows.map(row => row.kind)).toEqual(['turn-head']);
    const env: TimelineRowContextValue = {
        turnExpansion: new Map(), onToggleTurnActivity: () => {}, shouldAnimateUserMessage: () => false,
        onUserAnimationConsumed: () => {}, streamingTailKey: null, liveTail: createLiveTailStore(),
        sessionIsWorking: false, activeStreamingMessageId: null, activeStreamingPhase: null,
    };
    const harness = new ParityHarness('ses_team');
    let view: InstanceType<typeof RowView> | undefined;
    try {
        useTeamforge.setState({ data: { channel: { id: 'channel', name: 'team', repo: '' }, channels: [],
            actor: { id: 'alice', name: 'Alice', owner: false }, portal: 'https://example.com', sessionId: 'ses_team' } });
        const context = await harness.render();
        await harness.commit(() => { view = new RowView(harness.native, rows[0], env, context); });
        expect(harness.native.querySelector('[data-teamforge-message="self"]')).not.toBeNull();
        await harness.commit(() => useTeamforge.setState(state => ({ data: state.data && {
            ...state.data, actor: { id: 'casey', name: 'Alice', owner: false },
        } })));
        const teammateContext = await harness.render();
        await harness.commit(() => view!.update(rows[0], env, teammateContext));
        expect(harness.native.querySelector('[data-teamforge-message="teammate"]')).not.toBeNull();
        if (type === 'user') expect(harness.native.querySelector('[data-user-message-bubble]')?.parentElement?.parentElement?.classList.contains('items-start')).toBe(true);
        expect(harness.native.textContent).toContain('Alice');
        expect(harness.native.textContent).toContain('Hello teammates');
        expect(/thinking|working|waiting for agent/i.test(harness.native.textContent ?? '')).toBe(false);
        expect(harness.native.querySelector('[data-user-message-waiting]')).toBeNull();
    } finally {
        view?.dispose(); await harness.dispose(); useTeamforge.setState({ data: null });
    }
});
