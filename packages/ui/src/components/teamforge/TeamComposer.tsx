import type React from 'react';
import { useI18n } from '@/lib/i18n';
import { useTeamforge } from '@/lib/teamforge/context';

export function TeamComposer({ children }: { children: React.ReactNode }) {
    const { t } = useI18n();
    const data = useTeamforge(state => state.data);
    if (!data) return children;
    const skills = new URL('/collaborate.html', data.portal);
    skills.searchParams.set('channel', data.channel.id);
    skills.searchParams.set('skills', '1');
    return <div className="w-full min-w-0">
        <p className="chat-input-column typography-meta text-muted-foreground px-2 pb-2">{t('teamforge.mentionHint')}</p>
        <div className="chat-input-column px-2 pb-2"><a href={skills.href} target="_blank" rel="noopener noreferrer" className="typography-meta text-muted-foreground hover:text-foreground">{t('settings.page.skills.title')}</a></div>
        {children}
    </div>;
}
