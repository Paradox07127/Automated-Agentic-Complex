import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import errors from '../../../../protocol/errors/errors.json' with { type: 'json' };
import type { FailureActionId, FailureTable } from '../../../../protocol/errors/errors.generated.ts';
import { getBridge } from '../../bridge';
import { tKey } from '../../i18n';
import { testVoice } from '../../bridge/agentd';
import { failureEntry } from '../../domain/errorText';
import { failure, testModels } from '../../pages/settings/api';
import { modelTestText } from '../../pages/settings/fields';
import { navigate, type NavTarget } from '../../shell/nav';
import { toast } from '../../shell/toast';
import { Btn } from '../../ui';
import { APP_OPS, type Outcome } from './appOps';
import styles from './FixCard.module.css';

const ACTIONS = (errors as FailureTable).actions;

/** What a code the table lacks offers. */
const UNKNOWN: readonly FailureActionId[] = ['copy_diagnostics'];

/** Each `op` target of the table, run the way the page that owns it runs it; the outcome is the toast it shows. */
export const OPS: Readonly<Record<string, () => Promise<Outcome>>> = {
  ...APP_OPS,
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

interface FixActionsProps {
  /** 失败码；码表里没有时只给「复制诊断信息」 */
  code: string;
  /** 所在处已有同样作用的按钮时不再放的修法 */
  omit?: readonly FailureActionId[];
  /** nav 修法跳转前调用，比如关掉盖在页面上的抽屉 */
  onNav?: (() => void) | undefined;
  /** 给了就用这些修法代替码表里这个码的（角色在「让角色看看」里挑的） */
  ids?: readonly FailureActionId[];
}

/** 修法按钮行：码表里这个码的 actions，nav 跳转，op 执行时转圈、完成后 toast。 */
export function FixActions({ code, omit = [], onNav, ids: given }: FixActionsProps) {
  const { t } = useTranslation('features');
  const [busy, setBusy] = useState<FailureActionId | null>(null);
  const ids = (given ?? failureEntry(code)?.actions ?? UNKNOWN).filter((id) => !omit.includes(id));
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
