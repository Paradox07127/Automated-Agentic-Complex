import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { windowsOnly } from '../../../bridge/platformText';
import { GameSeg } from '../../../ui/game';
import { Btn, StatusTag, Switch, TimeField, timeText } from '../../../ui';
import { failure, readBriefSettings, saveBriefSettings, type BriefSettings } from '../api';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { unreadText } from '../diag';
import { ExcludeList } from '../ExcludeList';
import { useSwitching } from '../flip';
import { optionsOf } from '../native';
import { labelOf, useRowShown } from '../registry';
import { RowSource } from '../RowSource';
import { ScopeList } from '../ScopeList';
import { SetRow } from '../SetRow';
import type { Components } from './Components';
import { ForgetRows } from './Data';
import { HookRows } from './Hooks';
import { HotkeyRow, useHotkeyRecorder } from './Keys';
import { LiveScreen } from './LiveScreen';
import { ServiceCards, type Services } from './ServicesData';
import { ProactiveRows, VoiceRows } from './Speak';
import type { PluginId } from '../../../../../protocol/plugins/plugins.generated.mts';
import styles from '../groups.module.css';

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
      info={windowsOnly(t('see.grain.infoWindows')) ?? t('see.grain.info')}
      indent
      control={<GameSeg label={labelOf('wintext')} value={value} options={levels} disabled={ro} onChange={pick} />}
    />
  );
}

const STATUS = 'status';

/** 每日简报's rows, from agentd's brief settings: the weekly report and the hour both are written. Read again when agentd comes
 *  back; a failed read leaves them at「未读取」with its reason and 重试, or at 正在开启… while the restart turning it on runs. */
function BriefRows() {
  const { t } = useTranslation(['settingsGroups', 'common', 'settings']);
  const { model, agentdOff } = useSettings();
  const shown = useRowShown();
  const briefsOn = shown('brief_weekly');
  const [briefs, setBriefs] = useState<BriefSettings | null>(null);
  const [readFailed, setReadFailed] = useState<string | null>(null);
  const [reads, setReads] = useState(0);
  const [reading, setReading] = useState(false);
  // The backend restarting into 每日简报 answers no brief settings: read again once the restart is over.
  const turning = useSwitching(model).some((s) => s.id === 'daily_brief' && s.on);

  useEffect(() => {
    if (!briefsOn) return;
    let live = true;
    setReading(true);
    readBriefSettings().then(
      (b) => {
        if (!live) return;
        setBriefs(b);
        setReadFailed(null);
        setReading(false);
      },
      (e: unknown) => {
        if (!live) return;
        setReadFailed(failure(e).reason);
        setReading(false);
      },
    );
    return () => {
      live = false;
    };
  }, [agentdOff, briefsOn, reads, turning]);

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
  const unread = (id: string) => turning ? (
    <StatusTag state="waiting" label={t('settings:feature.switching.on')} />
  ) : (
    <>
      <span className={styles.t3} title={readFailed ? t('see.unreadFailed', { label: labelOf(id), error: readFailed }) : t('see.unreadTitle', { label: labelOf(id) })}>
        {t('see.unread')}
      </span>
      {readFailed && (
        <Btn variant="link" loading={reading} onClick={() => setReads((n) => n + 1)}>
          {t('common:actions.retry')}
        </Btn>
      )}
    </>
  );
  const at = timeText(briefs?.minute ?? 9 * 60);
  return (
    <>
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

/** A plug-in's global keys, each recorded on its row. */
function Hotkeys({ ids }: { ids: readonly string[] }) {
  const rec = useHotkeyRecorder();
  return ids.map((id) => <HotkeyRow key={id} id={id} rec={rec} />);
}

/** Where the external kernels' rows are: AI 引擎, which picks the kernel. */
function KernelRows() {
  const { t } = useTranslation('settings');
  const { goRow } = useSettings();
  return <SetRow id="feature-kernel" title={t('featureBoard.kernelRows')} control={<Btn go onClick={() => goRow('kernel')}>{t('featureBoard.kernelGo')}</Btn>} />;
}

export interface FeatureSettingsProps {
  plugin: PluginId;
  /** The page's one read of the services and of the components (useServices, useComponents). */
  services: Services;
  components: Components;
}

/** The plug-ins that have no rows of their own. */
export const NO_ROWS: ReadonlySet<PluginId> = new Set(['external_access', 'card_game', 'dance']);

/** A plug-in's own settings rows by its id, its switch left out: under its card's 细项 on the list and in its details on the canvas. */
export function FeatureSettings({ plugin, services, components }: FeatureSettingsProps) {
  const { t } = useTranslation('settingsGroups');
  const c = useControls();
  const { diag } = useSettings();
  const used = diag.screenshots ? t('see.shotsUsed', { used: diag.screenshots.used, limit: diag.screenshots.limit }) : (unreadText(diag, 'screenshots') ?? '');
  const shot = <SetRow id="shot" title={labelOf('shot')} desc={t('see.shotDesc')} info={t('see.shotInfo') + used} indent control={c.toggle('shot')} />;
  switch (plugin) {
    case 'light_ai':
      return <ProactiveRows />;
    case 'voice':
      return (
        <>
          <VoiceRows>
            <ServiceCards s={services} ids={['tts']} components={components} />
          </VoiceRows>
          <Hotkeys ids={['hk_ptt', 'hk_talk']} />
        </>
      );
    case 'screen_awareness':
      return (
        <>
          <WinTextRow />
          <SetRow id="web" title={labelOf('web')} desc={t('see.webDesc')} info={t('see.webInfo')} indent control={c.toggle('web')} />
          <SetRow id="typing" title={labelOf('typing')} desc={t('see.typingDesc')} indent control={c.toggle('typing')} />
          <SetRow id="actions" title={labelOf('actions')} desc={t('see.actionsDesc')} indent control={c.toggle('actions')} />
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
      return shot;
    case 'coding_sessions':
      return <HookRows />;
    case 'daily_brief':
      return <BriefRows />;
    case 'personal_agent':
      return (
        <RowSource of="agentd">
          <ScopeList />
        </RowSource>
      );
    case 'harness_bridge':
      return <KernelRows />;
    case 'screen_live':
      return <LiveScreen />;
    case 'motion_generation':
      return <ServiceCards s={services} ids={['motion']} />;
    case 'motion_capture':
      return <ServiceCards s={services} ids={['mocap']} components={components} />;
    default:
      return null;
  }
}
