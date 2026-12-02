import { useConfigStore } from '@/stores/useConfigStore';
import { parseAgentMentions } from '@/lib/messages/agentMentions';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { useTeamforge } from './context';

export function isTeamChatMessage(sessionId: string | null, text: string, inputMode: 'normal' | 'shell' = 'normal'): boolean {
    const { data, runtime } = useTeamforge.getState();
    return Boolean(data && sessionId && runtime === getRuntimeKey() && inputMode === 'normal'
        && !parseAgentMentions(text, useConfigStore.getState().agents).mention
        && !/^\s*(?:\/|@(agent|build|plan|claude|gpt|gemini|[a-z0-9._-]+\/[a-z0-9/._:-]+)(?=\s|$))/i.test(text));
}

export function teamModelTag(text: string): string | null {
    const { data, runtime } = useTeamforge.getState();
    if (!data || runtime !== getRuntimeKey()) return null;
    return /^\s*@((?:agent|claude|gpt|gemini|[a-z0-9._-]+\/[a-z0-9/._:-]+))(?=\s|$)/i.exec(text)?.[1] ?? null;
}
