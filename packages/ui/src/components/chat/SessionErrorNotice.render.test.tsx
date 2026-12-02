import { afterAll, afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { Window } from 'happy-dom';
import { OpenCode } from '@opencode/client';
import type { Message, Session } from '@/lib/opencode/model';
import { projectInboxMessage, type InboxMessageItem } from '@/lib/opencode/projection';

const browser = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, {
  window: browser, document: browser.document, navigator: browser.navigator,
  Node: browser.Node, Element: browser.Element, HTMLElement: browser.HTMLElement,
  Event: browser.Event, CustomEvent: browser.CustomEvent,
  localStorage: browser.localStorage, MutationObserver: browser.MutationObserver,
  getComputedStyle: browser.getComputedStyle.bind(browser), IS_REACT_ACT_ENVIRONMENT: true,
});
const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>(() => undefined));
const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { I18nProvider } = await import('@/lib/i18n');
const { SyncProvider } = await import('@/sync/sync-context');
const { getSyncChildStores } = await import('@/sync/sync-refs');
const { SessionMessageLoader, setImperativeSessionMessageLoader } = await import('@/sync/session-message-loader');
const { useNotificationStore } = await import('@/sync/notification-store');
const { getRuntimeKey } = await import('@/lib/runtime-switch');
const { SessionErrorNotice } = await import('./SessionErrorNotice');

const directory = '/human-message-test';
const sessionID = 'ses_human_notice';
const target = { directory, sessionID };
const session: Session = {
  id: sessionID, directory, projectID: 'project', title: 'Human message',
  time: { created: 1, updated: 1 }, cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
};
// Bootstrap is an external pending request; history/inbox reads below feed the
// real loader and projection used by the component, with no mocked UI modules.
const sdk = OpenCode.make({ baseUrl: 'http://notice.test', fetch: () => new Promise<Response>(() => undefined) });
const timerSpy = spyOn(browser, 'setTimeout');

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
let loader: InstanceType<typeof SessionMessageLoader>;
let inbox: Array<{ item: InboxMessageItem; id: string; created: number }>;
let history: Message[];
let reads: number;
const store = () => {
  const child = getSyncChildStores().getChild(directory);
  if (!child) throw new Error('Expected mounted directory');
  return child;
};
const human = (id = 'msg_human', created = 1_000): typeof inbox[number] => ({
  id, created,
  item: { type: 'user', delivery: 'steer', payload: { text: 'hi! could you tell me about riemann hypothesis', metadata: { teamforgeHuman: true } } },
});
const refresh = () => act(async () => { await loader.refreshTail(target, 50); });

beforeEach(async () => {
  inbox = [];
  history = [];
  reads = 0;
  useNotificationStore.setState({ list: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(
    <SyncProvider sdk={sdk} directory={directory}>
      <I18nProvider><SessionErrorNotice sessionId={sessionID} directory={directory} /></I18nProvider>
    </SyncProvider>,
  ));
  loader = new SessionMessageLoader(getSyncChildStores(), { runtimeKey: getRuntimeKey(), sdk: {
    async getSessionMessages() {
      reads += 1;
      return { items: history.map(info => ({ info, parts: [] })).reverse(), cursor: {} };
    },
    async getSessionInbox() {
      return inbox.flatMap(({ item, id, created }) => {
        const projected = projectInboxMessage(item, { sessionID, messageID: id, created });
        return projected ? [projected] : [];
      });
    },
  } });
  setImperativeSessionMessageLoader(loader);
  await act(async () => store().setState({ session: [session], session_status: { [sessionID]: { type: 'idle' } }, sessionStatusReady: true }));
});

afterEach(async () => {
  setImperativeSessionMessageLoader(null);
  loader.dispose();
  await act(async () => root.unmount());
  container.remove();
});
afterAll(() => { timerSpy.mockRestore(); fetchSpy.mockRestore(); void browser.happyDOM.close(); });

test('an idle human-only inbox message does not show or verify a missing agent reply', async () => {
  inbox = [human()];
  await refresh();
  expect(store().getState().message[sessionID]?.[0]).toMatchObject({ role: 'user', pending: true, metadata: { teamforgeHuman: true } });
  const initialReads = reads;
  expect(timerSpy.mock.calls.filter(call => [0, 10000, 30000].includes(Number(call[1])))).toHaveLength(0);
  expect(container.textContent).not.toContain('OpenCode did not start a reply');
  expect(container.querySelector('[role="status"]')).toBeNull();
  expect(reads).toBe(initialReads);
});
