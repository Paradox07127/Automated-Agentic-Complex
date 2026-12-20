import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import { AgentdCallError, post, testVoice } from '../../../bridge/agentd';
import { Btn, Field, StatusTag } from '../../../ui';
import { failure } from '../api';
import { useSettings } from '../ctx';
import { SERVICE_NAME } from '../servicesDraft';
import { SetRow } from '../SetRow';

/** A service test's `reason` → what its test row says; `own` names the reasons only that service gives, null for the rest. */
export function testFailure(reason: string | null | undefined, own: (reason: string) => string | null): string {
  if (reason === 'http_401') return i18next.t('settingsGroups:shared.testFail.badToken');
  const mine = reason ? own(reason) : null;
  if (mine) return mine;
  const status = /^http_(\d+)$/.exec(reason ?? '')?.[1];
  if (status) return i18next.t('settingsGroups:shared.testFail.httpStatus', { status });
  if (reason === 'unreachable' || reason === 'timeout') return i18next.t(`settingsGroups:shared.testFail.${reason}`);
  return i18next.t('settingsGroups:shared.testFail.other');
}

const VOICE_FAIL = ['invalid_url', 'bad_stream', 'no_voice'] as const;

/** POST /voice/test `reason` → what the test row says. */
export function voiceTestFailure(reason: string | null): string {
  return testFailure(reason, (r) => {
    const known = VOICE_FAIL.find((x) => x === r);
    return known ? i18next.t(`settingsGroups:voiceTest.${known}`) : null;
  });
}

/** 测试连接 of the voice provider in use, with `token` when one is on screen. `pending`: the card has a
 *  draft, so the running address is not the one shown; `waiting`: the interface shown runs only after a backend restart. */
function VoiceTestRow({ token, pending, waiting }: { token: string; pending: boolean; waiting: boolean }) {
  const { t } = useTranslation('settingsGroups');
  const { agentdOff, diag } = useSettings();
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  useEffect(() => setTest(null), [diag.voiceSource?.provider, diag.voiceTokenSet]);
  const runTest = async () => {
    setTesting(true);
    const typed = token.trim();
    try {
      const r = await testVoice(typed ? { token: typed } : {});
      setTest({ ok: r.ok, text: r.ok ? t('voiceTest.passed', { ms: String(r.first_audio_ms) }) : voiceTestFailure(r.reason) });
    } catch (e) {
      setTest({ ok: false, text: e instanceof AgentdCallError && e.code === 'no_tts' ? t('voiceTest.ttsOff') : failure(e).text });
    }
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
    />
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
  const apiKey = service === 'tts_openai';
  const what = apiKey ? 'API Key' : t('shared.token');

  const saveToken = () => {
    setSaving(true);
    void post<{ ok: true }>('/voice/token', service === 'tts' ? { token: token.trim() } : { token: token.trim(), service })
      .then(
        () => {
          setToken('');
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
        desc={diag.voiceTokenSet ? (apiKey ? t('ttsSecret.apiKey.saved') : t('ttsSecret.token.saved')) : apiKey ? t('ttsSecret.apiKey.stored') : t('ttsSecret.token.stored')}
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
      <VoiceTestRow token={token} pending={pending} waiting={waiting} />
    </>
  );
}
