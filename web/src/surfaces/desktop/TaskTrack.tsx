import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { subscribeFeed } from '../../bridge/pageFeed';
import type { StepStatus } from '../../domain';
import { navRoute } from '../../shell/nav';
import { TrackNote } from '../../ui/game';
import { ACTIVE, type PresenceView } from './tags/presence';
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
    return subscribeFeed(
      (e) => {
        if (e.event !== 'plan') return;
        const o = JSON.parse(e.data) as { run_id?: unknown; title?: unknown; steps?: unknown };
        if (typeof o.run_id !== 'string' || !Array.isArray(o.steps)) return;
        const run = o.run_id;
        const next: Steps = { title: typeof o.title === 'string' ? o.title : null, steps: o.steps as Steps['steps'] };
        setPlans((p) => Object.fromEntries([...Object.entries(p).filter(([k]) => k !== run), [run, next] as const].slice(-PLANS_KEPT)));
      },
      () => setPlans({}),
    );
  }, [on]);
  return plans;
}

/**
 * 任务追踪 beside her status column while she works on a task: 角色在做, the task, the step she is on with how far she is,
 * and a pale line when a question waits on the user. A click opens 任务. Nothing shows while she is idle.
 */
export function TaskTrack({ view, on, plans }: { view: PresenceView; on: boolean; plans: Record<string, Steps> }) {
  const { t } = useTranslation(['surfaces']);
  const role = view.role;
  const run = role && ACTIVE.has(role.state) ? { runId: role.runId, title: role.intention } : role?.background[0] ?? null;
  if (!on || !run?.runId) return null;
  const plan = plans[run.runId];
  const title = plan?.title ?? run.title;
  if (!title) return null;
  // The step she is on as 任务 marks it; a plan may skip ahead of a step still pending.
  const cur = plan ? plan.steps.findIndex((s) => s.status === 'waiting' || s.status === 'in_progress') : -1;
  const at = cur >= 0 ? cur : plan ? plan.steps.findIndex((s) => s.status !== 'completed') : -1;
  const questions = view.pending.questions;
  return (
    <div className={styles.track} data-track="" data-region="">
      <button type="button" aria-label={t('track.open', { title })} onClick={() => getBridge().window.openMain(navRoute({ page: 'tasks' }))}>
        <TrackNote
          tag={t('track.tag')}
          title={title}
          step={at >= 0 ? plan!.steps[at]!.text : undefined}
          count={at >= 0 ? `${at + 1}/${plan!.steps.length}` : undefined}
          need={questions === 0 ? undefined : questions === 1 ? t('track.needOne') : t('track.needMany', { n: questions })}
        />
      </button>
    </div>
  );
}
