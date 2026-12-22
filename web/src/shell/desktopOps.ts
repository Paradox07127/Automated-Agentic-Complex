import { useMemo } from 'react';
import { create } from 'zustand';
import { getBridge, type LookWindow } from '../bridge';
import { browserUnknownText } from '../bridge/platformText';
import { failureText } from '../domain/errorText';
import i18next from '../i18n';
import { toast } from './toast';

/** 屏幕识读, 快速输入 and 停止说话: native ops with no capability bit, so the first not_implemented / op_not_allowed turns the entry off. */
export type DesktopOp = 'look' | 'quickInput' | 'stopSpeech';

const desktopOff = () => i18next.t('shell:desktop.unsupported');

const useOff = create<Partial<Record<DesktopOp, true>>>(() => ({}));

/** Why each op is off on this shell; absent while it may work. The same object until an op turns off or the language changes. */
export const useDesktopOff = (): Partial<Record<DesktopOp, string>> => {
  const off = useOff();
  const why = desktopOff();
  return useMemo(() => Object.fromEntries(Object.keys(off).map((op) => [op, why])), [off, why]);
};

/** The shell's own refusals of 屏幕识读 (a `blocked` detail). */
const LOOK_WHY = ['secure_input', 'no_focus', 'blacklisted', 'incognito', 'browser_unknown', 'browser', 'ax_permission', 'paused'] as const;

const codeOf = (e: unknown) => (e as { code?: string } | null)?.code;
const detailOf = (e: unknown) => (e as { detail?: string } | null)?.detail ?? '';

function lookWhy(e: unknown): string {
  const code = codeOf(e);
  // The shell names its own lack of 屏幕识读 in the detail; an empty one is agentd gone.
  if (code === 'offline') return detailOf(e) || i18next.t('shell:agentdOffline');
  // A `failed` detail reads `POST /say status <status> <code>`.
  const failed = code === 'failed' ? /^(\S+ \S+) status (\d+) (\S*)$/.exec(detailOf(e)) : null;
  if (failed) return failureText({ status: Number(failed[2]), code: failed[3] || null, body: { route: failed[1] } }).text;
  const why = LOOK_WHY.find((k) => k === detailOf(e));
  if (why === 'browser_unknown') return browserUnknownText();
  return why ? i18next.t(`appCommon:look.why.${why}`) : i18next.t('shell:desktop.notAccepted');
}

async function runOp<T>(op: DesktopOp, call: () => Promise<T>, done: string | ((r: T) => string), fail: (e: unknown) => string) {
  try {
    const r = await call();
    toast(typeof done === 'string' ? done : done(r));
  } catch (e) {
    const code = codeOf(e);
    if (code === 'not_implemented' || code === 'op_not_allowed') {
      useOff.setState({ [op]: true });
      toast(desktopOff(), { severity: 'danger' });
    } else toast(fail(e), { severity: 'danger' });
  }
}

export const look = () =>
  runOp('look', () => getBridge().app.look(), (r) => i18next.t('appCommon:stack.lookReceipt', { title: r.title }), (e) =>
    i18next.t('appCommon:look.fail', { reason: lookWhy(e) }));

/** The window a line that reads the screen names to agentd, or why none may be read. */
export const lookTarget = (): Promise<{ window: LookWindow } | { why: string }> =>
  getBridge().app.lookTarget().then((window) => ({ window }), (e: unknown) => ({ why: lookWhy(e) }));

export const openQuickInput = () =>
  runOp('quickInput', () => getBridge().app.openQuickInput(), i18next.t('shell:desktop.quickInput.done'), () => i18next.t('shell:desktop.quickInput.fail'));

export const stopSpeech = () =>
  runOp('stopSpeech', () => getBridge().avatar.stopSpeech(), i18next.t('shell:desktop.stopSpeech.done'), (e) =>
    i18next.t('shell:desktop.stopSpeech.fail', {
      reason: codeOf(e) === 'failed' ? i18next.t('shell:desktop.stopSpeech.notConnected') : i18next.t('shell:desktop.stopSpeech.notResponding'),
    }));
