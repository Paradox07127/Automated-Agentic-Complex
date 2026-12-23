import { getBridge, type LookWindow } from '../bridge';
import { browserUnknownText } from '../bridge/platformText';
import { bridgeFailure, failureText } from '../domain/errorText';
import i18next from '../i18n';
import { toast } from './toast';

/** The shell's own refusals of 屏幕识读 (a `blocked` detail). */
const LOOK_WHY = ['secure_input', 'no_focus', 'blacklisted', 'incognito', 'browser_unknown', 'browser', 'ax_permission', 'paused'] as const;

function lookWhy(e: unknown): string {
  const { code, detail } = bridgeFailure(e);
  // The shell names its own lack of 屏幕识读 in the detail; an empty one is agentd gone.
  if (code === 'offline') return detail || i18next.t('shell:agentdOffline');
  // An `op_failed` detail reads `POST /say status <status> <code>`.
  const failed = code === 'op_failed' ? /^(\S+ \S+) status (\d+) (\S*)$/.exec(detail ?? '') : null;
  if (failed) return failureText({ status: Number(failed[2]), code: failed[3] || null, body: { route: failed[1] } }).text;
  const why = LOOK_WHY.find((k) => k === detail);
  if (why === 'browser_unknown') return browserUnknownText();
  return why ? i18next.t(`appCommon:look.why.${why}`) : i18next.t('shell:desktop.notAccepted');
}

async function runOp<T>(call: () => Promise<T>, done: string | ((r: T) => string), fail: (e: unknown) => string) {
  try {
    const r = await call();
    toast(typeof done === 'string' ? done : done(r));
  } catch (e) {
    toast(fail(e), { severity: 'danger' });
  }
}

export const look = () =>
  runOp(() => getBridge().app.look(), (r) => i18next.t('appCommon:stack.lookReceipt', { title: r.title }), (e) =>
    i18next.t('appCommon:look.fail', { reason: lookWhy(e) }));

/** The window a line that reads the screen names to agentd, or why none may be read. */
export const lookTarget = (): Promise<{ window: LookWindow } | { why: string }> =>
  getBridge().app.lookTarget().then((window) => ({ window }), (e: unknown) => ({ why: lookWhy(e) }));

export const openQuickInput = () =>
  runOp(() => getBridge().app.openQuickInput(), i18next.t('shell:desktop.quickInput.done'), () => i18next.t('shell:desktop.quickInput.fail'));

export const stopSpeech = () =>
  runOp(() => getBridge().avatar.stopSpeech(), i18next.t('shell:desktop.stopSpeech.done'), (e) =>
    i18next.t('shell:desktop.stopSpeech.fail', {
      reason: bridgeFailure(e).code === 'failed' ? i18next.t('shell:desktop.stopSpeech.notConnected') : i18next.t('shell:desktop.stopSpeech.notResponding'),
    }));
