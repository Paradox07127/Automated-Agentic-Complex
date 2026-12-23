import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getBridge, type SettingValue } from '../../bridge';
import { useKeptError } from '../../data/keptError';
import { RUNTIME_QUERY } from '../../data/runtime';
import { SAVED_QUERY, writeSettings } from '../../data/settings';
import { codeText, saveRefused } from '../../domain/errorText';
import type { WireRuntimeSettings } from '../../domain';
import { runtimeErrorOr } from '../../domain/runtimeError';
import { pluginKey } from '../../shell/plugins';
import i18next from '../../i18n';
import { toast } from '../../shell/toast';
import { failure, MODELS_QUERY, readAcpAgents, readLocalKernels, readProviders, saveRuntime, testModels, type LocalKernel } from '../settings/api';
import { runtimeView, type SettingsCtxValue } from '../settings/ctx';
import { diagView } from '../settings/diag';
import { KERNEL_LABEL, SVC, targetOf, type Target } from '../settings/fields';
import { useSettingsModel } from '../settings/model';
import type { Native } from '../settings/native';
import { usePerms } from '../settings/perms';
import { labelOf } from '../settings/registry';
import type { WireModelSettings } from '../settings/wire';
import { backendReachable, useGuideBackend } from './useGuideBackend';
import type { PermissionKind } from '../../../../protocol/ui-bridge/shell.mts';

/** A test of the account or the voice, with its line. */
export interface ModelTest {
  state: 'idle' | 'testing' | 'ok' | 'bad';
  text: string;
}

/** The guide's kernel value: `pi`, `codex`, `claude` or `acp:<agent>`. */
export const kernelId = (k: { backend: string; acp_agent: string | null }) => (k.backend === 'acp' ? `acp:${k.acp_agent}` : k.backend);

const BRIDGE = pluginKey('harness_bridge');

/** A kernel that can run, with or without a character yet. */
const USABLE: ReadonlySet<string | null> = new Set([null, 'character_context_unavailable']);
/** Readiness codes that settle by themselves within seconds. */
const SETTLING: ReadonlySet<string | null> = new Set(['runtime_discovery_pending', 'product_login_checking']);
/** Readiness codes a sign-in fixes. */
const SIGN_IN: ReadonlySet<string | null> = new Set(['native_login_required', 'product_login_required']);

export type Blocker = 'missing_key' | 'missing_model' | 'test_failed' | null;

/** The line that says each blocker, on 下一步 and on the row it points to. */
export const blockerText = (b: NonNullable<Blocker>) => i18next.t(`onboarding:blocker.${b}`);

export type GuideSettings = ReturnType<typeof useGuideSettings>;

/** A ChatGPT sign-in that ended without an account, by agentd's error: null is one canceled in the app. */
const signInEnded = (error: string | null) =>
  error === null || error === 'sign_in_expired' || error === 'sign_in_denied'
    ? i18next.t(`onboarding:signIn.${error ?? 'canceled'}`)
    : i18next.t('onboarding:signIn.failed', { reason: codeText(error) ?? i18next.t('settings:api.refused') });

/** The kinds the guide asks for (按住说话), and what a grant unlocks. */
export const GUIDE_PERMS: readonly PermissionKind[] = ['microphone', 'inputMonitoring'];

const NO_KERNELS: LocalKernel[] = [];

export const IDLE: ModelTest = { state: 'idle', text: '' };
const PENDING_POLL_MS = 2000;
/** Read once per guide, and again after a failure once agentd is back: neither changes while the app runs, and the kernels' CLIs run for seconds. */
const ONCE = { staleTime: Number.POSITIVE_INFINITY, refetchOnWindowFocus: false } as const;
const VOICE_CHECK_LIMIT_MS = 300_000;
/** Picks made within this time share one test. */
const AUTO_TEST_MS = 800;

/** Says once why a read of the row's values failed. */
function useReadNotice(row: string, error: Error | null, notify: SettingsCtxValue['model']['notify']) {
  // By its words: a poll that keeps failing gives a new error each time.
  const reason = error && failure(error).text;
  useEffect(() => {
    if (reason) notify({ message: i18next.t('ui:pageIssues.readFailed', { what: labelOf(row), reason }), severity: 'danger' });
  }, [row, reason, notify]);
}

/** The rows of the guide over the same values the settings page writes: config.json through the shell, the account through agentd. `goRow` is the
 *  guide's own jump for the settings rows it reuses. */
export function useGuideSettings(goRow: SettingsCtxValue['goRow']) {
  const bridge = getBridge();
  const client = useQueryClient();
  // Counts the user's changes to kernel, account, model and effort: a result holds for the count it ran on.
  const [change, setChange] = useState(0);
  /** What the next test tries changed: it runs by itself as soon as the kernel can. */
  const touched = useCallback(() => setChange((n) => n + 1), []);
  const [tested, setTested] = useState<{ change: number; kernel: string; test: ModelTest } | null>(null);
  /** A pick is saving, its bridge switch too: the next waits, as each decides the bridge from the switch it read. */
  const [picking, setPicking] = useState(false);
  /** Why the service's model list could not be read, the last time 模型 asked. */
  const [modelsFailed, listFailed] = useState<string | null>(null);

  const { status: backendStatus, diag, refresh, retry, waitForRestart } = useGuideBackend();
  const reachable = backendReachable(backendStatus);
  const agentdOff = backendStatus === 'offline';

  const savedQ = useQuery(SAVED_QUERY);
  const native = useMemo<Native | null>(() => savedQ.data ? { rows: {}, ...savedQ.data } : null, [savedQ.data]);
  const talks = native?.saved[pluginKey('light_ai')] === true;
  const bridgeOn = native?.saved[BRIDGE] === true;
  // Off while agentd is away, so each comes again from the one that starts.
  const enabled = talks && reachable;
  const modelsQ = useKeptError(useQuery({
    ...MODELS_QUERY, enabled, refetchOnWindowFocus: (q) => q.state.status === 'error',
    // The browser sign-in covers this window.
    refetchInterval: (q) => (q.state.data?.chatgpt.pending ? PENDING_POLL_MS : false), refetchIntervalInBackground: true,
  }));
  const models = modelsQ.data ?? null;
  const accountError = modelsQ.error !== null;
  // Discovery and a sign-in settle on their own: read again until they do.
  const runtimeQ = useQuery({
    ...RUNTIME_QUERY, enabled, staleTime: 0, refetchOnWindowFocus: false,
    refetchInterval: ({ state: { data } }) => (bridgeOn && data && data.backend !== 'pi' && (SETTLING.has(data.error) || data.product_login.pending) ? PENDING_POLL_MS : false), refetchIntervalInBackground: true,
  });
  const runtime = runtimeQ.data ?? null;
  const kernelsQ = useQuery({ queryKey: ['settings', 'local-kernels'], queryFn: readLocalKernels, enabled, ...ONCE });
  /** This machine's kernels; null until agentd answers, empty when that failed. */
  const kernels = kernelsQ.data?.kernels ?? (kernelsQ.isError ? NO_KERNELS : null);
  const providersQ = useQuery({ queryKey: ['settings', 'providers'], queryFn: readProviders, enabled, ...ONCE });
  const providers = useMemo(() => (providersQ.data?.providers ?? []).filter((p) => !SVC.some((o) => o.value === p.id)), [providersQ.data]);
  const fileError = providersQ.data?.user_models_error;
  const piFileError = fileError ? runtimeErrorOr(fileError).label : null;

  const { perms, recheckPerms } = usePerms(bridge);

  const merge = useCallback((target: Target, reply: unknown) => {
    const { queryKey } = target === 'runtime' ? RUNTIME_QUERY : MODELS_QUERY;
    // A read still on its way may be older than this save.
    void client.cancelQueries({ queryKey });
    client.setQueryData(queryKey as readonly string[], reply);
  }, [client]);
  const reread = useCallback((target: Target) => void client.invalidateQueries({ queryKey: (target === 'runtime' ? RUNTIME_QUERY : MODELS_QUERY).queryKey }), [client]);
  const view = useMemo(() => diagView(diag), [diag]);
  const model = useSettingsModel({ native, models, runtime, merge, reload: reread });

  const { notify, save } = model;

  useEffect(() => {
    if (savedQ.isError) notify({ message: i18next.t('settings:page.nativeRo'), severity: 'danger' });
  }, [savedQ.isError, notify]);
  useReadNotice('kernel', runtimeQ.error, notify);
  useReadNotice('kernel', kernelsQ.error, notify);
  useReadNotice('svc', providersQ.error, notify);

  const startedAt = useRef(view.agentdStartedAt);
  startedAt.current = view.agentdStartedAt;
  const restarts = useCallback(() => {
    // What the old agentd still answers is not the new one's.
    void client.cancelQueries({ queryKey: MODELS_QUERY.queryKey });
    waitForRestart(startedAt.current);
  }, [client, waitForRestart]);
  // Every guide row saves at once: config.json rows through the shell (which allows only the guide's settings), the account through agentd.
  // Resolves whether it was saved.
  const set = useCallback(
    (id: string, v: SettingValue): Promise<boolean> => {
      if (targetOf(id)) {
        return save({ [id]: v }, labelOf(id)).then((saved) => {
          if (saved) touched();
          return saved;
        });
      }
      return writeSettings(client, { [id]: v }).then(
        (res) => {
          if (res.error) {
            notify({ message: i18next.t('onboarding:save.failed', { label: labelOf(id), reason: saveRefused(res) }), severity: 'danger' });
            return false;
          }
          if (res.restart === 'backend') restarts();
          if (res.notApplied.length) notify({ message: i18next.t('onboarding:save.restartApp', { list: res.notApplied.map(labelOf).join(i18next.t('onboarding:listSep')) }), severity: 'warning' });
          return true;
        },
        () => {
          notify({ message: i18next.t('onboarding:save.noResponse', { label: labelOf(id) }), severity: 'danger' });
          return false;
        },
      );
    },
    [client, save, notify, restarts, touched],
  );
  const guideModel = useMemo(() => ({ ...model, set: (id: string, v: SettingValue) => void set(id, v) }), [model, set]);

  const svc = String(model.value('svc') ?? models?.provider ?? '');
  const gpt = models?.chatgpt;
  /** The kernel that runs (`kernelId`): the saved one with harness_bridge on, else Pi. */
  const kernel = bridgeOn && runtime ? kernelId(runtime) : 'pi';
  const local = kernel !== 'pi';
  // 无需密钥 of the compatible API, left for another kernel: Pi gets it back.
  const piAuth = useRef<'existing_login' | 'local_no_auth'>('existing_login');
  if (runtime && !local) piAuth.current = runtime.auth_source === 'local_no_auth' ? 'local_no_auth' : 'existing_login';
  const login = runtime?.product_login;
  /** Pi's service has its account (a ChatGPT sign-in, a saved key, or 无需密钥), whichever kernel is picked. */
  const piConnected = svc === 'chatgpt' ? !!gpt?.profiles.some((p) => p.id === gpt.active && p.connected)
    : (svc === 'compatible' && piAuth.current === 'local_no_auth') || !!models?.backends[svc as keyof WireModelSettings['backends']]?.has_key;
  const connected = local ? USABLE.has(runtime!.error) && !login?.pending : piConnected;
  /** A sign-in is what the local kernel on screen lacks, or one is running. */
  const signsIn = local && (!!login?.pending || SIGN_IN.has(runtime!.error));
  const kernelError = local && !connected && !signsIn ? runtimeErrorOr(runtime!.error ?? '').label : null;
  // With agentd out of reach or Pi's account unread nothing is known to work, whatever an earlier test said.
  const usable = reachable && !(!local && accountError);
  const test = usable && tested && tested.change === change && tested.kernel === kernel ? tested.test : IDLE;

  const localName = kernels?.find((k) => kernelId(k) === kernel)?.name;
  const unlisted = reachable && kernels && !localName && kernel.startsWith('acp:') ? runtime!.acp_agent : null;
  /** The saved ACP agent's name, when it is none of this machine's kernels. */
  const agentName = useQuery({ queryKey: ['settings', 'acp-agents'], queryFn: () => readAcpAgents(), enabled: !!unlisted, ...ONCE }).data?.agents.find((a) => a.id === unlisted)?.name;

  const pickAgain = useRef<(id: string) => void>(() => {});
  const pickKernel = useCallback(
    (id: string) => {
      const was = kernel;
      const k = kernels?.find((x) => kernelId(x) === id);
      const pi: Partial<WireRuntimeSettings> = { backend: 'pi', auth_source: piAuth.current };
      const body: Partial<WireRuntimeSettings> = k
        ? {
            backend: k.backend,
            auth_source: k.state === 'signed_out' && k.backend !== 'acp' ? 'product_login' : 'existing_login',
            ...(k.acp_agent && { acp_agent: k.acp_agent }),
          }
        : pi;
      const failed = (e: unknown) => notify({ message: i18next.t('onboarding:save.kernelFailed', { reason: failure(e).text }), severity: 'danger' });
      setPicking(true);
      void saveRuntime(body)
        .then(
          async (r) => {
            merge('runtime', r);
            if (bridgeOn !== !!k && !(await set(BRIDGE, !!k))) {
              // The bridge stays off, so the guide shows Pi: agentd goes back to Pi too.
              if (k) await saveRuntime(pi).then((r) => merge('runtime', r), failed);
              return;
            }
            touched();
            notify({
              message: i18next.t('onboarding:kernel.switched', { name: k ? k.name : i18next.t('onboarding:kernel.pi') }),
              action: { label: i18next.t('common:actions.undo'), onClick: () => pickAgain.current(was) },
            });
          },
          failed,
        )
        .finally(() => setPicking(false));
    },
    [kernel, kernels, bridgeOn, merge, set, touched, notify],
  );
  pickAgain.current = pickKernel;

  // A change is tested once, as soon as the kernel it picked can answer; 测试 pressed first is that test.
  const autoTested = useRef(0);
  const testRun = useRef(0);
  const runTest = useCallback(() => {
    autoTested.current = change;
    // Only the last test's answer shows.
    const run = ++testRun.current;
    const on = (t: ModelTest) => {
      if (run === testRun.current) setTested((was) => (t.state === 'testing' || was?.change === change ? { change, kernel, test: t } : was));
    };
    on({ state: 'testing', text: '' });
    testModels().then(
      (r) => on({ state: 'ok', text: i18next.t('onboarding:test.ok', { seconds: (r.elapsed_ms / 1000).toFixed(1) }) }),
      (e: unknown) => on({ state: 'bad', text: i18next.t('onboarding:test.failed', { reason: failure(e).text }) }),
    );
  }, [change, kernel]);

  const chosen = models?.backends[svc as keyof WireModelSettings['backends']]?.model;
  /** What keeps `configured` false, the first that holds. */
  const blocker: Blocker = !connected ? 'missing_key' : !local && !chosen ? 'missing_model' : test.state === 'bad' ? 'test_failed' : null;
  const configured = blocker === null && usable;

  useEffect(() => {
    if (change === autoTested.current || !talks || !reachable || !configured) return;
    const t = window.setTimeout(() => {
      if (autoTested.current !== change) runTest();
    }, AUTO_TEST_MS);
    return () => window.clearTimeout(t);
  }, [change, talks, reachable, configured, runTest]);
  // A voice agentd is still checking settles within seconds: read the diagnostics again until it does, for as long as agentd lets an engine start;
  // after that the window's focus reads them.
  const voiceChecking = view.voice?.state === 'probing' || view.voice?.state === 'unknown';
  useEffect(() => {
    if (!voiceChecking || !reachable) return;
    const ends = Date.now() + VOICE_CHECK_LIMIT_MS;
    const t = window.setInterval(() => (Date.now() < ends ? refresh() : window.clearInterval(t)), PENDING_POLL_MS);
    return () => window.clearInterval(t);
  }, [voiceChecking, reachable, refresh]);
  // A sign-in that came through is a change too; a ChatGPT one that ended without an account says why.
  const signingIn = local ? !!login?.pending : !!gpt?.pending;
  const asked = useRef(false);
  const signInError = gpt?.error ?? null;
  useEffect(() => {
    if (signingIn) asked.current = true;
    else if (asked.current && connected) {
      asked.current = false;
      touched();
    } else if (asked.current && !local) {
      asked.current = false;
      notify({ message: signInEnded(signInError), severity: signInError ? 'danger' : 'warning' });
    }
  }, [signingIn, connected, touched, local, signInError, notify]);

  // Back from the system settings: read the permissions again and say which one now works.
  const permsNow = useRef(perms);
  permsNow.current = perms;
  useEffect(() => {
    const onFocus = () => {
      const before = new Map(permsNow.current.map((p) => [p.kind, p.state]));
      void recheckPerms().then(() => {
        for (const p of permsNow.current) {
          if (GUIDE_PERMS.includes(p.kind) && p.state === 'granted' && before.get(p.kind) !== 'granted') toast(i18next.t('settingsGroups:act.perm.granted', { name: p.label, features: p.features.join(i18next.t('onboarding:listSep')) }), { severity: 'success' });
        }
      });
      refresh();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [recheckPerms, refresh]);

  const reload = useCallback<SettingsCtxValue['reload']>((what) => {
    if (what === 'models' || what === 'runtime') reread(what);
    if (what === 'diag') refresh();
  }, [reread, refresh]);
  /** Moves the kernel on screen from this machine's own login, found signed out, to one kept by the app. */
  const useAppLogin = runtime?.error === 'native_login_required' ? () => saveRuntime({ auth_source: 'product_login' }).then((r) => merge('runtime', r)) : undefined;
  /** The model service's address was saved: the shell restarts the backend with it. */
  const serviceSaved = useCallback(() => {
    restarts();
    touched();
  }, [restarts, touched]);
  const retryAgentd = () => {
    retry();
    if (reachable) reread('models');
  };

  const ctx = useMemo<SettingsCtxValue>(
    () => ({
      model: guideModel,
      ro: false,
      agentdOff,
      hl: null,
      item: null,
      caps: bridge.capabilities,
      native,
      runtime: runtime && runtimeView(runtime),
      runtimeChecking: false,
      recheckRuntime: async () => null,
      models,
      diag: view,
      blacklist: null,
      scopes: null,
      reload,
      perms,
      recheckPerms,
      goRow,
      // No row the guide reuses leaves for another page.
      goPage: () => {},
    }),
    [guideModel, agentdOff, bridge, native, runtime, models, view, reload, perms, recheckPerms, goRow],
  );

  const catalogId = models?.backends.pi_catalog?.pi_provider;
  const service = local
    ? (localName ?? agentName ?? KERNEL_LABEL[runtime!.backend]!)
    : svc === 'pi_catalog' ? (providers.find((p) => p.id === catalogId)?.name ?? catalogId ?? null)
      : (SVC.find((o) => o.value === svc)?.label ?? (svc || null));
  return { ctx, backendStatus, accountError, talks, connected, piConnected, configured, blocker, test, modelsFailed, listFailed, runTest, touched, kernels, kernel, pickKernel, picking, kernelError, signsIn, useAppLogin, providers, piFileError, service, retryAgentd, serviceSaved };
}
