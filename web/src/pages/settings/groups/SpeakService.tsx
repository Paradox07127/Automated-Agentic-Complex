import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import { AgentdCallError, post, testVoice } from '../../../bridge/agentd';
import type { OkResponse } from '../../../bridge/agentd-routes.generated';
import { Btn, Fold, StatusTag } from '../../../ui';
import { ttsText } from '../../../domain/voiceState';
import { failure } from '../api';
import { useSettings } from '../ctx';
import { serviceName } from '../servicesDraft';
import { SetRow } from '../SetRow';
import groups from '../groups.module.css';
import { KeyEditor } from './ApiKey';
import styles from './Services.module.css';
import { useConnectionTest, type TestResult } from './useModelTest';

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

const VOICE_FAIL = ['bad_stream', 'no_voice'] as const;
const NO_API_VOICE = 'unsupported:no_api_voice';

const voiceOwn: OwnFailure = (r) => {
  const known = VOICE_FAIL.find((x) => x === r);
  if (r === 'unsupported:no_openai_voice') return i18next.t('settingsGroups:voiceTest.noOpenaiVoice');
  if (r === NO_API_VOICE) return i18next.t('settingsGroups:voiceTest.noApiVoice');
  if (r === 'invalid_token') return i18next.t('settingsGroups:shared.testFail.badToken');
  if (known) return i18next.t(`settingsGroups:voiceTest.${known}`);
  if (r === 'unreachable' || r === 'timeout' || r.startsWith('http_')) return null;
  const said = ttsText(r);
  return said === i18next.t('domain:voice.result.other') ? null : said;
};

/** POST /voice/test `reason` → what the test row says. */
export function voiceTestFailure(reason: string | null): string {
  return testFailure(reason, voiceOwn);
}

/** What a failed test of the OpenAI 兼容接口 says (text key, and `Note`), null when said as on any interface. `unvoiced`: agentd probed /v1/models instead of reading aloud. */
function openaiTestFailure(reason: string | null, keyGiven: boolean, unvoiced: boolean) {
  if (reason === 'unsupported:no_openai_voice') return 'noOpenaiVoice';
  if (reason === 'http_404' && unvoiced) return 'notOpenai';
  if (reason === 'secret_store_unavailable') return 'keyUnreadable';
  if (reason === 'http_401' || reason === 'http_403') return keyGiven ? 'keyRefused' : 'noKey';
  return null;
}

/** Tokens below which the character notes and tool descriptions no longer fit, so a local server cuts them off unasked. */
const ENOUGH_WINDOW = 16_384;

/** 测试连接 of a service: how its last test went beside `children`, its key. Under it what to do, the service's own words folded, and the
 *  window a local model's server holds the model with now. */
export function TestRow({ id, title, desc, testing, test, children }: { id: string; title?: string; desc?: string | undefined; testing: boolean; test: TestResult | null; children: ReactNode }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  return (
    <SetRow
      id={id}
      title={title ?? t('shared.testConnection')}
      desc={desc}
      control={
        <>
          {testing ? <StatusTag state="waiting" label={t('shared.testing')} /> : test && <StatusTag state={test.ok ? 'ok' : 'broken'} label={test.text} />}
          {children}
        </>
      }
    >
      {test?.note && <p className={styles.stateNote}>{test.note}</p>}
      {test?.raw && (
        <Fold label={t('common:actions.details')}>
          <p className={styles.stateNote}>{test.raw}</p>
        </Fold>
      )}
      {test?.served != null && (
        <p className={groups.note}>
          {t('model.servedWindow', { n: test.served })}
          {test.served < ENOUGH_WINDOW && <span className={groups.att}> {t('model.servedWindowSmall')}</span>}
        </p>
      )}
    </SetRow>
  );
}

/** 测试连接 of the voice provider, with `token` when one is on screen. `pending`: a draft hides the running address; `saves`: tokens saved here. */
function VoiceTestRow({ token, pending, apiKey, saves }: { token: string; pending: boolean; apiKey: boolean; saves: number }) {
  const { t } = useTranslation('settingsGroups');
  const { agentdOff, diag } = useSettings();
  // A test reply for the provider or token in use before is dropped.
  const { test, testing, runTest } = useConnectionTest(`${diag.voiceSource?.provider}\n${diag.voiceTokenSet}\n${saves}`, async () => {
    const typed = token.trim();
    try {
      const r = await testVoice(typed ? { token: typed } : {});
      if (r.ok) return { ok: true, text: t('voiceTest.passed', { ms: String(r.first_audio_ms) }) };
      const openai = apiKey ? openaiTestFailure(r.reason, typed !== '' || diag.voiceTokenSet, diag.voice?.reason === 'unsupported:no_openai_voice') : null;
      return openai ? { ok: false, text: t(`voiceTest.${openai}`), note: t(`voiceTest.${openai}Note`) } : { ok: false, text: voiceTestFailure(r.reason), note: r.reason === NO_API_VOICE ? t('voiceTest.noApiVoiceNote') : testFailureNote(r.reason, voiceOwn) };
    } catch (e) {
      return { ok: false, text: e instanceof AgentdCallError && e.code === 'no_tts' ? t('voiceTest.ttsOff') : failure(e).text };
    }
  }, (reason) => reason);
  return (
    <TestRow id="ttsTest" testing={testing} test={test}>
      <Btn loading={testing} disabled={agentdOff || pending} disabledReason={agentdOff ? t('shared.agentdOff') : t('shared.pendingSave')} onClick={() => void runTest()}>
        {t('shared.test')}
      </Btn>
    </TestRow>
  );
}

/** A voice interface's token and test: the token is never read back; both act on the running address, so they wait while the card has a draft. */
export function TtsSecretRows({ pending, service }: { pending: boolean; service: 'tts_api' | 'tts_openai' | 'tts_breeze' }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { agentdOff, diag, reload } = useSettings();
  const [token, setToken] = useState('');
  const [saves, setSaves] = useState(0);
  const apiKey = service === 'tts_openai';
  const kind = apiKey ? 'apiKey' : 'token';
  const what = apiKey ? 'API Key' : t('shared.token');

  return (
    <>
      <SetRow
        id="ttsToken"
        title={what}
        desc={t(`ttsSecret.${kind}.stored`)}
        info={t(`ttsSecret.${kind}.info`, { service: serviceName(service) })}
        control={
          <KeyEditor
            kind={kind}
            label={what}
            name={serviceName(service)}
            // diag reads the running interface's token, which is not this one's while it waits for 应用.
            saved={diag.voiceTokenSet && !pending}
            locked={agentdOff || pending}
            offReason={agentdOff ? t('shared.agentdOff') : t('shared.pendingSave')}
            removeNote={t('token.removeNote')}
            onType={setToken}
            update={async (typed) => {
              await post<OkResponse>('/voice/token', { token: typed ?? '', service });
              setSaves((n) => n + 1);
              reload('diag');
            }}
          />
        }
      />
      <VoiceTestRow token={token} pending={pending} apiKey={apiKey} saves={saves} />
    </>
  );
}
