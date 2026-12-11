import { useTranslation } from 'react-i18next';
import { type RuntimeInfo } from '../../../domain';
import { codeText } from '../../../domain/errorText';
import { KernelChain, kernelBreak } from '../../../features/kernel';
import { Btn, Fold, Pill } from '../../../ui';
import { StatusLamp } from '../../../ui/game';
import { useSettings } from '../ctx';
import { RUNTIME_ERROR, RUNTIME_ERROR_UNKNOWN, type RuntimeError } from '../../../domain/runtimeError';
import { labelOf, pluginOffText } from '../registry';
import { Slab } from '../Slab';
import i18next from '../../../i18n';
import { useKernelActions } from '../useKernelActions';
import styles from '../groups.module.css';

const BREAK = ['noExecutable', 'noProtocol', 'notSignedIn'] as const;
/** What stops a kernel at kernelBreak's step; undefined for a step without a name. */
export const breakLabel = (i: number): string | undefined => {
  const step = BREAK[i];
  return step && i18next.t(`settingsGroups:kernelCard.break.${step}`);
};

/** Codes the discovery chain below the card explains and fixes. */
const DISCOVERY_CODES: ReadonlySet<string> = new Set(['native_login_required', 'runtime_protocol_unavailable', 'runtime_version_not_verified', 'local_runtime_missing', 'runtime_missing']);

/** What the kernel can do as agentd reports it (`capabilities.features`): wired ones as chips, lit while switched on. */
const FEATURE = [
  'domain_tools',
  'memory_write_and_journal',
  'automatic_memory_observation_proactive',
  'goal_and_job_interaction',
  'parallel_background_tasks',
  'clarification_and_approval',
  'native_shell',
  'native_resume',
  'native_computer_use',
] as const;

type Feature = { implemented?: boolean; enabled?: boolean };

export const usable = (r: RuntimeInfo) => r.available !== false;
export const readyOf = (r: RuntimeInfo) => kernelBreak(r) < 0;

/** The current kernel's card: name, ready or why not with its fix, 重新检测, and what she can do through it folded; version, source
 *  and sign-in are the kernel table's. */
export function KernelCard({ cur, altOf, onSwitch }: { cur: RuntimeInfo; altOf: (r: RuntimeInfo) => RuntimeInfo | null; onSwitch: (id: string) => void }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, agentdOff, runtime, runtimeChecking, goRow } = useSettings();
  const k = useKernelActions();
  const features = ((runtime!.wire.capabilities as { features?: Record<string, Feature> } | undefined)?.features ?? {}) as Record<string, Feature>;
  // `ready` and `error` describe the saved backend; a kernel just switched to is judged by its own discovery row.
  const saved = cur.id === runtime!.selected;
  const ready = saved ? runtime!.ready : readyOf(cur);
  // agentd's own code wins over the discovery row, which knows nothing of keys, Pi or the runtime settings file.
  const code = !ready && saved ? runtime!.error : null;
  // plugin_off: a restart is due while the kernel's plug-ins are saved on (Pi needs light_ai, the others harness_bridge too); else the switch is off.
  const pluginsSaved = model.vals['plugins.light_ai'] === true && (cur.id === 'pi' || model.vals['plugins.harness_bridge'] === true);
  const switchedOff: RuntimeError = { label: pluginOffText('light_ai'), fix: { row: 'plugins.light_ai', action: t('common:actions.turnOnInSettings') } };
  const reason: RuntimeError | null = ready ? null
    : code === 'plugin_off' && !pluginsSaved ? switchedOff
    : code ? (RUNTIME_ERROR[code] ?? RUNTIME_ERROR_UNKNOWN) : { label: breakLabel(kernelBreak(cur)) || t('shared.unknownReason') };
  const chain = !readyOf(cur) && (!code || DISCOVERY_CODES.has(code));
  const computerUse = model.value('plugins.computer_use') === true;
  const shown = FEATURE.filter((key) => features[key]?.implemented);
  return (
    <Slab id="kcur" variant="plate" label={t('kernelCard.current')}>
      <div className={styles.kcard}>
        <span className={styles.big}>{cur.name}</span>
        <span className={styles.meta}>
          {'kernel' in model.draft ? (
            <StatusLamp size="sm" state="waiting" label={t('kernelCard.notApplied')} />
          ) : reason == null ? (
            <StatusLamp size="sm" state="ok" label={[t('kernel.status.ready'), runtime!.wire.auto_selected && t('kernelCard.autoSelected')].filter(Boolean).join(' │ ')} />
          ) : (
            <span title={(code && !RUNTIME_ERROR[code] && codeText(code)) || undefined}>
              <StatusLamp size="sm" state="broken" label={t('kernelCard.notReady', { reason: reason.label })} />
            </span>
          )}
          {reason?.fix && <Btn variant="link" onClick={() => goRow(reason.fix!.row)}>{reason.fix.action}</Btn>}
        </span>
        <Btn loading={runtimeChecking} disabled={agentdOff} disabledReason={t('shared.agentdOff')} onClick={() => void k.recheck(cur.name, cur.id)}>
          {t('shared.recheck')}
        </Btn>
        <div className={styles.wide}>
          <Fold id="kernel.supports" label={t('kernelCard.supports')} count={shown.length + 1}>
            <div className={styles.can} role="list" aria-label={t('kernelCard.supportsOf', { name: cur.name })}>
              {shown.map((key) => (
                <span key={key} role="listitem">
                  <Pill dashed={features[key]?.enabled === false}>{t(`kernelCard.feature.${key}`)}</Pill>
                </span>
              ))}
              {Object.keys(features).length === 0 && <span className={styles.t3}>{t('kernelCard.noFeatures')}</span>}
              <span role="listitem">
                <Pill size="lg" dashed={!computerUse}>
                  {labelOf('plugins.computer_use')}
                  {!computerUse && <Btn variant="link" onClick={() => goRow('plugins.computer_use', 'perm')}>{t('common:actions.turnOnInSettings')}</Btn>}
                </Pill>
              </span>
            </div>
          </Fold>
        </div>
        {chain && (
          <div className={styles.wide}>
            <KernelChain runtime={cur} alternative={altOf(cur)} onCopy={k.onCopy} onRunInTerminal={k.onRunInTerminal} onSwitch={onSwitch} />
          </div>
        )}
        {runtime!.busy && <p className={styles.wide}>{t('kernelCard.busy')}</p>}
      </div>
    </Slab>
  );
}
