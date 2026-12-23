import type { BridgeError, AgenticComplexBridge, OnboardingResult, OnboardingState, OnboardingStep } from '../protocol';

const fail = (code: string, detail: string): Promise<never> => Promise.reject({ code, detail } satisfies BridgeError);

const STEPS: Array<Omit<OnboardingState['steps'][number], 'result'>> = [
  { id: 1, number: '01', title: '角色' },
  { id: 2, number: '02', title: '对话' },
  { id: 3, number: '03', title: '声音' },
  { id: 4, number: '04', title: '完成' },
];
const LAST = STEPS.length;

export function createFakeOnboarding(): AgenticComplexBridge['onboarding'] {
  let step: OnboardingStep = 1;
  let done = false;
  const results = new Map<number, OnboardingResult>();

  const snapshot = (): OnboardingState => ({
    steps: STEPS.map((s) => ({ ...s, result: results.get(s.id) ?? 'todo' })),
    step,
    done,
    canAdvance: !done && step < LAST,
    characterName: '祀',
    completionError: null,
  });

  return {
    state: async () => snapshot(),
    advance: async (opts?: { skip: true }) => {
      if (done || step === LAST) return fail('invalid_state', 'cannot advance this step');
      results.set(step, opts?.skip ? 'skipped' : 'done');
      step = (step + 1) as OnboardingStep;
      return snapshot();
    },
    goto: async (to: OnboardingStep) => {
      if (done) return fail('invalid_state', 'the guide is done');
      step = to;
      return snapshot();
    },
    skip: async () => {
      if (done) return fail('invalid_state', 'the guide is done');
      done = true;
      return snapshot();
    },
    complete: async () => {
      if (done || step !== LAST) return fail('invalid_state', 'complete at the last step');
      done = true;
      return snapshot();
    },
  };
}
