import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import { GameSeg } from '../../../ui/game';
import { failure, readBriefSettings, saveBriefSettings, type BriefSettings } from '../api';
import { Band } from '../Band';
import { FeatureServices } from '../featureState';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import type { Vals } from '../fields';
import { Switch, TimeField, timeText } from '../../../ui';
import { optionsOf } from '../native';
import { labelOf, useRowShown } from '../registry';
import { RowSource } from '../RowSource';
import { pluginKey } from '../../../shell/plugins';
import { ScopeList } from '../ScopeList';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import { useComponents } from './Components';
import { LiveScreen } from './LiveScreen';
import { HookRows } from './Hooks';
import { LIGHT, OTHERS } from './Kernel';
import { ServiceCards, useServices } from './ServicesData';
import { ProactiveRows, VoiceBand } from './Speak';
import styles from '../groups.module.css';
import { WebAccessSection } from './WebAccess';

/** 功能: a feature card per plug-in in four sections. 对话与语音: 「AI 对话」 with when she speaks up, and her voice; 她能看到的: each
 *  sensing capability over the readings it takes; 她能做的: whether she may ask you, web access and what she takes on; 创作: each with
 *  the service it runs on. */
export function ActGroup() {
  const { t } = useTranslation('settingsGroups');
  const { model, runtime } = useSettings();
  const shown = useRowShown();
  const c = useControls();
  const services = useServices();
  const components = useComponents();
  const pi = String(model.value('kernel') ?? runtime?.selected ?? 'pi') === 'pi';
  return (
    <FeatureServices.Provider value={services.runtimes}>
      <SetSection title={i18next.t('settings:sections.chat')}>
        <AiBand pi={pi} />
        <VoiceBand>
          <ServiceCards s={services} ids={['tts']} components={components} />
        </VoiceBand>
      </SetSection>

      <SetSection title={i18next.t('settings:sections.sense')}>
        <SenseBands />
      </SetSection>

      <SetSection title={i18next.t('settings:sections.act')}>
        <RowSource of="agentd">
          <SetRow
            id="k_ask"
            title={labelOf('k_ask')}
            desc={model.value('k_ask') === false ? t('act.ask.descOff') : t('act.ask.descOn')}
            info={t('act.ask.info')}
            control={c.toggle('k_ask', labelOf('k_ask'))}
          />
          <WebAccessSection />
        </RowSource>
        <Band plugin="personal_agent" fold={labelOf('scope')}>
          <RowSource of="agentd">
            <ScopeList />
          </RowSource>
        </Band>
        <Band plugin="computer_use" />
        {shown(pluginKey('screen_live')) && <Band plugin="screen_live"><LiveScreen /></Band>}
        <Band plugin="external_access" />
        <Band plugin="card_game" />
      </SetSection>

      <SetSection title={i18next.t('settings:sections.create')}>
        <Band plugin="motion_generation">
          <ServiceCards s={services} ids={['motion']} />
        </Band>
        <Band plugin="motion_capture">
          <ServiceCards s={services} ids={['mocap']} />
        </Band>
        <Band plugin="scene_studio" />
      </SetSection>
    </FeatureServices.Provider>
  );
}

/** 「AI 对话」: light_ai for Pi, and harness_bridge with it for another kernel; off turns both off. Saved at once with undo. Its card
 *  shows the plug-in the kernel runs on, and holds when she speaks up. */
function AiBand({ pi }: { pi: boolean }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, native } = useSettings();
  const light = model.value(LIGHT) === true;
  const checked = light && (pi || model.value(OTHERS) === true);
  const setOn = (next: boolean) => {
    const want: Vals = next ? { [LIGHT]: true, ...(pi ? {} : { [OTHERS]: true }) } : { [LIGHT]: false, [OTHERS]: false };
    const changes = Object.fromEntries(Object.entries(want).filter(([id, v]) => model.vals[id] !== v));
    if (Object.keys(changes).length === 0) return;
    const old = Object.fromEntries(Object.keys(changes).map((id) => [id, model.vals[id] ?? null]));
    const what = labelOf(LIGHT);
    void model.save(changes, what).then((ok) => ok && model.notify({ message: t('shared.changed', { label: what }), action: { label: t('common:actions.undo'), onClick: () => void model.save(old, what) } }));
  };
  return (
    <Band
      plugin="light_ai"
      stateOf={pi ? 'light_ai' : 'harness_bridge'}
      fold={[labelOf('speakWhen'), labelOf('quiet_hours')].join(t('shared.listSep'))}
      control={<Switch checked={checked} label={labelOf(LIGHT)} disabled={!native} disabledReason={t('kernel.ai.notRead')} onChange={setOn} />}
    >
      <ProactiveRows />
    </Band>
  );
}

/** 读取窗口文本: 仅应用状态 is the text switch off (a narrower level reads no text either), each finer level the switch on at that level. */
function WinTextRow() {
  const { t } = useTranslation('settingsGroups');
  const { model, ro, native, schema } = useSettings();
  const levels = optionsOf(native?.rows.grain ?? schema?.grain);
  const on = model.value('wintext') === true;
  const value = on ? String(model.value('grain') ?? '') : STATUS;
  const pick = (v: string) => {
    if (v === value) return;
    // Off goes through the switch's own delete confirm.
    if (v === STATUS) return model.set('wintext', false);
    if (on) return model.set('grain', v);
    model.set('wintext', true, { grain: v });
  };
  return (
    <SetRow
      id="wintext"
      title={labelOf('wintext')}
      desc={t('see.wintextDesc')}
      info={t('see.grain.info', { shot: labelOf('shot') })}
      indent
      control={<GameSeg variant="setting" label={labelOf('wintext')} value={value} options={levels} disabled={ro} onChange={pick} />}
    />
  );
}

const STATUS = 'status';

/** Each sensing capability as a band over the readings it takes. */
function SenseBands() {
  const { t } = useTranslation('settingsGroups');
  const { model, agentdOff, diag } = useSettings();
  const c = useControls();
  const shown = useRowShown();
  const briefsOn = shown('brief_weekly');
  const [briefs, setBriefs] = useState<BriefSettings | null>(null);
  // Turned on before the settings read: the daily report's write waits for it.
  const [dailyDue, setDailyDue] = useState(false);
  const shots = diag.screenshots;

  // Read again when agentd comes back; a failed read leaves the rows at「未读到」.
  useEffect(() => {
    if (!briefsOn) return;
    let live = true;
    readBriefSettings().then(
      (b) => live && setBriefs(b),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [agentdOff, briefsOn]);

  const notSaved = (id: string) => (e: unknown) =>
    model.notify({ message: t('see.notSaved', { label: labelOf(id), error: failure(e).text }), severity: 'danger', persistent: true });
  const saveBrief = (body: Partial<BriefSettings>, id: string) =>
    void saveBriefSettings(body).then(
      (r) => {
        setBriefs(r);
        model.notify({ message: t('shared.changed', { label: labelOf(id) }) });
      },
      notSaved(id),
    );
  // The band is the daily report's switch: turned on, it turns on a daily report agentd still holds off; the switch's own notice stays.
  const writeDaily = () => void saveBriefSettings({ daily: true }).then(setBriefs, notSaved(pluginKey('daily_brief')));
  const dailyOn = (on: boolean) => {
    setDailyDue(on && !briefs);
    if (on && briefs?.daily === false) writeDaily();
  };
  useEffect(() => {
    if (!dailyDue || !briefs) return;
    setDailyDue(false);
    if (briefs.daily === false) writeDaily();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dailyDue, briefs]);
  const unread = (id: string) => (
    <span className={styles.t3} title={t('see.unreadTitle', { label: labelOf(id) })}>
      {t('see.unread')}
    </span>
  );
  const weekly = briefs ? (
    <Switch checked={briefs.weekly} label={labelOf('brief_weekly')} disabled={agentdOff} disabledReason={t('see.agentdOffRo')} onChange={(v) => saveBrief({ weekly: v }, 'brief_weekly')} />
  ) : (
    unread('brief_weekly')
  );
  const at = timeText(briefs?.minute ?? 9 * 60);

  return (
    <>
      <Band plugin="screen_awareness" fold={t('see.awarenessFold')}>
        <WinTextRow />
        <SetRow id="web" title={labelOf('web')} desc={t('see.webDesc')} info={t('see.webInfo')} indent control={c.toggle('web')} />
        <SetRow id="typing" title={labelOf('typing')} desc={t('see.typingDesc')} indent control={c.toggle('typing')} />
        <SetRow id="actions" title={labelOf('actions')} desc={t('see.actionsDesc')} indent control={c.toggle('actions')} />
      </Band>

      <Band plugin="screen_reading" fold={labelOf('shot')}>
        <SetRow
          id="shot"
          title={labelOf('shot')}
          desc={shots ? t('see.shotUsed', { used: shots.used, limit: shots.limit }) : t('see.shotDesc')}
          indent
          control={c.toggle('shot', labelOf('shot'))}
        />
      </Band>

      <Band plugin="coding_sessions" fold={t('see.sessionsFold')} also="agent_sessions">
        <HookRows />
      </Band>

      <Band plugin="daily_brief" fold={t('see.briefFold')} onFlip={dailyOn}>
        <SetRow id="brief_weekly" title={labelOf('brief_weekly')} desc={t('see.briefWeekly', { time: at })} indent control={weekly} />
        <SetRow
          id="briefHour"
          title={labelOf('briefHour')}
          desc={t('see.briefHour.desc')}
          info={t('see.briefHour.info')}
          indent
          control={
            briefs ? (
              <TimeField label={labelOf('briefHour')} value={briefs.minute} disabled={agentdOff} onChange={(m) => saveBrief({ minute: m }, 'briefHour')} />
            ) : (
              unread('briefHour')
            )
          }
        />
      </Band>
    </>
  );
}
