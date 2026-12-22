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
import { KeyEditor } from './ApiKey';

const keyQuery = ['settings', 'live-key'] as const;

const phaseOf = (s: LiveState) => (s.phase === 'starting' ? 'starting' : s.on ? (s.receiving ? 'watching' : 'waiting') : 'idle');

export function LiveScreen() {
  const { t } = useTranslation('settingsGroups');
  const { agentdOff, ro, native, model } = useSettings();
  const appearance = String(model.value('liveAppearance') ?? native?.rows.liveAppearance?.default ?? '');
  const selected = String(model.value('liveModel') ?? native?.rows.liveModel?.default ?? '');
  const scope = String(model.value('liveScope') ?? native?.rows.liveScope?.default ?? 'display') as LiveScope;
  const client = useQueryClient();
  const running = usePlugins();
  const enabled = !agentdOff && running.screen_live;
  const [format, setFormat] = useState('image');
  const [fps, setFps] = useState('30');
  const credential = useQuery({ queryKey: keyQuery, queryFn: liveKey, enabled, retry: false });
  const saved = enabled && credential.data?.has_key === true;
  const [editing, setEditing] = useState(false);
  const [writing, setWriting] = useState(false);
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState(false);
  useEffect(() => { setTested(false); }, [selected]);
  const [phase, setPhase] = useState<'idle' | 'starting' | 'watching' | 'stopping' | 'waiting'>('idle');
  const [error, setError] = useState('');
  const generation = useRef(0);
  const active = phase !== 'idle';

  useEffect(() => {
    if (!enabled) {
      setPhase('idle');
      setTested(false);
      setEditing(false);
      return;
    }
    let alive = true;
    let previous = '';
    const at = generation.current;
    const apply = (s: LiveState) => {
      if (!alive) return;
      setPhase(phaseOf(s));
      if (s.on) {
        if (s.fps) setFps(String(s.fps));
        setFormat(s.video ? 'video' : 'image');
      }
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

  const updateKey = async (body: { api_key: string } | { clear_key: true }) => {
    setWriting(true);
    try {
      const status = await saveLiveKey(body);
      generation.current++;
      setPhase('idle');
      setError('');
      setTested(false);
      await client.cancelQueries({ queryKey: keyQuery });
      client.setQueryData(keyQuery, status);
      void client.invalidateQueries({ queryKey: PLUGIN_TABLE_KEY });
    } finally {
      setWriting(false);
    }
  };

  const test = async () => {
    const at = ++generation.current;
    setTested(false);
    setTesting(true);
    setError('');
    try {
      const result = await testLiveConnection();
      if (at === generation.current) {
        setTested(result.ok);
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
    setTested(false);
    setPhase(active ? 'stopping' : 'starting');
    try {
      if (active) {
        // The host's stop also cancels a start still awaiting its notice or grant checks. It returns even when agentd did not stop, so the state is read.
        await getBridge().desktop.action('collaborate', 'stop');
        const s = await liveState();
        if (at === generation.current) setPhase(phaseOf(s));
      } else {
        // The host's start, as her wheel's: its first-start notice and grant checks, on the saved scope; it tells why it did not start.
        await getBridge().desktop.action('collaborate', JSON.stringify({ fps: Number(fps), video: format === 'video' }));
        const s = await liveState();
        if (at === generation.current) setPhase(phaseOf(s));
      }
    } catch (e) {
      if (at !== generation.current) return;
      setError(e instanceof AgentdCallError ? e.code : 'connection_failed');
      setPhase(active ? 'waiting' : 'idle');
    }
  };

  const write = (id: string) => async (value: string) => {
    setWriting(true);
    try { await model.set(id, value); } finally { setWriting(false); }
  };

  const needsKey = !saved || editing;
  const offReason = !enabled ? t('liveScreen.off') : needsKey ? t('liveScreen.needKey') : t('shared.cantOperate');
  const status = !enabled ? t('liveScreen.off') : credential.isError ? failure(credential.error).text
    : credential.isPending ? t('liveScreen.reading') : needsKey && !active ? t('liveScreen.needKey')
    : error === 'paused' ? t('liveScreen.paused')
    : error === 'idle' || error === 'expired' ? t('liveScreen.ended')
    : error === 'missing_api_key' || error === 'invalid_key' ? t('liveScreen.key')
    : error === 'rate_limit' || error === 'quota' ? t('liveScreen.limit')
    : error === 'model_denied' ? t('liveScreen.denied')
    : error === 'capture_failed' && format === 'video' ? t('liveScreen.videoError')
    : error === 'permission_denied' || error === 'capture_failed' ? t('liveScreen.capture')
    : error === 'secret_store_unavailable' ? t('liveScreen.storageError')
    : error ? t('liveScreen.failed') : phase === 'idle' && scope === 'window' ? t('liveScreen.windowCost')
    : phase === 'idle' && scope === 'display' ? t('liveScreen.displayCost') : t(`liveScreen.${phase}`);
  return (
    <>
      <SRow data-keep-description id="live-key" indent wrap title="OpenAI API Key" desc={t('liveScreen.keyDesc')} tip={t('liveScreen.keyTip')}
        control={<KeyEditor key={String(enabled)} label="OpenAI API Key" onEdit={setEditing} name={t('liveScreen.keyName')} saved={saved}
          locked={!enabled || ro || writing || testing || credential.isPending || phase === 'starting' || phase === 'stopping'}
          offReason={phase === 'starting' || phase === 'stopping' ? status : offReason} removeNote={t('liveScreen.removeNote')} update={updateKey} />} />
      <SRow data-keep-description id="liveModel" indent title={labelOf('liveModel')} desc={t('liveScreen.modelDesc')} tip={t('liveScreen.modelTip')}
        control={<GameSeg label={labelOf('liveModel')} value={selected}
          options={native?.rows.liveModel?.options ?? []} disabled={active || ro || testing || writing || !enabled || !native}
          onChange={write('liveModel')} />} />
      <SRow data-keep-description id="liveAppearance" indent title={labelOf('liveAppearance')}
        desc={t('liveScreen.appearanceDesc')} tip={t('liveScreen.appearanceTip')}
        control={<GameSeg label={labelOf('liveAppearance')} value={appearance}
          options={native?.rows.liveAppearance?.options ?? []} disabled={active || ro || writing || !enabled || !native}
          onChange={write('liveAppearance')} />} />
      <SRow data-keep-description id="live-test" indent title={t('liveScreen.connection')}
        desc={testing ? t('liveScreen.testing') : tested && !needsKey ? t('liveScreen.tested') : t('liveScreen.testDesc')}
        descTone={tested && !needsKey ? 'ok' : undefined}
        control={<Btn loading={testing} disabled={ro || needsKey || testing || writing || active}
          disabledReason={active ? t('liveScreen.stopToTest') : offReason} onClick={() => void test()}>{t('shared.testConnection')}</Btn>} />
      <SRow data-keep-description id="liveScope" indent title={labelOf('liveScope')} desc={t('liveScreen.scopeDesc')}
        control={<GameSeg label={labelOf('liveScope')} value={scope}
          options={native?.rows.liveScope?.options ?? []} disabled={ro || writing || !enabled || !native}
          onChange={write('liveScope')} />} />
      <SRow data-keep-description id="live-transfer" indent title={t('liveScreen.transfer')} desc={t('liveScreen.transferDesc')}
        control={<GameSeg label={t('liveScreen.transfer')} value={format}
          options={[{ value: 'image', label: t('liveScreen.images') }, { value: 'video', label: t('liveScreen.video') }]}
          disabled={active || ro || !enabled} onChange={setFormat} />} />
      <SRow data-keep-description id="live-rate" indent title={t('liveScreen.rate')} desc={t('liveScreen.rateDesc')}
        control={<GameSeg label={t('liveScreen.rate')} value={fps}
          options={[{ value: '30', label: '30 FPS' }, { value: '60', label: '60 FPS' }]}
          disabled={active || ro || !enabled} onChange={setFps} />} />
      <SRow data-keep-description id="live-session" indent title={t('liveScreen.session')} desc={status} descTone={error ? 'bad' : active ? 'ok' : undefined}
        control={<Btn disabled={phase === 'stopping' || (!active && (ro || needsKey || writing || testing))}
          disabledReason={status} onClick={() => void change()}>
          {active ? t('liveScreen.stop') : t('liveScreen.start')}
        </Btn>} />
    </>
  );
}
