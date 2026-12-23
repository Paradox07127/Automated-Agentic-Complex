import { useRef, useState } from 'react';
import { useBlocker } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { Confirm } from '../../shell/feedback';
import { Btn } from '../../ui';
import { useSettings } from './ctx';
import { labelOf } from './registry';
import { draftNeedsAgentd } from './servicesDraft';

/** Leaving 设置 or 功能 with drafts not applied asks first; saved rows waiting for a restart do not ask. */
export function LeaveGuard() {
  const { model, agentdOff } = useSettings();
  const { t } = useTranslation(['settings', 'common']);
  const [ask, setAsk] = useState<((stay: boolean) => void) | null>(null);
  const busy = useRef(false);
  const drafts = Object.keys(model.draft);
  // The blocker keeps the function it was first given.
  const waiting = useRef(false);
  waiting.current = drafts.length > 0;

  useBlocker({
    shouldBlockFn: ({ current, next }) => {
      if (!waiting.current || next.pathname === current.pathname) return false;
      return new Promise<boolean>((resolve) => setAsk(() => resolve));
    },
    enableBeforeUnload: false,
  });

  if (!ask) return null;
  const answer = (stay: boolean) => {
    setAsk(null);
    ask(stay);
  };
  // One answer at a time, none while the bar's 应用 runs: a dismissal while applying is ignored.
  const apply = async () => {
    if (busy.current || model.applying) return;
    busy.current = true;
    try {
      answer(!(await model.applyAll()));
    } finally {
      busy.current = false;
    }
  };
  const drop = () => {
    if (busy.current || model.applying) return;
    model.revertAll();
    answer(false);
  };
  const stay = () => !busy.current && answer(true);
  const canApply = !agentdOff || !draftNeedsAgentd(drafts);
  return (
    <Confirm
      danger={!canApply}
      kbd="esc"
      title={t('leave.title', { count: drafts.length })}
      cancelLabel={t('leave.stay')}
      extra={canApply && <Btn onClick={drop}>{t('leave.discard')}</Btn>}
      confirmLabel={canApply ? t('common:actions.apply') : t('leave.discard')}
      busy={model.applying}
      onCancel={stay}
      onConfirm={() => (canApply ? void apply() : drop())}
    >
      {drafts.length > 0 && <p>{t('leave.drafts', { list: drafts.map(labelOf).join(t('listSep')) })}</p>}
      <p>{canApply ? t('leave.applyNote') : t('leave.agentdOff')}</p>
    </Confirm>
  );
}
