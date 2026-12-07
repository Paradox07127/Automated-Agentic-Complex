import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { resetVoice, retryVoiceBase } from '../../../bridge/agentd';
import { voiceLamp, voiceSource, voiceState, voiceVerdict, VOICE_PROVIDERS, type Voice } from '../../../domain/voiceState';
import { useCountdown } from '../../../features/approval/useCountdown';
import { failure } from '../api';
import { Band } from '../Band';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import type { DiagView } from '../diag';
import { Btn } from '../../../ui';
import { GameSeg, StatusLamp } from '../../../ui/game';
import { Dis } from '../kit';
import { optionsOf } from '../native';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import { QuietHoursRow, useProactiveSettings } from './SpeakCompanion';
import { SILENT_LEVEL, SpeakWhenRow } from './SpeakWhen';

/** 交流: the voice plug-in, whether replies are read out and by which provider, and when she speaks up. */
export function SpeakGroup() {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, ro: groupRo, agentdOff, diag, native, goRow, reload } = useSettings();
  // The proactive rows write to agentd.
  const ro = groupRo || agentdOff;
  const c = useControls();
  const ps = useProactiveSettings();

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
  // While agentd runs no provider, the one picked in 服务.
  const providerName = (source && voiceSource(source.provider)) ?? VOICE_PROVIDERS.find((p) => p.value === model.value('voiceProvider'))?.label ?? null;
  const levels = optionsOf(native?.rows.proactive).filter((o) => o.value !== SILENT_LEVEL);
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
  const verdict = voice && mute === false && !diag.muted ? voiceVerdict(voice, source?.provider ?? null, retryLeft) : null;
  const lamp = voice ? voiceLamp(voice, retryLeft) : null;

  return (
    <>
      <SetSection title={t('speak.voiceSection')}>
        <Band plugin="voice" fold={[labelOf('mute'), labelOf('voice_volume'), labelOf('tts')].join(t('shared.listSep'))}>
          <SetRow
            id="mute"
            title={labelOf('mute')}
            desc={muteNote ?? t('speak.muteDesc')}
            descTone={muteNote ? 'attention' : undefined}
            info={t('speak.muteInfo')}
            indent
            control={
              <>
                {verdict && <StatusLamp size="sm" state={verdict[0]} label={verdict[1]} />}
                {diag.muted && <StatusLamp size="sm" state="waiting" label={t('speak.muted')} />}
                <GameSeg variant="setting"
                  label={labelOf('mute')}
                  value={typeof mute === 'boolean' ? String(mute) : ''}
                  options={[
                    { value: 'false', label: t('speak.on') },
                    { value: 'true', label: t('speak.textOnly') },
                  ]}
                  disabled={groupRo}
                  onChange={(v) => model.set('mute', v === 'true')}
                />
              </>
            }
          />
          <SetRow
            id="voice_volume"
            title={labelOf('voice_volume')}
            desc={t('speak.volumeDesc')}
            info={t('speak.volumeInfo')}
            indent
            control={c.slider('voice_volume')}
          />
          <SetRow
            id="tts"
            title={labelOf('tts')}
            desc={
              <>
                {providerName && <span>{providerName}</span>} {lamp && <StatusLamp size="sm" state={lamp[0]} label={lamp[1]} />}
              </>
            }
            descTone={lamp?.[0] === 'broken' ? 'bad' : undefined}
            indent
            control={
              <>
                {local && down ? (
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
                <Btn go onClick={() => goRow('svc_tts', 'services')}>
                  {t('speak.goServices')}
                </Btn>
              </>
            }
          />
        </Band>
      </SetSection>

      <SetSection title={t('speak.proactiveSection')}>
        <SpeakWhenRow
          ps={ps}
          disabled={ro}
          asked={<SetRow id="proactive" title={labelOf('proactive')} indent control={<Dis>{t('speak.askedOnly')}</Dis>} />}
        >
          <SetRow
            id="proactive"
            title={labelOf('proactive')}
            desc={t('speak.proactiveDesc')}
            info={t('speak.proactiveInfo')}
            indent control={c.select('proactive', levels, ['active'])} />
          <QuietHoursRow ps={ps} disabled={ro} />
        </SpeakWhenRow>
      </SetSection>
    </>
  );
}
