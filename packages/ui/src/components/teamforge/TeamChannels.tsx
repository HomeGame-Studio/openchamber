import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import { useTeamforge } from '@/lib/teamforge/context';
import { openSession } from '@/lib/router/openSessionFromRoute';

export function TeamChannels() {
    const { t } = useI18n();
    const data = useTeamforge(state => state.data);
    const failed = useTeamforge(state => state.failed);
    if (failed) return <p role="alert" className="px-3 py-2 typography-meta text-muted-foreground">{t('teamforge.accessError')}</p>;
    if (!data) return null;
    const manage = new URL('/collaborate.html', data.portal);
    manage.searchParams.set('channel', data.channel.id);
    return <section className="px-3 py-2 shrink-0" aria-label={t('teamforge.channels')}>
        {data.notice && <p role="alert" className="typography-meta text-muted-foreground mb-2">{data.notice}</p>}
        <div className="flex items-center justify-between gap-2">
            <span className="typography-meta text-muted-foreground">{t('teamforge.channels')}</span>
            <a className="typography-meta text-muted-foreground hover:text-foreground" href={manage.href}>{t('teamforge.manage')}</a>
        </div>
        <div className="flex flex-col gap-1 mt-2">
            {data.channels.map(item => <Button key={item.id} variant="ghost" size="sm" className="justify-start truncate" aria-pressed={item.id === data.channel.id}
                onClick={() => {
                    if (item.id === data.channel.id && data.sessionId) { void openSession(data.sessionId, { directory: data.channel.directory || '/vercel/sandbox' }); return; }
                    const target = new URL('/collaborate.html', data.portal);
                    target.searchParams.set('channel', item.id); target.searchParams.set('open', '1');
                    window.location.assign(target.href);
                }}><span dir="auto" className="truncate"># {item.name}</span></Button>)}
        </div>
        <p className="typography-micro text-muted-foreground mt-2 truncate" dir="auto">{data.actor.name}</p>
    </section>;
}
