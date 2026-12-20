import type { BridgeError, AgenticComplexBridge, OnboardingResult, OnboardingState, OnboardingStep } from '../protocol';
import { ONBOARDING_PROFILE, ONBOARDING_STEPS } from '../../mock/onboarding';

const fail = (code: string, detail: string): Promise<never> => Promise.reject({ code, detail } satisfies BridgeError);

const LAST = ONBOARDING_STEPS.length;

/** The `onboarding` ops over the board's sample guide. */
export function createFakeOnboarding(): AgenticComplexBridge['onboarding'] {
  let step: OnboardingStep = 1;
  let done = false;
  const results = new Map<number, OnboardingResult>();

  const snapshot = (): OnboardingState => ({
    steps: ONBOARDING_STEPS.map((s) => ({ ...s, result: results.get(s.id) ?? 'todo' })),
    step,
    done,
    canAdvance: !done && step < LAST,
    characterName: ONBOARDING_PROFILE.characterName,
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
    back: async () => {
      if (done || step === 1) return fail('invalid_state', 'cannot go back');
      step = (step - 1) as OnboardingStep;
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
