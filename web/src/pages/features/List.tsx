import { useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { type PluginId, PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { put, seg } from '../../bridge/agentd';
import { hotkeyText } from '../../bridge/platformText';
import { downloadSize } from '../../domain/voiceState';
import { codeText } from '../../domain/errorText';
import { errText } from '../../features/error/errText';
import i18next from '../../i18n';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { navigate as shellNavigate } from '../../shell/nav';
import { pluginKey } from '../../shell/plugins';
import { localized, PLUGIN_TABLE_KEY, type UserPlugin } from '../../shell/pluginTable';
import { switchRoute } from '../../shell/switches';
import { toast } from '../../shell/toast';
import { Btn, Empty, SecHead, Switch } from '../../ui';
import { FeatureCard, type FeatureFact } from '../../ui/game';
import { sendsOf } from '../settings/Band';
import { useSettings } from '../settings/ctx';
import { useFeature } from '../settings/featureState';
import { kernelKnown, usePluginFlip, useSwitching } from '../settings/flip';
import { permMissingText } from '../settings/perms';
import { useVoiceBase } from '../settings/groups/BreezeModels';
import { labelOf, REGISTRY } from '../settings/registry';
import { useFeatureEntries, useFeatureOn, useSavedOn } from './Board';
import { costText, nameOf, type FeatureEntry } from './entries';
import { SECTIONS, type SectionId } from './graph';
import { PluginImport } from './PluginImport';
import { ViewSeg } from './ViewSeg';
import styles from './list.module.css';

/** The list's own lines, shorter than the canvas details' for the plug-ins it has them for. */
const LIST_DESC = { light_ai: 1, voice: 1, screen_awareness: 1, screen_reading: 1, coding_sessions: 1, daily_brief: 1, personal_agent: 1, computer_use: 1 } as const;

/**
 * A card's facts, all from protocol/plugins/plugins.json and the plug-in's state: why it cannot be used (with the fix), each
 * permission, each prerequisite, what it sends, what it costs, its hot keys. Usable says nothing. What is missing goes first, as
 * one line holds what fits.
 */
function useFacts(id: PluginId): FeatureFact[] {
  const { t } = useTranslation('settings');
  const { perms, model, native, runtime, goRow, agentdOff } = useSettings();
  const on = useSavedOn();
  const f = useFeature(id);
  const p = PLUGINS.find((x) => x.id === id)!;
  const switching = useSwitching(model).find((s) => s.id === id);
  const facts: FeatureFact[] = [];
  const word = t(`feature.state.${f.state}`, { n: f.missing.length });
  const service = f.missing[0];
  // While the restart a switch started runs, 重启后生效 and 未知 say less than which way it is going.
  if (switching) facts.push({ label: t(switching.on ? 'feature.switching.on' : 'feature.switching.off') });
  else if (f.state === 'restart') facts.push({ label: word, tone: 'need', ...(agentdOff ? {} : { title: i18next.t('common:actions.restartBackgroundService'), onClick: () => void model.restartBackend() }) });
  if (f.state === 'missing_account') facts.push({ label: word, tone: 'need', title: f.why ?? undefined, onClick: () => goRow(service === 'screen_live' ? 'plugins.screen_live' : 'kcur') });
  // Voice with none of its services missing: the built-in engine is down, set up on the same row.
  if (f.state === 'missing_service')
    facts.push({ label: word, tone: 'need', title: f.why ?? undefined, ...(service || id === 'voice' ? { onClick: () => goRow(!service || service.startsWith('tts') ? 'svc_tts' : `svc_${service}`) } : {}) });
  if (f.state === 'unknown' && !switching) facts.push({ label: word, tone: 'need', title: f.why ?? undefined });
  for (const kind of p.permissions as readonly string[]) {
    const row = perms.find((r) => r.kind === kind);
    if (!row || row.state === 'unsupported') continue;
    if (row.state === 'granted') facts.push({ label: row.label, tone: 'ok' });
    else if (row.state === 'loading' || row.state === 'unread') facts.push({ label: row.label });
    else facts.push({ label: permMissingText(row), tone: 'need', onClick: () => goRow(row.kind) });
  }
  for (const r of p.requires as readonly string[]) {
    // Met: the alternatives that are on; unmet: every one that would do.
    const alts = r.split('|');
    const lit = alts.filter(on);
    const label = t('featureBoard.needOn', { name: (lit.length ? lit : alts).map((x) => nameOf(x)).join(t('featureBoard.listOr')) });
    facts.push(lit.length ? { label, tone: 'ok' } : { label, tone: 'need', onClick: () => goRow(pluginKey(alts[0] as PluginId)) });
  }
  const sends = sendsOf(id, model.value);
  facts.push({ label: sends.length ? t('feature.pill.sends', { what: sends.join(t('listSep')) }) : t('feature.pill.sendsNone') });
  if (p.cost !== 'none') facts.push({ label: costText(p.cost, runtime), ...(p.cost === 'model_high' ? { tone: 'need' as const } : {}) });
  for (const s of p.web.settings as readonly string[]) {
    const key = s.startsWith('keys.') ? s.slice('keys.'.length) : null;
    if (!key || !REGISTRY.some((x) => x.id === key)) continue;
    const saved = model.value(key);
    const combo = typeof saved === 'string' ? saved : String(native?.rows[key]?.default ?? '');
    if (combo) facts.push({ label: hotkeyText(combo), title: labelOf(key), onClick: () => goRow(key) });
  }
  // The switch under way stays first.
  const lead = switching ? facts.splice(0, 1) : [];
  return [...lead, ...facts.filter((x) => x.tone === 'need'), ...facts.filter((x) => x.tone !== 'need')];
}

function Card({ id, on }: { id: PluginId; on: boolean }) {
  const { t } = useTranslation('settings');
  const { model, runtime, native } = useSettings();
  const navigate = useNavigate();
  const flip = usePluginFlip();
  const facts = useFacts(id);
  // The built-in voice engine's base model, read and downloaded as 设置's 语音模型 row does: absent, the card asks for it.
  const builtin = id === 'voice' && model.value('voiceProvider') === 'gsv_cpp';
  const voiceBase = useVoiceBase(builtin);
  const base = builtin ? voiceBase.base : null;
  const absent = base?.state === 'absent';
  const baseFacts: FeatureFact[] = !base
    ? builtin && voiceBase.failed
      ? [{ label: t('feature.pill.voiceBaseUnread'), tone: 'need', onClick: () => void voiceBase.read() }]
      : []
    : absent
      ? [{ label: t('feature.pill.voiceBase', { size: downloadSize(base.bytes_total) }), tone: 'need' }]
      : base.state === 'downloading' || base.state === 'verifying'
        ? [{ label: base.fraction == null ? t('feature.pill.voiceBaseRuns') : t('feature.pill.voiceBaseRunsPct', { pct: Math.round(base.fraction * 100) }) }]
        : base.state === 'failed'
          ? [{ label: t('feature.pill.voiceBaseFailed'), tone: 'need', onClick: voiceBase.retry }]
          : [];
  const key = pluginKey(id);
  const kernel = id === 'harness_bridge';
  const disabled = !native || (id === 'light_ai' && !kernelKnown(model, runtime));
  return (
    <FeatureCard
      id={`set-${key}`}
      data-row={key}
      data-nav-target={`set-${key}`}
      title={nameOf(id)}
      titleId={`set-${key}-title`}
      info={t(`band.${id}.tip`)}
      desc={id in LIST_DESC ? t(`featureBoard.listDesc.${id as keyof typeof LIST_DESC}`) : t(`band.${id}.desc`)}
      on={on}
      control={
        kernel ? (
          <Btn size="sm" variant={on ? 'secondary' : 'primary'} go onClick={() => shellNavigate(switchRoute('harness_bridge'))}>
            {t('featureBoard.pickKernel')}
          </Btn>
        ) : (
          // A tour frames the switch alone, as in the details.
          <span data-guide={`set-${key}`} data-guide-switch={on ? 'on' : 'off'}>
            <Switch checked={on} label={nameOf(id)} width={100} disabled={disabled} disabledReason={t('bandRow.unread')} onChange={(next) => flip(id, next)} />
          </span>
        )
      }
      facts={[...baseFacts, ...facts]}
      action={
        absent ? (
          <Btn size="sm" go onClick={voiceBase.retry}>
            {t('card.download')}
          </Btn>
        ) : (
          <Btn size="sm" go onClick={() => void navigate({ to: '.', search: (prev: Record<string, unknown>) => ({ ...prev, view: undefined, item: key }) })}>
            {t('card.details')}
          </Btn>
        )
      }
    />
  );
}

function UserCard({ user, on }: { user: UserPlugin; on: (id: string) => boolean }) {
  const { t } = useTranslation(['settings', 'userPlugins']);
  const { perms, runtime, goRow } = useSettings();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const broken = user.state === 'broken';
  const active = user.on && !broken;
  const name = nameOf(user.id, user);

  const toggle = async (next: boolean) => {
    setBusy(true);
    try {
      await put(`/plugins/${seg(user.id)}`, { on: next });
      await qc.invalidateQueries({ queryKey: PLUGIN_TABLE_KEY });
    } catch (e) {
      toast(t('userPlugins:detail.saveFailed', { reason: errText(e) }), { severity: 'danger' });
    } finally {
      setBusy(false);
    }
  };

  const facts: FeatureFact[] = [];
  if (broken) facts.push({ label: t('userPlugins:detail.brokenTag'), tone: 'need', title: user.reason ?? undefined });
  for (const kind of user.permissions) {
    const row = perms.find((r) => r.kind === kind);
    if (!row || row.state === 'unsupported') continue;
    if (row.state === 'granted') facts.push({ label: row.label, tone: 'ok' });
    else if (row.state === 'loading' || row.state === 'unread') facts.push({ label: row.label });
    else facts.push({ label: permMissingText(row), tone: 'need', onClick: () => goRow(row.kind) });
  }
  for (const r of user.requires) {
    const alts = r.split('|');
    const lit = alts.filter(on);
    const label = t('settings:featureBoard.needOn', { name: (lit.length ? lit : alts).map((x) => nameOf(x)).join(t('settings:featureBoard.listOr')) });
    // agentd adds the engine requirement next to one the manifest already names.
    if (facts.some((f) => f.label === label)) continue;
    facts.push(lit.length ? { label, tone: 'ok' } : { label, tone: 'need', onClick: () => goRow(pluginKey(alts[0] as PluginId)) });
  }
  const sends = user.outbound.filter((k) => k !== 'kernel' || user.outbound.length === 1).map((k) => t(`userPlugins:outbound.${k as 'kernel'}`));
  facts.push({ label: sends.length ? t('settings:feature.pill.sends', { what: sends.join(t('settings:listSep')) }) : t('settings:feature.pill.sendsNone') });
  facts.push({ label: costText(user.cost, runtime) });
  const ordered = [...facts.filter((x) => x.tone === 'need'), ...facts.filter((x) => x.tone !== 'need')];
  const info = [t('userPlugins:install.file'), user.author, user.version].filter((x): x is string => !!x).join(' · ');

  return (
    <FeatureCard
      id={`plugin-${user.id}`}
      data-plugin={user.id}
      title={name}
      titleId={`plugin-${user.id}-title`}
      info={info}
      desc={broken ? t('userPlugins:detail.broken', { reason: user.reason ?? '' }) : (user.reason === 'state_unreadable' && codeText(user.reason)) || localized(user.description)}
      on={active}
      control={<Switch checked={active} label={name} width={100} disabled={broken || busy} onChange={(next) => void toggle(next)} />}
      facts={ordered}
      action={
        <Btn size="sm" go onClick={() => void navigate({ to: '.', search: (prev: Record<string, unknown>) => ({ ...prev, view: undefined, item: user.id }) })}>
          {t('settings:card.details')}
        </Btn>
      }
    />
  );
}

/**
 * 功能 as a list: a card per plug-in (all built-ins including 外部内核接入, plus installed user plug-ins) grouped by canvas
 * sections, each with its switch or AI 引擎 jump at the top right, what it does, a line of facts and 细项 », which opens it on
 * the canvas with its details and own rows.
 */
export function FeatureList() {
  const { t } = useTranslation('settings');
  const navigate = useNavigate();
  const entries = useFeatureEntries();
  const on = useFeatureOn(entries);

  const sections = useMemo(() => {
    const by = new Map<SectionId, FeatureEntry[]>(SECTIONS.map((s) => [s.id, []]));
    for (const entry of entries) {
      const sec = SECTIONS.find((s) => s.id === entry.section)?.id ?? 'custom';
      by.get(sec)!.push(entry);
    }
    // 自定义插件 shows without a plug-in too: its line is where the list says plug-ins can be imported.
    return SECTIONS.map((s) => ({ id: s.id, entries: by.get(s.id)! })).filter((s) => s.entries.length > 0 || s.id === 'custom');
  }, [entries]);

  const lit = entries.filter((e) => on(e.id)).length;
  return (
    <>
      <PageHeaderSlot
        right={
          <span className={styles.head}>
            <span className={styles.count}>{t('featureBoard.listCount', { on: lit, off: entries.length - lit })}</span>
            <ViewSeg view="list" />
            <PluginImport on={on} onInstalled={(id) => void navigate({ to: '.', search: (prev: Record<string, unknown>) => ({ ...prev, view: undefined, item: id }) })} />
          </span>
        }
      />
      <div className={styles.body}>
        {sections.map((s) => (
          <section key={s.id} className={styles.sec} aria-label={t(`featureBoard.sections.${s.id}`)}>
            <SecHead title={t(`featureBoard.sections.${s.id}`)} hue="yellow" />
            {s.entries.length === 0 && <Empty inline title={t('featureBoard.customEmpty')} />}
            <div className={styles.grid}>
              {s.entries.map((entry) =>
                entry.user ? (
                  <UserCard key={entry.id} user={entry.user} on={on} />
                ) : (
                  <Card key={entry.id} id={entry.id as PluginId} on={on(entry.id)} />
                ),
              )}
            </div>
          </section>
        ))}
      </div>
    </>
  );
}
