import { useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { hotkeyText } from '../../bridge/platformText';
import { downloadSize } from '../../domain/voiceState';
import i18next from '../../i18n';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { pluginKey, type PluginId } from '../../shell/plugins';
import { Btn, SecHead, Switch } from '../../ui';
import { FeatureCard, type FeatureFact } from '../../ui/game';
import { BAND, sendsOf } from '../settings/Band';
import { useSettings } from '../settings/ctx';
import { useFeature } from '../settings/featureState';
import { kernelKnown, usePluginFlip } from '../settings/flip';
import { permMissingText } from '../settings/perms';
import { useVoiceBase } from '../settings/groups/BreezeModels';
import { labelOf, REGISTRY, useRowShown } from '../settings/registry';
import { useSavedOn } from './Board';
import { costText, nameOf } from './entries';
import { ViewSeg } from './ViewSeg';
import styles from './list.module.css';

/** The list's sections, as 设置 had them: what she talks with, what she sees, what she does, what she makes. */
const LIST: ReadonlyArray<{ id: 'chat' | 'sense' | 'act' | 'create'; plugins: readonly PluginId[] }> = [
  { id: 'chat', plugins: ['light_ai', 'voice'] },
  { id: 'sense', plugins: ['screen_awareness', 'screen_reading', 'coding_sessions', 'daily_brief'] },
  { id: 'act', plugins: ['personal_agent', 'computer_use', 'screen_live', 'external_access', 'card_game'] },
  { id: 'create', plugins: ['motion_generation', 'motion_capture', 'dance'] },
];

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
  const facts: FeatureFact[] = [];
  const word = t(`feature.state.${f.state}`, { n: f.missing.length });
  const service = f.missing[0];
  if (f.state === 'restart') facts.push({ label: word, tone: 'need', ...(agentdOff ? {} : { title: i18next.t('common:actions.restartBackgroundService'), onClick: () => void model.restartBackend() }) });
  if (f.state === 'missing_account') facts.push({ label: word, tone: 'need', title: f.why ?? undefined, onClick: () => goRow(service === 'screen_live' ? 'plugins.screen_live' : 'kcur') });
  if (f.state === 'missing_service' && service) facts.push({ label: word, tone: 'need', title: f.why ?? undefined, onClick: () => goRow(service.startsWith('tts') ? 'svc_tts' : `svc_${service}`) });
  if (f.state === 'unknown') facts.push({ label: word, tone: 'need', title: f.why ?? undefined });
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
  return [...facts.filter((x) => x.tone === 'need'), ...facts.filter((x) => x.tone !== 'need')];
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
    ? []
    : absent
      ? [{ label: t('feature.pill.voiceBase', { size: downloadSize(base.bytes_total) }), tone: 'need' }]
      : base.state === 'downloading' || base.state === 'verifying'
        ? [{ label: base.fraction == null ? t('feature.pill.voiceBaseRuns') : t('feature.pill.voiceBaseRunsPct', { pct: Math.round(base.fraction * 100) }) }]
        : [];
  const key = pluginKey(id);
  const disabled = !native || (id === 'light_ai' && !kernelKnown(model, runtime));
  return (
    <FeatureCard
      id={`set-${key}`}
      data-row={key}
      data-nav-target={`set-${key}`}
      title={nameOf(id)}
      titleId={`set-${key}-title`}
      info={BAND[id].tip}
      desc={id in LIST_DESC ? t(`featureBoard.listDesc.${id as keyof typeof LIST_DESC}`) : BAND[id].desc}
      on={on}
      control={
        // A tour frames the switch alone, as in the details.
        <span data-guide={`set-${key}`} data-guide-switch={on ? 'on' : 'off'}>
          <Switch checked={on} label={nameOf(id)} width={100} disabled={disabled} disabledReason={t('bandRow.unread')} onChange={(next) => flip(id, next)} />
        </span>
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

/**
 * 功能 as a list: a card per plug-in in four sections, each with its switch at the top right, what it does, a line of facts and
 * 细项 », which opens it on the canvas with its details and own rows.
 */
export function FeatureList() {
  const { t } = useTranslation('settings');
  const shown = useRowShown();
  const on = useSavedOn();
  const sections = LIST.map((s) => ({ ...s, plugins: s.plugins.filter((id) => shown(pluginKey(id))) })).filter((s) => s.plugins.length);
  const all = sections.flatMap((s) => s.plugins);
  const lit = all.filter(on).length;
  return (
    <>
      <PageHeaderSlot
        right={
          <span className={styles.head}>
            <span className={styles.count}>{t('featureBoard.listCount', { on: lit, off: all.length - lit })}</span>
            <ViewSeg view="list" />
          </span>
        }
      />
      <div className={styles.body}>
        {sections.map((s) => (
          <section key={s.id} className={styles.sec} aria-label={i18next.t(`settings:sections.${s.id}`)}>
            <SecHead title={i18next.t(`settings:sections.${s.id}`)} hue="yellow" />
            <div className={styles.grid}>
              {s.plugins.map((id) => (
                <Card key={id} id={id} on={on(id)} />
              ))}
            </div>
          </section>
        ))}
      </div>
    </>
  );
}
