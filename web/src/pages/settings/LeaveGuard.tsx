import { useRef, useState } from 'react';
import { useBlocker } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { Btn, Dialog } from '../../ui';
import { useSettings } from './ctx';
import { labelOf } from './registry';
import { serviceOf } from './servicesDraft';

/**
 * Leaving 设置 with drafts not applied or saved rows waiting for a backend restart asks first: 重启后台 (or 应用) applies the
 * drafts and restarts, 不重启 (or 放弃改动) drops the drafts and puts the waiting rows back to the values the backend runs with;
 * 留在设置, Escape and the backdrop stay with everything kept.
 */
export function LeaveGuard() {
  const { model, agentdOff, native } = useSettings();
  const { t } = useTranslation(['settings', 'common']);
  const [ask, setAsk] = useState<((stay: boolean) => void) | null>(null);
  const busy = useRef(false);
  const drafts = Object.keys(model.draft);
  // A stopped backend reads the waiting rows when it starts.
  const pending = agentdOff ? [] : Object.keys(model.pending);
  // The blocker keeps the function it was first given.
  const waiting = useRef(false);
  waiting.current = drafts.length + pending.length > 0;

  useBlocker({
    shouldBlockFn: ({ next }) => {
      if (!waiting.current || next.pathname.startsWith('/settings')) return false;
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
  // A drafted config.json row (the plug-in a picked kernel needs) waits for a restart once applied.
  const restart = pending.length > 0 || (!agentdOff && drafts.some((id) => native?.rows[id]?.restart === 'backend'));
  // agentd's own drafts need it running; service cards and waiting rows go through the shell.
  const canApply = !agentdOff || drafts.every((id) => serviceOf(id));
  const go = () => run(async () => (await model.applyAll()) && (!restart || (await model.restartBackend())));
  const drop = () =>
    run(async () => {
      model.revertAll();
      return !restart || (await model.discardPending());
    });
  const dropLabel = restart ? t('leave.skipRestart') : t('leave.discard');
  return (
    <Dialog
      open
      title={t('leave.title', { count: drafts.length + pending.length })}
      onClose={stay}
      footer={
        <>
          <Btn variant="secondary" kbd="esc" onClick={stay}>
            {t('leave.stay')}
          </Btn>
          {canApply && <Btn onClick={() => void drop()}>{dropLabel}</Btn>}
          <Btn variant={!canApply ? 'danger' : 'primary'} onClick={() => void (canApply ? go() : drop())}>
            {!canApply ? dropLabel : restart ? t('common:actions.restartBackgroundService') : t('common:actions.apply')}
          </Btn>
        </>
      }
    >
      {pending.length > 0 && <p>{t('leave.pending', { list: pending.map(labelOf).join(t('listSep')) })}</p>}
      {drafts.length > 0 && <p>{t('leave.drafts', { list: drafts.map(labelOf).join(t('listSep')) })}</p>}
      <p>{!canApply ? t('leave.agentdOff') : restart ? t('leave.restartNote') : t('leave.applyNote')}</p>
    </Dialog>
  );
}
