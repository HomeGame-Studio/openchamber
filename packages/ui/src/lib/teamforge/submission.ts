import { useConfigStore } from '@/stores/useConfigStore';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { useTeamforge } from './context';
import { modelTag, resolveTeamModel } from './models';

function isTeamforgeRuntime(): boolean {
    const { data, runtime } = useTeamforge.getState();
    return Boolean(data && runtime === getRuntimeKey());
}

export function teamModelTag(text: string): string | null {
    if (!isTeamforgeRuntime()) return null;
    const { providers, agents } = useConfigStore.getState();
    return modelTag(text, providers, agents);
}

export function resolveTeamComposerModel(text: string, selected: Parameters<typeof resolveTeamModel>[1], inputMode: 'normal' | 'shell'): ReturnType<typeof resolveTeamModel> {
    if (!isTeamforgeRuntime() || inputMode !== 'normal') return { text, model: selected, modelChosen: false };
    const { providers, agents } = useConfigStore.getState();
    return resolveTeamModel(text, selected, providers, agents);
}
