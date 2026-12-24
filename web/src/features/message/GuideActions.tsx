import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { post } from '../../bridge/agentd';
import { reread } from '../../data/queryClient';
import { ask } from '../../shell/say';
import type { WireGuideAction } from '../../domain/wire/context';
import { startTour } from '../../guide/GuideLayer';
import { navigate, type NavTarget } from '../../shell/nav';
import { toast } from '../../shell/toast';
import type { CodexTab } from '../codex/types';
import { explain } from '../../domain/errorText';
import { openHelp } from '../help/open';
import { Btn, type IconName } from '../../ui';
import styles from './GuideActions.module.css';

const ICON: Record<WireGuideAction['kind'], IconName> = { open_page: 'ext', start_tour: 'play', open_codex: 'help', ask_followup: 'send', undo_settings: 'undo' };

/** Each kind comes with its own fields (product_guide.py validate_guide_actions); a stored `tab` may be gone, the window then stays on its own. */
export function GuideActions({ turnId, actions }: { turnId?: string; actions: readonly WireGuideAction[] }) {
  const { t } = useTranslation('features');
  const qc = useQueryClient();
  const [undo, setUndo] = useState<'idle' | 'busy' | 'done'>('idle');
  const undoSettings = async () => {
    setUndo('busy');
    try {
      await post('/settings/undo', { turn_id: turnId });
      setUndo('done');
      toast(t('help.undone'));
      void reread(qc, { queryKey: ['chat-turns'] });
    } catch (e) {
      setUndo('idle');
      toast(t('help.undoFailed', { reason: explain(e).text }), { severity: 'danger' });
    }
  };
  const run = (a: WireGuideAction) => {
    if (a.kind === 'start_tour') startTour(a.tour_id!);
    else if (a.kind === 'open_codex') openHelp({ tab: a.tab as CodexTab, entryId: a.doc_id, guideId: a.guide_id });
    else if (a.kind === 'open_page') {
      if (a.target!.page === 'codex') openHelp({});
      else navigate(a.target as NavTarget);
    } else if (a.kind === 'undo_settings') void undoSettings();
    else void ask(a.prompt!, a.label);
  };
  return (
    <div className={styles.wrap} role="group" aria-label={t('help.quickActions')} data-guide-actions="">
      {actions.map((a, i) => (
        <Btn key={i} size="sm" variant={i === 0 && a.kind !== 'undo_settings' ? 'primary' : 'secondary'} icon={ICON[a.kind]} disabled={a.kind === 'undo_settings' && (a.done || undo !== 'idle')} onClick={() => run(a)}>
          {a.label}
        </Btn>
      ))}
    </div>
  );
}
