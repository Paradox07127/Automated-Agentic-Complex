import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import type { StepStatus } from '../../domain';
import { navRoute } from '../../shell/nav';
import { TrackNote } from '../../ui/game';
import { ACTIVE, count, type DesktopPresence, doingOf } from './tags/presence';
import styles from './ChipRoot.module.css';

export interface Steps {
  title: string | null;
  steps: { text: string; status: StepStatus }[];
}

/** The runs whose plans the chip keeps, those that changed last. */
const PLANS_KEPT = 20;

/** The newest plan per run from `/feed` (runtime.py plan sink); agentd pushes it on change only, so the caller stays mounted. */
export function usePlans(on: boolean): Record<string, Steps> {
  const [plans, setPlans] = useState<Record<string, Steps>>({});
  useEffect(() => {
    if (!on) return;
    return getBridge().feed.subscribe(
      (e) => {
        if (e.event !== 'plan') return;
        const { run_id: run, ...next } = JSON.parse(e.data) as Steps & { run_id: string };
        setPlans((p) => Object.fromEntries([...Object.entries(p).filter(([k]) => k !== run), [run, next] as const].slice(-PLANS_KEPT)));
      },
      () => setPlans({}),
    );
  }, [on]);
  return plans;
}

/** 任务追踪 beside her status column while she works on a task; a click opens 任务. */
export function TaskTrack({ presence, on, plans }: { presence: DesktopPresence | null; on: boolean; plans: Record<string, Steps> }) {
  const { t } = useTranslation(['surfaces']);
  const role = presence?.role;
  const run = role && ACTIVE.has(role.state) ? { run_id: role.run_id, title: doingOf(presence) } : role?.background[0];
  if (!on || !run?.run_id) return null;
  const plan = plans[run.run_id];
  const title = plan?.title ?? run.title ?? t('presence.backgroundTask');
  // The step she is on as 任务 marks it; a plan may skip ahead of a step still pending.
  const steps = plan?.steps ?? [];
  const step = steps.find((s) => s.status === 'waiting' || s.status === 'in_progress') ?? steps.find((s) => s.status !== 'completed');
  const questions = count(presence, 'questions');
  return (
    <div className={styles.track} data-region="">
      <button type="button" aria-label={t('track.open', { title })} onClick={() => getBridge().window.openMain(navRoute({ page: 'tasks' }))}>
        <TrackNote
          tag={t('track.tag')}
          title={title}
          step={step?.text}
          count={step && `${steps.indexOf(step) + 1}/${steps.length}`}
          need={questions === 0 ? undefined : questions === 1 ? t('track.needOne') : t('track.needMany', { n: questions })}
        />
      </button>
    </div>
  );
}
