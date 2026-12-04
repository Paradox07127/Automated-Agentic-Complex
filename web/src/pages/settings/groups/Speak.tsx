import { useState, type ReactNode } from 'react';
import { getBridge } from '../../../bridge';
import { resetVoice, retryVoiceBase } from '../../../bridge/agentd';
import type { VisualStateKey } from '../../../domain/states';
import { voiceSource, voiceState, voiceText, type Voice, type VoiceState } from '../../../domain/voiceState';
import { useCountdown } from '../../../features/approval/useCountdown';
import { failure } from '../api';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import type { DiagView } from '../diag';
import { Btn, RadioDot, RadioDotGroup, Switch } from '../../../ui';
import { GameSeg, PowerState, StatusLamp } from '../../../ui/game';
import { Dis } from '../kit';
import { optionsOf } from '../native';
import { labelOf, useRowShown } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import { Slab } from '../Slab';
import { QuietHoursRow, useProactiveSettings } from './SpeakCompanion';
import { SILENT_LEVEL, SpeakWhenRow } from './SpeakWhen';
import styles from '../groups.module.css';

const NOTIFY: Array<[id: string, label: string, note: string]> = [
  ['n_done', '完成', '任务已完成'],
  ['n_appr', '待批准', '仅作用于审批卡'],
  ['n_err', '出错', '任务执行出错'],
  ['n_brief', '简短播报', '进度摘要播报'],
  ['n_remind', '提醒', '已设定的提醒事项'],
];

export const VOICE_TONE: Record<VoiceState, VisualStateKey> = { ready: 'ok', unknown: 'idle', probing: 'waiting', cold: 'waiting', unreachable: 'broken', off: 'stopped' };

/** 说话: voice and its self-hosted service, when she speaks up, how things reach you. */
export function SpeakGroup() {
  const { model, ro: groupRo, agentdOff, diag, native, goRow, perms, recheckPerms, reload } = useSettings();
  const shown = useRowShown();
  // The proactive rows write to agentd.
  const ro = groupRo || agentdOff;
  const c = useControls();
  const bridge = getBridge();
  const ps = useProactiveSettings();

  // A reset's state holds until the next /diag/state read replaces diag.voice.
  const [reset, setReset] = useState<{ from: Voice | null; voice: Voice; source: DiagView['voiceSource'] } | null>(null);
  const resetLive = reset && reset.from === diag.voice;
  const voice = resetLive ? reset.voice : diag.voice;
  const source = resetLive ? reset.source : diag.voiceSource;
  const sourceLabel = source && voiceSource(source.provider);
  const retryLeft = useCountdown(voice?.retryAfterS ?? null);
  const reconnect = () => {
    const from = diag.voice;
    setReset({ from, voice: { state: 'probing', retryAfterS: null, reason: null }, source: diag.voiceSource });
    void resetVoice().then(
      (r) => setReset({ from, voice: voiceState(r.tts), source: r.tts }),
      (e) => {
        setReset(null);
        model.notify({ message: `重新连接语音服务失败：${failure(e).text}`, severity: 'danger', persistent: true });
      },
    );
  };
  const down = voice?.state === 'unreachable';
  // A character whose package carries a voice model speaks through the bundled engine, not the 服务 card.
  const local = source?.provider === 'local-gsv';
  const levels = optionsOf(native?.rows.proactive).filter((o) => o.value !== SILENT_LEVEL);
  const notifyLevels = optionsOf(native?.rows.n_done);
  // agentd updates mute live when saved; diag.muted reflects runtime temporary mute vs saved setting.
  const muteNote = diag.muted == null || diag.muted === (model.value('mute') === true) ? null : '当前运行时静音状态与此处配置不一致，切换上方开关即可即时同步';
  const mute = model.value('mute');
  const toService = { label: '前往配置', onClick: () => goRow('svc_tts', 'services') };
  // A failed base model download retries the download; any other local failure restarts the engine.
  const retryLocal = {
    label: '重试',
    onClick: () =>
      voice?.reason?.startsWith('base_failed')
        ? void retryVoiceBase().then(
            () => reload('diag'),
            (e) => model.notify({ message: `重新下载底模失败：${failure(e).text}`, severity: 'danger', persistent: true }),
          )
        : reconnect(),
  };

  const voiceDesc = (
    <>
      {voice && <StatusLamp size="sm" state={VOICE_TONE[voice.state]} label={voiceText(voice.state, retryLeft, voice.reason)} />} <span>{down ? '当前仅使用文字回复' : local ? `${sourceLabel} │ 角色包自带声音模型，在本机合成` : `${sourceLabel ? `${sourceLabel} │ ` : ''}需自行部署外部语音服务，本应用仅连接使用`}</span>
    </>
  );

  return (
    <>
      <SetSection title="语音与播报">
        <SetRow
          id="mute"
          title={labelOf('mute')}
          desc={muteNote ?? '仅文字模式下仍正常生成回复，不播放语音'}
          descTone={muteNote ? 'attention' : undefined}
          info="使用语音播放角色回复与主动发言，需确保下方语音处于就绪状态。"
          control={
            <>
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
        {diag.voiceNone ? (
          <PowerState state="unlinked" mode="block" title="语音服务" reason="当前角色没有自带声音模型，也未配置外部语音服务，回复仅以文字呈现" action={toService}>
            <SetRow id="tts" title={labelOf('tts')} desc="当前仅文字回复" control={null} />
          </PowerState>
        ) : (
          <Linked down={down} local={local} action={local ? retryLocal : toService}>
            <SetRow
              id="tts"
              title={labelOf('tts')}
              desc={voiceDesc}
              descTone={down ? 'bad' : undefined}
              info={
                local
                  ? '角色包自带声音模型时，由本应用内置的引擎在本机合成，不需要外部服务；首次说话前会下载约 2.6 GB 的底模。'
                  : '用于将文本合成为语音。角色包没有自带声音模型时，需自行部署外部语音服务并在「服务」中配置地址。'
              }
              control={
                (voice?.state === 'unreachable' || voice?.state === 'cold') && (
                  <Btn disabled={agentdOff} disabledReason="后台服务未运行" onClick={reconnect}>
                    重新连接
                  </Btn>
                )
              }
            />
            {!local && <SetRow
              id="ttsJump"
              title="令牌与连接测试"
              desc="位于「设置 › 服务 › 语音服务」"
              indent
              control={
                <Btn go onClick={() => goRow('svc_tts', 'services')}>
                  前往服务
                </Btn>
              }
            />}
          </Linked>
        )}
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

      <SetSection title="通知送达">
        <Slab id="n_done" label="各类通知">
          {/* One radio group per kind; each dot's name carries its column's level, so the head is not read out. */}
          <div className={styles.mx} role="group" aria-label="各类通知">
            <span className={styles.mxHead} aria-hidden="true">
              <span />
              {notifyLevels.map((o) => (
                <span key={o.value}>{o.label}</span>
              ))}
            </span>
            {NOTIFY.filter(([id]) => shown(id)).map(([id, label, note]) => {
              const value = model.value(id);
              const known = notifyLevels.some((o) => o.value === value);
              return (
                <RadioDotGroup key={id} label={label} id={id === 'n_done' ? undefined : `set-${id}`} className={styles.mxRow} data-row={id}>
                  <span className={styles.mxK}>
                    {label}
                    <small>{note}</small>
                  </span>
                  {notifyLevels.map((o, i) => (
                    <span key={o.value} className={styles.mxCell}>
                      <RadioDot
                        label={`${label}：${o.label}`}
                        checked={value === o.value}
                        tabStop={known ? value === o.value : i === 0}
                        disabled={groupRo}
                        onSelect={() => model.set(id, o.value)}
                      />
                    </span>
                  ))}
                </RadioDotGroup>
              );
            })}
          </div>
        </Slab>
        <SetRow
          id="sysnotify"
          title={labelOf('sysnotify')}
          desc="角色隐藏或前台应用全屏时改为通过系统通知中心送达"
          control={<Switch checked={model.value('sysnotify') === true} label={labelOf('sysnotify')} disabled={groupRo} onChange={(on) => void sysNotify(on)} />}
        />
        <SetRow
          id="testcard"
          title={labelOf('testcard')}
          desc="在桌面角色旁展示测试卡片，以校验位置与提示音效果"
          control={
            <>
              <Btn onClick={() => void testCard('test_approval_card', '测试审批卡')}>测试审批卡</Btn>
              <Btn onClick={() => void testCard('test_announcement', '测试播报')}>测试播报</Btn>
            </>
          }
        />
      </SetSection>
    </>
  );
  /** Turning it on asks for the notification grant once, which also lists the app in the system's notification settings. */
  async function sysNotify(on: boolean) {
    model.set('sysnotify', on);
    if (!on || perms.find((p) => p.kind === 'notifications')?.state !== 'notDetermined') return;
    await bridge.permissions.request('notifications');
    await recheckPerms('notifications');
  }
  async function testCard(action: 'test_approval_card' | 'test_announcement', what: string) {
    try {
      await bridge.app.action(action);
      model.notify({ message: `${what}已显示在桌面角色旁` });
    } catch (e) {
      const detail = (e as { detail?: string } | null)?.detail;
      model.notify({ message: detail || `无法显示${what}，请先确保角色已在桌面显示`, severity: 'warning' });
    }
  }
}

/** The voice rows; while the service is unreachable they stay, under a 未接入 strip that leads to its address in 服务. */
function Linked({ down, local, action, children }: { down: boolean; local: boolean; action: { label: string; onClick: () => void }; children: ReactNode }) {
  if (!down) return <>{children}</>;
  return (
    <PowerState state="unlinked" mode="block" title="语音服务" reason={local ? '本机语音引擎不可用，当前仅使用文字回复' : '无法连接外部语音服务，当前仅使用文字回复'} action={action}>
      {children}
    </PowerState>
  );
}
