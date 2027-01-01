// Why a service's test failed, in the words every page that runs the test shows.
import { ttsText } from '../../domain/voiceState';
import i18next from '../../i18n';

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
export const NO_API_VOICE = 'unsupported:no_api_voice';

export const voiceOwn: OwnFailure = (r) => {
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
