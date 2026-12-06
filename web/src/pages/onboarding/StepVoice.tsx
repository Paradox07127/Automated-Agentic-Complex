import { useState } from 'react';
import { getBridge, type CharacterEntry } from '../../bridge';
import { saveVoiceToken } from '../../bridge/agentd';
import { hotkeyText } from '../../bridge/platformText';
import type { VisualStateKey } from '../../domain/states';
import { voiceLamp, voiceSource, voiceVerdict } from '../../domain/voiceState';
import { usePlugins } from '../../shell/plugins';
import { failure } from '../settings/api';
import { loadPendingRestart } from '../settings/pendingRestart';
import { useSettings } from '../settings/ctx';
import { capsOf } from '../settings/groups/Keys';
import { VoiceTestRow } from '../settings/groups/SpeakService';
import { Btn, Field } from '../../ui';
import { GameSeg, StatusLamp } from '../../ui/game';
import { Dis, KeyCell } from '../settings/kit';
import { PERM_TIP, type PermRow } from '../settings/perms';
import { labelOf } from '../settings/registry';
import { SetRow } from '../settings/SetRow';
import { SetSection } from '../settings/SetSection';
import band from '../settings/band.module.css';
import { GUIDE_PERMS, type GuideSettings } from './useGuideSettings';
import { Frame } from './Steps';

/** 角色的声音: 语音输出 with whether it is read out, the provider in use and its state, and the service's token and test; a character
 *  without a voice says so instead. The provider is picked in the settings' 服务. */
function HerVoice({ her }: { her: CharacterEntry | null }) {
  const { model, agentdOff, diag, reload } = useSettings();
  // The token is sent to agentd and never read back; /diag/state says whether one is saved.
  const [token, setToken] = useState('');
  if (her && !her.voice)
    return <SetRow id="tts" title={`${her.name}念出回答`} desc="没有声线的角色不出声，也不换成系统朗读" control={<Dis>{`${her.name}没有声线，只显示文字`}</Dis>} />;
  const provider = diag.voiceSource?.provider ?? 'none';
  const service = provider === 'remote-ws';
  const voice = diag.voice;
  const saveToken = () =>
    void saveVoiceToken(token.trim()).then(
      () => {
        setToken('');
        reload('diag');
        model.notify({ message: '令牌已保存', severity: 'success' });
      },
      (e: unknown) => model.notify({ message: `没能保存令牌：${failure(e).text}`, severity: 'danger', persistent: true }),
    );
  const mute = model.value('mute');
  const verdict = voice && mute === false ? voiceVerdict(voice, provider, null) : null;
  const lamp = voice ? voiceLamp(voice, null) : null;
  const name = voiceSource(provider);
  // An interface switch saved in the settings runs only after a backend restart; an agentd started since runs it.
  const switched = loadPendingRestart().voiceProvider;
  const waiting = switched !== undefined && (diag.agentdStartedAt == null || switched.at >= diag.agentdStartedAt);
  return (
    <>
      <SetRow
        id="mute"
        title={labelOf('mute')}
        desc="只显示文字时照样回答，只是不念"
        control={
          <>
            {verdict && <StatusLamp size="sm" state={verdict[0]} label={verdict[1]} />}
            <GameSeg variant="setting"
              label={labelOf('mute')}
              value={typeof mute === 'boolean' ? String(mute) : ''}
              options={[
                { value: 'false', label: '念出来' },
                { value: 'true', label: '只显示文字' },
              ]}
              onChange={(v) => model.set('mute', v === 'true')}
            />
          </>
        }
      />
      <SetRow
        id="tts"
        title={labelOf('tts')}
        desc={
          <>
            {name && <span>{name}</span>} {lamp && <StatusLamp size="sm" state={lamp[0]} label={lamp[1]} />}
          </>
        }
        descTone={lamp?.[0] === 'broken' ? 'bad' : undefined}
        info="所有角色共用一个提供方，在设置的「服务 › 语音合成」里选。"
        control={null}
      />
      {service && (
        <SetRow
          id="ttsToken"
          title="令牌"
          desc={diag.voiceTokenSet ? '已保存，粘贴新令牌可以替换' : '还没有保存'}
          info="令牌只送给后台，不回显；换服务地址会删掉旧令牌。"
          indent
          control={
            <>
              <Field type="password" label="令牌" placeholder="粘贴令牌" value={token} disabled={agentdOff} onChange={setToken} />
              <Btn disabled={agentdOff || !token.trim()} onClick={saveToken}>
                保存
              </Btn>
            </>
          }
        />
      )}
      {provider !== 'none' && <VoiceTestRow token={token} waiting={waiting} indent />}
    </>
  );
}

const PERM_STATE: Record<PermRow['state'], [VisualStateKey, string]> = {
  granted: ['ok', '已允许'],
  denied: ['broken', '没允许'],
  notDetermined: ['waiting', '还没问过'],
  unsupported: ['stopped', '这个平台没有'],
  loading: ['idle', '读取中'],
  unread: ['idle', '未读到'],
};

/** 你的声音: 按住说话's key and the permissions it needs, asked here only. */
function YourVoice() {
  const { model, caps, perms, recheckPerms, ro } = useSettings();
  const bridge = getBridge();
  const [recording, setRecording] = useState(false);
  const label = labelOf('hk_ptt');
  const combo = String(model.value('hk_ptt') ?? '');
  const record = async () => {
    setRecording(true);
    try {
      const next = await bridge.settings.recordHotkey('hk_ptt');
      if (!next) return model.notify({ message: `没有录到新的按键，「${label}」保持不变` });
      const r = await bridge.settings.validateHotkey('hk_ptt', next);
      if (!r.ok) return model.notify({ message: `${hotkeyText(next)} 已被「${r.conflictWith}」占用，「${label}」保持不变`, severity: 'warning', persistent: true });
      model.set('hk_ptt', next);
    } catch {
      model.notify({ message: `无法录制「${label}」的快捷键，请重试`, severity: 'warning', persistent: true });
    } finally {
      setRecording(false);
    }
  };
  const settingsName = getBridge().platform === 'windows' ? '系统「设置」' : '「系统设置」';
  const openSettings = async (p: PermRow) => {
    try {
      await bridge.permissions.openSettings(p.kind);
      model.notify({ message: `已打开${settingsName} › ${p.label} │ 授权后返回本页面将自动重新检测`, persistent: true });
    } catch {
      model.notify({ message: `无法打开${settingsName}，请手动检查「${p.label}」权限。`, severity: 'danger', persistent: true });
    }
  };
  const recheck = async (p: PermRow) => {
    const s = await recheckPerms(p.kind);
    if (s === 'granted') model.notify({ message: `${p.label}：已授予，${p.features.join('、')}现已可用`, severity: 'success' });
    else model.notify({ message: `${p.label}：${s ? (s === 'notDetermined' ? '尚未请求系统授权' : PERM_STATE[s][1]) : '未能读取权限状态'}`, severity: 'warning', persistent: true });
  };
  const ask = async (p: PermRow) => {
    let s;
    try {
      s = await bridge.permissions.request(p.kind);
    } catch {
      return model.notify({ message: `${p.label}：当前系统环境无法直接弹出授权窗口，请前往${settingsName}中开启`, severity: 'warning', persistent: true });
    }
    await recheckPerms(p.kind);
    if (s === 'granted') model.notify({ message: `${p.label}：已授予，${p.features.join('、')}现已可用`, severity: 'success' });
    else model.notify({ message: `${p.label}：未授予，可前往${settingsName}中开启`, severity: 'warning', persistent: true });
  };
  return (
    <>
      <SetRow
        id="hk_ptt"
        title={label}
        desc={getBridge().platform === 'windows' ? '仅此项支持单独使用右 Ctrl（或右 Alt）' : `仅此项支持单独使用 ${hotkeyText('右⌥')}`}
        control={
          <>
            <KeyCell keys={combo ? capsOf(hotkeyText(combo)) : undefined} none={combo === ''} recording={recording} />
            <Btn loading={recording} disabled={ro || !caps.hotkeys} disabledReason="当前平台不支持全局快捷键" onClick={() => void record()}>
              更改
            </Btn>
          </>
        }
      />
      {perms
        .filter((p) => GUIDE_PERMS.includes(p.kind) && p.state !== 'unsupported')
        .map((p) => {
          const [tone, text] = PERM_STATE[p.state];
          const known = p.state !== 'loading' && p.state !== 'unread';
          return (
            <SetRow
              key={p.kind}
              id={p.kind}
              title={p.label}
              indent
              desc={p.state === 'denied' ? `未授予：${p.features.join('、')}暂不可用，其余功能正常` : `用于${p.features.join('、')}`}
              descTone={p.state === 'denied' ? 'bad' : undefined}
              info={PERM_TIP[p.kind]}
              control={
                <>
                  <StatusLamp size="sm" state={tone} label={text} />
                  {p.state === 'notDetermined' && <Btn onClick={() => void ask(p)}>授权</Btn>}
                  {known && p.state !== 'granted' && (
                    <Btn go disabled={!caps.systemSettings} disabledReason="当前平台无法直接跳转，请手动打开系统隐私权限设置" onClick={() => void openSettings(p)}>
                      前往系统设置
                    </Btn>
                  )}
                  {p.state !== 'granted' && p.state !== 'loading' && <Btn onClick={() => void recheck(p)}>重新检测</Btn>}
                </>
              }
            />
          );
        })}
    </>
  );
}

/** 03 声音: her voice and yours; the whole step folds while 和她对话 or the voice plug-in is off. */
export function StepVoice({ g, her }: { g: GuideSettings; her: CharacterEntry | null }) {
  const windows = getBridge().platform === 'windows';
  const voice = usePlugins().voice;
  return (
    <Frame n={3}>
      {g.talks && voice ? (
        <>
          <SetSection title="角色的声音">
            <HerVoice her={her} />
          </SetSection>
          <SetSection title="你的声音" right={windows ? '这个系统只有麦克风一项权限' : undefined}>
            <YourVoice />
          </SetSection>
        </>
      ) : (
        <SetSection title="角色的声音">
          <div className={band.fold}>{g.talks ? '在「设置」里开启「语音」后可设置' : '开启对话后可设置'}：角色念出回答、按住说话</div>
        </SetSection>
      )}
    </Frame>
  );
}

/** Drawn figure for the desk when her package has no portrait. */
