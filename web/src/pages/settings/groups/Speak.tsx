import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type MicDevice } from '../../../bridge';
import { activateVoiceModel, downloadVoiceModel, resetVoice, retryVoiceBase } from '../../../bridge/agentd';
import { downloadSize, voiceLamp, voiceSource, voiceState, VOICE_PROVIDERS, type Voice } from '../../../domain/voiceState';
import { failure } from '../api';
import type { VisualStateKey } from '../../../domain/states';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import type { DiagView } from '../diag';
import { Btn, StatusTag, Switch, useCountdown } from '../../../ui';
import { useNoMicrophone } from '../perms';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import { useBreezeModels } from './BreezeModels';
import { defaultModel, jobRuns } from './breezeLibrary';

/** 麦克风: the input 按住说话 records, read from the shell when the page opens and again as the list opens. */
function MicDeviceRow() {
  const { t } = useTranslation('settingsGroups');
  const { model, perms, goRow } = useSettings();
  const c = useControls();
  const bridge = getBridge();
  const [inputs, setInputs] = useState<MicDevice[] | null>(null);
  // The names seen while the page is open, for a saved input that is then unplugged.
  const [names, setNames] = useState<Record<string, string>>({});
  const [readFailed, setReadFailed] = useState(false);
  const reread = useCallback(() => {
    void bridge.settings.microphones().then((list) => {
      setInputs(list);
      setReadFailed(false);
      setNames((n) => ({ ...n, ...Object.fromEntries(list.map((d) => [d.id, d.name])) }));
    }, (e) => {
      console.error('listing microphones failed', e);
      // Unknown, not empty: a saved input must not read as unplugged.
      setInputs(null);
      setReadFailed(true);
    });
  }, [bridge]);
  useEffect(reread, [reread]);
  const saved = String(model.value('micDevice') ?? '');
  const system = inputs?.find((d) => d.isDefault);
  const options = [
    { value: '', label: system ? t('micDevice.system', { name: system.name }) : t('micDevice.systemUnnamed') },
    ...(inputs ?? []).map((d) => ({ value: d.id, label: d.name || d.id })),
    ...(saved && !inputs?.some((d) => d.id === saved)
      ? [{ value: saved, label: inputs ? t('micDevice.missing', { name: names[saved] ?? saved }) : (names[saved] ?? saved) }]
      : []),
  ];
  const mic = perms.find((p) => p.kind === 'microphone')?.state;
  const denied = mic === 'denied';
  const none = useNoMicrophone();
  return (
    <SetRow
      id="micDevice"
      title={labelOf('micDevice')}
      // The subtitle stays in view where the page moves descriptions to its foot line.
      subtitle={denied ? <Btn variant="link" onClick={() => goRow('microphone')}>{t('micDevice.noPermission')}</Btn> : none ? t('micDevice.none') : readFailed ? t('micDevice.readFailed') : undefined}
      desc={denied ? undefined : t('micDevice.desc')}
      info={t('micDevice.info')}
      indent
      disabled={denied}
      disabledReason={t('micDevice.noPermission')}
      control={<span onFocus={reread}>{c.select('micDevice', options, denied)}</span>}
    />
  );
}

export function VoiceRows({ children }: { children?: ReactNode }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, ro: groupRo, agentdOff, diag, reload } = useSettings();
  const c = useControls();

  // A reset's state holds until the next /diag/state read replaces diag.voice.
  const [reset, setReset] = useState<{ from: Voice | null; voice: Voice; source: DiagView['voiceSource'] } | null>(null);
  const resetLive = reset && reset.from === diag.voice;
  const voice = resetLive ? reset.voice : diag.voice;
  const source = resetLive ? reset.source : diag.voiceSource;
  const retryLeft = useCountdown(voice?.retryAfterS ?? null);
  const reconnect = () => {
    const from = diag.voice;
    setReset({ from, voice: { state: 'probing', retryAfterS: null, reason: null }, source: diag.voiceSource });
    void resetVoice().then(
      (r) => setReset({ from, voice: voiceState(r.tts), source: r.tts }),
      (e) => {
        setReset(null);
        model.notify({ message: t('speak.reconnectFailed', { error: failure(e).text }), severity: 'danger', persistent: true });
      },
    );
  };
  const down = voice?.state === 'unreachable';
  const local = source?.provider === 'local-gsv';
  // While agentd runs no provider, the one picked on the voice card.
  const providerName = (source && voiceSource(source.provider)) ?? VOICE_PROVIDERS.find((p) => p.value === model.value('voiceProvider'))?.label ?? null;
  // agentd updates mute live when saved; diag.muted reflects runtime temporary mute vs saved setting.
  const muteNote = diag.muted == null || diag.muted === (model.value('mute') === true) ? null : t('speak.muteMismatch');
  const mute = model.value('mute');
  const fetchBase = (failed: (error: string) => string) =>
    void retryVoiceBase().then(
      () => reload('diag'),
      (e) => model.notify({ message: failed(failure(e).text), severity: 'danger', persistent: true }),
    );
  // A failed base model download retries the download; any other engine failure restarts the engine.
  const fix: { label: string; run: () => void } | null =
    voice?.reason === 'base_absent' ? { label: t('services.download'), run: () => fetchBase((error) => t('services.baseDownloadFailed', { error })) }
    : local && down ? { label: t('common:actions.retry'), run: () => (voice.reason?.startsWith('base_failed') ? fetchBase((error) => t('speak.redownloadFailed', { error })) : reconnect()) }
    : down || voice?.state === 'cold' ? { label: t('shared.reconnect'), run: reconnect }
    : null;
  const noModel = model.value('voiceProvider') === 'breeze_cpp' && voice?.reason === 'breeze_model_absent';
  const library = useBreezeModels(noModel);
  const models = library.models;
  const offer = noModel && models && !models.current && !jobRuns(models.job) ? defaultModel(models) : undefined;
  const lamp: [VisualStateKey, string] | null = noModel ? ['waiting', t('breeze.noModel')] : voice ? voiceLamp(voice, retryLeft) : null;

  return (
    <>
      <SetRow
        id="mute"
        title={labelOf('mute')}
        desc={muteNote ?? t('speak.muteDesc')}
        descTone={muteNote ? 'attention' : undefined}
        info={t('speak.muteInfo')}
        state={diag.muted && <StatusTag state="waiting" label={t('speak.muted')} />}
        indent
        control={<Switch checked={mute === false} label={labelOf('mute')} disabled={groupRo || typeof mute !== 'boolean'} onChange={(on) => model.set('mute', !on)} />}
      />
      <SetRow
        id="voice_volume"
        title={labelOf('voice_volume')}
        desc={t('speak.volumeDesc')}
        info={t('speak.volumeInfo')}
        indent
        control={c.slider('voice_volume')}
      />
      <MicDeviceRow />
      {/* What speaks now, read only: 语音合成's card below picks it. */}
      <SetRow
        id="tts"
        title={labelOf('tts')}
        desc={
          <>
            {providerName && <span>{providerName}</span>} {lamp && <StatusTag state={lamp[0]} label={lamp[1]} />}
          </>
        }
        descTone={lamp?.[0] === 'broken' ? 'bad' : undefined}
        indent
        control={
          <>
            {offer && (
              <Btn
                disabled={agentdOff}
                disabledReason={t('shared.agentdOff')}
                onClick={() => void (offer.installed ? library.act(() => activateVoiceModel(offer.id), t('breeze.activate')) : library.act(() => downloadVoiceModel(offer.id), t('breeze.download')))}
              >
                {offer.installed ? t('breeze.activate') : t('breeze.downloadSize', { size: downloadSize(offer.bytes) })}
              </Btn>
            )}
            {fix && (
              <Btn disabled={agentdOff} disabledReason={t('shared.agentdOff')} onClick={fix.run}>
                {fix.label}
              </Btn>
            )}
          </>
        }
      />
      {children}
    </>
  );
}
