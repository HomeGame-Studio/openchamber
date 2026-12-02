import type React from 'react';
import { useI18n } from '@/lib/i18n';
import { useTeamforge } from '@/lib/teamforge/context';

export function TeamComposer({ children }: { children: React.ReactNode }) {
    const { t } = useI18n();
    const data = useTeamforge(state => state.data);
    if (!data) return children;
    return <div className="w-full min-w-0">
        <p className="chat-input-column typography-meta text-muted-foreground px-2 pb-2">{t('teamforge.mentionHint')}</p>
        {children}
    </div>;
}
