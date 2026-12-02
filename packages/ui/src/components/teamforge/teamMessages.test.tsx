import { afterAll, expect, test } from 'bun:test';
import type { ChatMessageEntry } from '../chat/lib/turns/types';
import type { TimelineRowContextValue } from '../chat/timeline/timelineRowContext';
import { installDom } from '../chat/engine/native/testing/dom';

const dom = installDom();
const { ParityHarness } = await import('../chat/engine/native/testing/parity');
const { RowView } = await import('../chat/engine/native/rows/rowView');
const { projectInboxMessage } = await import('@/lib/opencode/projection');
const { holdPendingSynthetic } = await import('../chat/lib/holdPendingSynthetic');
const { projectTurnRecords } = await import('../chat/lib/turns/projectTurnRecords');
const { buildTimelineRows } = await import('../chat/lib/turns/timelineRows');
const { createLiveTailStore } = await import('../chat/timeline/liveTailStore');

afterAll(() => dom.restore());

test('an undelivered human inbox message renders immediately without agent activity', async () => {
    const projected = projectInboxMessage({ type: 'synthetic', delivery: 'steer', payload: {
        text: 'Hello teammates', metadata: { teamforgeHuman: true, teamforgeAuthor: 'Alice', teamforgeSubject: 'alice' },
    } }, { sessionID: 'ses_team', messageID: 'msg_human', created: 1000 });
    if (!projected) throw new Error('Human inbox item was not projected');
    expect(projected.info).toMatchObject({ role: 'synthetic', pending: true });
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
        const context = await harness.render();
        await harness.commit(() => { view = new RowView(harness.native, rows[0], env, context); });
        expect(harness.native.textContent).toContain('Alice');
        expect(harness.native.textContent).toContain('Hello teammates');
        expect(/thinking|working|waiting for agent/i.test(harness.native.textContent ?? '')).toBe(false);
        expect(harness.native.querySelector('[data-user-message-waiting]')).toBeNull();
    } finally {
        view?.dispose(); await harness.dispose();
    }
});
