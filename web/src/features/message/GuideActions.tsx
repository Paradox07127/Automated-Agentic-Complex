import { useTranslation } from 'react-i18next';
import { post } from '../../bridge/agentd';
import type { WireGuideAction } from '../../domain/wire/context';
import { startTour } from '../../guide/GuideLayer';
import { reasonOf } from '../../pages/chat/reasons';
import { navigate, type NavTarget } from '../../shell/nav';
import { toast } from '../../shell/toast';
import type { CodexTab } from '../codex/types';
import { openHelp } from '../help/open';
import styles from './GuideActions.module.css';

const KIND_TAG: Record<WireGuideAction['kind'], string> = { open_page: 'GO', start_tour: 'TOUR', open_codex: 'CODEX', ask_followup: 'NEXT' };

/** Each kind comes with its own fields (product_guide.py validate_guide_actions); a stored `tab` may be gone, the window then stays on its own. */
export function GuideActions({ actions }: { actions: readonly WireGuideAction[] }) {
  const { t } = useTranslation('features');
  const run = (a: WireGuideAction) => {
    if (a.kind === 'start_tour') startTour(a.tour_id!);
    else if (a.kind === 'open_codex') openHelp({ tab: a.tab as CodexTab, entryId: a.doc_id, guideId: a.guide_id });
    else if (a.kind === 'open_page') {
      if (a.target!.page === 'codex') openHelp({});
      else navigate(a.target as NavTarget);
    } else void post('/say', { text: a.prompt }).catch((e: unknown) => toast(t('help.sendFailedWhy', { reason: reasonOf(e) }), { severity: 'danger' }));
  };
  return (
    <div className={styles.wrap} role="group" aria-label={t('help.quickActions')} data-guide-actions="">
      {actions.map((a, i) => (
        <button key={i} type="button" className={styles.card} data-primary={i === 0 ? 'true' : undefined} onClick={() => run(a)}>
          <span className={styles.tag} aria-hidden="true">
            {KIND_TAG[a.kind]}
          </span>
          <span>{a.label}</span>
        </button>
      ))}
    </div>
  );
}
