import { useEffect, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { GameSeg } from '../../../ui/game';
import { failure, readBriefSettings, saveBriefSettings, type BriefSettings } from '../api';
import { Band } from '../Band';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { ExcludeList } from '../ExcludeList';
import { Switch, TimeField, timeText } from '../../../ui';
import { optionsOf } from '../native';
import { OutboundPlate } from '../Outbound';
import { labelOf, useRowShown } from '../registry';
import { pluginKey } from '../../../shell/plugins';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import { HookRows } from './Hooks';
import styles from '../groups.module.css';

/** This launch's redaction counts, set into the masking row's sentence. */
function Redactions({ items }: { items: Array<{ label: string; count: number }> }) {
  return (
    <>
      {items.map((r, i) => (
        <span key={r.label}>
          {i > 0 && ' │ '}
          {r.label} <span className="num">{r.count}</span>
        </span>
      ))}
    </>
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

/** 隐私: what leaves the machine, then each sensing capability as a band over the readings it takes, then redaction and exclusions. */
export function SeeGroup() {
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
      <OutboundPlate />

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

      <SetSection title={t('see.maskSection')} info={t('see.maskInfo')}>
        {/* The coarse beat reads it with 屏幕感知 off too: no band holds it. */}
        <SetRow id="keys" title={labelOf('keys')} desc={t('see.keysDesc')} control={c.toggle('keys')} />
        <SetRow
          id="mask"
          title={labelOf('mask')}
          desc={
            diag.redactions ? (
              <Trans t={t} i18nKey="see.masked" components={{ list: <Redactions items={diag.redactions} /> }} />
            ) : (
              t('see.maskDesc')
            )
          }
          control={c.toggle('mask', labelOf('mask'))}
        />
        {shown('exclude') && <ExcludeList />}
      </SetSection>
    </>
  );
}
