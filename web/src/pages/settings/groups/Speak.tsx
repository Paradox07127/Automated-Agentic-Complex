import { useState } from 'react';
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
        model.notify({ message: `重新连接语音合成失败：${failure(e).text}`, severity: 'danger', persistent: true });
      },
    );
  };
  const down = voice?.state === 'unreachable';
  const local = source?.provider === 'local-gsv';
  // While agentd runs no provider, the one picked in 服务.
  const providerName = (source && voiceSource(source.provider)) ?? VOICE_PROVIDERS.find((p) => p.value === model.value('voiceProvider'))?.label ?? null;
  const levels = optionsOf(native?.rows.proactive).filter((o) => o.value !== SILENT_LEVEL);
  // agentd updates mute live when saved; diag.muted reflects runtime temporary mute vs saved setting.
  const muteNote = diag.muted == null || diag.muted === (model.value('mute') === true) ? null : '当前运行时静音状态与此处配置不一致，切换上方开关即可即时同步';
  const mute = model.value('mute');
  // A failed base model download retries the download; any other engine failure restarts the engine.
  const retryLocal = () =>
    voice?.reason?.startsWith('base_failed')
      ? void retryVoiceBase().then(
          () => reload('diag'),
          (e) => model.notify({ message: `重新下载底模失败：${failure(e).text}`, severity: 'danger', persistent: true }),
        )
      : reconnect();
  const verdict = voice && mute === false && !diag.muted ? voiceVerdict(voice, source?.provider ?? null, retryLeft) : null;
  const lamp = voice ? voiceLamp(voice, retryLeft) : null;

  return (
    <>
      <SetSection title="语音">
        <Band plugin="voice" fold={`${labelOf('mute')}、${labelOf('voice_volume')}、${labelOf('tts')}`}>
          <SetRow
            id="mute"
            title={labelOf('mute')}
            desc={muteNote ?? '仅文字模式下仍正常生成回复，不播放语音'}
            descTone={muteNote ? 'attention' : undefined}
            info="使用语音播放角色回复与主动发言。"
            indent
            control={
              <>
                {verdict && <StatusLamp size="sm" state={verdict[0]} label={verdict[1]} />}
                {diag.muted && <StatusLamp size="sm" state="waiting" label="当前已静音" />}
                <GameSeg variant="setting"
                  label={labelOf('mute')}
                  value={typeof mute === 'boolean' ? String(mute) : ''}
                  options={[
                    { value: 'false', label: '开启' },
                    { value: 'true', label: '仅文字' },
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
            desc="角色说话的音量，所有角色通用"
            info="静音时不播放语音。某个角色偏响或偏轻时，在角色页「声线」的响度补偿里单独调整。改动从下一句起生效。"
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
                  <Btn disabled={agentdOff} disabledReason="后台服务未运行" onClick={retryLocal}>
                    重试
                  </Btn>
                ) : (
                  (down || voice?.state === 'cold') && (
                    <Btn disabled={agentdOff} disabledReason="后台服务未运行" onClick={reconnect}>
                      重新连接
                    </Btn>
                  )
                )}
                <Btn go onClick={() => goRow('svc_tts', 'services')}>
                  前往服务
                </Btn>
              </>
            }
          />
        </Band>
      </SetSection>

      <SetSection title="主动交互">
        <SpeakWhenRow
          ps={ps}
          disabled={ro}
          asked={<SetRow id="proactive" title={labelOf('proactive')} indent control={<Dis>仅在用户主动发起对话时响应</Dis>} />}
        >
          <SetRow
            id="proactive"
            title={labelOf('proactive')}
            desc="主动发言与桌面行为的触发频率"
            info="均衡：约每 3 分钟检查一次上下文，同类话题 10 分钟内不重复触发。高频：约每 2 分钟检查一次，同类话题冷却时间缩短至 5 分钟，主动动作更频繁。"
            indent control={c.select('proactive', levels, ['active'])} />
          <QuietHoursRow ps={ps} disabled={ro} />
        </SpeakWhenRow>
      </SetSection>
    </>
  );
}
