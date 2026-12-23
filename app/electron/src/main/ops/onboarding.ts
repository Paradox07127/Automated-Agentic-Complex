// `onboarding.*`: the guide's steps. Its rows save through `settings.save` as they change; 「完成」 and 「跳过引导」 only store
// `onboarding_done` in config.json and end the guide's window (`ctx.endOnboarding`); 「和她说句话」 then opens the desktop's
// 快速输入. Completing it, not skipping it, has her greet on the desktop (`ctx.greet`), and after 「和她说句话」 say an opening line.
import { BridgeFailure } from '../../common/bridge.ts';
import type { OpAnswer } from '../../common/op-types.ts';
import { i18n } from '../../common/i18n.ts';
import type { Op, PageOps, OpsContext } from './context.ts';
import { configStore } from '../config-store.ts';
import { asObject, errorText } from '../../../../../protocol/ui-bridge/values.mts';

/** 01 角色 → 02 对话 → 03 声音 → 完成. */
const STEPS = ['operator', 'chat', 'voice', 'finish'] as const;
const LAST = STEPS.length;
type State = OpAnswer<'onboarding.state'>;

export function onboardingOps(ctx: OpsContext): PageOps {
  // One guide per call: each open of the window gets a new one through `newGuide`.
  let step: State['step'] = 1, done = false, completionError: string | null = null;
  /** The steps left by 下一步, by number; the others are `todo`. */
  const results = new Map<number, 'done' | 'skipped'>();

  /** `done` is this guide's own end, not config.json's mark. */
  const state = (): State => ({
    steps: STEPS.map((title, i) => ({ id: i + 1 as State['step'], number: `0${i + 1}`, title: i18n.t(`appCommon:onboarding.steps.${title}`), result: results.get(i + 1) ?? 'todo' })),
    step, done, canAdvance: !done && step < LAST, characterName: ctx.library?.characterName ?? '', completionError });

  /** Writes the mark alone; the choices were saved as they were made. */
  function finish(to: 'home' | 'talk' | null, completed: boolean) {
    try {
      configStore.update(ctx.config.path, (doc) => ({ ...doc, onboarding_done: true }));
    } catch (e) {
      ctx.log(`ONBOARDING finish failed: ${errorText(e)}`);
      completionError = i18n.t('appCommon:onboarding.notSaved');
      return state();
    }
    completionError = null;
    done = true;
    ctx.log(`ONBOARDING done destination=${to ?? 'none'}`);
    ctx.endOnboarding?.(to);
    if (to === 'talk') ctx.openQuickInput?.();
    if (completed) ctx.greet?.(to);
    return state();
  }

  const open = () => { if (done) throw new BridgeFailure('invalid_state', 'the guide is done'); };

  return {
    'onboarding.state': state,
    /** `{skip: true}`: 「稍后再连」 or 「先不导入」. */
    'onboarding.advance': ([input]) => {
      if (done || step === LAST) throw new BridgeFailure('invalid_state', 'cannot advance this step');
      results.set(step, asObject(input)?.skip === true ? 'skipped' : 'done');
      step = step + 1 as State['step'];
      return state();
    },
    'onboarding.goto': ([to]) => {
      if (!Number.isInteger(to) || (to as number) < 1 || (to as number) > LAST) throw new BridgeFailure('invalid_args', 'onboarding step');
      open();
      step = to as State['step'];
      return state();
    },
    'onboarding.skip': () => {
      open();
      return finish(null, false);
    },
    'onboarding.complete': ([input]) => {
      const to = asObject(input)?.destination ?? null;
      if (to !== null && to !== 'home' && to !== 'talk') throw new BridgeFailure('invalid_args', 'onboarding destination');
      if (done || step !== LAST) throw new BridgeFailure('invalid_state', 'complete at the last step');
      return finish(to, true);
    },
  };
}

/** `kept`, a registry kept across opens for its feeds, with a new guide from step 1 over `ctx`. */
export function newGuide(kept: ReadonlyMap<string, Op>, ctx: OpsContext): Map<string, Op> {
  return new Map([...kept, ...Object.entries(onboardingOps(ctx))]);
}
