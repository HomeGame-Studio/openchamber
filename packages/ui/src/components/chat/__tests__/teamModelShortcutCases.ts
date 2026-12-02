import { expect, test } from 'bun:test';
import { act } from 'react';
import type { Composer, ComposerOptions } from './ChatInput.mentions.test';
import { useConfigStore } from '@/stores/useConfigStore';
import { useBtwStore } from '@/stores/useBtwStore';
import { useUIStore } from '@/stores/useUIStore';
import { useTeamforge } from '@/lib/teamforge/context';
import { useInputStore } from '@/sync/input-store';
import { useSelectionStore } from '@/sync/selection-store';

type Harness = {
  withComposer: (run: (composer: Composer) => Promise<void>, options?: ComposerOptions, team?: boolean) => Promise<void>;
  attachTeamFile: (sessionId: string) => Promise<void>;
  settle: () => Promise<void>;
  teamRequests: unknown[];
};

const providers: ReturnType<typeof useConfigStore.getState>['providers'] = [{
  id: 'provider', name: 'Fixture provider', activation: 'enabled', package: '@fixture/provider',
  models: ['model', 'second'].map(id => ({
    id, modelID: id, providerID: 'provider', name: id === 'model' ? 'First model' : 'Second model',
    capabilities: { tools: true, input: ['text'], output: ['text'] }, variants: [],
    time: { released: 0 }, cost: [], status: 'active', enabled: true, limit: { context: 32000, output: 4096 },
  })),
}];

export function registerModelShortcutTests({ withComposer, attachTeamFile, settle, teamRequests }: Harness) {
  for (const alias of ['/agents', '@agents']) for (const surface of ['main', 'pinned', 'mobile']) {
    const pinned = surface === 'pinned';
    test(`${alias} opens the ${surface} model picker without sending or losing files`, async () => {
      const config = useConfigStore.getState();
      const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
        configurable: true, get() { return this.classList.contains('overlay-scrollbar-target') ? 500 : 0; },
      });
      try {
        await withComposer(async ({ sessionId, type, view }) => {
          await act(async () => {
            useUIStore.setState({ isModelSelectorOpen: false, isMobile: surface === 'mobile' });
            useConfigStore.setState({ activeDirectoryKey: '/mention-fixture', providers, providersLoaded: true, agentsLoaded: true });
          });
          await attachTeamFile(sessionId);
          if (alias === '/agents') {
            await act(async () => view.dispatch({ changes: { from: 0, insert: alias }, userEvent: 'input.paste' }));
            await settle();
          } else await type(alias);
          expect(view.state.doc.toString()).toBe('');
          const search = document.querySelector<HTMLInputElement>('input[placeholder^="Search models"]');
          expect(search).not.toBeNull();
          expect(teamRequests).toHaveLength(0);
          expect(useInputStore.getState().attachedFiles.map(file => file.filename)).toContain('brief.txt');
          const second = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(row => row.textContent?.includes('Second model'));
          expect(second).toBeDefined();
          await act(async () => second!.click());
          await settle();
          if (pinned) expect(useSelectionStore.getState().getSessionModelSelection(sessionId)?.modelId).toBe('second');
          else expect(useConfigStore.getState().currentModelId).toBe('second');
          expect(teamRequests).toHaveLength(0);
        }, pinned ? { startDirectory: null, pinned: true } : undefined, true);
      } finally {
        if (height) Object.defineProperty(HTMLElement.prototype, 'clientHeight', height);
        else Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight');
        useConfigStore.setState(config);
        useUIStore.setState({ isModelSelectorOpen: false, isMobile: false });
      }
    });
  }
  test('mobile BTW opens its own model sheet', async () => {
    try {
      await withComposer(async ({ sessionId, type, view }) => {
        await act(async () => {
          useUIStore.setState({ isMobile: true, isModelSelectorOpen: false });
          useConfigStore.setState({ activeDirectoryKey: '/mention-fixture', providers, providersLoaded: true, agentsLoaded: true });
          useBtwStore.getState().setPanelState(sessionId, { pending: true });
        });
        await settle();
        await type('@agents');
        expect(view.state.doc.toString()).toBe('');
        expect(document.querySelector('input[placeholder^="Search models"]')).not.toBeNull();
        expect(useUIStore.getState().isModelSelectorOpen).toBe(false);
        expect(teamRequests).toHaveLength(0);
      }, undefined, true);
    } finally {
      useUIStore.setState({ isMobile: false, isModelSelectorOpen: false });
      useBtwStore.setState({ byParent: {} });
    }
  });
  test('IME intermediate text is not consumed by confirmation keyup', async () => {
    await withComposer(async ({ view, type }) => {
      await act(async () => {
        useConfigStore.setState({ providers, providersLoaded: true });
        useUIStore.getState().setModelSelectorOpen(false);
        view.focus();
        view.contentDOM.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      });
      await type('@agents');
      expect(view.state.doc.toString()).toBe('@agents');
      expect(useUIStore.getState().isModelSelectorOpen).toBe(false);
      await act(async () => {
        view.contentDOM.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
        view.contentDOM.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
      });
      await settle();
      expect(view.state.doc.toString()).toBe('@agents');
      expect(useUIStore.getState().isModelSelectorOpen).toBe(false);
      await type('X');
      expect(view.state.doc.toString()).toBe('@agentsX');
      expect(useUIStore.getState().isModelSelectorOpen).toBe(false);
      await act(async () => view.dispatch({ changes: { from: 7, to: 8 }, userEvent: 'delete.backward' }));
      await settle();
      expect(view.state.doc.toString()).toBe('');
      expect(document.querySelector('input[placeholder^="Search models"]')).not.toBeNull();
      expect(teamRequests).toHaveLength(0);
    }, undefined, true);
    useUIStore.getState().setModelSelectorOpen(false);
  });
  test('model shortcuts leave ordinary text unchanged outside a team runtime', async () => {
    await withComposer(async ({ type, view }) => {
      useUIStore.getState().setModelSelectorOpen(false);
      await type('@agents');
      expect(view.state.doc.toString()).toBe('@agents');
      expect(useUIStore.getState().isModelSelectorOpen).toBe(false);
      await act(async () => useTeamforge.setState({ runtime: 'stale-runtime' }));
      await type(' are helpful');
      expect(view.state.doc.toString()).toBe('@agents are helpful');
    });
  });
}
