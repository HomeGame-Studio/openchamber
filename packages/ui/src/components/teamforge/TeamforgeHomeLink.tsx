import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import { useTeamforge } from '@/lib/teamforge/context';

export function TeamforgeHomeLink() {
    const { t } = useI18n();
    const portal = useTeamforge(state => state.data?.portal);
    if (!portal) return null;
    return <Button asChild variant="outline" size="sm" className="min-w-0 shrink app-region-no-drag">
        <a href={new URL('/collaborate.html', portal).href} target="_top" title={t('teamforge.backToHome')}>
            <Icon name="arrow-left" className="size-4" />
            <span className="truncate">{t('teamforge.backToHome')}</span>
        </a>
    </Button>;
}
