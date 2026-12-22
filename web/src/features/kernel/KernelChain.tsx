import { useTranslation } from 'react-i18next';
import { type RuntimeInfo } from '../../domain';
import i18next from '../../i18n';
import { NodeChain, type ChainNode } from '../../charts';
import { Btn } from '../../ui';
import { pathParts } from '../../../../protocol/ui-bridge/values.mts';
import styles from './KernelChain.module.css';

/** 内核就绪链：已安装 → 入口可用 → 已登录；版本仅供诊断，工具边界在实际执行时核验。 */
export interface KernelChainProps {
  /** 当前内核 */
  runtime: RuntimeInfo;
  /** 可改用的已登录内核 */
  alternative?: RuntimeInfo | null;
  /** 复制恢复命令 */
  onCopy?: (command: string) => void;
  /** 在终端运行（经原生桥） */
  onRunInTerminal?: (command: string) => void;
  /** 改用另一个内核 */
  onSwitch?: (id: string) => void;
}

const STEPS = ['installed', 'entry', 'signedIn'] as const;

/** Index of the first missing step, or -1 when the kernel is ready. A backend without login (authenticated null) never breaks there. */
export function kernelBreak(r: RuntimeInfo): number {
  // Pi ships with the app and ACP is available when agentd finds an agent or a launcher; neither has a CLI path.
  const installed = r.id === 'pi' || r.id === 'acp' ? r.available === true : !!r.path;
  return [installed, r.entry_supported && r.available !== false, r.authenticated !== false].indexOf(false);
}

/** Nodes up to the break are done, the break is ✕, everything after it is unreachable. */
export function kernelNodes(r: RuntimeInfo): ChainNode[] {
  const bi = kernelBreak(r);
  const subs = [
    r.path
      ? pathParts(r.path).slice(-2).join('/')
      : r.pending ? i18next.t('settings:runtimeError.runtime_discovery_pending')
      : i18next.t(r.id === 'pi' && r.available ? 'features:kernel.builtinSdk' : r.id === 'acp' && r.available ? 'features:kernel.detected' : 'features:kernel.notDetected'),
    r.version ?? '—',
    i18next.t(r.authenticated == null ? 'features:kernel.noLogin' : r.authenticated ? 'features:kernel.signedIn' : 'features:kernel.notSignedIn'),
  ];
  return STEPS.map((step, i) => {
    const label = i18next.t(`features:kernel.steps.${step}`);
    const state = bi < 0 || i < bi ? 'done' : i === bi ? 'broken' : 'unreachable';
    return { label, state, sub: state === 'unreachable' ? i18next.t('features:kernel.unreachable') : subs[i], tip: `${label} │ ${subs[i]}` };
  });
}

/** The fix for a broken chain: the login command when it stops at sign-in and agentd has one, else the reason key; null when ready or not looked for yet. */
export function kernelFix(r: RuntimeInfo): { cmd: string | null; reason: 'notInstalled' | 'noEntry' | 'noLoginCommand' } | null {
  const bi = kernelBreak(r);
  if (bi < 0 || r.pending) return null;
  return { cmd: bi === 2 ? (r.login_command ?? null) : null, reason: bi === 2 ? 'noLoginCommand' : bi === 0 ? 'notInstalled' : 'noEntry' };
}

export function KernelChain({ runtime, alternative = null, onCopy, onRunInTerminal, onSwitch }: KernelChainProps) {
  const { t } = useTranslation(['features', 'common']);
  const fix = kernelFix(runtime);
  const cmd = fix?.cmd ?? null;
  return (
    <div data-stub="KernelChain" className={styles.root} aria-label={t('kernel.label', { name: runtime.name })}>
      <NodeChain nodes={kernelNodes(runtime)} label={t('kernel.label', { name: runtime.name })} />
      {fix && (
        <div className={styles.fix}>
          {cmd ? (
            <>
              <span className={styles.lead}>{t('kernel.runLead')}</span>
              <code className={styles.cmd}>{cmd}</code>
              <Btn size="sm" variant="ghost" icon="copy" onClick={() => onCopy?.(cmd)}>
                {t('common:actions.copy')}
              </Btn>
              <Btn size="sm" variant="ghost" icon="ext" onClick={() => onRunInTerminal?.(cmd)}>
                {t('kernel.runInTerminal')}
              </Btn>
            </>
          ) : (
            <span className={styles.reason}>{t(`kernel.reason.${fix.reason}`)}</span>
          )}
          {alternative && (
            <Btn size="sm" variant="text" onClick={() => onSwitch?.(alternative.id)}>
              {t('kernel.switchTo', { name: alternative.name })}
            </Btn>
          )}
        </div>
      )}
    </div>
  );
}
