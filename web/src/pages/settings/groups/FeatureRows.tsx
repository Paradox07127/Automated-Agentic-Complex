import { useEffect, type ReactElement } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { settled } from '../../../shell/toast';
import { Btn, ReadIssue, StatusTag, Switch, TimeField, timeText } from '../../../ui';
import { failure, readBriefSettings, saveBriefSettings, type BriefSettings } from '../api';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { unreadText } from '../diag';
import { ExcludeList } from '../ExcludeList';
import { switchingOf } from '../flip';
import { labelOf, useRowShown } from '../registry';
import { RowSource } from '../RowSource';
import { ScopeList } from '../ScopeList';
import { SetRow } from '../SetRow';
import type { Components } from './Components';
import { DailiesRows } from './Dailies';
import { ForgetRows } from './Data';
import { HookRows } from './Hooks';
import { HotkeyRow, useHotkeyRecorder } from './Keys';
import { LiveScreen } from './LiveScreen';
import { ServiceCards, type Services } from './ServicesData';
import { VoiceRows } from './Speak';
import { ProactiveRows } from './SpeakWhen';
import { WatchRow } from './Watch';
import type { PluginId } from '../../../../../protocol/plugins/plugins.generated.mts';
import styles from '../groups.module.css';

const BRIEFS_KEY = ['settings', 'briefs'];

/** 每日简报's rows. */
function BriefRows() {
  const { t } = useTranslation(['settingsGroups', 'common', 'settings']);
  const { model, agentdOff } = useSettings();
  const shown = useRowShown();
  const briefsOn = shown('brief_weekly');
  const qc = useQueryClient();
  // The backend restarting into 每日简报 answers no brief settings: read once the restart is over.
  const turning = switchingOf(model).some((s) => s.id === 'daily_brief' && s.on);
  const q = useQuery({ queryKey: BRIEFS_KEY, queryFn: readBriefSettings, enabled: briefsOn && !turning, refetchOnWindowFocus: false });
  const briefs = q.data;
  useEffect(() => {
    if (briefsOn && !turning) void q.refetch();
  }, [turning]);

  const notSaved = (id: string) => (e: unknown) =>
    model.notify({ message: t('see.notSaved', { label: labelOf(id), error: failure(e).text }), severity: 'danger', about: [id] });
  const saveBrief = (body: Partial<BriefSettings>, id: string) =>
    void saveBriefSettings(body).then(
      (r) => {
        qc.setQueryData(BRIEFS_KEY, r);
        settled([id]);
        model.flash(id);
      },
      notSaved(id),
    );
  const unread = (id: string) => turning ? (
    <StatusTag state="waiting" label={t('settings:feature.switching.on')} />
  ) : (
    <span className={styles.t3} title={t('see.unreadTitle', { label: labelOf(id) })}>
      {t('see.unread')}
    </span>
  );
  const at = timeText(briefs?.minute ?? 9 * 60);
  return (
    <>
      {briefsOn && !turning && <ReadIssue q={q} what={t('common:nav.dailyReport')} />}
      <SetRow
        id="brief_weekly"
        title={labelOf('brief_weekly')}
        desc={t('see.briefWeekly', { time: at })}
        indent
        control={
          briefs ? (
            <Switch checked={briefs.weekly} label={labelOf('brief_weekly')} disabled={agentdOff} disabledReason={t('see.agentdOffRo')} onChange={(v) => saveBrief({ weekly: v }, 'brief_weekly')} />
          ) : (
            unread('brief_weekly')
          )
        }
      />
      <SetRow
        id="briefHour"
        title={labelOf('briefHour')}
        desc={t('see.briefHour.desc')}
        info={t('see.briefHour.info')}
        indent
        control={briefs ? <TimeField label={labelOf('briefHour')} value={briefs.minute} disabled={agentdOff} onChange={(m) => saveBrief({ minute: m }, 'briefHour')} /> : unread('briefHour')}
      />
    </>
  );
}

function Hotkeys({ ids }: { ids: readonly string[] }) {
  const rec = useHotkeyRecorder();
  return ids.map((id) => <HotkeyRow key={id} id={id} rec={rec} />);
}

export interface FeatureSettingsProps {
  plugin: PluginId;
  /** The page's one read of the services and of the components (useServices, useComponents). */
  services: Services;
  components: Components;
}

/** A plug-in's own settings rows by its id, its switch left out: in its details on the canvas. */
export function FeatureSettings({ plugin, services, components }: FeatureSettingsProps): ReactElement | null {
  const { t } = useTranslation(['settingsGroups', 'settings']);
  const c = useControls();
  const { diag, goRow } = useSettings();
  const used = diag.screenshots ? t('see.shotsUsed', { used: diag.screenshots.used, limit: diag.screenshots.limit }) : (unreadText(diag, 'screenshots') ?? '');
  const shot = <SetRow id="shot" title={labelOf('shot')} desc={t('see.shotDesc')} info={t('see.shotInfo') + used} indent control={c.toggle('shot')} />;
  const scopes = <RowSource of="agentd"><ScopeList /></RowSource>;
  const marks = <SetRow id="actMarks" title={labelOf('actMarks')} desc={t('actMarksDesc')} indent control={c.choice('actMarks')} />;
  switch (plugin) {
    case 'light_ai':
      return (
        <>
          <ProactiveRows />
          {scopes}
          <SetRow id="feature-kernel" title={t('settings:featureBoard.kernelRows')} control={<Btn go onClick={() => goRow('kernel')}>{t('settings:featureBoard.kernelGo')}</Btn>} />
        </>
      );
    case 'voice':
      return (
        <VoiceRows talk={<Hotkeys ids={['hk_ptt', 'hk_talk']} />}>
          <ServiceCards s={services} ids={['tts']} components={components} />
        </VoiceRows>
      );
    case 'screen_awareness':
      return (
        <>
          <SetRow id="wintext" title={labelOf('wintext')} desc={t('see.wintextDesc')} info={t('see.wintextInfo')} indent control={c.toggle('wintext')} />
          <SetRow id="typing" title={labelOf('typing')} desc={t('see.typingDesc')} indent control={c.toggle('typing')} />
          <SetRow id="bgshot" title={labelOf('bgshot')} desc={t('see.bgshotDesc')} info={t('see.bgshotInfo') + used} indent control={c.toggle('bgshot')} />
          <ExcludeList />
          <ForgetRows />
        </>
      );
    case 'screen_reading':
      return (
        <>
          {shot}
          <Hotkeys ids={['hk_look', 'hk_sel']} />
        </>
      );
    case 'computer_use':
      return <>
        {shot}
        <SetRow id="desktopReview" indent title={labelOf('desktopReview')} desc={t('act.desktopReview')}
          info={t('act.reviewInfo')} control={c.toggle('desktopReview')} />
        {marks}
      </>;
    case 'coding_sessions':
      return <HookRows />;
    case 'daily_brief':
      return <BriefRows />;
    case 'personal_agent':
      return scopes;
    case 'screen_live':
      return <><LiveScreen />{marks}</>;
    case 'watch_together':
      return <WatchRow />;
    case 'motion_generation':
      return <ServiceCards s={services} ids={['motion']} components={components} />;
    case 'motion_capture':
      return <ServiceCards s={services} ids={['mocap']} components={components} />;
    case 'dance':
      return <SetRow id="danceCache" title={labelOf('danceCache')} desc={t('danceCacheDesc')} indent control={c.slider('danceCache')} />;
    case 'game_dailies':
      return <RowSource of="agentd"><DailiesRows /></RowSource>;
    case 'external_access':
    case 'card_game':
    case 'water_play':
    case 'garment_pull':
      return null;
  }
}
