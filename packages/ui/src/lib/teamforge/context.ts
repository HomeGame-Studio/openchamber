import { create } from 'zustand';
import { z } from 'zod';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { getRuntimeKey } from '@/lib/runtime-switch';

const channel = z.object({ id: z.string(), name: z.string(), repo: z.string(), directory: z.string().optional() });
const workspace = z.object({
    channel, channels: z.array(channel), actor: z.object({ id: z.string().optional(), name: z.string(), owner: z.boolean() }),
    portal: z.string().url().refine(value => new URL(value).protocol === 'https:'),
    sessionId: z.string().regex(/^ses_[A-Za-z0-9]+$/).nullable(), notice: z.string().optional(),
});
type Workspace = z.infer<typeof workspace>;
type State = { runtime: string; data: Workspace | null; failed: boolean };
export const useTeamforge = create<State>(() => ({ runtime: '', data: null, failed: false }));

export async function loadTeamforge(signal: AbortSignal): Promise<Workspace | null> {
    const runtime = getRuntimeKey();
    useTeamforge.setState({ runtime, data: null, failed: false });
    try {
        const chat = new URLSearchParams(window.location.search).get('chat');
        const path = '/api/teamforge/context' + (chat ? '?chat=' + encodeURIComponent(chat) : '');
        const response = await runtimeFetch(path, { signal });
        if (response.status === 404) return null;
        if (!response.ok) throw new Error('Workspace access unavailable');
        const data = workspace.parse(await response.json());
        if (signal.aborted || runtime !== getRuntimeKey()) return null;
        useTeamforge.setState({ runtime, data, failed: false });
        return data;
    } catch {
        if (!signal.aborted && runtime === getRuntimeKey()) useTeamforge.setState({ runtime, data: null, failed: true });
        return null;
    }
}
