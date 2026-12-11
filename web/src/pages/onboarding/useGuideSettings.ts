import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getBridge, type PermissionKind, type SettingValue } from '../../bridge';
import { get } from '../../bridge/agentd';
import { saveRefused } from '../../bridge/settings';
import type { WireRuntimePublic, WireRuntimeSettings } from '../../domain';
import { useDemo } from '../../shell/demo';
import { pluginKey } from '../../shell/plugins';
import i18next from '../../i18n';
import { toast } from '../../shell/toast';
import { failure, readModels, saveRuntime, testModels } from '../settings/api';
import type { SettingsCtxValue } from '../settings/ctx';
import { diagView } from '../settings/diag';
import { KERNEL_LABEL, SVC, targetOf, type Target } from '../settings/fields';
import { useSettingsModel } from '../settings/model';
import type { Native } from '../settings/native';
import { usePerms } from '../settings/perms';
import { labelOf } from '../settings/registry';
import type { WireModelSettings } from '../settings/wire';
import { demoAgentdOff, demoKernels, demoModels, demoPerms, demoSaved } from './demo';
import { backendReachable, useGuideBackend, type GuideBackendStatus } from './useGuideBackend';

/** 测试连接 of the account: idle until run, then testing, ok or bad with its line. */
export interface ModelTest {
  state: 'idle' | 'testing' | 'ok' | 'bad';
  text: string;
}

/** GET /character/local-kernels (integration.py local_kernels): a kernel the user already signed in to on this machine. */
export interface LocalKernel {
  backend: 'codex' | 'claude' | 'acp';
  acp_agent: string | null;
  name: string;
  version: string | null;
}

/** The guide's kernel value: `pi`, `codex`, `claude` or `acp:<agent>`. */
export const kernelId = (k: { backend: string; acp_agent: string | null }) => (k.backend === 'acp' ? `acp:${k.acp_agent}` : k.backend);

const BRIDGE = pluginKey('harness_bridge');

export type Blocker = 'missing_key' | 'missing_model' | 'test_failed' | null;

/** The line that says each blocker, on 下一步 and on the row it points to. */
export const blockerText = (b: NonNullable<Blocker>) => i18next.t(`onboarding:blocker.${b}`);

export interface GuideSettings {
  ctx: SettingsCtxValue;
  backendStatus: GuideBackendStatus;
  accountError: boolean;
  talks: boolean;
  /** The account the service on screen uses is there (a ChatGPT sign-in, or a saved key). */
  connected: boolean;
  /** Connected, for Pi has a model chosen, and its last 测试 did not fail. */
  configured: boolean;
  /** What keeps `configured` false, the first that holds; null once configured. */
  blocker: Blocker;
  test: ModelTest;
  runTest: () => void;
  /** The kernels signed in on this machine; empty until agentd answers. */
  kernels: LocalKernel[];
  /** The kernel that runs (`kernelId`): the saved one with harness_bridge on, else Pi. */
  kernel: string;
  /** Saves the kernel, then turns harness_bridge on for a local one and off for Pi. */
  pickKernel: (id: string) => void;
  /** The service's name for the result board. */
  service: string | null;
  retryAgentd: () => void;
}

/** The kinds the guide asks for (按住说话), and what a grant unlocks. */
export const GUIDE_PERMS: readonly PermissionKind[] = ['microphone', 'inputMonitoring'];

const IDLE: ModelTest = { state: 'idle', text: '' };
const PENDING_POLL_MS = 2000;

/** The rows of the guide over the same values the settings page writes: config.json through the shell, the account through agentd. `goRow` is the
 *  guide's own jump for the settings rows it reuses. */
export function useGuideSettings(goRow: SettingsCtxValue['goRow']): GuideSettings {
  const bridge = getBridge();
  const { demo } = useDemo();
  const preview = !window.agenticComplex;
  const [native, setNative] = useState<Native | null>(null);
  const [models, setModels] = useState<WireModelSettings | null>(null);
  const [accountError, setAccountError] = useState(false);
  const accountRead = useRef<'missing' | 'loading' | 'loaded'>('missing');
  const accountGeneration = useRef(0);
  // A result holds for the account read and the kernel it ran on; a change to either reads it as untested.
  const [tested, setTested] = useState<{ models: WireModelSettings | null; kernel: string; test: ModelTest } | null>(null);
  const [kernels, setKernels] = useState<LocalKernel[]>([]);
  // /character/local-kernels answered once, listing or failing.
  const [kernelsRead, setKernelsRead] = useState(false);
  const [savedKernel, setKernel] = useState('pi');

  const mockOffline = preview && demoAgentdOff(demo);
  const loadModels = useCallback(() => {
    if (mockOffline) return;
    const current = ++accountGeneration.current;
    accountRead.current = 'loading';
    void readModels().then(
      (value) => {
        if (current !== accountGeneration.current) return;
        accountRead.current = 'loaded';
        setAccountError(false);
        setModels(preview ? demoModels(demo, value) : value);
      },
      () => {
        if (current !== accountGeneration.current) return;
        accountRead.current = 'missing';
        setAccountError(true);
      },
    );
  }, [preview, demo, mockOffline]);
  const invalidateAccount = useCallback(() => {
    accountGeneration.current += 1;
    accountRead.current = 'missing';
  }, []);
  useEffect(() => invalidateAccount, [loadModels, invalidateAccount]);
  const reloadAccount = useCallback((force: boolean) => {
    if (force || accountRead.current === 'missing') loadModels();
  }, [loadModels]);
  const { status: backendStatus, diag, refresh, retry: retryAgentd, waitForRestart } = useGuideBackend(mockOffline, reloadAccount);
  const reachable = backendReachable(backendStatus);
  const agentdOff = backendStatus === 'offline';

  const permBridge = useMemo(
    () => (preview ? { ...bridge, permissions: { ...bridge.permissions, status: () => bridge.permissions.status().then((s) => demoPerms(demo, s)) } } : bridge),
    [bridge, preview, demo],
  );
  const { perms, recheckPerms } = usePerms(permBridge);

  const merge = useCallback((target: Target, reply: unknown) => {
    if (target !== 'models') return;
    accountGeneration.current += 1;
    accountRead.current = 'loaded';
    setAccountError(false);
    setModels(reply as WireModelSettings);
  }, []);
  const reloadTarget = useCallback((target: Target) => {
    if (target === 'models') loadModels();
  }, [loadModels]);
  const view = useMemo(() => diagView(diag), [diag]);
  const model = useSettingsModel({ pending: [] }, { native, models, merge, reload: reloadTarget, agentdStartedAt: view.agentdStartedAt });

  const { setVals, notify, save } = model;

  useEffect(() => {
    let live = true;
    bridge.settings.read().then(
      (snap) => {
        if (!live) return;
        const saved = preview ? demoSaved(demo, snap.saved) : snap.saved;
        setNative({ rows: {}, saved, statuses: snap.statuses });
      },
      () => live && notify({ message: i18next.t('settings:page.nativeRo'), severity: 'danger', persistent: true }),
    );
    return () => {
      live = false;
    };
  }, [bridge, preview, demo, notify]);

  const startedAt = useRef(view.agentdStartedAt);
  startedAt.current = view.agentdStartedAt;
  // Every guide row saves at once: config.json rows through the shell (which allows only the guide's settings), the account through agentd.
  const set = useCallback(
    (id: string, v: SettingValue) => {
      if (targetOf(id)) {
        void save({ [id]: v }, labelOf(id));
        return;
      }
      void bridge.settings.save({ [id]: v }).then(
        (res) => {
          if (res.error) {
            notify({ message: i18next.t('onboarding:save.failed', { label: labelOf(id), reason: saveRefused(res.error) }), severity: 'danger', persistent: true });
            return;
          }
          setVals((vals) => ({ ...vals, [id]: v }));
          if (res.restart === 'backend') {
            invalidateAccount();
            waitForRestart(startedAt.current);
          }
          if (res.notApplied.length) notify({ message: i18next.t('onboarding:save.restartApp', { list: res.notApplied.map(labelOf).join(i18next.t('onboarding:listSep')) }), severity: 'warning', persistent: true });
        },
        () => notify({ message: i18next.t('onboarding:save.noResponse', { label: labelOf(id) }), severity: 'danger', persistent: true }),
      );
    },
    [bridge, save, setVals, notify, invalidateAccount, waitForRestart],
  );
  const guideModel = useMemo(() => ({ ...model, set }), [model, set]);

  const talks = model.value(pluginKey('light_ai')) === true;
  const svc = String(model.value('svc') ?? models?.provider ?? '');
  const gpt = models?.chatgpt;
  // Another kernel runs only with the bridge on; with it off agentd answers plugin_off and the guide stays on Pi.
  const kernel = model.value(BRIDGE) === true ? savedKernel : 'pi';
  const local = kernel !== 'pi';
  // A local kernel holds its own login, there while discovery lists it.
  const connected =
    local ? kernels.some((k) => kernelId(k) === kernel) : (svc === 'chatgpt' ? !!gpt?.profiles.some((p) => p.id === gpt.active && p.connected) : !!models?.backends[svc as keyof WireModelSettings['backends']]?.has_key);
  const test = tested && tested.models === models && tested.kernel === kernel ? tested.test : IDLE;

  useEffect(() => {
    if (!talks || !reachable) return;
    let live = true;
    get<WireRuntimePublic>('/character/runtime').then(
      (r) => live && setKernel(r.backend === 'pi' ? 'pi' : kernelId(r)),
      (e: unknown) => live && notify({ message: i18next.t('ui:pageIssues.readFailed', { what: labelOf('kernel'), reason: failure(e).text }), severity: 'danger' }),
    );
    return () => {
      live = false;
    };
  }, [talks, reachable, notify]);
  // Probing the local kernels runs their CLIs for seconds: once per guide, its answer kept whatever changed meanwhile.
  const probed = useRef(false);
  useEffect(() => {
    if (!talks || !reachable || probed.current) return;
    probed.current = true;
    get<{ kernels: LocalKernel[] }>('/character/local-kernels').then(
      (r) => {
        setKernels(preview ? demoKernels(demo, r.kernels) : r.kernels);
        setKernelsRead(true);
      },
      (e: unknown) => {
        probed.current = false;
        setKernelsRead(true);
        notify({ message: i18next.t('ui:pageIssues.readFailed', { what: labelOf('kernel'), reason: failure(e).text }), severity: 'danger' });
      },
    );
  }, [talks, reachable, preview, demo, notify]);

  const pickKernel = useCallback(
    (id: string) => {
      const k = kernels.find((x) => kernelId(x) === id);
      const body: Partial<WireRuntimeSettings> = k
        ? { backend: k.backend, runtime_source: 'local', auth_source: 'existing_login', ...(k.acp_agent ? { acp_agent: k.acp_agent, acp_launcher: 'local' as const } : {}) }
        : { backend: 'pi', runtime_source: 'bundled', auth_source: 'existing_login' };
      saveRuntime(body).then(
        () => {
          setKernel(id);
          if ((model.value(BRIDGE) === true) !== !!k) set(BRIDGE, !!k);
        },
        (e: unknown) => notify({ message: i18next.t('onboarding:save.kernelFailed', { reason: failure(e).text }), severity: 'danger', persistent: true }),
      );
    },
    [kernels, model, set, notify],
  );

  const runTest = useCallback(() => {
    const on = (t: ModelTest) => setTested({ models, kernel, test: t });
    on({ state: 'testing', text: '' });
    testModels().then(
      (r) => on(r.ok ? { state: 'ok', text: i18next.t('onboarding:test.ok', { seconds: (r.elapsed_ms / 1000).toFixed(1) }) } : { state: 'bad', text: i18next.t('onboarding:test.noResponse') }),
      (e: unknown) => on({ state: 'bad', text: i18next.t('onboarding:test.failed', { reason: failure(e).text }) }),
    );
  }, [models, kernel]);

  const chosen = models?.backends[svc as keyof WireModelSettings['backends']]?.model;
  const blocker: Blocker = !connected ? 'missing_key' : !local && !chosen ? 'missing_model' : test.state === 'bad' ? 'test_failed' : null;
  const configured = blocker === null;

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
          if (GUIDE_PERMS.includes(p.kind) && p.state === 'granted' && before.get(p.kind) !== 'granted') toast(i18next.t('onboarding:perm.grantedNow', { perm: p.label, features: p.features.join(i18next.t('onboarding:listSep')) }), { severity: 'success' });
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
  }, [loadModels, refresh]);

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
      runtime: null,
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
    [guideModel, agentdOff, demo, bridge, native, models, view, reload, perms, recheckPerms, goRow],
  );

  // A saved kernel the list does not hold: an ACP agent is named by its registry id, having no other name here.
  const missing = () => i18next.t('onboarding:kernel.missing', { name: kernel.startsWith('acp:') ? kernel.slice(4) : (KERNEL_LABEL[kernel] ?? kernel) });
  const service = local
    ? (kernels.find((k) => kernelId(k) === kernel)?.name ?? (kernelsRead ? missing() : i18next.t('onboarding:kernel.reading')))
    : (SVC.find((o) => o.value === svc)?.label ?? (svc || null));
  return { ctx, backendStatus, accountError, talks, connected, configured, blocker, test, runTest, kernels, kernel, pickKernel, service, retryAgentd };
}
