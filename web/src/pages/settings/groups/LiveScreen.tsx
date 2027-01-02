import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import { AgentdCallError } from '../../../bridge/agentd';
import { PLUGIN_TABLE_KEY } from '../../../shell/pluginTable';
import { usePlugins } from '../../../shell/plugins';
import { GameSeg } from '../../../ui/game';
import { Btn, NumberField, SRow } from '../../../ui';
import { type LiveScope, type LiveState, failure, liveKey, liveModels, liveState, saveLiveKey, testLiveConnection } from '../api';
import { useSettings } from '../ctx';
import { labelOf } from '../registry';
import { thinkOptions } from '../fields';
import { useControls } from '../controls';
import { SavedMark, SetRow } from '../SetRow';
import { KeyEditor, providerRelay } from './ApiKey';

const keyQuery = ['settings', 'live-key'] as const;
const modelsQuery = ['settings', 'live-models'] as const;

const phaseOf = (s: LiveState) => (s.phase === 'starting' ? 'starting' : s.on ? (s.receiving ? 'watching' : 'waiting') : 'idle');

/** An error code → its liveScreen.* text; any other is `failed`. */
export const LIVE_WHY: Readonly<Record<string, 'key' | 'limit' | 'denied' | 'capture' | 'needKey' | 'storageError'>> = {
  invalid_key: 'key',
  rate_limit: 'limit',
  quota: 'limit',
  model_denied: 'denied',
  permission_denied: 'capture',
  capture_failed: 'capture',
  missing_api_key: 'needKey',
  chat_unavailable: 'needKey',
  secret_store_unavailable: 'storageError',
};

export function LiveScreen() {
  const { t } = useTranslation(['settingsGroups', 'settings']);
  const { agentdOff, ro, native, model, models, runtime, goRow } = useSettings();
  const c = useControls();
  const appearance = String(model.value('liveAppearance') ?? native?.rows.liveAppearance?.default ?? '');
  const selected = String(model.value('liveModel') ?? '');
  const scope = String(model.value('liveScope') ?? native?.rows.liveScope?.default ?? 'display') as LiveScope;
  const client = useQueryClient();
  const running = usePlugins();
  const enabled = !agentdOff && running.screen_live;
  const credential = useQuery({ queryKey: keyQuery, queryFn: liveKey, enabled, retry: false });
  const saved = enabled && credential.data?.has_key === true;
  const payer = (enabled && credential.data?.payer) || null;
  /** The signed-in account that serves it. */
  const account = payer === 'claude' ? 'Claude' : payer === 'chatgpt' ? 'ChatGPT' : null;
  const offered = useQuery({ queryKey: modelsQuery, queryFn: liveModels, enabled, retry: false });
  const accounts = offered.data?.accounts ?? [];
  const names = new Map(accounts.flatMap((a) => a.models.map((m) => [m.id, m.name])));
  const listed = [...names].map(([value, name]) => ({ value, label: value.startsWith('key/') ? t('liveScreen.modelByKey', { name }) : name }));
  const unread = offered.isError || accounts.some((a) => a.error === 'models_unavailable');
  /** The accounts that serve nothing until the user sees to their program or its sign-in. */
  const out = accounts.flatMap(({ account: id, error: why }) => {
    if (!why || why === 'models_unavailable') return [];
    return { id, why, label: t(`liveScreen.accountOut.${why}`, id === 'claude' ? { account: 'Claude', program: 'Claude Code' } : { account: 'ChatGPT', program: 'Codex' }) };
  });
  const nameOf = (id: string) => names.get(id) ?? id.replace(/^claude\//, 'Claude ').replace(/^key\//, '');
  const auto = !selected && credential.data?.model ? nameOf((payer?.startsWith('claude') ? 'claude/' : payer === 'key' ? 'key/' : '') + credential.data.model) : null;
  const modelRows = [{ value: '', label: auto ? t('liveScreen.modelAutoNamed', { name: auto }) : t('liveScreen.modelAuto') }, ...listed,
    ...out.map(({ id, label }) => ({ value: `out:${id}`, label, off: label })),
    ...(selected && !listed.some((o) => o.value === selected) ? [{ value: selected, label: nameOf(selected) }] : [])];
  /** Whether an OpenAI key serves it or has to: the key's row shows only then. */
  const byKey = payer === 'key' || selected.startsWith('key/');
  const [editing, setEditing] = useState(false);
  const [writing, setWriting] = useState(false);
  const [testing, setTesting] = useState(false);
  /** The model the last test reached. */
  const [reached, setReached] = useState<string | null>(null);
  const tested = reached === selected;
  const [phase, setPhase] = useState<'idle' | 'starting' | 'watching' | 'stopping' | 'waiting'>('idle');
  const [error, setError] = useState('');
  const generation = useRef(0);
  const active = phase !== 'idle';

  useEffect(() => {
    if (!enabled) {
      setPhase('idle');
      setReached(null);
      setEditing(false);
      return;
    }
    let alive = true;
    let previous = '';
    const at = generation.current;
    const apply = (s: LiveState) => {
      if (!alive) return;
      setPhase(phaseOf(s));
      setError(s.phase === 'paused' ? 'paused' : s.on ? s.capture_error ?? '' : s.ended && s.ended !== 'stopped' ? s.ended : '');
    };
    const cancel = getBridge().desktop.onState(({ live }) => {
      if (!live) return;
      const key = JSON.stringify(live);
      if (previous === key) return;
      previous = key;
      generation.current++;
      apply(live);
    });
    // A snapshot covers startup before the first host push. Ignore a delayed snapshot after an event or a user action.
    void liveState().then(s => {
      if (at === generation.current) apply(s);
    }, () => {
      if (alive && at === generation.current) setError('connection_failed');
    });
    return () => { alive = false; cancel(); };
  }, [enabled]);

  // A sign-in or sign-out reaches the page as a new runtime.
  const wire = runtime?.wire;
  useEffect(() => {
    if (!wire) return;
    void client.invalidateQueries({ queryKey: keyQuery });
    void client.invalidateQueries({ queryKey: modelsQuery });
  }, [client, wire]);

  const updateKey = async (key: string | null) => {
    setWriting(true);
    try {
      const status = await saveLiveKey(key ? { api_key: key } : { clear_key: true });
      generation.current++;
      setPhase('idle');
      setError('');
      setReached(null);
      await client.cancelQueries({ queryKey: keyQuery });
      client.setQueryData(keyQuery, status);
      void client.invalidateQueries({ queryKey: modelsQuery });
      void client.invalidateQueries({ queryKey: PLUGIN_TABLE_KEY });
    } finally {
      setWriting(false);
    }
  };

  const test = async () => {
    const at = ++generation.current;
    setReached(null);
    setTesting(true);
    setError('');
    try {
      const result = await testLiveConnection();
      if (at === generation.current) {
        if (result.ok) setReached(selected);
        if (!result.ok) setError('connection_failed');
      }
    } catch (e) {
      if (at === generation.current) setError(e instanceof AgentdCallError ? e.code : 'connection_failed');
    } finally {
      setTesting(false);
    }
  };

  const change = async () => {
    const at = ++generation.current;
    setError('');
    setReached(null);
    setPhase(active ? 'stopping' : 'starting');
    try {
      // Through the host: its start runs the first-start notice and grant checks, and its stop also cancels a start still awaiting
      // them. It returns even when agentd did not stop, so the state is read.
      await getBridge().desktop.action('collaborate', active ? 'stop' : 'start');
      const s = await liveState();
      if (at === generation.current) setPhase(phaseOf(s));
    } catch (e) {
      if (at !== generation.current) return;
      setError(e instanceof AgentdCallError ? e.code : 'connection_failed');
      setPhase(active ? 'waiting' : 'idle');
    }
  };

  const seg = (id: string, value: string, off = false) => (
    <GameSeg label={labelOf(id)} value={value} options={native?.rows[id]?.options ?? []} disabled={off || ro || !enabled || !native} disabledReason={off ? t('liveScreen.stopFirst') : offReason}
      onChange={async (v) => {
        // One write at a time. The control stays on meanwhile: turning it off would drop the keyboard's focus.
        if (writing) return;
        setWriting(true);
        try { await model.set(id, v); } finally { setWriting(false); }
      }} />
  );

  const pick = async (id: string) => {
    setWriting(true);
    try {
      if (!await model.save({ liveModel: id, liveEffort: '' }, labelOf('liveModel'))) return;
      setEditing(false);
      setError('');
      await client.invalidateQueries({ queryKey: keyQuery });
      void client.invalidateQueries({ queryKey: PLUGIN_TABLE_KEY });
    } finally { setWriting(false); }
  };

  const pickedOut = out.find((a) => a.id === (selected.startsWith('claude/') ? 'claude' : 'chatgpt'));
  const unserved = enabled && credential.data && !payer && !byKey;
  const signedOut = unserved && selected && (!pickedOut || pickedOut.why === 'auth_required');
  const named = unserved && out.length > 0;
  const modelWhy = signedOut ? t('liveScreen.modelSignedOut') : named ? t('liveScreen.accountsOut', { list: out.map((a) => a.label).join(t('settings:listSep')) }) : unread ? t('liveScreen.modelsUnread') : null;
  const needsKey = !payer || editing;
  const missing = t(byKey ? 'liveScreen.keyMissing' : 'liveScreen.needKey');
  const offReason = agentdOff ? t('shared.agentdOff') : !enabled ? t('liveScreen.off') : needsKey ? missing : t('shared.cantOperate');
  const serving = selected || (payer?.startsWith('claude') ? 'claude/' : payer === 'key' ? 'key/' : '') + (credential.data?.model ?? '');
  const efforts = accounts.flatMap((a) => a.models).find((m) => m.id === serving)?.efforts ?? [];
  const locked = !enabled || active || testing || writing;
  const whyLocked = active ? t('liveScreen.stopFirst') : offReason;
  const limit = (id: 'liveResponseSeconds' | 'liveStallCount', value: number) => (
    <SetRow key={id} id={id} keepDesc indent title={labelOf(id)} desc={t(`liveScreen.${id}`)}
      info={t('liveScreen.limitInfo')} disabled={locked} disabledReason={whyLocked}
      control={<NumberField label={labelOf(id)} size="inline" int min={0} value={typeof model.value(id) === 'number' ? Number(model.value(id)) : value}
        disabled={ro || !native || locked} disabledReason={whyLocked} onChange={(n) => n !== null && model.set(id, n)} />} />
  );
  /** Who is paid, and where the picture goes, is not known, or may be another by now. */
  const unsure = credential.isFetching || (payer === 'claude_key' && !models);
  const status = agentdOff ? t('shared.agentdOff') : !enabled ? t('liveScreen.off') : credential.isError ? failure(credential.error).text
    : credential.isPending || (payer === 'claude_key' && !models) ? t('liveScreen.reading') : needsKey && !active ? missing
    : error === 'paused' ? t('liveScreen.paused')
    : error === 'idle' || error === 'expired' ? t('liveScreen.ended')
    : error === 'chat_unavailable' && account ? t('liveScreen.planFailed', { account })
    : error === 'chat_unavailable' && payer === 'claude_key' ? t('liveScreen.claudeKeyFailed')
    : error === 'missing_api_key' || error === 'chat_unavailable' ? missing
    : error ? t(`liveScreen.${LIVE_WHY[error] ?? 'failed'}`) : phase === 'idle' ? t(scope === 'window' ? 'liveScreen.windowCost' : 'liveScreen.displayCost', { to: payer === 'claude_key' ? (providerRelay(models, 'anthropic') ?? 'Anthropic') : payer === 'claude' ? 'Anthropic' : payer === 'chat' ? t('liveScreen.chatModel') : 'OpenAI', cost: account ? t('liveScreen.inPlan', { account }) : t('liveScreen.billed') })
    : t(`liveScreen.${phase}`);
  return (
    <>
      <SRow data-keep-description id="liveModel" indent title={labelOf('liveModel')} marks={<SavedMark id="liveModel" />} desc={modelWhy ? <>{modelWhy}{(signedOut || named) && <> <Btn variant="link" size="sm" onClick={() => goRow('kcur')}>{t('settings:feature.action.account')}</Btn></>}</> : t('liveScreen.modelDesc')} tip={account ? t('liveScreen.modelTipPlan', { account }) : t('liveScreen.modelTip')}
        control={c.select('liveModel', modelRows, !enabled || active || testing || writing, undefined, (id) => void pick(id), undefined, active ? t('liveScreen.stopFirst') : offReason)} />
      {byKey && <SRow data-keep-description id="live-key" indent wrap title="OpenAI API Key" desc={t(payer !== 'key' ? 'liveScreen.keyDesc' : saved ? 'liveScreen.keyOwn' : 'liveScreen.keyShared')} tip={t('liveScreen.keyTip')}
        control={<KeyEditor key={String(enabled)} label="OpenAI API Key" onEdit={setEditing} name={t('liveScreen.keyName')} saved={saved}
          locked={!enabled || ro || writing || testing || credential.isPending || phase === 'starting' || phase === 'stopping'}
          offReason={phase === 'starting' || phase === 'stopping' ? status : offReason} removeNote={t('liveScreen.removeNote')} update={updateKey} />} />}
      {(efforts.length > 0 || !!model.value('liveEffort')) && <SetRow id="liveEffort" keepDesc indent title={labelOf('liveEffort')}
        desc={t('liveScreen.effort')} info={t('kernel.effortInfo')} disabled={locked} disabledReason={whyLocked}
        control={c.select('liveEffort', thinkOptions(efforts), locked, undefined, undefined, undefined, whyLocked)} />}
      {limit('liveResponseSeconds', 0)}
      {limit('liveStallCount', 3)}
      <SRow data-keep-description id="liveAppearance" indent title={labelOf('liveAppearance')} marks={<SavedMark id="liveAppearance" />}
        desc={t('liveScreen.appearanceDesc')} tip={t('liveScreen.appearanceTip')}
        control={seg('liveAppearance', appearance, active)} />
      <SRow data-keep-description id="live-test" indent title={t('liveScreen.connection')}
        desc={testing ? t('liveScreen.testing') : tested && !needsKey ? t('liveScreen.tested') : t('liveScreen.testDesc')}
        descTone={tested && !needsKey ? 'ok' : undefined}
        control={<Btn loading={testing} disabled={ro || needsKey || testing || writing || active}
          disabledReason={active ? t('liveScreen.stopFirst') : offReason} onClick={() => void test()}>{t('shared.testConnection')}</Btn>} />
      <SRow data-keep-description id="liveScope" indent title={labelOf('liveScope')} marks={<SavedMark id="liveScope" />} desc={t('liveScreen.scopeDesc')}
        control={seg('liveScope', scope)} />
      <SetRow id="liveOpenMic" keepDesc indent title={labelOf('liveOpenMic')} desc={t('liveScreen.openMicDesc')} info={t('liveScreen.openMicTip')} disabled={!enabled} disabledReason={offReason}
        control={c.toggle('liveOpenMic')} />
      <SRow data-keep-description id="live-session" indent title={t('liveScreen.session')} desc={status} descTone={error ? 'bad' : active ? 'ok' : undefined}
        control={<Btn disabled={phase === 'stopping' || (!active && (ro || needsKey || writing || testing || unsure))}
          disabledReason={unsure && !active ? t('liveScreen.reading') : status} onClick={() => void change()}>
          {active ? t('liveScreen.stop') : t('liveScreen.start')}
        </Btn>} />
    </>
  );
}
