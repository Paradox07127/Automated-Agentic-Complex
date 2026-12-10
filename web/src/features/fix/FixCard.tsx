import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import errors from '../../../../protocol/errors/errors.json' with { type: 'json' };
import type { FailureActionId, FailureTable } from '../../../../protocol/errors/errors.generated.ts';
import { getBridge } from '../../bridge';
import { tKey } from '../../i18n';
import { testVoice } from '../../bridge/agentd';
import { failureEntry, failureWords } from '../../domain/errorText';
import { failure, testModels } from '../../pages/settings/api';
import { modelTestText } from '../../pages/settings/fields';
import { navigate, type NavTarget } from '../../shell/nav';
import { toast, type ToastOptions } from '../../shell/toast';
import { Btn, Fold } from '../../ui';
import styles from './FixCard.module.css';

const ACTIONS = (errors as FailureTable).actions;

/** What a code the table lacks offers. */
const UNKNOWN: readonly FailureActionId[] = ['copy_diagnostics'];

type Outcome = ToastOptions & { message: string };

/** Each `op` target of the table, run the way the page that owns it runs it; the outcome is the toast it shows. */
export const OPS: Readonly<Record<string, () => Promise<Outcome>>> = {
  'app.action copy_diagnostics': () =>
    getBridge().app.action('copy_diagnostics').then(
      () => ({ message: tKey('features:fix.copied') }),
      () => ({ message: tKey('features:fix.copyUnsupported'), severity: 'warning' }),
    ),
  'app.action reveal_logs': () =>
    getBridge().app.action('reveal_logs').then(
      () => ({ message: tKey('features:fix.logsOpened') }),
      () => ({ message: tKey('features:fix.logsUnsupported'), severity: 'warning' }),
    ),
  'supervisor.restart agentd': () =>
    getBridge().supervisor.restart('agentd').then(
      () => ({ message: tKey('features:fix.restarting'), severity: 'success' }),
      () => ({ message: tKey('features:fix.restartFailed'), severity: 'danger', persistent: true }),
    ),
  'POST /voice/test': () =>
    testVoice({}).then(
      (r) => (r.ok ? { message: tKey('features:fix.voicePassed', { ms: r.first_audio_ms }), severity: 'success' } : { message: tKey('features:fix.voiceFailed'), severity: 'danger' }),
      (e: unknown) => ({ message: tKey('features:fix.voiceFailedWhy', { why: failure(e).text }), severity: 'danger' }),
    ),
  'POST /model/test': () =>
    testModels().then(
      (r) => ({ message: tKey(r.ok ? 'features:fix.modelPassed' : 'features:fix.modelFailed', { detail: modelTestText(r) }), severity: r.ok ? 'success' : 'danger' }),
      (e: unknown) => ({ message: tKey('features:fix.modelFailedWhy', { why: failure(e).text }), severity: 'danger' }),
    ),
};

/** What ErrorNotice already offers beside its reason: 打开日志 and, in its fold, 复制诊断信息. */
export const NOTICE_OFFERS: readonly FailureActionId[] = ['reveal_logs', 'copy_diagnostics'];

export interface FixActionsProps {
  /** 失败码；码表里没有时只给「复制诊断信息」 */
  code: string;
  /** 所在处已有同样作用的按钮时不再放的修法 */
  omit?: readonly FailureActionId[];
  /** nav 修法跳转前调用，比如关掉盖在页面上的抽屉 */
  onNav?: () => void;
}

/** 修法按钮行：码表里这个码的 actions，nav 跳转，op 执行时转圈、完成后 toast。 */
export function FixActions({ code, omit = [], onNav }: FixActionsProps) {
  const { t } = useTranslation('features');
  const [busy, setBusy] = useState<FailureActionId | null>(null);
  const ids = (failureEntry(code)?.actions ?? UNKNOWN).filter((id) => !omit.includes(id));
  if (ids.length === 0) return null;
  const run = (id: FailureActionId) => {
    const a = ACTIONS[id];
    if (a.kind === 'nav') {
      onNav?.();
      return navigate(a.target as NavTarget);
    }
    setBusy(id);
    void OPS[a.target]!().then(({ message, ...opts }) => {
      setBusy(null);
      toast(message, opts);
    });
  };
  return (
    <span className={styles.acts} data-stub="FixActions" data-code={code}>
      {ids.map((id) => (
        <Btn key={id} size="sm" go={ACTIONS[id].kind === 'nav'} loading={busy === id} onClick={() => run(id)}>
          {t(`fix.actions.${id}`)}
        </Btn>
      ))}
    </span>
  );
}

export interface FixCardProps {
  /** 失败码，取自共用错误码表 */
  code: string;
  /** 排障用的原文，折叠显示 */
  detail?: string;
  /** nav 修法跳转前调用 */
  onNav?: () => void;
}

/** 修复卡：原因、下一步和修法按钮；码表里没有的码说通用的话，码和原文折叠在「详情」里。 */
export function FixCard({ code, detail, onNav }: FixCardProps) {
  const { t } = useTranslation('common');
  const w = failureWords({ code, detail });
  const raw = [w.code, detail].filter(Boolean).join('\n');
  return (
    <div className={styles.card} data-stub="FixCard" data-code={code}>
      <p className={styles.reason}>{w.reason}</p>
      {w.next && <p className={styles.next}>{w.next}</p>}
      <FixActions code={code} onNav={onNav} />
      {raw && (
        <Fold label={t('actions.details')}>
          <pre className={styles.raw} data-selectable="">
            {raw}
          </pre>
        </Fold>
      )}
    </div>
  );
}

export const FixCardDemos: Array<{ name: string; props: FixCardProps }> = [
  { name: 'nav', props: { code: 'auth_expired' } },
  { name: 'ops', props: { code: 'internal_error', detail: 'POST /chat/say: KeyError: conversation' } },
  { name: 'unknown', props: { code: 'bundle_mismatch', detail: 'Bundle hash does not match' } },
];
