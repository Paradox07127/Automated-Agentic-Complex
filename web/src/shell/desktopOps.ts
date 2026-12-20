import { useMemo } from 'react';
import { create } from 'zustand';
import { getBridge } from '../bridge';
import { serverFaultText } from '../domain/errorText';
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

/** agentd's /look refusals (`blocked` reason, or the error code at the end of a `failed` detail). */
const LOOK_WHY = ['secure_input', 'blacklisted', 'paused', 'vision_off', 'no_focus', 'daily_cap', 'hourly_cap', 'min_interval'] as const;

const codeOf = (e: unknown) => (e as { code?: string } | null)?.code;
const detailOf = (e: unknown) => (e as { detail?: string } | null)?.detail ?? '';

function lookWhy(e: unknown): string {
  const code = codeOf(e);
  if (code === 'offline') return i18next.t('shell:agentdOffline');
  // A `failed` detail reads `POST /look status <status> <code>`.
  const failed = code === 'failed' ? /^(\S+ \S+) status (\d+) (\S*)$/.exec(detailOf(e)) : null;
  const fault = failed && serverFaultText({ status: Number(failed[2]), code: failed[3], body: { route: failed[1] } });
  if (fault) return fault;
  const key = code === 'blocked' ? detailOf(e) : detailOf(e).split(' ').pop() ?? '';
  const why = LOOK_WHY.find((k) => k === key);
  return why ? i18next.t(`shell:desktop.lookWhy.${why}`) : i18next.t('shell:desktop.notAccepted');
}

async function runOp(op: DesktopOp, call: () => Promise<unknown>, done: string, fail: (e: unknown) => string) {
  try {
    await call();
    toast(done);
  } catch (e) {
    const code = codeOf(e);
    if (code === 'not_implemented' || code === 'op_not_allowed') {
      useOff.setState({ [op]: true });
      toast(desktopOff(), { severity: 'danger' });
    } else toast(fail(e), { severity: 'danger' });
  }
}

export const look = () =>
  runOp('look', () => getBridge().app.look(), i18next.t('shell:desktop.look.done'), (e) => i18next.t('shell:desktop.look.fail', { reason: lookWhy(e) }));

export const openQuickInput = () =>
  runOp('quickInput', () => getBridge().app.openQuickInput(), i18next.t('shell:desktop.quickInput.done'), () => i18next.t('shell:desktop.quickInput.fail'));

export const stopSpeech = () =>
  runOp('stopSpeech', () => getBridge().avatar.stopSpeech(), i18next.t('shell:desktop.stopSpeech.done'), (e) =>
    i18next.t('shell:desktop.stopSpeech.fail', {
      reason: codeOf(e) === 'failed' ? i18next.t('shell:desktop.stopSpeech.notConnected') : i18next.t('shell:desktop.stopSpeech.notResponding'),
    }));
