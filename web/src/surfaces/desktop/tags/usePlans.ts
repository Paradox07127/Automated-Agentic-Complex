import { useEffect, useState } from 'react';
import { getBridge } from '../../../bridge';
import type { StepStatus } from '../../../domain';

interface Steps {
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

/** The task she works on as the column's tip tells it: its title, then the step she is on of how many. */
export function taskLines(title: string | null, plan: Steps | undefined) {
  const steps = plan?.steps ?? [];
  // The step as 任务 marks it; a plan may skip ahead of a step still pending.
  const step = steps.find((s) => s.status === 'waiting' || s.status === 'in_progress') ?? steps.find((s) => s.status !== 'completed');
  return [plan?.title || title || null, step && `${step.text} ${steps.indexOf(step) + 1}/${steps.length}`];
}
