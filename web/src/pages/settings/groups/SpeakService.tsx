import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import { AgentdCallError, post, testVoice } from '../../../bridge/agentd';
import type { OkResponse } from '../../../bridge/agentd-routes.generated';
import { Btn, Field, StatusTag } from '../../../ui';
import { failure } from '../api';
import { useSettings } from '../ctx';
import { SERVICE_NAME } from '../servicesDraft';
import { SetRow } from '../SetRow';
import styles from './Services.module.css';

type OwnFailure = (reason: string) => string | null;

/** What the test row says for `reason`, null when no rule names it. */
function namedFailure(reason: string | null | undefined, own: OwnFailure): string | null {
  if (reason === 'http_401') return i18next.t('settingsGroups:shared.testFail.badToken');
  const mine = reason ? own(reason) : null;
  if (mine) return mine;
  const status = /^http_(\d+)$/.exec(reason ?? '')?.[1];
  if (status) return i18next.t('settingsGroups:shared.testFail.httpStatus', { status });
  if (reason === 'unreachable' || reason === 'timeout') return i18next.t(`settingsGroups:shared.testFail.${reason}`);
  return null;
}

/** A service test's `reason` → what its test row says; `own` names the reasons only that service gives, null for the rest. */
export function testFailure(reason: string | null | undefined, own: OwnFailure): string {
  return namedFailure(reason, own) ?? i18next.t('settingsGroups:shared.testFail.other');
}

/** Why a test failed and what to do, for the note under its row when the tag alone does not say; the tag never wraps. `own` as testFailure's. */
export function testFailureNote(reason: string | null | undefined, own: OwnFailure = () => null): string | undefined {
  if (reason === 'unreachable') return i18next.t('settingsGroups:shared.testFailNote.unreachable');
  return namedFailure(reason, own) ? undefined : i18next.t('settingsGroups:shared.testFailNote.other');
}

const VOICE_FAIL = ['invalid_url', 'bad_stream', 'no_voice'] as const;

const voiceOwn: OwnFailure = (r) => {
  const known = VOICE_FAIL.find((x) => x === r);
  if (r === 'unsupported:no_openai_voice') return i18next.t('settingsGroups:voiceTest.noOpenaiVoice');
  return known ? i18next.t(`settingsGroups:voiceTest.${known}`) : null;
};

/** POST /voice/test `reason` → what the test row says. */
export function voiceTestFailure(reason: string | null): string {
  return testFailure(reason, voiceOwn);
}

/** What a failed test of the OpenAI 兼容接口 says: its tag and the note under it; null for a reason said as on any interface.
 *  `unvoiced`: no voice of hers there, so agentd probed /v1/models instead of reading aloud. */
function openaiTestFailure(reason: string | null, keyGiven: boolean, unvoiced: boolean): { text: string; note: string } | null {
  if (reason === 'unsupported:no_openai_voice') return { text: i18next.t('settingsGroups:voiceTest.noOpenaiVoice'), note: i18next.t('settingsGroups:voiceTest.noOpenaiVoiceNote') };
  if (reason === 'http_404' && unvoiced) return { text: i18next.t('settingsGroups:voiceTest.notOpenai'), note: i18next.t('settingsGroups:voiceTest.notOpenaiNote') };
  if (reason === 'secret_store_unavailable') return { text: i18next.t('settingsGroups:voiceTest.keyUnreadable'), note: i18next.t('settingsGroups:voiceTest.keyUnreadableNote') };
  if (reason !== 'http_401' && reason !== 'http_403') return null;
  return keyGiven
    ? { text: i18next.t('settingsGroups:voiceTest.keyRefused'), note: i18next.t('settingsGroups:voiceTest.keyRefusedNote') }
    : { text: i18next.t('settingsGroups:voiceTest.noKey'), note: i18next.t('settingsGroups:voiceTest.noKeyNote') };
}

/** 测试连接 of the voice provider in use, with `token` when one is on screen. `pending`: the card or the interface has a
 *  draft, so the running address is not the one shown; `waiting`: the interface shown runs only after a backend restart;
 *  `apiKey`: the OpenAI 兼容接口's, which agentd tests by its address and key while her voice there is not chosen;
 *  `saves`: tokens saved on this card, as `voiceTokenSet` stays true when one replaces another. */
function VoiceTestRow({ token, pending, waiting, apiKey, saves }: { token: string; pending: boolean; waiting: boolean; apiKey: boolean; saves: number }) {
  const { t } = useTranslation('settingsGroups');
  const { agentdOff, diag } = useSettings();
  const [test, setTest] = useState<{ ok: boolean; text: string; note?: string | undefined } | null>(null);
  const [testing, setTesting] = useState(false);
  // A test reply for the provider or token in use before is dropped.
  const inUse = `${diag.voiceSource?.provider}\n${diag.voiceTokenSet}\n${saves}`;
  const testedFor = useRef(inUse);
  useEffect(() => {
    testedFor.current = inUse;
    setTest(null);
  }, [inUse]);
  const runTest = async () => {
    const asked = inUse;
    setTesting(true);
    setTest(null);
    const typed = token.trim();
    let result: NonNullable<typeof test>;
    try {
      const r = await testVoice(typed ? { token: typed } : {});
      const openai = apiKey && !r.ok ? openaiTestFailure(r.reason, typed !== '' || diag.voiceTokenSet, diag.voice?.reason === 'unsupported:no_openai_voice') : null;
      result = r.ok ? { ok: true, text: t('voiceTest.passed', { ms: String(r.first_audio_ms) }) } : openai ? { ok: false, ...openai } : { ok: false, text: voiceTestFailure(r.reason), note: testFailureNote(r.reason, voiceOwn) };
    } catch (e) {
      result = { ok: false, text: e instanceof AgentdCallError && e.code === 'no_tts' ? t('voiceTest.ttsOff') : failure(e).text };
    }
    if (testedFor.current === asked) setTest(result);
    setTesting(false);
  };
  return (
    <SetRow
      id="ttsTest"
      title={t('shared.testConnection')}
      control={
        <>
          {waiting ? (
            <StatusTag state="waiting" label={t('shared.restartToApply')} />
          ) : (
            <>
              {test && <StatusTag state={test.ok ? 'ok' : 'broken'} label={test.text} />}
              <Btn loading={testing} disabled={agentdOff || pending} disabledReason={agentdOff ? t('shared.agentdOff') : t('shared.pendingApply')} onClick={() => void runTest()}>
                {t('shared.test')}
              </Btn>
            </>
          )}
        </>
      }
    >
      {!waiting && test?.note ? <p className={styles.stateNote}>{test.note}</p> : null}
    </SetRow>
  );
}

/**
 * A voice interface's token (the OpenAI one's API Key) and test: the token goes to agentd and is never read back; the test may
 * try the one on screen. Both act on the running address, so they wait while the card has a draft.
 */
export function TtsSecretRows({ pending, waiting, service }: { pending: boolean; waiting: boolean; service: 'tts' | 'tts_api' | 'tts_openai' | 'tts_breeze' }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, agentdOff, diag, reload } = useSettings();
  const [token, setToken] = useState('');
  const [saving, setSaving] = useState(false);
  const [saves, setSaves] = useState(0);
  const apiKey = service === 'tts_openai';
  const what = apiKey ? 'API Key' : t('shared.token');

  const saveToken = () => {
    setSaving(true);
    void post<OkResponse>('/voice/token', service === 'tts' ? { token: token.trim() } : { token: token.trim(), service })
      .then(
        () => {
          setToken('');
          setSaves((n) => n + 1);
          reload('diag');
          model.notify({ message: apiKey ? t('ttsSecret.apiKey.saved') : t('ttsSecret.token.saved'), severity: 'success' });
        },
        (e) => model.notify({ message: apiKey ? t('ttsSecret.apiKey.saveFailed', { error: failure(e).text }) : t('ttsSecret.token.saveFailed', { error: failure(e).text }), severity: 'danger', persistent: true }),
      )
      .finally(() => setSaving(false));
  };

  return (
    <>
      <SetRow
        id="ttsToken"
        title={what}
        // diag reads the running interface's token, which is not this one's while it waits for 应用 or the restart.
        desc={diag.voiceTokenSet && !waiting && !pending ?(apiKey ? t('ttsSecret.apiKey.saved') : t('ttsSecret.token.saved')) : apiKey ? t('ttsSecret.apiKey.stored') : t('ttsSecret.token.stored')}
        info={apiKey ? t('ttsSecret.apiKey.info', { service: SERVICE_NAME[service] }) : t('ttsSecret.token.info', { service: SERVICE_NAME[service] })}
        control={
          <>
            <Field type="password" label={what} placeholder={apiKey ? t('ttsSecret.apiKey.paste') : t('shared.pasteToken')} value={token} disabled={agentdOff || saving} onChange={setToken} />
            <Btn loading={saving} disabled={agentdOff || !token.trim() || pending} disabledReason={pending ? t('shared.pendingApply') : undefined} onClick={saveToken}>
              {t('common:actions.save')}
            </Btn>
          </>
        }
      />
      <VoiceTestRow token={token} pending={pending} waiting={waiting} apiKey={apiKey} saves={saves} />
    </>
  );
}
