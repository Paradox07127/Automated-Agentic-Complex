import { useEffect, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { usePlugins } from '../../../shell/plugins';
import { failure, readBriefSettings, saveBriefSettings, type BriefSettings } from '../api';
import { Band } from '../Band';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { ExcludeList } from '../ExcludeList';
import { Switch, TimeField, timeText } from '../../../ui';
import { Dis } from '../kit';
import { OutboundPlate } from '../Outbound';
import { labelOf, useRowShown } from '../registry';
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

/** 观察: what leaves the machine, then each sensing capability as a band over the readings it takes, then redaction and exclusions. */
export function SeeGroup() {
  const { t } = useTranslation('settingsGroups');
  const { model, agentdOff, diag, goRow } = useSettings();
  const c = useControls();
  const shown = useRowShown();
  const briefsOn = shown('brief_daily');
  const [briefs, setBriefs] = useState<BriefSettings | null>(null);
  const shots = diag.screenshots;
  // 键鼠计数 belongs to no plug-in: the coarse beat reads it with 屏幕感知 off too, so it stays out of the folded band then.
  const awareness = usePlugins().screen_awareness;
  const keysRow = <SetRow id="keys" title={labelOf('keys')} desc={t('see.keysDesc')} indent={awareness} control={c.toggle('keys')} />;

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

  const saveBrief = (body: Partial<BriefSettings>, id: string) =>
    void saveBriefSettings(body).then(
      (r) => {
        setBriefs(r);
        model.notify({ message: t('shared.changed', { label: labelOf(id) }) });
      },
      (e) => model.notify({ message: t('see.notSaved', { label: labelOf(id), error: failure(e).text }), severity: 'danger', persistent: true }),
    );
  const unread = (id: string) => (
    <span className={styles.t3} title={t('see.unreadTitle', { label: labelOf(id) })}>
      {t('see.unread')}
    </span>
  );
  const brief = (key: 'daily' | 'weekly', id: string) =>
    briefs ? (
      <Switch checked={briefs[key]} label={labelOf(id)} disabled={agentdOff} disabledReason={t('see.agentdOffRo')} onChange={(v) => saveBrief({ [key]: v }, id)} />
    ) : (
      unread(id)
    );
  const at = timeText(briefs?.minute ?? 9 * 60);

  return (
    <>
      <OutboundPlate />

      <Band plugin="screen_awareness" fold={t('see.awarenessFold')}>
        <SetRow id="wintext" title={labelOf('wintext')} desc={t('see.wintextDesc')} indent control={c.toggle('wintext')} />
        <SetRow
          id="grain"
          title={labelOf('grain')}
          desc={t('see.grain.desc')}
          info={t('see.grain.info', { shot: labelOf('shot') })}
          indent
          control={model.value('wintext') === false ? <Dis link={{ label: t('see.turnOn'), onClick: () => goRow('wintext') }}>{t('see.needFirst', { label: labelOf('wintext') })}</Dis> : c.seg('grain')}
        />
        <SetRow id="web" title={labelOf('web')} desc={t('see.webDesc')} info={t('see.webInfo')} indent control={c.toggle('web')} />
        <SetRow id="typing" title={labelOf('typing')} desc={t('see.typingDesc')} indent control={c.toggle('typing')} />
        <SetRow id="actions" title={labelOf('actions')} desc={t('see.actionsDesc')} indent control={c.toggle('actions')} />
        {keysRow}
      </Band>
      {!awareness && keysRow}

      <Band plugin="screen_reading" fold={labelOf('shot')}>
        <SetRow
          id="shot"
          title={labelOf('shot')}
          desc={shots ? t('see.shotUsed', { used: shots.used, limit: shots.limit }) : t('see.shotDesc')}
          indent
          control={c.toggle('shot', labelOf('shot'))}
        />
      </Band>

      <Band plugin="coding_sessions" fold={t('see.sessionsFold')}>
        <SetRow id="agent_sessions" title={labelOf('agent_sessions')} desc={t('see.sessionsDesc')} info={t('see.sessionsInfo')} indent control={c.toggle('agent_sessions')} />
        <HookRows />
      </Band>

      <Band plugin="daily_brief" fold={t('see.briefFold')}>
        <SetRow id="brief_daily" title={labelOf('brief_daily')} desc={t('see.briefDaily', { time: at })} indent control={brief('daily', 'brief_daily')} />
        <SetRow id="brief_weekly" title={labelOf('brief_weekly')} desc={t('see.briefWeekly', { time: at })} indent control={brief('weekly', 'brief_weekly')} />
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
