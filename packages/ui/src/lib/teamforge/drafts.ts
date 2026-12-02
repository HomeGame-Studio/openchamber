import { create } from 'zustand';

export const useTeamDrafts = create<{ drafts: Record<string, string> }>(() => ({ drafts: {} }));
export const teamDraftKey = (runtime: string, channel: string, session: string) => JSON.stringify([runtime, channel, session]);
export function setTeamDraft(key: string, text: string) {
    useTeamDrafts.setState(state => ({ drafts: { ...state.drafts, [key]: text } }));
}
export function clearTeamDraft(key: string, submitted: string) {
    useTeamDrafts.setState(state => {
        if (state.drafts[key] !== submitted) return state;
        const drafts = { ...state.drafts };
        delete drafts[key];
        return { drafts };
    });
}
