import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type CharacterEntry } from '../../bridge';
import { hotkeyText, micOnlyText, pttKeyText, systemSettingsText } from '../../bridge/platformText';
import type { VisualStateKey } from '../../domain/states';
import { downloadSize, ttsText, voiceLamp, voiceSource, voiceVerdict } from '../../domain/voiceState';
import type { WireVoiceBase } from '../../domain/wire';
import i18next from '../../i18n';
import { usePlugins } from '../../shell/plugins';
import { loadPendingRestart } from '../settings/pendingRestart';
import { useSettings } from '../settings/ctx';
import { jobFailure } from '../settings/groups/breezeLibrary';
import { capsOf } from '../settings/groups/Keys';
import { Btn } from '../../ui';
import { GameSeg, LoadBar, StatusLamp } from '../../ui/game';
import { Dis, KeyCell } from '../settings/kit';
import { PERM_TIP, type PermRow } from '../settings/perms';
import { labelOf } from '../settings/registry';
import { SetRow } from '../settings/SetRow';
import { SetSection } from '../settings/SetSection';
import band from '../settings/band.module.css';
import { GUIDE_PERMS, type GuideSettings } from './useGuideSettings';
import styles from './Steps.module.css';
import type { GuideVoice } from './useGuideVoice';
import { Frame } from './Steps';

/** How far the base model is, under Breeze its model, as a lamp. */
export function baseText(b: WireVoiceBase, breeze = false): [VisualStateKey, string] {
  if (b.state === 'ready') return ['ok', i18next.t('onboarding:voice.baseReady')];
  if (b.state === 'failed') return ['broken', breeze ? jobFailure(b.reason) : ttsText(`base_failed:${b.reason ?? ''}`)];
  if (b.state === 'absent') return ['waiting', breeze ? i18next.t('settingsGroups:breeze.noModel') : i18next.t('domain:voice.baseAbsent')];
  const percent = Math.round((b.fraction ?? 0) * 100);
  return ['waiting', breeze ? i18next.t('onboarding:voice.breezeLoading', { percent }) : i18next.t('onboarding:voice.baseLoading', { percent })];
}

/** The built-in engine's base model: its size and 下载, the running download and 取消, then whether she can be heard. */
function ModelRow({ v, her }: { v: GuideVoice; her: CharacterEntry | null }) {
  const { t } = useTranslation(['onboarding', 'common', 'settingsGroups']);
  const { model } = useSettings();
  const breeze = model.value('voiceProvider') === 'breeze_cpp';
  const b = v.base!;
  const loading = b.state === 'downloading' || b.state === 'verifying';
  const size = downloadSize(b.bytes_total);
  const name = breeze ? t('settingsGroups:breeze.model') : t('voice.model');
  return (
    <SetRow
      id="voiceModel"
      title={name}
      desc={
        loading ? t('voice.progress', { done: downloadSize(b.bytes_done ?? 0), total: size })
          : b.state === 'absent' ? t('voice.baseOffer', { size })
          : b.state === 'failed' ? baseText(b, breeze)[1]
          : v.test.state === 'bad' ? v.test.text
          : her ? undefined : t('voice.waitsForCharacter')
      }
      descTone={b.state === 'failed' || v.test.state === 'bad' ? 'bad' : undefined}
      control={
        loading ? (
          <>
            <span className={styles.load}>
              <LoadBar fraction={b.fraction ?? 0} variant="port" label={name} />
              <span>{Math.round((b.fraction ?? 0) * 100)}%</span>
            </span>
            <Btn loading={v.busy === 'cancel'} disabled={v.busy !== null} onClick={v.cancel}>{t('common:actions.cancel')}</Btn>
          </>
        ) : b.state === 'ready' ? (
          her ? <TestControl v={v} idle={baseText(b)} /> : <StatusLamp size="sm" state="ok" label={baseText(b)[1]} />
        ) : (
          <Btn loading={v.busy === 'download'} disabled={v.busy !== null} onClick={v.download}>{b.state === 'failed' ? t('common:actions.retry') : t('voice.download')}</Btn>
        )
      }
    />
  );
}

/** 测试 with its result beside it; a failure is the row's line. */
function TestControl({ v, idle }: { v: GuideVoice; idle?: [VisualStateKey, string] | undefined }) {
  const { t } = useTranslation('onboarding');
  const { agentdOff } = useSettings();
  const [tone, text] = v.test.state === 'ok' ? (['ok', v.test.text] as const) : v.test.state === 'testing' ? (['waiting', t('voice.testing')] as const) : (idle ?? [undefined, '']);
  return (
    <>
      {tone && v.test.state !== 'bad' && <StatusLamp size="sm" state={tone} label={text} />}
      <Btn loading={v.test.state === 'testing'} disabled={agentdOff} disabledReason={t('backend.offline')} onClick={v.runTest}>
        {t('chat.test')}
      </Btn>
    </>
  );
}

/** 角色的声音: whether replies are read out, then the built-in engine's model, or another provider's state and test; a character without a
 *  voice says so instead. The provider is picked in the settings' 服务. */
function HerVoice({ v, her }: { v: GuideVoice; her: CharacterEntry | null }) {
  const { t } = useTranslation('onboarding');
  const { model, diag } = useSettings();
  if (her && !her.voice)
    return <SetRow id="tts" title={t('voice.readsAloud', { name: her.name })} desc={t('voice.silentDesc')} control={<Dis>{t('voice.noVoice', { name: her.name })}</Dis>} />;
  const provider = diag.voiceSource?.provider ?? 'none';
  const voice = diag.voice;
  const mute = model.value('mute');
  const verdict = !v.base && voice && mute === false ? voiceVerdict(voice, provider, null) : null;
  const lamp = voice ? voiceLamp(voice, null) : null;
  // An interface switch saved in the settings runs only after a backend restart; an agentd started since runs it.
  const switched = loadPendingRestart().voiceProvider;
  const waiting = switched !== undefined && (diag.agentdStartedAt == null || switched.at >= diag.agentdStartedAt);
  return (
    <>
      <SetRow
        id="mute"
        title={labelOf('mute')}
        control={
          <>
            {/* A fault shows once, on the row below. */}
            {verdict && verdict[0] !== 'broken' && <StatusLamp size="sm" state={verdict[0]} label={verdict[1]} />}
            <GameSeg
              label={labelOf('mute')}
              value={typeof mute === 'boolean' ? String(mute) : ''}
              options={[
                { value: 'false', label: t('voice.aloud') },
                { value: 'true', label: t('voice.textOnly') },
              ]}
              onChange={(x) => model.set('mute', x === 'true')}
            />
          </>
        }
      />
      {v.base ? (
        <ModelRow v={v} her={her} />
      ) : (
        <SetRow
          id="tts"
          title={labelOf('tts')}
          desc={
            <>
              {voiceSource(provider)} {lamp && <StatusLamp size="sm" wrap state={lamp[0]} label={v.test.state === 'bad' ? v.test.text : lamp[1]} />}
            </>
          }
          descTone={lamp?.[0] === 'broken' ? 'bad' : undefined}
          info={t('voice.providerInfo')}
          control={provider !== 'none' && !waiting && <TestControl v={v} />}
        />
      )}
    </>
  );
}

const PERM_TONE: Record<PermRow['state'], VisualStateKey> = { granted: 'ok', denied: 'broken', notDetermined: 'waiting', unsupported: 'stopped', loading: 'idle', unread: 'idle' };

/** 你的声音: 按住说话's key and the permissions it needs, asked here only. */
function YourVoice() {
  const { t } = useTranslation(['onboarding', 'common']);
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
  const settingsName = systemSettingsText();
  const openSettings = async (p: PermRow) => {
    try {
      await bridge.permissions.openSettings(p.kind);
      model.notify({ message: t('perm.opened', { settings: settingsName, perm: p.label }), persistent: true });
    } catch {
      model.notify({ message: t('perm.openFailed', { settings: settingsName, perm: p.label }), severity: 'danger', persistent: true });
    }
  };
  // macOS can still read 未决定 after its prompt (输入监控); a grant asked for here offers its system settings page from then on.
  const [asked, setAsked] = useState<ReadonlySet<string>>(new Set());
  const [asking, setAsking] = useState<string | null>(null);
  const ask = async (p: PermRow) => {
    if (asking !== null) return;
    setAsking(p.kind);
    setAsked((a) => new Set(a).add(p.kind));
    let s;
    try {
      s = await bridge.permissions.request(p.kind);
    } catch {
      setAsking(null);
      return model.notify({ message: t('perm.noPrompt', { perm: p.label, settings: settingsName }), severity: 'warning', persistent: true });
    }
    try {
      await recheckPerms(p.kind);
    } finally {
      setAsking(null);
    }
    if (s === 'granted') model.notify({ message: t('perm.grantedNow', { perm: p.label, features: p.features.join(t('listSep')) }), severity: 'success' });
    else model.notify({ message: t('perm.notGranted', { perm: p.label, settings: settingsName }), severity: 'warning', persistent: true });
  };
  return (
    <>
      <SetRow
        id="hk_ptt"
        title={label}
        desc={pttKeyText()}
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
          const askable = p.state === 'notDetermined' && !asked.has(p.kind);
          return (
            <SetRow
              key={p.kind}
              id={p.kind}
              title={p.label}
              indent
              info={[t('perm.usedFor', { features: p.features.join(t('listSep')) }), PERM_TIP[p.kind]].filter(Boolean).join(' │ ')}
              control={
                <>
                  <StatusLamp size="sm" state={tone} label={text} />
                  {askable && <Btn loading={asking === p.kind} disabled={asking !== null} onClick={() => void ask(p)}>{t('perm.ask')}</Btn>}
                  {p.state === 'unread' && <Btn onClick={() => void recheckPerms(p.kind)}>{t('common:actions.retry')}</Btn>}
                  {known && p.state !== 'granted' && !askable && (
                    <Btn go disabled={!caps.systemSettings} disabledReason={t('perm.noJump')} onClick={() => void openSettings(p)}>
                      {t('perm.openSettings')}
                    </Btn>
                  )}
                </>
              }
            />
          );
        })}
    </>
  );
}

/** 声音: her voice and yours; the whole step folds while 和她对话 or the voice plug-in is off. */
export function StepVoice({ g, v, her }: { g: GuideSettings; v: GuideVoice; her: CharacterEntry | null }) {
  const { t } = useTranslation('onboarding');
  const voice = usePlugins().voice;
  return (
    <Frame n={3}>
      {g.talks && voice ? (
        <>
          <SetSection title={t('voice.hers')}>
            <HerVoice v={v} her={her} />
          </SetSection>
          <SetSection title={t('voice.yours')} right={micOnlyText()}>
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
