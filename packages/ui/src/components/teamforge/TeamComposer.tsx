import React from 'react';
import { useTeamDrafts, teamDraftKey, setTeamDraft, clearTeamDraft } from '@/lib/teamforge/drafts';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import { useTeamforge } from '@/lib/teamforge/context';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { opencodeClient } from '@/lib/opencode/client';

export function TeamComposer({ sessionId, directory, onSent, children }: {
    sessionId: string | null; directory?: string; onSent: () => void; children: React.ReactNode;
}) {
    const { t } = useI18n();
    const data = useTeamforge(state => state.data);
    const [agent, setAgent] = React.useState(false);
    const runtime = useTeamforge(state => state.runtime);
    const draftKey = teamDraftKey(runtime, data?.channel.id ?? '', sessionId ?? '');
    const draft = useTeamDrafts(state => state.drafts[draftKey] ?? '');
    const [sending, setSending] = React.useState(false);
    const [failed, setFailed] = React.useState(false);
    if (!data || !sessionId) return children;
    const send = async () => {
        const text = draft.trim();
        if (!text || sending || runtime !== getRuntimeKey()) return;
        setSending(true); setFailed(false);
        try {
            if (/^\s*@(claude|gpt|gemini|[a-z0-9._-]+\/[a-z0-9/._:-]+)(?=\s|$)/i.test(text)) {
                await opencodeClient.sendMessage({ runtimeKey: getRuntimeKey(), id: sessionId, providerID: 'vercel', text, directory });
            } else {
                await opencodeClient.addSessionNote({ runtimeKey: getRuntimeKey(), sessionId, directory, text, metadata: { teamforgeHuman: true } });
            }
            clearTeamDraft(draftKey, draft); onSent();
        } catch { setFailed(true); }
        finally { setSending(false); }
    };
    return <div className="w-full min-w-0">
        <div className="chat-input-column flex items-center gap-2 px-2 pb-2">
            <Button variant="chip" size="sm" aria-pressed={!agent} onClick={() => setAgent(false)}>{t('teamforge.teamChat')}</Button>
            <Button variant="chip" size="sm" aria-pressed={agent} onClick={() => setAgent(true)}>{t('teamforge.agentFiles')}</Button>
        </div>
        {agent ? children : <form className="chat-input-column pb-4" onSubmit={event => { event.preventDefault(); void send(); }}>
            <div className="oc-surface-floating oc-glass-floating rounded-xl p-3">
                <textarea className="w-full resize-none bg-transparent outline-none min-h-20" aria-label={t('teamforge.message')} placeholder={t('teamforge.message')} value={draft}
                    onChange={event => setTeamDraft(draftKey, event.target.value)}
                    onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); } }} />
                <div className="flex items-center justify-between gap-2">
                    <p role="status" className="typography-meta text-muted-foreground min-h-5">{failed ? t('teamforge.sendError') : t('teamforge.mentionHint')}</p>
                    <Button type="submit" size="sm" disabled={sending || !draft.trim()}>{t('teamforge.send')}</Button>
                </div>
            </div>
        </form>}
    </div>;
}
