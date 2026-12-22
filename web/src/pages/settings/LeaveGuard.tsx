import { useRef, useState } from 'react';
import { useBlocker } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { Btn, Dialog } from '../../ui';
import { useSettings } from './ctx';
import { labelOf } from './registry';
import { draftNeedsAgentd } from './servicesDraft';

/**
 * Leaving 设置 with drafts not applied asks first: 应用 applies them, 放弃改动 drops them; 留在设置, Escape and the backdrop stay
 * with everything kept. Saved rows waiting for a backend restart do not ask: the shell restarts the backend after a save.
 * 设置 and 功能 each hold their own drafts, so going from one to the other asks too.
 */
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
  // One answer at a time, none while the bar's 应用 runs: a dismissal while applying or discarding is ignored.
  const run = async (act: () => Promise<boolean>) => {
    if (busy.current || model.applying) return;
    busy.current = true;
    try {
      answer(!(await act()));
    } finally {
      busy.current = false;
    }
  };
  const stay = () => !busy.current && answer(true);
  const canApply = !agentdOff || !draftNeedsAgentd(drafts);
  const go = () => run(() => model.applyAll());
  const drop = () =>
    run(async () => {
      model.revertAll();
      return true;
    });
  const dropLabel = t('leave.discard');
  return (
    <Dialog
      open
      danger={!canApply}
      title={t('leave.title', { count: drafts.length })}
      onClose={stay}
      footer={
        <>
          <Btn variant="secondary" tail="close" kbd="esc" onClick={stay}>
            {t('leave.stay')}
          </Btn>
          {canApply && <Btn onClick={() => void drop()}>{dropLabel}</Btn>}
          <Btn variant={!canApply ? 'danger' : 'primary'} tail={!canApply ? 'warn' : undefined} loading={model.applying} onClick={() => void (canApply ? go() : drop())}>
            {!canApply ? dropLabel : t('common:actions.apply')}
          </Btn>
        </>
      }
    >
      {drafts.length > 0 && <p>{t('leave.drafts', { list: drafts.map(labelOf).join(t('listSep')) })}</p>}
      <p>{!canApply ? t('leave.agentdOff') : t('leave.applyNote')}</p>
    </Dialog>
  );
}
