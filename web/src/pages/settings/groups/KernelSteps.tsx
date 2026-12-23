import { createContext, Fragment, useContext, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { formatTokens, type RuntimeInfo } from '../../../domain';
import { kernelBreak, kernelFix } from '../../../features/kernel';
import i18next from '../../../i18n';
import { Btn, Fold, StatusTag } from '../../../ui';
import { LoadBar } from '../../../ui/game';
import { useSettings, type RuntimeView } from '../ctx';
import { unreadText } from '../diag';
import { SVC, type Vals } from '../fields';
import { runtimeProblem } from '../runtimeProblem';
import { useKernelActions } from '../useKernelActions';
import type { WireModelSettings } from '../wire';
import { SetSection } from '../SetSection';
import styles from './KernelSteps.module.css';

const LIGHT = 'plugins.light_ai';

const BREAK = ['noExecutable', 'noProtocol', 'notSignedIn'] as const;
export const breakLabel = (i: number): string | undefined => {
  const step = BREAK[i];
  return step && i18next.t(`settingsGroups:kernelCard.break.${step}`);
};

export const usable = (r: RuntimeInfo) => r.available !== false;

/** The vendors' npm packages; both need Node.js. */
export const INSTALL: Partial<Record<string, string>> = { codex: 'npm install -g @openai/codex', claude: 'npm install -g @anthropic-ai/claude-code' };

export type StepId = 'who' | 'account' | 'model';
export type StepState = 'done' | 'stop' | 'wait';
const STEPS: readonly StepId[] = ['who', 'account', 'model'];
const NO: Record<StepId, string> = { who: '①', account: '②', model: '③' };

export interface StepStop {
  step: StepId;
  reason: string;
  fix?: { row: string; label: string };
}

/** Rows a fix may name, by the step they belong to; any other row is the kernel's own. */
const ACCOUNT_ROWS: ReadonlySet<string> = new Set(['svc', 'apiBase', 'apikey', 'acct', 'kernelLogin', 'provider', 'chatgpt']);
const MODEL_ROWS: ReadonlySet<string> = new Set(['chatModel', 'think', 'mtest', 'ctxWindow', 'maxOut', 'images', 'reasoning', 'mainModel', 'mainEffort', 'background']);
const WHO_ROWS: ReadonlySet<string> = new Set(['kcur', 'kernel', 'acpAgent']);
/** Readiness codes with no fix row that are about the account's credentials or sign-in. */
const ACCOUNT_CODES: ReadonlySet<string> = new Set(['native_login_required', 'credentials_rejected', 'subscription_sharing_usage_limit_exceeded', 'subscription_sharing_usage_unavailable',
  'sign_in_required', 'plan_usage_not_enabled', 'product_login_checking', 'login_pending', 'login_rejected', 'browser_unavailable', 'deepseek_desktop_missing', 'unknown_auth_method']);

/** The step a settings row is in, or null for a row outside the three (caps, run). */
export function stepOfRow(row: string): StepId | null {
  if (WHO_ROWS.has(row)) return 'who';
  if (ACCOUNT_ROWS.has(row) || row.startsWith('svc_llm')) return 'account';
  if (MODEL_ROWS.has(row)) return 'model';
  return null;
}

export const capOf = (vals: Vals, id: string) => (typeof vals[id] === 'number' ? (vals[id] as number) : null);

export function piAccount(models: WireModelSettings, vals: Vals): StepStop | null {
  const p = models.provider;
  const cfg = models.backends[p];
  const fillKey = { row: 'apikey', label: i18next.t('settingsGroups:engineSteps.fillKey') };
  if (p === 'chatgpt') {
    const gpt = models.chatgpt;
    return gpt.profiles.some((x) => x.id === gpt.active && x.connected) ? null : { step: 'account', reason: i18next.t('settingsGroups:engineSteps.chatgptOff'), fix: { row: 'svc', label: i18next.t('settingsGroups:engineSteps.connect') } };
  }
  if (p === 'compatible' && vals.acct === 'local_no_auth') return null;
  if (p === 'pi_catalog' && !cfg?.pi_provider) return { step: 'account', reason: i18next.t('settingsGroups:engineSteps.noCatalogProvider'), fix: { row: 'svc', label: i18next.t('settingsGroups:shared.goConfigure') } };
  return cfg?.has_key ? null : { step: 'account', reason: i18next.t('settingsGroups:engineSteps.noKey', { provider: providerName(models) }), fix: fillKey };
}

export function providerName(models: WireModelSettings): string {
  const p = models.provider;
  const sub = models.backends[p]?.pi_provider;
  return p === 'pi_catalog' && sub ? i18next.t('settingsGroups:model.piCatalog', { name: sub }) : (SVC.find((o) => o.value === p)?.label ?? p);
}

/** Null while every step is done; agentd's own readiness code is judged last, in the step its fix row is in. */
export function engineStop(vals: Vals, runtime: RuntimeView, models: WireModelSettings | null): StepStop | null {
  const k = runtime.selected;
  const pi = k === 'pi';
  if (vals[LIGHT] !== true) return { step: 'who', reason: i18next.t('settingsGroups:engineSteps.aiOff'), fix: { row: LIGHT, label: i18next.t('settingsGroups:shared.goConfigure') } };
  // Another way to the account stands in for the saved one, which the checks below look at.
  if (runtime.wire.routes.chat.using && runtime.ready) return null;
  const cur = runtime.runtimes.find((r) => r.id === k);
  if (cur && !pi) {
    const bi = kernelBreak(cur);
    if (bi >= 0) return { step: 'account', reason: breakLabel(bi) ?? i18next.t('settingsGroups:kernel.status.notReady') };
  }
  // A runtime provider of Pi's own does not use the model connection's account; agentd judges its credentials.
  if (pi && models && !runtime.wire.provider) {
    const stop = piAccount(models, vals);
    // agentd takes a model on this computer without a key by itself.
    if (stop && !(runtime.ready && models.provider === 'compatible')) return stop;
  }
  if (runtime.ready) return null;
  if (!runtime.error) return { step: 'who', reason: i18next.t('settingsGroups:kernelCard.notReady', { reason: i18next.t('settingsGroups:shared.unknownReason') }) };
  const p = runtimeProblem(runtime.error, vals);
  const row = p.fix?.row;
  const step: StepId = row ? (stepOfRow(row) ?? 'who') : ACCOUNT_CODES.has(runtime.error) ? 'account' : 'who';
  return { step, reason: p.label, ...(p.fix ? { fix: { row: p.fix.row, label: p.fix.action } } : {}) };
}

/** That another way to the account stands in for the saved one, signed out. */
export function usingText(runtime: RuntimeView, saved: { backend: string; auth_source: string }, now: { backend: string; auth_source: string }): string {
  const way = ({ backend, auth_source }: typeof saved) =>
    i18next.t(`settingsGroups:engineSteps.way.${backend === 'pi' ? 'pi' : auth_source === 'product_login' ? 'app' : 'cli'}`, { name: runtime.runtimes.find((r) => r.id === backend)?.name ?? backend });
  return i18next.t('settingsGroups:engineSteps.using', { saved: way(saved), now: way(now) });
}

export function stepStates(stop: StepStop | null): Record<StepId, StepState> {
  const at = stop ? STEPS.indexOf(stop.step) : STEPS.length;
  return Object.fromEntries(STEPS.map((s, i) => [s, i < at ? 'done' : i === at ? 'stop' : 'wait'])) as Record<StepId, StepState>;
}

interface StepsCtxValue {
  open: (step: StepId) => boolean;
  toggle: (step: StepId, open: boolean) => void;
}

export const StepsCtx = createContext<StepsCtxValue | null>(null);

export function StepFold({ step, children }: { step: StepId; children: ReactNode }) {
  const c = useContext(StepsCtx);
  const title = i18next.t(`settingsGroups:engineSteps.${step}`);
  if (!c) return <SetSection title={title}>{children}</SetSection>;
  return (
    <Fold variant="head" label={title} head={{ no: NO[step] }} open={c.open(step)} onToggle={(o) => c.toggle(step, o)}>
      {children}
    </Fold>
  );
}

export interface StepCell {
  id: StepId;
  state: StepState;
  value: string;
  why?: ReactNode;
  acts?: ReactNode;
}

const STATE_TAG = { done: 'ok', stop: 'broken', wait: 'idle' } as const;

/** A step value in pieces that wrap whole: each part between │, or the bracketed name that ends a part (the words before it
 *  wrap as words); each │ ends the piece before it, as a break may fall right after a piece. */
function valueParts(value: string) {
  const parts = value.split(' │ ');
  return parts.map((part, i) => {
    const bar = i < parts.length - 1 ? '\u00a0│' : '';
    const [head, name] = part.split(/([（(][^（）()]*[）)])$/);
    return (
      <Fragment key={i}>
        {i > 0 && ' '}
        {name != null && head}
        <span className={styles.part}>{(name ?? part) + bar}</span>
      </Fragment>
    );
  });
}

export function KernelSteps({ cells, onOpen, anchor }: { cells: StepCell[]; onOpen: (step: StepId) => void; anchor: (step: StepId) => string }) {
  const { t: tr } = useTranslation(['settingsGroups', 'settings']);
  const { model, diag, goRow } = useSettings();
  const usage = diag.usage;
  const capUsd = capOf(model.vals, 'capUsd');
  const capTokens = capOf(model.vals, 'capTokens');
  const go = (step: StepId) => {
    onOpen(step);
    goRow(anchor(step));
  };
  const usd = usage ? `$${usage.usd.toFixed(2)}` : '';
  const tokens = usage && capTokens != null ? tr('engineSteps.today', { used: formatTokens(usage.tokens), cap: formatTokens(capTokens) }) : null;
  return (
    <div className={styles.steps} role="list" aria-label={tr('engineSteps.label')}>
      {cells.map((c) => {
        const waitModel = c.id === 'model' && c.state === 'wait';
        return (
          <div key={c.id} className={styles.step} data-state={c.state} role="listitem" {...(c.id === 'who' ? { id: 'set-kcur', 'data-row': 'kcur', 'data-nav-target': 'set-kcur' } : {})}>
            <button type="button" className={styles.head} aria-disabled={waitModel || undefined} title={waitModel ? c.value : undefined} onClick={() => !waitModel && go(c.id)}>
              <span className={styles.top}>
                <span className={styles.name}>
                  {NO[c.id]} {tr(`engineSteps.${c.id}`)}
                </span>
                <StatusTag state={STATE_TAG[c.state]} label={tr(`engineSteps.state.${c.state}`)} />
              </span>
              <b className={styles.value}>{valueParts(c.value)}</b>
            </button>
            {c.why != null && <span className={styles.why}>{c.why}</span>}
            {c.acts != null && <span className={styles.acts}>{c.acts}</span>}
          </div>
        );
      })}
      <div className={styles.step} data-state="cost" role="listitem">
        <button type="button" className={styles.head} onClick={() => goRow('capUsd')}>
          <span className={styles.top}>
            <span className={styles.name}>{tr(usage && capUsd == null && capTokens != null ? 'engineSteps.costTokens' : 'engineSteps.cost')}</span>
          </span>
          <b className={styles.value}>
            {!usage ? (unreadText(diag, 'usage') ?? tr('engineSteps.noUsage')) : capUsd != null ? tr('engineSteps.today', { used: usd, cap: `$${capUsd.toFixed(2)}` }) : (tokens ?? tr('engineSteps.todayNoCap', { used: usd }))}
          </b>
        </button>
        {usage && capUsd != null && <LoadBar variant="port" fraction={usage.usd / capUsd} label={tr('engineSteps.cost')} thresholds={[0.8]} />}
        {usage && capTokens != null && (
          <>
            {capUsd != null && <span className={styles.why}>{tokens}</span>}
            <LoadBar variant="port" fraction={usage.tokens / capTokens} label={tr('engineSteps.costTokens')} thresholds={[0.8]} />
          </>
        )}
      </div>
    </div>
  );
}

export function useChainFix(cur: RuntimeInfo | undefined): Pick<StepCell, 'why' | 'acts'> | null {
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
        {cmd && (
          <>
            <Btn size="sm" variant="ghost" icon="copy" onClick={() => k.onCopy(cmd)}>
              {tr('common:actions.copy')}
            </Btn>
            <Btn size="sm" variant="ghost" icon="ext" onClick={() => k.onRunInTerminal(cmd)}>
              {tr('kernel.runInTerminal')}
            </Btn>
          </>
        )}
        <Btn size="sm" loading={runtimeChecking} disabled={agentdOff} disabledReason={tr('settingsGroups:shared.agentdOff')} onClick={() => void k.recheck(cur.name, cur.id)}>
          {tr('settingsGroups:shared.recheck')}
        </Btn>
      </>
    ),
  };
}

/** The account step's word for another kernel that passed its chain. */
export const signInWord = (cur: RuntimeInfo) => i18next.t(cur.authenticated == null ? 'features:kernel.noLogin' : 'features:kernel.signedIn');
