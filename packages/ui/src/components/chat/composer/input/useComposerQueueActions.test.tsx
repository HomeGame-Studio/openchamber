import { afterAll, expect, test } from 'bun:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { installDom } from '@/components/chat/engine/native/testing/dom';
import type { Session } from '@/lib/opencode/model';
import type { QueuedMessage } from '@/stores/messageQueueStore';

const dom = installDom();
const { ComposerActionButtons } = await import('../ui/ComposerActionButtons');
const { I18nProvider } = await import('@/lib/i18n');
const { ThemeSystemProvider } = await import('@/contexts/ThemeSystemContext');
const { toast } = await import('@/components/ui/toast');
const { useComposerSelection } = await import('./useComposerSelection');
const { ChildStoreManager } = await import('@/sync/child-store');
const { SyncRuntimeContext } = await import('@/sync/sync-runtime-context');
const { SessionMessageLoader } = await import('@/sync/session-message-loader');
const { opencodeClient } = await import('@/lib/opencode/client');
const { useComposerQueueActions } = await import('./useComposerQueueActions');
const { createComposerText } = await import('../state/composerText');
const { useConfigStore } = await import('@/stores/useConfigStore');
const { useTeamforge } = await import('@/lib/teamforge/context');
const { getRuntimeKey } = await import('@/lib/runtime-switch');
const { resolveTeamComposerModel } = await import('@/lib/teamforge/submission');
afterAll(() => dom.restore());

async function queueComposer(prompt: string, picked: boolean, sessionModel?: Session['model']) {
    const runtimeKey = getRuntimeKey();
    const text = createComposerText(prompt);
    const target = { runtimeKey, sessionId: 'ses_queuealias', directory: '/repo' };
    const items: QueuedMessage[] = [];
    const configBefore = useConfigStore.getState();
    const childStores = new ChildStoreManager();
    childStores.ensureChild(target.directory, { bootstrap: false }).setState({
        session: [{
            id: target.sessionId, projectID: 'project', directory: target.directory,
            title: 'Active team session', agent: 'build', model: sessionModel,
            time: { created: 1, updated: 1 }, cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        }],
        session_status: { [target.sessionId]: { type: 'busy' } },
    });
    const sdk = opencodeClient.getSdkClient();
    const runtime = {
        childStores, sdk, runtimeKey,
        messageLoader: new SessionMessageLoader(childStores, { sdk: opencodeClient, runtimeKey }),
        currentDirectory: { get: () => target.directory, subscribe: () => () => {} },
    };
    useTeamforge.setState({ runtime: runtimeKey, data: {
        channel: { id: 'room', name: 'room', repo: '' }, channels: [],
        actor: { name: 'Alice', owner: false }, portal: 'https://example.com', sessionId: target.sessionId,
    } });
    useConfigStore.setState({ currentProviderId: picked ? 'openai' : '', currentModelId: picked ? 'gpt-6' : '', currentVariant: picked ? 'high' : undefined, providers: [{
        id: 'gateway', name: 'Gateway', activation: 'enabled', package: 'gateway', models: [{
            id: 'zai/glm-5', modelID: 'zai/glm-5', providerID: 'gateway', name: 'GLM 5',
            capabilities: { tools: true, input: ['text'], output: ['text'] }, variants: [],
            time: { released: 0 }, cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
            status: 'active', enabled: true, limit: { context: 0, output: 0 },
        }],
    }] });
    const catalog = useConfigStore.getState().providers;
    const models = catalog[0].models;
    let catalogReads = 0;
    Object.defineProperty(catalog[0], 'models', { get: () => { catalogReads += 1; return models; } });
    let submitted: Promise<void> | undefined;
    let actions: ReturnType<typeof useComposerQueueActions>;
    function Probe() {
        const selection = useComposerSelection({
            draftText: { composerText: text },
            column: { columnPinned: false }, editorState: { composerFormRef: { current: null } },
            sessionScope: {
                currentSessionId: target.sessionId, currentDirectory: target.directory, inputMode: 'normal', activeRuntimeKey: runtimeKey,
                isBtwActive: false, btwComposerSessionId: null, sessionAgentPick: 'build',
                btwAgentSelection: null, btwModelSelection: null, spaceTarget: null,
            },
        });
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
            selection,
            mentionAttachments: {
                sanitizeAttachmentsForSend: files => [...(files ?? [])], mentionableAgents: () => [],
                prepareReadOnSendMentions: async () => ({ status: 'ready', prepared: new Map() }),
                extractInlineFileMentions: value => ({ sanitizedText: value, attachments: [] }),
            },
            props: {}, referenceDrafts: { setLinkedReferencesFor: () => {}, updateLinkedReferencesFor: () => {}, updateLinkedReferences: () => {} },
            preferences: { isMobile: false },
        });
        return <ComposerActionButtons
            isMobile={false} footerIconButtonClass="" sendIconSizeClass="" stopIconSizeClass=""
            canSend canAbort hasContent={Boolean(text.get())} followUpReady={selection.followUpReady}
            currentSessionId={target.sessionId} newSessionDraftOpen={false}
            onPrimaryAction={() => { submitted = actions.handleQueueMessage(); }} onAbort={() => {}} escapeStops
        />;
    }
    const container = document.createElement('div');
    const root = createRoot(container);
    const render = () => <SyncRuntimeContext.Provider value={runtime}><ThemeSystemProvider><I18nProvider><Probe /></I18nProvider></ThemeSystemProvider></SyncRuntimeContext.Provider>;
    await act(() => root.render(render()));
    return {
        items, text, catalog,
        catalogReads: () => catalogReads,
        button: () => container.querySelector<HTMLButtonElement>('button[aria-label="Queue message"]'),
        click: async () => { await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="Queue message"]')?.click(); await submitted; }); },
        type: async (value: string) => { await act(() => { text.set(value); root.render(render()); }); },
        hydrateModel: async () => { await act(() => useConfigStore.setState({
            currentProviderId: sessionModel?.providerID ?? '', currentModelId: sessionModel?.id ?? '',
            currentVariant: sessionModel?.variant === 'default' ? undefined : sessionModel?.variant,
        })); },
        queue: async () => { await act(async () => { await actions.handleQueueMessage(); }); },
        edit: async () => { await act(async () => { actions.handleQueuedMessageEdit('queued'); }); },
        close: async () => {
            await act(() => root.unmount());
            childStores.disposeAll();
            useTeamforge.setState({ data: null });
            useConfigStore.setState(configBefore);
        },
    };
}

const runningModel = { providerID: 'anthropic', id: 'claude-sonnet-4-6', variant: 'default' };

test('editing a queued model alias preserves its model when the picker still shows GPT', async () => {
    const composer = await queueComposer('@glm review this', true);
    try {
        await composer.queue();
        expect(composer.items[0].text).toBe('review this');
        expect(composer.items[0].sendConfig).toMatchObject({ providerID: 'gateway', modelID: 'zai/glm-5' });
        expect(composer.text.get()).toBe('');
        await composer.edit();
        expect(composer.text.get()).toBe('@glm review this');
        expect(resolveTeamComposerModel(composer.text.get(), { providerId: 'openai', modelId: 'gpt-6' }, 'normal')).toMatchObject({
            model: { providerId: 'gateway', modelId: 'zai/glm-5' }, text: 'review this',
        });
    } finally { await composer.close(); }
});

test('a late join keeps its draft until the picker model hydrates, then captures that model', async () => {
    const composer = await queueComposer('review this', false, runningModel);
    try {
        await composer.queue();
        expect(composer.items).toHaveLength(0);
        expect(composer.text.get()).toBe('review this');
        expect(toast.getToasts().some(item => 'title' in item && item.title === 'chat.chatInput.toast.noModelSelected')).toBe(true);
        await composer.hydrateModel();
        await composer.queue();
        expect(composer.items[0].sendConfig).toMatchObject({ providerID: runningModel.providerID, modelID: runningModel.id });
        expect(composer.items[0].sendConfig?.variant).toBeUndefined();
        expect(composer.text.get()).toBe('');
    } finally { await composer.close(); }
});

test('an explicit model and effort win over the busy session model', async () => {
    const composer = await queueComposer('review this', true, runningModel);
    try {
        await composer.queue();
        expect(composer.items[0].sendConfig).toMatchObject({ providerID: 'openai', modelID: 'gpt-6', variant: 'high' });
    } finally { await composer.close(); }
});

test('a resolvable model alias captures its model without an unhydrated picker or session effort', async () => {
    const composer = await queueComposer('@glm review this', false, { ...runningModel, variant: 'high' });
    try {
        await composer.queue();
        expect(composer.items[0].sendConfig).toMatchObject({ providerID: 'gateway', modelID: 'zai/glm-5' });
        expect(composer.items[0].sendConfig?.variant).toBeUndefined();
        expect(composer.items[0].content).toBe('@glm review this');
        expect(composer.items[0].text).toBe('review this');
    } finally { await composer.close(); }
});

test('a model alias enables mouse Queue with an empty picker and captures the same model as Enter', async () => {
    const composer = await queueComposer('@glm review this', false, runningModel);
    try {
        expect(composer.button()?.disabled).toBe(false);
        await composer.click();
        expect(composer.items[0].sendConfig).toMatchObject({ providerID: 'gateway', modelID: 'zai/glm-5' });
        expect(composer.text.get()).toBe('');
    } finally { await composer.close(); }
});

test('alias readiness follows text, catalog and runtime context without scanning on body edits', async () => {
    const composer = await queueComposer('@glm review this', false);
    const context = useTeamforge.getState();
    try {
        expect(composer.button()?.disabled).toBe(false);
        const reads = composer.catalogReads();
        expect(reads).toBeGreaterThan(0);
        await composer.type('@glm review this with more detail');
        expect(composer.catalogReads()).toBe(reads);
        await act(() => useConfigStore.setState({ providers: [] }));
        expect(composer.button()?.disabled).toBe(true);
        await act(() => useConfigStore.setState({ providers: composer.catalog }));
        expect(composer.button()?.disabled).toBe(false);
        await act(() => useTeamforge.setState({ runtime: 'retired' }));
        expect(composer.button()?.disabled).toBe(true);
        await act(() => useTeamforge.setState(context));
        expect(composer.button()?.disabled).toBe(false);
        await composer.type('@gpt-6 review this');
        expect(composer.button()?.disabled).toBe(true);
        await composer.type('@glm review this');
        expect(composer.button()?.disabled).toBe(false);
        await composer.type('review this');
        expect(composer.button()?.disabled).toBe(true);
    } finally { await composer.close(); }
});
