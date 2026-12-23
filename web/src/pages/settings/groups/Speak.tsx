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
import { QuietHoursRow, useProactiveSettings } from './SpeakCompanion';
import { SpeakWhenRow } from './SpeakWhen';

/** When she speaks up: 主动交互 and, under a level, 免打扰时段. */
export function ProactiveRows() {
  const { ro: groupRo, agentdOff } = useSettings();
  // The proactive rows write to agentd.
  const ro = groupRo || agentdOff;
  const ps = useProactiveSettings();
  return (
    <SpeakWhenRow ps={ps} disabled={ro}>
      <QuietHoursRow ps={ps} disabled={ro} />
    </SpeakWhenRow>
  );
}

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
      disabledReason={denied ? t('micDevice.noPermission') : undefined}
      control={<span onFocus={reread}>{c.select('micDevice', options, [], denied)}</span>}
    />
  );
}

/** 语音's rows: whether replies are read out, how loud, the microphone, the voice it speaks in now, then `children`, the voice service's card. */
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
  // A failed base model download retries the download; any other engine failure restarts the engine.
  const retryLocal = () =>
    voice?.reason?.startsWith('base_failed')
      ? void retryVoiceBase().then(
          () => reload('diag'),
          (e) => model.notify({ message: t('speak.redownloadFailed', { error: failure(e).text }), severity: 'danger', persistent: true }),
        )
      : reconnect();
  const downloadBase = () =>
    void retryVoiceBase().then(
      () => reload('diag'),
      (e) => model.notify({ message: t('services.baseDownloadFailed', { error: failure(e).text }), severity: 'danger', persistent: true }),
    );
  const noModel = model.value('voiceProvider') === 'breeze_cpp' && voice?.reason === 'breeze_model_absent';
  const library = useBreezeModels(noModel);
  const models = library.models;
  const offer = noModel && models && !models.current && !jobRuns(models.job) ? defaultModel(models) : undefined;
  const downloadModel = (id: string) => void library.act(() => downloadVoiceModel(id), t('breeze.download'));
  const activateModel = (id: string) => void library.act(() => activateVoiceModel(id), t('breeze.activate'));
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
            {offer &&
              (offer.installed ? (
                <Btn disabled={agentdOff} disabledReason={t('shared.agentdOff')} onClick={() => activateModel(offer.id)}>
                  {t('breeze.activate')}
                </Btn>
              ) : (
                <Btn disabled={agentdOff} disabledReason={t('shared.agentdOff')} onClick={() => downloadModel(offer.id)}>
                  {t('breeze.downloadSize', { size: downloadSize(offer.bytes) })}
                </Btn>
              ))}
            {voice?.reason === 'base_absent' ? (
              <Btn disabled={agentdOff} disabledReason={t('shared.agentdOff')} onClick={downloadBase}>
                {t('services.download')}
              </Btn>
            ) : local && down ? (
              <Btn disabled={agentdOff} disabledReason={t('shared.agentdOff')} onClick={retryLocal}>
                {t('common:actions.retry')}
              </Btn>
            ) : (
              (down || voice?.state === 'cold') && (
                <Btn disabled={agentdOff} disabledReason={t('shared.agentdOff')} onClick={reconnect}>
                  {t('shared.reconnect')}
                </Btn>
              )
            )}
          </>
        }
      />
      {children}
    </>
  );
}
