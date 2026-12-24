import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import { AgentdCallError } from '../../../bridge/agentd';
import { PLUGIN_TABLE_KEY } from '../../../shell/pluginTable';
import { usePlugins } from '../../../shell/plugins';
import { GameSeg } from '../../../ui/game';
import { Btn, SRow } from '../../../ui';
import { type LiveScope, type LiveState, failure, liveKey, liveState, saveLiveKey, testLiveConnection } from '../api';
import { useSettings } from '../ctx';
import { labelOf } from '../registry';
import { useControls } from '../controls';
import { SavedMark, SetRow } from '../SetRow';
import { KeyEditor } from './ApiKey';

const keyQuery = ['settings', 'live-key'] as const;

const phaseOf = (s: LiveState) => (s.phase === 'starting' ? 'starting' : s.on ? (s.receiving ? 'watching' : 'waiting') : 'idle');

export function LiveScreen() {
  const { t } = useTranslation('settingsGroups');
  const { agentdOff, ro, native, model } = useSettings();
  const c = useControls();
  const appearance = String(model.value('liveAppearance') ?? native?.rows.liveAppearance?.default ?? '');
  const selected = String(model.value('liveModel') ?? native?.rows.liveModel?.default ?? '');
  const scope = String(model.value('liveScope') ?? native?.rows.liveScope?.default ?? 'display') as LiveScope;
  const client = useQueryClient();
  const running = usePlugins();
  const enabled = !agentdOff && running.screen_live;
  const credential = useQuery({ queryKey: keyQuery, queryFn: liveKey, enabled, retry: false });
  const saved = enabled && credential.data?.has_key === true;
  const shared = enabled && credential.data?.shared === true;
  const chat = enabled && !saved && !shared && credential.data?.chat === true;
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
    <GameSeg label={labelOf(id)} value={value} options={native?.rows[id]?.options ?? []} disabled={off || ro || !enabled || !native}
      onChange={async (v) => {
        // One write at a time. The control stays on meanwhile: turning it off would drop the keyboard's focus.
        if (writing) return;
        setWriting(true);
        try { await model.set(id, v); } finally { setWriting(false); }
      }} />
  );

  const needsKey = !(saved || shared || chat) || editing;
  const offReason = agentdOff ? t('shared.agentdOff') : !enabled ? t('liveScreen.off') : needsKey ? t('liveScreen.needKey') : t('shared.cantOperate');
  const status = agentdOff ? t('shared.agentdOff') : !enabled ? t('liveScreen.off') : credential.isError ? failure(credential.error).text
    : credential.isPending ? t('liveScreen.reading') : needsKey && !active ? t('liveScreen.needKey')
    : error === 'paused' ? t('liveScreen.paused')
    : error === 'idle' || error === 'expired' ? t('liveScreen.ended')
    : error === 'missing_api_key' || error === 'chat_unavailable' ? t('liveScreen.needKey')
    : error === 'invalid_key' ? t('liveScreen.key')
    : error === 'rate_limit' || error === 'quota' ? t('liveScreen.limit')
    : error === 'model_denied' ? t('liveScreen.denied')
    : error === 'permission_denied' || error === 'capture_failed' ? t('liveScreen.capture')
    : error === 'secret_store_unavailable' ? t('liveScreen.storageError')
    : error ? t('liveScreen.failed') : phase === 'idle' ? t(scope === 'window' ? 'liveScreen.windowCost' : 'liveScreen.displayCost', { to: chat ? t('liveScreen.chatModel') : 'OpenAI' })
    : t(`liveScreen.${phase}`);
  return (
    <>
      <SRow data-keep-description id="live-key" indent wrap title="OpenAI API Key" desc={t(saved ? 'liveScreen.keyOwn' : shared ? 'liveScreen.keyShared' : chat ? 'liveScreen.keyChat' : 'liveScreen.keyDesc')} tip={t('liveScreen.keyTip')}
        control={<KeyEditor key={String(enabled)} label="OpenAI API Key" onEdit={setEditing} name={t('liveScreen.keyName')} saved={saved}
          locked={!enabled || ro || writing || testing || credential.isPending || phase === 'starting' || phase === 'stopping'}
          offReason={phase === 'starting' || phase === 'stopping' ? status : offReason} removeNote={t('liveScreen.removeNote')} min={8} update={updateKey} />} />
      <SRow data-keep-description id="liveModel" indent title={labelOf('liveModel')} marks={<SavedMark id="liveModel" />} desc={t(chat ? 'liveScreen.modelNeedsKey' : 'liveScreen.modelDesc')} tip={t('liveScreen.modelTip')}
        control={seg('liveModel', selected, active || testing || chat)} />
      <SRow data-keep-description id="liveAppearance" indent title={labelOf('liveAppearance')} marks={<SavedMark id="liveAppearance" />}
        desc={t('liveScreen.appearanceDesc')} tip={t('liveScreen.appearanceTip')}
        control={seg('liveAppearance', appearance, active)} />
      <SRow data-keep-description id="live-test" indent title={t('liveScreen.connection')}
        desc={testing ? t('liveScreen.testing') : tested && !needsKey ? t('liveScreen.tested') : t('liveScreen.testDesc')}
        descTone={tested && !needsKey ? 'ok' : undefined}
        control={<Btn loading={testing} disabled={ro || needsKey || testing || writing || active}
          disabledReason={active ? t('liveScreen.stopToTest') : offReason} onClick={() => void test()}>{t('shared.testConnection')}</Btn>} />
      <SRow data-keep-description id="liveScope" indent title={labelOf('liveScope')} marks={<SavedMark id="liveScope" />} desc={t('liveScreen.scopeDesc')}
        control={seg('liveScope', scope)} />
      <SetRow id="liveOpenMic" keepDesc indent title={labelOf('liveOpenMic')} desc={t('liveScreen.openMicDesc')} info={t('liveScreen.openMicTip')} disabled={!enabled} disabledReason={offReason}
        control={c.toggle('liveOpenMic')} />
      <SRow data-keep-description id="live-session" indent title={t('liveScreen.session')} desc={status} descTone={error ? 'bad' : active ? 'ok' : undefined}
        control={<Btn disabled={phase === 'stopping' || (!active && (ro || needsKey || writing || testing))}
          disabledReason={status} onClick={() => void change()}>
          {active ? t('liveScreen.stop') : t('liveScreen.start')}
        </Btn>} />
    </>
  );
}
