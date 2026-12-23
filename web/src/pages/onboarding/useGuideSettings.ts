import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getBridge, type SettingValue } from '../../bridge';
import { get } from '../../bridge/agentd';
import { writeSettings } from '../../data/settings';
import { saveRefused } from '../../domain/errorText';
import type { WireRuntimePublic, WireRuntimeSettings } from '../../domain';
import { runtimeErrorOr } from '../../domain/runtimeError';
import { useDemo } from '../../shell/demo';
import { pluginKey } from '../../shell/plugins';
import i18next from '../../i18n';
import { toast } from '../../shell/toast';
import { failure, readAcpAgents, readLocalKernels, readModels, readProviders, saveRuntime, testModels, type LocalKernel } from '../settings/api';
import { runtimeView, type SettingsCtxValue } from '../settings/ctx';
import { diagView } from '../settings/diag';
import { KERNEL_LABEL, SVC, targetOf, type Target } from '../settings/fields';
import { useSettingsModel } from '../settings/model';
import type { Native } from '../settings/native';
import { usePerms } from '../settings/perms';
import { labelOf } from '../settings/registry';
import type { WireCatalog, WireModelSettings } from '../settings/wire';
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
    : i18next.t('onboarding:signIn.failed', { reason: i18next.t(`settings:api.reason.${error}`, { defaultValue: i18next.t('settings:api.refused') }) });

/** The kinds the guide asks for (按住说话), and what a grant unlocks. */
export const GUIDE_PERMS: readonly PermissionKind[] = ['microphone', 'inputMonitoring'];

export const IDLE: ModelTest = { state: 'idle', text: '' };
const PENDING_POLL_MS = 2000;
const VOICE_CHECK_LIMIT_MS = 300_000;
/** Picks made within this time share one test. */
const AUTO_TEST_MS = 800;

/** The rows of the guide over the same values the settings page writes: config.json through the shell, the account through agentd. `goRow` is the
 *  guide's own jump for the settings rows it reuses. */
export function useGuideSettings(goRow: SettingsCtxValue['goRow']) {
  const bridge = getBridge();
  const client = useQueryClient();
  const { demo } = useDemo();
  const [native, setNative] = useState<Native | null>(null);
  const [models, setModels] = useState<WireModelSettings | null>(null);
  const [accountError, setAccountError] = useState(false);
  const accountMissing = useRef(true);
  const accountGeneration = useRef(0);
  // Counts the user's changes to kernel, account, model and effort: a result holds for the count it ran on.
  const [change, setChange] = useState(0);
  /** What the next test tries changed: it runs by itself as soon as the kernel can. */
  const touched = useCallback(() => setChange((n) => n + 1), []);
  const [tested, setTested] = useState<{ change: number; kernel: string; test: ModelTest } | null>(null);
  /** This machine's kernels; null until agentd answers, empty when that failed. */
  const [kernels, setKernels] = useState<LocalKernel[] | null>(null);
  const [runtime, setRuntime] = useState<WireRuntimePublic | null>(null);
  /** The saved ACP agent's name, when it is none of this machine's kernels. */
  const [agentName, setAgentName] = useState<string | null>(null);
  const [providers, setProviders] = useState<WireCatalog['providers']>([]);
  const [piFileError, setPiFileError] = useState<string | null>(null);
  /** A pick is saving, its bridge switch too: the next waits, as each decides the bridge from the switch it read. */
  const [picking, setPicking] = useState(false);
  /** Why the service's model list could not be read, the last time 模型 asked. */
  const [modelsFailed, listFailed] = useState<string | null>(null);

  const loadModels = useCallback(() => {
    const current = ++accountGeneration.current;
    accountMissing.current = false;
    void readModels().then(
      (value) => {
        if (current !== accountGeneration.current) return;
        setAccountError(false);
        setModels(value);
      },
      () => {
        if (current !== accountGeneration.current) return;
        accountMissing.current = true;
        setAccountError(true);
      },
    );
  }, []);
  const invalidateAccount = useCallback(() => {
    accountGeneration.current += 1;
    accountMissing.current = true;
  }, []);
  useEffect(() => invalidateAccount, [loadModels, invalidateAccount]);
  const reloadAccount = useCallback((force: boolean) => {
    if (force || accountMissing.current) loadModels();
  }, [loadModels]);
  const { status: backendStatus, diag, refresh, retry: retryAgentd, waitForRestart } = useGuideBackend(reloadAccount);
  const reachable = backendReachable(backendStatus);
  const agentdOff = backendStatus === 'offline';

  const { perms, recheckPerms } = usePerms(bridge);

  const merge = useCallback((target: Target, reply: unknown) => {
    if (target === 'runtime') return setRuntime(reply as WireRuntimePublic);
    accountGeneration.current += 1;
    accountMissing.current = false;
    setAccountError(false);
    setModels(reply as WireModelSettings);
  }, []);
  const reloadTarget = useCallback((target: Target) => {
    if (target === 'models') loadModels();
  }, [loadModels]);
  const view = useMemo(() => diagView(diag), [diag]);
  const model = useSettingsModel({}, { native, models, runtime, merge, reload: reloadTarget, agentdStartedAt: view.agentdStartedAt });

  const { setVals, notify, save } = model;

  useEffect(() => {
    let live = true;
    bridge.settings.read().then(
      (snap) => {
        if (live) setNative({ rows: {}, saved: snap.saved, statuses: snap.statuses });
      },
      () => live && notify({ message: i18next.t('settings:page.nativeRo'), severity: 'danger' }),
    );
    return () => {
      live = false;
    };
  }, [bridge, notify]);

  const startedAt = useRef(view.agentdStartedAt);
  startedAt.current = view.agentdStartedAt;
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
          setVals((vals) => ({ ...vals, [id]: v }));
          if (res.restart === 'backend') {
            invalidateAccount();
            waitForRestart(startedAt.current);
          }
          if (res.notApplied.length) notify({ message: i18next.t('onboarding:save.restartApp', { list: res.notApplied.map(labelOf).join(i18next.t('onboarding:listSep')) }), severity: 'warning' });
          return true;
        },
        () => {
          notify({ message: i18next.t('onboarding:save.noResponse', { label: labelOf(id) }), severity: 'danger' });
          return false;
        },
      );
    },
    [bridge, save, setVals, notify, invalidateAccount, waitForRestart, touched],
  );
  const guideModel = useMemo(() => ({ ...model, set: (id: string, v: SettingValue) => void set(id, v) }), [model, set]);

  const talks = model.value(pluginKey('light_ai')) === true;
  const svc = String(model.value('svc') ?? models?.provider ?? '');
  const gpt = models?.chatgpt;
  /** The kernel that runs (`kernelId`): the saved one with harness_bridge on, else Pi. */
  const kernel = model.value(BRIDGE) === true && runtime ? kernelId(runtime) : 'pi';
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

  const kernelReadFailed = useCallback(
    (e: unknown) => notify({ message: i18next.t('ui:pageIssues.readFailed', { what: labelOf('kernel'), reason: failure(e).text }), severity: 'danger' }),
    [notify],
  );
  const loadRuntime = useCallback(
    () => get<WireRuntimePublic>('/character/runtime').then(setRuntime, kernelReadFailed),
    [kernelReadFailed],
  );
  useEffect(() => {
    if (talks && reachable) void loadRuntime();
  }, [talks, reachable, loadRuntime]);
  // Discovery and a sign-in settle on their own: read again until they do.
  useEffect(() => {
    if (!local || !reachable || !(SETTLING.has(runtime!.error) || runtime!.product_login.pending)) return;
    const t = window.setTimeout(() => void loadRuntime(), PENDING_POLL_MS);
    return () => window.clearTimeout(t);
  }, [local, reachable, runtime, loadRuntime]);
  // Probing the local kernels runs their CLIs for seconds: once per guide, its answer kept whatever changed meanwhile.
  const probed = useRef(false);
  useEffect(() => {
    if (!talks || !reachable || probed.current) return;
    probed.current = true;
    readLocalKernels().then(
      (r) => setKernels(r.kernels),
      (e: unknown) => {
        probed.current = false;
        setKernels([]);
        kernelReadFailed(e);
      },
    );
  }, [talks, reachable, kernelReadFailed]);

  const localName = kernels?.find((k) => kernelId(k) === kernel)?.name;
  const unlisted = reachable && kernels && !localName && kernel.startsWith('acp:') ? runtime!.acp_agent : null;
  useEffect(() => {
    if (!unlisted) return;
    readAcpAgents().then(
      (r) => setAgentName(r.agents.find((a) => a.id === unlisted)?.name ?? null),
      () => setAgentName(null),
    );
  }, [unlisted]);

  // Pi's other providers do not change while the app runs: read once, again after a failure once agentd is back.
  const listed = useRef(false);
  useEffect(() => {
    if (!talks || !reachable || listed.current) return;
    listed.current = true;
    readProviders().then(
      (r) => {
        setProviders(r.providers.filter((p) => !SVC.some((o) => o.value === p.id)));
        setPiFileError(r.user_models_error ? runtimeErrorOr(r.user_models_error).label : null);
      },
      (e: unknown) => {
        listed.current = false;
        notify({ message: i18next.t('ui:pageIssues.readFailed', { what: labelOf('svc'), reason: failure(e).text }), severity: 'danger' });
      },
    );
  }, [talks, reachable, notify]);

  const pickAgain = useRef<(id: string) => void>(() => {});
  const pickKernel = useCallback(
    (id: string) => {
      const was = kernel;
      const k = kernels?.find((x) => kernelId(x) === id);
      // A model and an effort belong to the kernel they were picked on.
      const own = { provider: '', model: '', effort: null };
      const pi: Partial<WireRuntimeSettings> = { ...own, backend: 'pi', runtime_source: 'bundled', auth_source: piAuth.current };
      const body: Partial<WireRuntimeSettings> = k
        ? {
            ...own,
            backend: k.backend,
            runtime_source: 'local',
            auth_source: k.state === 'signed_out' && k.backend !== 'acp' ? 'product_login' : 'existing_login',
            ...(k.acp_agent ? { acp_agent: k.acp_agent, acp_launcher: 'local' as const } : {}),
          }
        : pi;
      const failed = (e: unknown) => notify({ message: i18next.t('onboarding:save.kernelFailed', { reason: failure(e).text }), severity: 'danger' });
      setPicking(true);
      void saveRuntime(body)
        .then(
          async (r) => {
            setRuntime(r);
            if ((model.value(BRIDGE) === true) !== !!k && !(await set(BRIDGE, !!k))) {
              // The bridge stays off, so the guide shows Pi: agentd goes back to Pi too.
              if (k) await saveRuntime(pi).then(setRuntime, failed);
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
    [kernel, kernels, model, set, touched, notify],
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

  // While the browser sign-in is open, read the account until it comes back.
  useEffect(() => {
    if (!gpt?.pending || !reachable) return;
    const t = window.setInterval(loadModels, PENDING_POLL_MS);
    return () => window.clearInterval(t);
  }, [gpt?.pending, reachable, loadModels]);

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
    if (what === 'models') loadModels();
    if (what === 'diag') refresh();
    if (what === 'runtime') void loadRuntime();
  }, [loadModels, refresh, loadRuntime]);
  /** Moves the kernel on screen from this machine's own login, found signed out, to one kept by the app. */
  const useAppLogin = runtime?.error === 'native_login_required' ? () => saveRuntime({ auth_source: 'product_login' }).then(setRuntime) : undefined;
  /** The model service's address was saved: the shell restarts the backend with it. */
  const serviceSaved = useCallback(() => {
    invalidateAccount();
    waitForRestart(startedAt.current);
    touched();
  }, [invalidateAccount, waitForRestart, touched]);

  const ctx = useMemo<SettingsCtxValue>(
    () => ({
      model: guideModel,
      ro: false,
      agentdOff,
      hl: null,
      demo,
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
    [guideModel, agentdOff, demo, bridge, native, runtime, models, view, reload, perms, recheckPerms, goRow],
  );

  const catalogId = models?.backends.pi_catalog?.pi_provider;
  const service = local
    ? (localName ?? agentName ?? KERNEL_LABEL[runtime!.backend]!)
    : svc === 'pi_catalog' ? (providers.find((p) => p.id === catalogId)?.name ?? catalogId ?? null)
      : (SVC.find((o) => o.value === svc)?.label ?? (svc || null));
  return { ctx, backendStatus, accountError, talks, connected, piConnected, configured, blocker, test, modelsFailed, listFailed, runTest, touched, kernels, kernel, pickKernel, picking, kernelError, signsIn, useAppLogin, providers, piFileError, service, retryAgentd, serviceSaved };
}
