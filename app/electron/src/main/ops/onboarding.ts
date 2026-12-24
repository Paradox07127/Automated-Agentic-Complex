// `onboarding.finish`: the guide's end. Its rows save as they change, so 完成 and 跳过首次设置 only mark config.json.
import { BridgeFailure } from '../../common/bridge.ts';
import { i18n } from '../../common/i18n.ts';
import type { PageOps, OpsContext } from './context.ts';
import { configStore } from '../config-store.ts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';

export function onboardingOps(ctx: OpsContext): PageOps {
  return {
    /** `completed`: 完成, not 跳过首次设置. */
    'onboarding.finish': ([completed]) => {
      try {
        configStore.update(ctx.config.path, (doc) => ({ ...doc, onboarding_done: true }));
      } catch (e) {
        ctx.log(`ONBOARDING finish failed: ${errorText(e)}`);
        throw new BridgeFailure('failed', i18n.t('appCommon:onboarding.notSaved'));
      }
      ctx.log(`ONBOARDING done completed=${completed === true}`);
      ctx.endOnboarding(completed === true);
      return null;
    },
  };
}
