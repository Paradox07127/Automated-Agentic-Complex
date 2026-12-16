import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AgentdCallError } from '../../../bridge/agentd';
import { usePlugins } from '../../../shell/plugins';
import { GameSeg } from '../../../ui/game';
import { Btn, SRow } from '../../../ui';
import { liveStart, liveState, liveStop } from '../api';
import { useSettings } from '../ctx';
import { ApiKeyControl, keyNote } from './ApiKey';

export function LiveScreen() {
  const { t } = useTranslation('settingsGroups');
  const { agentdOff, ro, models } = useSettings();
  const running = usePlugins();
  const enabled = !agentdOff && running.screen_live;
  const [scope, setScope] = useState<'desktop' | 'window'>('desktop');
  const [fps, setFps] = useState('30');
  const official = models?.backends.openai.base_url?.replace(/\/+$/, '') === 'https://api.openai.com/v1';
  const saved = official && models?.backends.openai.has_key === true;
  const [phase, setPhase] = useState<'idle' | 'starting' | 'watching' | 'stopping' | 'waiting'>('idle');
  const [error, setError] = useState('');
  const generation = useRef(0);
  const active = phase !== 'idle';

  useEffect(() => {
    if (!enabled) {
      setPhase('idle');
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let alive = true;
    const refresh = async () => {
      const at = generation.current;
      try {
        const s = await liveState();
        if (!alive || at !== generation.current || phase === 'starting' || phase === 'stopping') return;
        setPhase(s.on ? (s.receiving ? 'watching' : 'waiting') : 'idle');
        if (s.on) {
          if (s.scope) setScope(s.scope);
          if (s.fps) setFps(String(s.fps));
          setError(s.capture_error ?? '');
        }
        else if (s.ended && s.ended !== 'stopped') setError(s.ended);
      } catch {
        if (alive && at === generation.current) setError('connection_failed');
      } finally {
        if (alive && active) timer = setTimeout(() => void refresh(), 1500);
      }
    };
    void refresh();
    return () => {
      alive = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [enabled, active, phase]);

  const change = async () => {
    const at = ++generation.current;
    setError('');
    setPhase(active ? 'stopping' : 'starting');
    try {
      if (active) await liveStop();
      else await liveStart(scope, Number(fps));
      if (at === generation.current) setPhase(active ? 'idle' : 'waiting');
    } catch (e) {
      if (at !== generation.current) return;
      setError(e instanceof AgentdCallError ? e.code : 'connection_failed');
      setPhase(active ? 'waiting' : 'idle');
    }
  };

  const status = !enabled ? t('liveScreen.off') : error === 'paused' ? t('liveScreen.paused')
    : error === 'idle' || error === 'expired' ? t('liveScreen.ended')
    : error === 'missing_api_key' || error === 'invalid_key' ? t('liveScreen.key')
    : error === 'rate_limit' || error === 'quota' ? t('liveScreen.limit')
    : error === 'model_denied' ? t('liveScreen.denied')
    : error === 'permission_denied' || error === 'capture_failed' ? t('liveScreen.capture')
    : !official && models ? t('liveScreen.key')
    : error ? t('liveScreen.failed') : phase === 'idle' && scope === 'window' ? t('liveScreen.windowCost') : t(`liveScreen.${phase}`);
  return (
    <>
      <SRow id="live-scope" indent title={t('liveScreen.scope')} desc={t('liveScreen.scopeDesc')}
        control={<GameSeg variant="setting" label={t('liveScreen.scope')} value={scope}
          options={[{ value: 'desktop', label: t('liveScreen.all') }, { value: 'window', label: t('liveScreen.front') }]}
          disabled={active || ro} onChange={v => setScope(v as 'window' | 'desktop')} />} />
      {scope === 'desktop' && <SRow id="live-rate" indent title={t('liveScreen.rate')} desc={t('liveScreen.rateDesc')}
        control={<GameSeg variant="setting" label={t('liveScreen.rate')} value={fps}
          options={[{ value: '30', label: '30 FPS' }, { value: '60', label: '60 FPS' }]}
          disabled={active || ro} onChange={setFps} />} />}
      {official && <SRow id="live-key" indent wrap title="OpenAI API Key" desc={keyNote(saved)}
        control={<ApiKeyControl provider="openai" label="OpenAI API Key" />} />}
      <SRow id="live-session" indent title="GPT-Realtime-2.1" desc={status} descTone={error ? 'bad' : active ? 'ok' : undefined}
        control={<Btn disabled={phase === 'stopping' || (!active && (ro || !enabled || !saved))}
          disabledReason={!saved ? t('liveScreen.key') : status} onClick={() => void change()}>
          {active ? t('liveScreen.stop') : t('liveScreen.start')}
        </Btn>} />
    </>
  );
}
