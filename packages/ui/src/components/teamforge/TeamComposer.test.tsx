import { afterAll, afterEach, expect, test } from 'bun:test';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { installDom } from '../chat/engine/native/testing/dom';

function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
}

let sendStarted = deferred<void>();
let sendResponse = deferred<Response>();
const posted: Array<{ path: string; body: { text: string; resume: boolean } }> = [];
const dom = installDom(async (input, init?: RequestInit) => {
    const request = new Request(input instanceof Request ? input : new URL(String(input), 'http://localhost'), init);
    const path = new URL(request.url).pathname;
    if (path.endsWith('/synthetic')) {
        posted.push({ path, body: await request.json() });
        sendStarted.resolve();
        return sendResponse.promise;
    }
    return Response.json([]);
});
const { createRoot } = await import('react-dom/client');
const { TeamComposer } = await import('./TeamComposer');
const { useTeamforge } = await import('@/lib/teamforge/context');
const { getRuntimeKey } = await import('@/lib/runtime-switch');
const { I18nProvider } = await import('@/lib/i18n');
const { useTeamDrafts } = await import('@/lib/teamforge/drafts');

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(async () => {
    if (root) await act(() => root?.unmount());
    root = undefined;
    host?.remove();
    useTeamforge.setState({ data: null, failed: false });
    useTeamDrafts.setState({ drafts: {} });
    posted.length = 0;
    sendStarted = deferred<void>();
    sendResponse = deferred<Response>();
});

test('a completed human send preserves newly typed text and clears the matching next submission', async () => {
    useTeamforge.setState({ runtime: getRuntimeKey(), data: {
        channel: { id: 'send-channel', name: 'General', repo: '' }, channels: [],
        actor: { name: 'Alice', owner: false }, portal: 'https://teamforge.example', sessionId: 'ses_A',
    } });
    host = document.createElement('div'); document.body.append(host);
    root = createRoot(host);
    let sent = deferred<void>();
    await act(() => root?.render(<I18nProvider><TeamComposer sessionId="ses_A" onSent={() => sent.resolve()}>Agent composer</TeamComposer></I18nProvider>));
    const field = host.querySelector('textarea');
    const form = host.querySelector('form');
    if (!field || !form) throw new Error('Human composer did not mount');
    const type = async (text: string) => act(() => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')?.set?.call(field, text);
        field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const submit = async () => act(async () => {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await sendStarted.promise;
    });
    await type('First message'); await submit();
    expect(posted[0]).toMatchObject({ path: '/api/session/ses_A/synthetic', body: { text: 'First message', resume: false } });
    await type('Next draft');
    await act(async () => { sendResponse.resolve(Response.json({ data: {} })); await sent.promise; });
    expect(field.value).toBe('Next draft');
    sendStarted = deferred<void>(); sendResponse = deferred<Response>(); sent = deferred<void>();
    await submit();
    await act(async () => { sendResponse.resolve(Response.json({ data: {} })); await sent.promise; });
    expect(posted[1].body.text).toBe('Next draft');
    expect(field.value).toBe('');
});
afterAll(() => dom.restore());

test('human drafts survive switching away and back without appearing in another session', async () => {
    useTeamforge.setState({ runtime: getRuntimeKey(), data: {
        channel: { id: 'draft-channel', name: 'General', repo: '' }, channels: [],
        actor: { name: 'Alice', owner: false }, portal: 'https://teamforge.example', sessionId: 'ses_A',
    } });
    host = document.createElement('div'); document.body.append(host);
    root = createRoot(host);
    const render = async (sessionId: string) => {
        await act(() => root?.render(<I18nProvider><TeamComposer key={sessionId} sessionId={sessionId} onSent={() => {}}>Agent composer</TeamComposer></I18nProvider>));
    };
    const field = () => {
        const textarea = host?.querySelector('textarea');
        if (!textarea) throw new Error('Human composer did not mount');
        return textarea;
    };
    const type = async (text: string) => {
        await act(() => {
            Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')?.set?.call(field(), text);
            field().dispatchEvent(new Event('input', { bubbles: true }));
        });
    };
    await render('ses_A'); await type('Unsent draft for A');
    expect(field().value).toBe('Unsent draft for A');
    await render('ses_B'); expect(field().value).toBe('');
    await type('Unsent draft for B');
    await render('ses_A'); expect(field().value).toBe('Unsent draft for A');
    await render('ses_B'); expect(field().value).toBe('Unsent draft for B');
});
