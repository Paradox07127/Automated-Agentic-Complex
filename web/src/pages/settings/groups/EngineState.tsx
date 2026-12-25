import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { RuntimeInfo } from '../../../domain';
import { kernelBreak, kernelFix } from '../../../features/kernel';
import i18next from '../../../i18n';
import { Btn } from '../../../ui';
import { useSettings, type RuntimeView } from '../ctx';
import { SVC, type Vals } from '../fields';
import { runtimeProblem } from '../runtimeProblem';
import { useKernelActions } from '../useKernelActions';
import type { WireModelSettings } from '../wire';
import styles from './Engine.module.css';

const LIGHT = 'plugins.light_ai';

const BREAK = ['noExecutable', 'noProtocol', 'notSignedIn'] as const;
export const breakLabel = (i: number): string | undefined => {
  const step = BREAK[i];
  return step && i18next.t(`settingsGroups:kernelCard.break.${step}`);
};

export const usable = (r: RuntimeInfo) => r.available !== false;

/** The vendors' npm packages; both need Node.js. */
const INSTALL: Partial<Record<string, string>> = { codex: 'npm install -g @openai/codex', claude: 'npm install -g @anthropic-ai/claude-code' };

/** Common ACP agents and their vendors' npm packages, by the id agentd knows each by. */
export const MORE_ENGINES = [
  { id: 'opencode', name: 'OpenCode', cmd: 'npm install -g opencode-ai' },
  { id: 'kimi', name: 'Kimi Code', cmd: 'npm install -g @moonshot-ai/kimi-code' },
  { id: 'qwen-code', name: 'Qwen Code', cmd: 'npm install -g @qwen-code/qwen-code' },
  { id: 'github-copilot-cli', name: 'GitHub Copilot', cmd: 'npm install -g @github/copilot' },
  { id: 'cline', name: 'Cline', cmd: 'npm install -g cline' },
  { id: 'kilo', name: 'Kilo', cmd: 'npm install -g @kilocode/cli' },
] as const;

/** Why she cannot answer. */
export interface EngineStop {
  reason: string;
  fix?: { row: string; label: string };
}

export const capOf = (vals: Vals, id: string) => (typeof vals[id] === 'number' ? (vals[id] as number) : null);

export function piAccount(models: WireModelSettings, vals: Vals): EngineStop | null {
  const p = models.provider;
  const cfg = models.backends[p];
  const fillKey = { row: 'apikey', label: i18next.t('settingsGroups:engine.fillKey') };
  if (p === 'chatgpt') {
    const gpt = models.chatgpt;
    return gpt.profiles.some((x) => x.id === gpt.active && x.connected) ? null : { reason: i18next.t('settingsGroups:engine.chatgptOff'), fix: { row: 'svc', label: i18next.t('settingsGroups:engine.connect') } };
  }
  if (p === 'compatible' && vals.acct === 'local_no_auth') return null;
  if (p === 'pi_catalog' && !cfg?.pi_provider) return { reason: i18next.t('settingsGroups:engine.noCatalogProvider'), fix: { row: 'svc', label: i18next.t('settingsGroups:shared.goConfigure') } };
  return cfg?.has_key ? null : { reason: i18next.t('settingsGroups:engine.noKey', { provider: providerName(models) }), fix: fillKey };
}

export function providerName(models: WireModelSettings): string {
  const p = models.provider;
  const sub = models.backends[p]?.pi_provider;
  return p === 'pi_catalog' && sub ? i18next.t('settingsGroups:model.piCatalog', { name: sub }) : (SVC.find((o) => o.value === p)?.label ?? p);
}

/** Null while the engine can answer; agentd's own readiness code is judged last. */
export function engineStop(vals: Vals, runtime: RuntimeView, models: WireModelSettings | null): EngineStop | null {
  const k = runtime.selected;
  const pi = k === 'pi';
  if (vals[LIGHT] !== true) return { reason: i18next.t('settingsGroups:engine.aiOff'), fix: { row: LIGHT, label: i18next.t('settingsGroups:shared.goConfigure') } };
  // Another way to the account stands in for the saved one, which the checks below look at.
  if (runtime.wire.routes.chat.using && runtime.ready) return null;
  const cur = runtime.runtimes.find((r) => r.id === k);
  if (cur && !pi) {
    const bi = kernelBreak(cur);
    if (bi >= 0) return { reason: breakLabel(bi) ?? i18next.t('settingsGroups:kernel.status.notReady') };
  }
  // A runtime provider of Pi's own does not use the model connection's account; agentd judges its credentials.
  if (pi && models && !runtime.wire.provider) {
    const stop = piAccount(models, vals);
    // agentd takes a model on this computer without a key by itself.
    if (stop && !(runtime.ready && models.provider === 'compatible')) return stop;
  }
  if (runtime.ready) return null;
  if (!runtime.error) return { reason: i18next.t('settingsGroups:kernelCard.notReady', { reason: i18next.t('settingsGroups:shared.unknownReason') }) };
  const p = runtimeProblem(runtime.error, vals);
  return { reason: p.label, ...(p.fix ? { fix: { row: p.fix.row, label: p.fix.action } } : {}) };
}

/** That another way to the account stands in for the saved one, signed out. */
export function usingText(runtime: RuntimeView, saved: { backend: string; auth_source: string }, now: { backend: string; auth_source: string }): string {
  const way = ({ backend, auth_source }: typeof saved) =>
    i18next.t(`settingsGroups:engine.way.${backend === 'pi' ? 'pi' : auth_source === 'product_login' ? 'app' : 'cli'}`, { name: runtime.runtimes.find((r) => r.id === backend)?.name ?? backend });
  return i18next.t('settingsGroups:engine.using', { saved: way(saved), now: way(now) });
}

/** 复制 and 在终端运行 of a command. */
export function CommandKeys({ cmd }: { cmd: string }) {
  const { t } = useTranslation(['features', 'common']);
  const k = useKernelActions();
  return (
    <>
      <Btn size="sm" variant="ghost" icon="copy" onClick={() => k.onCopy(cmd)}>
        {t('common:actions.copy')}
      </Btn>
      <Btn size="sm" variant="ghost" icon="ext" onClick={() => k.onRunInTerminal(cmd)}>
        {t('kernel.runInTerminal')}
      </Btn>
    </>
  );
}

export function useChainFix(cur: RuntimeInfo | undefined): { why: ReactNode; acts: ReactNode } | null {
  const { t: tr } = useTranslation(['features', 'settingsGroups', 'common']);
  const { agentdOff, runtimeChecking } = useSettings();
  const k = useKernelActions();
  const fix = cur ? kernelFix(cur) : null;
  if (!cur || !fix) return null;
  const install = fix.reason === 'notInstalled' ? INSTALL[cur.id] : undefined;
  const cmd = fix.cmd ?? install, { reason } = fix;
  return {
    why: cmd ? (
      <>
        {install ? tr('settingsGroups:kernel.install', { name: cur.name }) : tr('kernel.runLead')} <code className={styles.cmd}>{cmd}</code>
      </>
    ) : (
      tr(`kernel.reason.${reason}`)
    ),
    acts: (
      <>
        {cmd && <CommandKeys cmd={cmd} />}
        <Btn size="sm" loading={runtimeChecking} disabled={agentdOff} disabledReason={tr('settingsGroups:shared.agentdOff')} onClick={() => void k.recheck(cur.name, cur.id)}>
          {tr('settingsGroups:shared.recheck')}
        </Btn>
      </>
    ),
  };
}
