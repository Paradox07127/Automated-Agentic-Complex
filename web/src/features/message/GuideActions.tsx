import { useTranslation } from 'react-i18next';
import { post } from '../../bridge/agentd';
import { startTour } from '../../guide/GuideLayer';
import { reasonOf } from '../../pages/chat/reasons';
import { navigate, type NavTarget } from '../../shell/nav';
import { toast } from '../../shell/toast';
import { openHelp } from '../help/open';
import type { CodexTab } from '../codex/types';
import styles from './GuideActions.module.css';

export interface GuideActionItem {
  kind: 'open_page' | 'start_tour' | 'open_codex' | 'ask_followup';
  label: string;
  target?: NavTarget;
  tour_id?: string;
  doc_id?: string;
  guide_id?: string;
  /** A stored message can hold a tab that is gone; the window then stays on the one it was on. */
  tab?: CodexTab | (string & {});
  prompt?: string;
}

const KIND_TAG: Record<GuideActionItem['kind'], string> = {
  open_page: 'GO',
  start_tour: 'TOUR',
  open_codex: 'CODEX',
  ask_followup: 'NEXT',
};

export function GuideActions({ actions }: { actions: readonly GuideActionItem[] }) {
  const { t } = useTranslation('features');
  if (!actions.length) return null;

  const run = (a: GuideActionItem) => {
    if (a.kind === 'open_page' && a.target) {
      if ((a.target as { page?: string }).page === 'codex') openHelp({});
      else navigate(a.target);
    } else if (a.kind === 'start_tour' && a.tour_id) {
      startTour(a.tour_id);
    } else if (a.kind === 'open_codex') {
      openHelp({
        ...(a.tab ? { tab: a.tab as CodexTab } : {}),
        ...(a.doc_id ? { entryId: a.doc_id } : {}),
        ...(a.guide_id ? { guideId: a.guide_id } : {}),
      });
    } else if (a.kind === 'ask_followup' && a.prompt) {
      void post('/say', { text: a.prompt }).catch((e: unknown) => {
        toast(t('help.sendFailedWhy', { reason: reasonOf(e) }), { severity: 'danger' });
      });
    }
  };

  return (
    <div className={styles.wrap} role="group" aria-label={t('help.quickActions')} data-guide-actions="">
      {actions.map((a, i) => (
        <button
          key={`${a.kind}-${a.label}-${i}`}
          type="button"
          className={styles.card}
          data-primary={i === 0 ? 'true' : undefined}
          onClick={() => run(a)}
        >
          <span className={styles.tag} aria-hidden="true">
            {KIND_TAG[a.kind]}
          </span>
          <span>{a.label}</span>
        </button>
      ))}
    </div>
  );
}
