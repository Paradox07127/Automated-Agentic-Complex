import { getBridge, type LookWindow } from '../bridge';
import { setQuiet } from '../bridge/agentd';
import { appNow } from '../bridge/clock';
import { bridgeFailure, explain } from '../domain/errorText';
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
  if (failed) return explain({ status: Number(failed[2]), code: failed[3] || null, body: { route: failed[1] } }).text;
  const why = LOOK_WHY.find((k) => k === detail);
  if (why === 'browser_unknown') return i18next.t('appCommon:look.browserUnknown');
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

export async function quietEnd(name: string) {
  try {
    await setQuiet(null);
    toast(i18next.t('surfaces:ring.receipt.quietEnd'));
  } catch (e) {
    toast(i18next.t('surfaces:ring.receipt.failed', { name, reason: explain(e).text }), { severity: 'danger' });
  }
}

export async function quiet() {
  try {
    await setQuiet(appNow() + 30 * 60_000);
    toast(i18next.t('shell:palette.quiet.done'));
  } catch (e) {
    toast(i18next.t('shell:palette.quiet.fail', { reason: explain(e).text }), { severity: 'danger', action: { label: i18next.t('common:actions.retry'), onClick: () => void quiet() } });
  }
}

export const failedOp = (name: string) => (e: unknown) =>
  toast(i18next.t('surfaces:ring.receipt.failed', { name, reason: explain(e).text }), { severity: 'danger' });

/** 协作 through the shell, which runs the first-start notice and the grant checks; `on`: it runs now, so this ends it. */
export const toggleLive = (on: boolean) =>
  getBridge().desktop.action('collaborate', on ? 'stop' : 'start').catch(failedOp(i18next.t(on ? 'surfaces:ring.stopShare' : 'surfaces:ring.collaborate')));
