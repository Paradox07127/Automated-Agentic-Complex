import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type AudioDevice } from '../../../bridge';
import { activateVoiceModel, downloadVoiceModel, resetVoice, retryVoiceBase } from '../../../bridge/agentd';
import { sizeText } from '../../../domain/components';
import { voiceLamp, voiceSource, voiceState, VOICE_PROVIDERS, type Voice } from '../../../domain/voiceState';
import { failure } from '../api';
import type { VisualStateKey } from '../../../domain/states';
import { useControls } from '../controls';
import { usePlugins } from '../../../shell/plugins';
import { useSettings } from '../ctx';
import type { DiagView } from '../diag';
import { Btn, StatusTag, Switch } from '../../../ui';
import { useNoMicrophone } from '../perms';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import { useBreezeModels } from './BreezeModels';
import { defaultModel, jobRuns } from './breezeLibrary';
import styles from '../groups.module.css';

/** 跟随系统 and the devices `read` lists, read when the page opens, when one is plugged in or out, and again as the list opens. A saved
 *  device that is not there stays in the list and says so. */
function useDevices(id: 'micDevice' | 'soundOutput', read: () => Promise<AudioDevice[]>) {
  const { t } = useTranslation('settingsGroups');
  const { model } = useSettings();
  const [devices, setDevices] = useState<AudioDevice[] | null>(null);
  // The names seen while the page is open, for a saved device that is then unplugged.
  const [names, setNames] = useState<Record<string, string>>({});
  const [readFailed, setReadFailed] = useState(false);
  const latest = useRef(0);
  const reread = useCallback(() => {
    const request = ++latest.current;
    void read().then((list) => {
      if (request !== latest.current) return;
      setDevices(list);
      setReadFailed(false);
      setNames((n) => ({ ...n, ...Object.fromEntries(list.map((d) => [d.id, d.name])) }));
    }, (e) => {
      if (request !== latest.current) return;
      console.error(`listing the devices of ${id} failed`, e);
      // Unknown, not empty: a saved device must not read as unplugged.
      setDevices(null);
      setReadFailed(true);
    });
  }, [id, read]);
  useEffect(() => {
    reread();
    navigator.mediaDevices?.addEventListener('devicechange', reread);
    return () => {
      latest.current++;
      navigator.mediaDevices?.removeEventListener('devicechange', reread);
    };
  }, [reread]);
  const saved = String(model.value(id) ?? '');
  const system = devices?.find((d) => d.isDefault);
  const gone = saved !== '' && devices != null && !devices.some((d) => d.id === saved);
  const options = [
    { value: '', label: system ? t('micDevice.system', { name: system.name }) : t('micDevice.systemUnnamed') },
    ...(devices ?? []).map((d) => ({ value: d.id, label: d.name || d.id })),
    ...(saved && !devices?.some((d) => d.id === saved)
      ? [{ value: saved, label: gone ? (names[saved] ? t('micDevice.missing', { name: names[saved] }) : t('micDevice.missingUnnamed')) : (names[saved] ?? t('micDevice.previous')) }]
      : []),
  ];
  return { options, reread, readFailed };
}

/** 声音输出设备: what her voice, footsteps and dance music play on. */
export function SoundOutputRow() {
  const { t } = useTranslation('settingsGroups');
  const c = useControls();
  const { options, reread, readFailed } = useDevices('soundOutput', getBridge().settings.speakers);
  return (
    <SetRow
      id="soundOutput"
      title={labelOf('soundOutput')}
      subtitle={readFailed ? t('soundOutput.readFailed') : undefined}
      desc={t('soundOutput.desc')}
      control={<span style={{ display: 'contents' }} onFocus={reread}>{c.select('soundOutput', options, false, undefined, undefined, true)}</span>}
    />
  );
}

/** 麦克风: the input 按住说话 records. */
function MicDeviceRow() {
  const { t } = useTranslation('settingsGroups');
  const { perms, goRow } = useSettings();
  const c = useControls();
  const { options, reread, readFailed } = useDevices('micDevice', getBridge().settings.microphones);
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
      control={<span style={{ display: 'contents' }} onFocus={reread}>{c.select('micDevice', options, denied)}</span>}
    />
  );
}

/** `talk`: the rows after the microphone's; `children`: those of the engine. */
export function VoiceRows({ talk, children }: { talk: ReactNode; children: ReactNode }) {
  const { t } = useTranslation(['settingsGroups', 'common', 'settings']);
  const { model, ro: groupRo, agentdOff, diag, reload, goRow } = useSettings();
  const c = useControls();
  const voiceOn = usePlugins().voice;

  // A reset's state holds until it is answered and the next /diag/state read replaces diag.voice; `from` undefined: not answered yet.
  const read = useRef(diag.voice);
  read.current = diag.voice;
  const [reset, setReset] = useState<{ from?: Voice | null; voice: Voice; source: DiagView['voiceSource'] } | null>(null);
  const resetLive = reset && (reset.from === undefined || reset.from === diag.voice);
  const voice = resetLive ? reset.voice : diag.voice;
  const source = resetLive ? reset.source : diag.voiceSource;
  const reconnect = () => {
    setReset({ voice: { state: 'probing', reason: null }, source: diag.voiceSource });
    void resetVoice().then(
      (r) => {
        const answered = voiceState(r.tts);
        // agentd sends no news of a check that ends as it was before, so one under way is not held.
        setReset(answered.state === 'probing' ? null : { from: read.current, voice: answered, source: r.tts });
      },
      (e) => {
        setReset(null);
        model.notify({ message: t('speak.reconnectFailed', { error: failure(e).text }), severity: 'danger' });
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
      (e) => model.notify({ message: failed(failure(e).text), severity: 'danger' }),
    );
  // A failed base model download retries the download; any other engine failure restarts the engine.
  const fix: { label: string; run: () => void } | null =
    voice?.reason === 'base_absent' ? { label: t('services.download'), run: () => fetchBase((error) => t('services.baseDownloadFailed', { error })) }
    : local && down ? { label: t('common:actions.retry'), run: () => (voice.reason?.startsWith('base_failed') ? fetchBase((error) => t('speak.redownloadFailed', { error })) : reconnect()) }
    : down || voice?.state === 'cold' ? { label: t('shared.reconnect'), run: reconnect }
    : null;
  const noModel = model.value('voiceProvider') === 'breeze_cpp' && voice?.reason === 'breeze_model_absent';
  const library = useBreezeModels(noModel && voiceOn && !agentdOff);
  const models = library.models;
  const offer = noModel && models && !models.current && !jobRuns(models.job) ? defaultModel(models) : undefined;
  const lamp: [VisualStateKey, string] | null = noModel ? ['waiting', t('breeze.noModel')] : voice ? voiceLamp(voice) : null;

  return (
    <>
      <h5 className={styles.set}>{t('settings:featureBoard.voiceSets.sound')}</h5>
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
      <SetRow id="voiceOwnSounds" title={labelOf('voiceOwnSounds')} desc={t('speak.ownSoundsDesc')} info={t('speak.ownSoundsInfo')} indent control={c.toggle('voiceOwnSounds')} />
      <SetRow id="feature-soundOutput" title={labelOf('soundOutput')} desc={t('soundOutput.desc')} indent control={<Btn size="sm" go onClick={() => goRow('soundOutput')}>{t('soundOutput.go')}</Btn>} />
      <h5 className={styles.set}>{t('settings:featureBoard.voiceSets.talk')}</h5>
      <MicDeviceRow />
      {talk}
      <h5 className={styles.set}>{t('settings:featureBoard.voiceSets.engine')}</h5>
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
                {offer.installed ? t('breeze.activate') : t('breeze.downloadSize', { size: sizeText(offer.bytes) })}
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
