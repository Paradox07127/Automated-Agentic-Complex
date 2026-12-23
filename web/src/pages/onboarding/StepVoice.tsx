import { useTranslation } from 'react-i18next';
import type { CharacterEntry } from '../../bridge';
import { hotkeyText, micOnlyText, pttKeyText } from '../../bridge/platformText';
import type { VisualStateKey } from '../../domain/states';
import { downloadSize, ttsText, voiceCauseUnknown, voiceLamp, voiceSource, voiceVerdict } from '../../domain/voiceState';
import type { WireVoiceBase } from '../../domain/wire';
import { FixActions } from '../../features/fix';
import i18next from '../../i18n';
import { usePlugins } from '../../shell/plugins';
import { useSettings } from '../settings/ctx';
import { jobFailure } from '../settings/groups/breezeLibrary';
import { capsOf, useHotkeyRecorder } from '../settings/groups/Keys';
import { Btn } from '../../ui';
import { GameSeg, LoadBar, StatusLamp } from '../../ui/game';
import { KeyCell } from '../settings/kit';
import { PermissionRow } from '../settings/PermissionRow';
import { useNoMicrophone } from '../settings/perms';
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
    return <SetRow id="tts" title={t('voice.readsAloud', { name: her.name })} desc={t('voice.silentDesc')} control={
      <span className={styles.silent}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path fillRule="evenodd" d="M12 2a10 10 0 1 1 0 20 10 10 0 0 1 0-20zM6.6 8.7a6.5 6.5 0 0 0 8.7 8.7zM8.7 6.6l8.7 8.7a6.5 6.5 0 0 0-8.7-8.7z" fill="currentColor" />
        </svg>
        <span>{t('voice.noVoice', { name: her.name })}</span>
      </span>
    } />;
  const provider = diag.voiceSource?.provider ?? 'none';
  const voice = diag.voice;
  const mute = model.value('mute');
  // A failed test outranks the service's health check, which a synthesis failure leaves ready.
  const failed = v.test.state === 'bad';
  const verdict = !v.base && voice && mute === false && !failed ? voiceVerdict(voice, provider, null) : null;
  const lamp: [VisualStateKey, string] | null = failed ? ['broken', v.test.text] : voice ? voiceLamp(voice, null) : null;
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
              width="auto"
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
              {voiceSource(provider)} {lamp && <StatusLamp size="sm" wrap state={lamp[0]} label={lamp[1]} />}
            </>
          }
          descTone={lamp?.[0] === 'broken' ? 'bad' : undefined}
          info={t('voice.providerInfo')}
          control={
            <>
              {!failed && voice && voiceCauseUnknown(voice) && <FixActions code={voice.reason!} ids={['copy_diagnostics']} />}
              {provider !== 'none' && <TestControl v={v} />}
            </>
          }
        />
      )}
    </>
  );
}

/** 你的声音: 按住说话's key and the permissions it needs, asked here only. */
function YourVoice() {
  const { t } = useTranslation(['onboarding', 'common', 'settingsGroups']);
  const { model, caps, perms, ro } = useSettings();
  const rec = useHotkeyRecorder();
  const recording = rec.recording === 'hk_ptt';
  const label = labelOf('hk_ptt');
  const combo = String(model.value('hk_ptt') ?? '');
  const noMic = useNoMicrophone();
  return (
    <>
      <SetRow
        id="hk_ptt"
        title={label}
        desc={noMic ? t('settingsGroups:micDevice.none') : pttKeyText()}
        descTone={noMic ? 'attention' : undefined}
        control={
          <>
            <KeyCell keys={combo ? capsOf(hotkeyText(combo)) : undefined} recording={recording} />
            <Btn size="sm" loading={recording} disabled={ro || !caps.hotkeys} disabledReason={t('voice.noHotkeys')} onClick={() => void rec.record('hk_ptt', label)}>
              {t('voice.change')}
            </Btn>
          </>
        }
      />
      {perms
        .filter((p) => GUIDE_PERMS.includes(p.kind) && p.state !== 'unsupported')
        .map((p) => <PermissionRow key={p.kind} p={p} guide />)}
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
