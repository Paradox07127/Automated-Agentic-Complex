import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import { Band } from '../Band';
import { FeatureCards, FeatureServices } from '../featureState';
import { dailyOnAfter, kernelKnown, selectedKernel, usePluginFlip } from '../flip';
import { useSettings } from '../ctx';
import { Switch } from '../../../ui';
import { labelOf, useRowShown } from '../registry';
import { pluginKey } from '../../../shell/plugins';
import { kernelOff } from '../../../shell/switches';
import { SetSection } from '../SetSection';
import { useComponents } from './Components';
import { FeatureSettings } from './FeatureRows';
import { LIGHT } from './KernelSteps';
import { useServices } from './ServicesData';

/** The 功能 page's list: ActGroup's bands as cards in each section's grid. */
export function FeaturesGroup() {
  return (
    <FeatureCards.Provider value>
      <ActGroup />
    </FeatureCards.Provider>
  );
}

/** 功能: a feature card per plug-in in four sections, each over its own rows. 对话与语音: 「AI 对话」 with when she speaks up, and her
 *  voice; 她能看到的: each sensing capability over the readings it takes; 她能做的: what she takes on; 创作: each with the service it runs on. */
export function ActGroup() {
  const { t } = useTranslation('settingsGroups');
  const { model, runtime } = useSettings();
  const shown = useRowShown();
  const services = useServices();
  const components = useComponents();
  const pi = selectedKernel(model, runtime) === 'pi';
  const rows = (plugin: Parameters<typeof FeatureSettings>[0]['plugin']) => <FeatureSettings plugin={plugin} services={services} components={components} />;
  return (
    <FeatureServices.Provider value={services.runtimes}>
      <SetSection title={i18next.t('settings:sections.chat')}>
        <AiBand pi={pi} known={kernelKnown(model, runtime)}>{rows('light_ai')}</AiBand>
        <Band plugin="voice" fold={[labelOf('mute'), labelOf('voice_volume'), labelOf('micDevice'), labelOf('svc_tts')].join(t('shared.listSep'))}>
          {rows('voice')}
        </Band>
      </SetSection>

      <SetSection title={i18next.t('settings:sections.sense')}>
        <Band plugin="screen_awareness" fold={t('see.awarenessFold')}>
          {rows('screen_awareness')}
        </Band>
        <Band plugin="screen_reading" fold={labelOf('shot')}>
          {rows('screen_reading')}
        </Band>
        <Band plugin="coding_sessions" fold={t('see.sessionsFold')} also="agent_sessions">
          {rows('coding_sessions')}
        </Band>
        <Band plugin="daily_brief" fold={t('see.briefFold')} onFlip={(on, saved) => on && dailyOnAfter(saved, model)}>
          {rows('daily_brief')}
        </Band>
      </SetSection>

      <SetSection title={i18next.t('settings:sections.act')}>
        <Band plugin="personal_agent" fold={labelOf('scope')}>
          {rows('personal_agent')}
        </Band>
        <Band plugin="computer_use" fold={labelOf('shot')}>
          {rows('computer_use')}
        </Band>
        {shown(pluginKey('screen_live')) && <Band plugin="screen_live">{rows('screen_live')}</Band>}
        <Band plugin="external_access" />
        <Band plugin="card_game" />
      </SetSection>

      <SetSection title={i18next.t('settings:sections.create')}>
        <Band plugin="motion_generation">{rows('motion_generation')}</Band>
        <Band plugin="motion_capture">{rows('motion_capture')}</Band>
        <Band plugin="dance" />
      </SetSection>
    </FeatureServices.Provider>
  );
}

/** 「AI 对话」: light_ai for Pi, and harness_bridge with it for another kernel; off turns both off. Saved at once with undo. Its card
 *  shows the plug-in the kernel runs on, and holds when she speaks up. */
function AiBand({ pi, known, children }: { pi: boolean; known: boolean; children: ReactNode }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, native } = useSettings();
  const flip = usePluginFlip();
  const checked = !kernelOff(pi, (id) => model.value(pluginKey(id)) === true);
  return (
    <Band
      plugin="light_ai"
      stateOf={pi ? 'light_ai' : 'harness_bridge'}
      fold={[labelOf('speakWhen'), labelOf('quiet_hours')].join(t('shared.listSep'))}
      control={<Switch checked={checked} label={labelOf(LIGHT)} disabled={!native || !known} disabledReason={native ? i18next.t('settings:bandRow.unread') : t('kernel.ai.notRead')} onChange={(on) => flip('light_ai', on)} />}
    >
      {children}
    </Band>
  );
}
