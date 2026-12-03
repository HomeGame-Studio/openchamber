import { afterAll, expect, test } from 'bun:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { installDom } from '@/components/chat/engine/native/testing/dom';
import type { QueuedMessage } from '@/stores/messageQueueStore';

const dom = installDom();
const { useComposerQueueActions } = await import('./useComposerQueueActions');
const { createComposerText } = await import('../state/composerText');
const { useConfigStore } = await import('@/stores/useConfigStore');
const { useTeamforge } = await import('@/lib/teamforge/context');
const { getRuntimeKey } = await import('@/lib/runtime-switch');
const { resolveTeamComposerModel } = await import('@/lib/teamforge/submission');
afterAll(() => dom.restore());

test('editing a queued model alias preserves its model when the picker still shows GPT', async () => {
    const runtimeKey = getRuntimeKey();
    const text = createComposerText('@glm review this');
    const target = { runtimeKey, sessionId: 'ses_queuealias', directory: '/repo' };
    const items: QueuedMessage[] = [];
    useTeamforge.setState({ runtime: runtimeKey, data: {
        channel: { id: 'room', name: 'room', repo: '' }, channels: [],
        actor: { name: 'Alice', owner: false }, portal: 'https://example.com', sessionId: target.sessionId,
    } });
    useConfigStore.setState({ providers: [{
        id: 'gateway', name: 'Gateway', activation: 'enabled', package: 'gateway', models: [{
            id: 'zai/glm-5', modelID: 'zai/glm-5', providerID: 'gateway', name: 'GLM 5',
            capabilities: { tools: true, input: ['text'], output: ['text'] }, variants: [],
            time: { released: 0 }, cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
            status: 'active', enabled: true, limit: { context: 0, output: 0 },
        }],
    }] });
    let actions: ReturnType<typeof useComposerQueueActions>;
    function Probe() {
        actions = useComposerQueueActions({
            inlineContext: { isMobileCommentOpen: () => false, hasDrafts: false, attachmentsToSend: () => [], inlineDraftTarget: null, consumeDrafts: () => [] },
            attachmentWork: { waitForPendingAttachments: async () => false },
            largePasteState: { largeTextPasteOffer: null },
            i18n: { t: key => key },
            draftText: { composerText: text, setMessage: value => text.set(value), confirmedMentionsRef: { current: new Set() } },
            editorState: { composerRef: { current: null } },
            sendHandlers: { handleQueueMessageRef: { current: async () => {} }, handleSubmitRef: { current: async () => {} } },
            sendAvailability: { getCurrentInputSnapshot: () => ({ message: text.get(), hasContent: Boolean(text.get()) }) },
            sessionScope: {
                currentSessionId: target.sessionId, inputMode: 'normal', sendHeldByMissingFolderRef: { current: () => false },
                consumePendingSyntheticParts: () => [], projectActionsRef: { current: null }, clearAttachedFiles: () => {}, chatDraftIdentity: target,
            },
            queueState: {
                messageQueueTarget: target,
                addToQueue: async (_target, item) => { items.push({ ...item, id: 'queued', text: item.text ?? item.content, createdAt: 1 }); },
                popQueuedToInput: async () => items.shift() ?? null,
            },
            language: {
                guestCommands: [], readSessionMentionsBeforeSend: async () => true, linkedReferences: [], availableSkills: [],
                referenceLinksIn: () => [], sessionMentionsIn: () => [], rememberSessionMentions: () => {},
            },
            selection: { currentProviderId: 'openai', currentModelId: 'gpt-6', currentAgentName: 'build', currentVariant: undefined, mailboxTarget: null },
            mentionAttachments: {
                sanitizeAttachmentsForSend: files => [...(files ?? [])], mentionableAgents: () => [],
                prepareReadOnSendMentions: async () => ({ status: 'ready', prepared: new Map() }),
                extractInlineFileMentions: value => ({ sanitizedText: value, attachments: [] }),
            },
            props: {}, referenceDrafts: { setLinkedReferencesFor: () => {}, updateLinkedReferencesFor: () => {}, updateLinkedReferences: () => {} },
            preferences: { isMobile: false },
        });
        return null;
    }
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(() => root.render(<Probe />));
        await act(async () => { await actions.handleQueueMessage(); });
        expect(items[0].text).toBe('review this');
        expect(items[0].sendConfig).toMatchObject({ providerID: 'gateway', modelID: 'zai/glm-5' });
        expect(text.get()).toBe('');
        await act(async () => { actions.handleQueuedMessageEdit('queued'); });
        expect(text.get()).toBe('@glm review this');
        expect(resolveTeamComposerModel(text.get(), { providerId: 'openai', modelId: 'gpt-6' }, 'normal')).toMatchObject({
            model: { providerId: 'gateway', modelId: 'zai/glm-5' }, text: 'review this',
        });
    } finally {
        await act(() => root.unmount());
        useTeamforge.setState({ data: null });
    }
});
