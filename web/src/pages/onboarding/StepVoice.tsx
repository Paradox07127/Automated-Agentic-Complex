import { useState } from 'react';
import { useTranslation } from 'react-i18next';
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
  const { t } = useTranslation(['onboarding', 'common']);
  const { model, agentdOff, diag, reload } = useSettings();
  // The token is sent to agentd and never read back; /diag/state says whether one is saved.
  const [token, setToken] = useState('');
  if (her && !her.voice)
    return <SetRow id="tts" title={t('voice.readsAloud', { name: her.name })} desc={t('voice.silentDesc')} control={<Dis>{t('voice.noVoice', { name: her.name })}</Dis>} />;
  const provider = diag.voiceSource?.provider ?? 'none';
  const service = provider === 'remote-ws';
  const voice = diag.voice;
  const saveToken = () =>
    void saveVoiceToken(token.trim()).then(
      () => {
        setToken('');
        reload('diag');
        model.notify({ message: t('voice.tokenSaved'), severity: 'success' });
      },
      (e: unknown) => model.notify({ message: t('voice.tokenFailed', { reason: failure(e).text }), severity: 'danger', persistent: true }),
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
        desc={t('voice.muteDesc')}
        control={
          <>
            {verdict && <StatusLamp size="sm" state={verdict[0]} label={verdict[1]} />}
            <GameSeg variant="setting"
              label={labelOf('mute')}
              value={typeof mute === 'boolean' ? String(mute) : ''}
              options={[
                { value: 'false', label: t('voice.aloud') },
                { value: 'true', label: t('voice.textOnly') },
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
        info={t('voice.providerInfo')}
        control={null}
      />
      {service && (
        <SetRow
          id="ttsToken"
          title={t('voice.token')}
          desc={diag.voiceTokenSet ? t('voice.tokenSet') : t('voice.tokenUnset')}
          info={t('voice.tokenInfo')}
          indent
          control={
            <>
              <Field type="password" label={t('voice.token')} placeholder={t('voice.pasteToken')} value={token} disabled={agentdOff} onChange={setToken} />
              <Btn disabled={agentdOff || !token.trim()} onClick={saveToken}>
                {t('common:actions.save')}
              </Btn>
            </>
          }
        />
      )}
      {provider !== 'none' && <VoiceTestRow token={token} waiting={waiting} indent />}
    </>
  );
}

const PERM_TONE: Record<PermRow['state'], VisualStateKey> = { granted: 'ok', denied: 'broken', notDetermined: 'waiting', unsupported: 'stopped', loading: 'idle', unread: 'idle' };

/** 你的声音: 按住说话's key and the permissions it needs, asked here only. */
function YourVoice() {
  const { t } = useTranslation('onboarding');
  const { model, caps, perms, recheckPerms, ro } = useSettings();
  const bridge = getBridge();
  const [recording, setRecording] = useState(false);
  const label = labelOf('hk_ptt');
  const combo = String(model.value('hk_ptt') ?? '');
  const record = async () => {
    setRecording(true);
    try {
      const next = await bridge.settings.recordHotkey('hk_ptt');
      if (!next) return model.notify({ message: t('voice.noKey', { label }) });
      const r = await bridge.settings.validateHotkey('hk_ptt', next);
      if (!r.ok) return model.notify({ message: t('voice.keyTaken', { key: hotkeyText(next), other: r.conflictWith, label }), severity: 'warning', persistent: true });
      model.set('hk_ptt', next);
    } catch {
      model.notify({ message: t('voice.recordFailed', { label }), severity: 'warning', persistent: true });
    } finally {
      setRecording(false);
    }
  };
  const settingsName = getBridge().platform === 'windows' ? t('perm.settingsWin') : t('perm.settingsMac');
  const openSettings = async (p: PermRow) => {
    try {
      await bridge.permissions.openSettings(p.kind);
      model.notify({ message: t('perm.opened', { settings: settingsName, perm: p.label }), persistent: true });
    } catch {
      model.notify({ message: t('perm.openFailed', { settings: settingsName, perm: p.label }), severity: 'danger', persistent: true });
    }
  };
  const recheck = async (p: PermRow) => {
    const s = await recheckPerms(p.kind);
    if (s === 'granted') model.notify({ message: t('perm.grantedNow', { perm: p.label, features: p.features.join(t('listSep')) }), severity: 'success' });
    else model.notify({ message: t('perm.withState', { perm: p.label, state: s ? (s === 'notDetermined' ? t('perm.notAsked') : t(`perm.state.${s}`)) : t('perm.unreadable') }), severity: 'warning', persistent: true });
  };
  const ask = async (p: PermRow) => {
    let s;
    try {
      s = await bridge.permissions.request(p.kind);
    } catch {
      return model.notify({ message: t('perm.noPrompt', { perm: p.label, settings: settingsName }), severity: 'warning', persistent: true });
    }
    await recheckPerms(p.kind);
    if (s === 'granted') model.notify({ message: t('perm.grantedNow', { perm: p.label, features: p.features.join(t('listSep')) }), severity: 'success' });
    else model.notify({ message: t('perm.notGranted', { perm: p.label, settings: settingsName }), severity: 'warning', persistent: true });
  };
  return (
    <>
      <SetRow
        id="hk_ptt"
        title={label}
        desc={getBridge().platform === 'windows' ? t('voice.pttKeyWin') : t('voice.pttKeyMac', { key: hotkeyText('右⌥') })}
        control={
          <>
            <KeyCell keys={combo ? capsOf(hotkeyText(combo)) : undefined} none={combo === ''} recording={recording} />
            <Btn loading={recording} disabled={ro || !caps.hotkeys} disabledReason={t('voice.noHotkeys')} onClick={() => void record()}>
              {t('voice.change')}
            </Btn>
          </>
        }
      />
      {perms
        .filter((p) => GUIDE_PERMS.includes(p.kind) && p.state !== 'unsupported')
        .map((p) => {
          const tone = PERM_TONE[p.state];
          const text = t(`perm.state.${p.state}`);
          const known = p.state !== 'loading' && p.state !== 'unread';
          return (
            <SetRow
              key={p.kind}
              id={p.kind}
              title={p.label}
              indent
              desc={p.state === 'denied' ? t('perm.deniedDesc', { features: p.features.join(t('listSep')) }) : t('perm.usedFor', { features: p.features.join(t('listSep')) })}
              descTone={p.state === 'denied' ? 'bad' : undefined}
              info={PERM_TIP[p.kind]}
              control={
                <>
                  <StatusLamp size="sm" state={tone} label={text} />
                  {p.state === 'notDetermined' && <Btn onClick={() => void ask(p)}>{t('perm.ask')}</Btn>}
                  {known && p.state !== 'granted' && (
                    <Btn go disabled={!caps.systemSettings} disabledReason={t('perm.noJump')} onClick={() => void openSettings(p)}>
                      {t('perm.openSettings')}
                    </Btn>
                  )}
                  {p.state !== 'granted' && p.state !== 'loading' && <Btn onClick={() => void recheck(p)}>{t('perm.recheck')}</Btn>}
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
  const { t } = useTranslation('onboarding');
  const windows = getBridge().platform === 'windows';
  const voice = usePlugins().voice;
  return (
    <Frame n={3}>
      {g.talks && voice ? (
        <>
          <SetSection title={t('voice.hers')}>
            <HerVoice her={her} />
          </SetSection>
          <SetSection title={t('voice.yours')} right={windows ? t('voice.micOnly') : undefined}>
            <YourVoice />
          </SetSection>
        </>
      ) : (
        <SetSection title={t('voice.hers')}>
          <div className={band.fold}>{g.talks ? t('voice.foldVoiceOff') : t('voice.foldChatOff')}</div>
        </SetSection>
      )}
    </Frame>
  );
}

/** Drawn figure for the desk when her package has no portrait. */
