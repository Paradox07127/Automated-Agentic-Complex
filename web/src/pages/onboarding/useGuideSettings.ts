import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getBridge, type PermissionKind, type SettingValue } from '../../bridge';
import { get } from '../../bridge/agentd';
import { saveRefused } from '../../bridge/settings';
import { readDiagState } from '../../data/diag';
import type { WireRuntimePublic, WireRuntimeSettings } from '../../domain';
import { useDemo } from '../../shell/demo';
import { pluginKey } from '../../shell/plugins';
import { toast } from '../../shell/toast';
import { failure, readModels, saveRuntime, testModels } from '../settings/api';
import type { SettingsCtxValue } from '../settings/ctx';
import { diagView } from '../settings/diag';
import { SVC, targetOf, type Target } from '../settings/fields';
import { useSettingsModel } from '../settings/model';
import type { Native } from '../settings/native';
import { usePerms } from '../settings/perms';
import { labelOf } from '../settings/registry';
import type { WireDiagSlice, WireModelSettings } from '../settings/wire';
import { demoAgentdOff, demoKernels, demoModels, demoPerms, demoSaved } from './demo';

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
export const BLOCKER_TEXT: Record<NonNullable<Blocker>, string> = {
  missing_key: '还没填 API Key 或登录账号',
  missing_model: '还没选模型',
  test_failed: '连接测试没通过',
};

export interface GuideSettings {
  ctx: SettingsCtxValue;
  /** The backend restarts after 和她对话 went on; the account rows wait for it. */
  restarting: boolean;
  /** `/diag/state` did not answer. */
  agentdOff: boolean;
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
const RESTART_POLL_MS = 1000;
const RESTART_LIMIT_MS = 60_000;
const PENDING_POLL_MS = 2000;

/** The rows of the guide over the same values the settings page writes: config.json through the shell, the account through agentd. `goRow` is the
 *  guide's own jump for the settings rows it reuses. */
export function useGuideSettings(goRow: SettingsCtxValue['goRow']): GuideSettings {
  const bridge = getBridge();
  const { demo } = useDemo();
  const preview = !window.agenticComplex;
  const [native, setNative] = useState<Native | null>(null);
  const [models, setModels] = useState<WireModelSettings | null>(null);
  const [diag, setDiag] = useState<WireDiagSlice | null>(null);
  const [agentdOff, setAgentdOff] = useState(false);
  const [restarting, setRestarting] = useState(false);
  // A result holds for the account read and the kernel it ran on; a change to either reads it as untested.
  const [tested, setTested] = useState<{ models: WireModelSettings | null; kernel: string; test: ModelTest } | null>(null);
  const [kernels, setKernels] = useState<LocalKernel[]>([]);
  const [savedKernel, setKernel] = useState('pi');

  const loadModels = useCallback(
    () =>
      (preview && demoAgentdOff(demo) ? Promise.reject(new Error('demo')) : readModels()).then(
        (m) => setModels(preview ? demoModels(demo, m) : m),
        () => {},
      ),
    [preview, demo],
  );
  const loadDiag = useCallback(
    () =>
      (preview && demoAgentdOff(demo) ? Promise.reject(new Error('demo')) : readDiagState()).then(
        (d) => {
          setDiag(d);
          setAgentdOff(false);
          return d;
        },
        () => {
          setAgentdOff(true);
          return null;
        },
      ),
    [preview, demo],
  );

  useEffect(() => {
    let live = true;
    bridge.settings.read().then(
      (snap) => {
        if (!live) return;
        const saved = preview ? demoSaved(demo, snap.saved) : snap.saved;
        setNative({ rows: {}, saved, statuses: snap.statuses });
      },
      () => {},
    );
    void loadModels();
    void loadDiag();
    return () => {
      live = false;
    };
  }, [bridge, preview, demo, loadModels, loadDiag]);

  const permBridge = useMemo(
    () => (preview ? { ...bridge, permissions: { ...bridge.permissions, status: () => bridge.permissions.status().then((s) => demoPerms(demo, s)) } } : bridge),
    [bridge, preview, demo],
  );
  const { perms, recheckPerms } = usePerms(permBridge);

  const merge = useCallback((target: Target, reply: unknown) => target === 'models' && setModels(reply as WireModelSettings), []);
  const reloadTarget = useCallback((target: Target) => void (target === 'models' && loadModels()), [loadModels]);
  const view = useMemo(() => diagView(diag), [diag]);
  const model = useSettingsModel({ pending: [] }, { native, models, merge, reload: reloadTarget, agentdStartedAt: view.agentdStartedAt });

  const mounted = useRef(true);
  const waitTimer = useRef<number | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (waitTimer.current != null) window.clearTimeout(waitTimer.current);
    };
  }, []);

  // The shell restarts the backend itself after a guide save that needs it; poll until a new one answers.
  const waitBackend = useCallback(
    (before: number | null) => {
      if (waitTimer.current != null) window.clearTimeout(waitTimer.current);
      setRestarting(true);
      const until = Date.now() + RESTART_LIMIT_MS;
      const poll = () =>
        void readDiagState().then(
          (d) => {
            if (!mounted.current) return;
            const started = diagView(d).agentdStartedAt;
            if (started != null && started !== before) {
              setDiag(d);
              setAgentdOff(false);
              setRestarting(false);
              void loadModels();
            } else again();
          },
          () => {
            if (mounted.current) again();
          },
        );
      const again = () => {
        if (!mounted.current) return;
        if (Date.now() < until) waitTimer.current = window.setTimeout(poll, RESTART_POLL_MS);
        else {
          waitTimer.current = null;
          setRestarting(false);
          void loadDiag();
          toast('后台服务尚未重启完成，账号配置暂为只读，可稍后点击「重新连接」', { severity: 'warning', persistent: true });
        }
      };
      waitTimer.current = window.setTimeout(poll, RESTART_POLL_MS);
    },
    [loadModels, loadDiag],
  );

  const { setVals, notify, save } = model;
  const startedAt = useRef(view.agentdStartedAt);
  startedAt.current = view.agentdStartedAt;
  // Every guide row saves at once: config.json rows through the shell (which allows only the guide's five), the account through agentd.
  const set = useCallback(
    (id: string, v: SettingValue) => {
      if (targetOf(id)) {
        void save({ [id]: v }, labelOf(id));
        return;
      }
      void bridge.settings.save({ [id]: v }).then(
        (res) => {
          if (res.error) {
            notify({ message: `未能保存「${labelOf(id)}」：${saveRefused(res.error)}`, severity: 'danger', persistent: true });
            return;
          }
          setVals((vals) => ({ ...vals, [id]: v }));
          if (res.restart === 'backend') waitBackend(startedAt.current);
          if (res.notApplied.length) notify({ message: `已保存，${res.notApplied.map(labelOf).join('、')}需重启 Agentic Complex 后生效`, severity: 'warning', persistent: true });
        },
        () => notify({ message: `未能保存「${labelOf(id)}」：配置服务无响应`, severity: 'danger', persistent: true }),
      );
    },
    [bridge, save, setVals, notify, waitBackend],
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
    if (!talks || agentdOff || restarting) return;
    let live = true;
    get<WireRuntimePublic>('/character/runtime').then(
      (r) => live && setKernel(r.backend === 'pi' ? 'pi' : kernelId(r)),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [talks, agentdOff, restarting]);
  // Probing the local kernels runs their CLIs for seconds: once per guide, its answer kept whatever changed meanwhile.
  const probed = useRef(false);
  useEffect(() => {
    if (!talks || agentdOff || probed.current) return;
    probed.current = true;
    get<{ kernels: LocalKernel[] }>('/character/local-kernels').then(
      (r) => setKernels(preview ? demoKernels(demo, r.kernels) : r.kernels),
      () => {
        probed.current = false;
      },
    );
  }, [talks, agentdOff, preview, demo]);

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
        (e: unknown) => notify({ message: `未能切换内核：${failure(e).text}`, severity: 'danger', persistent: true }),
      );
    },
    [kernels, model, set, notify],
  );

  const runTest = useCallback(() => {
    const on = (t: ModelTest) => setTested({ models, kernel, test: t });
    on({ state: 'testing', text: '' });
    testModels().then(
      (r) => on(r.ok ? { state: 'ok', text: `已连接 │ 耗时 ${(r.elapsed_ms / 1000).toFixed(1)} s` } : { state: 'bad', text: '连接失败：模型未响应' }),
      (e: unknown) => on({ state: 'bad', text: `连接失败：${failure(e).text}` }),
    );
  }, [models, kernel]);

  const chosen = models?.backends[svc as keyof WireModelSettings['backends']]?.model;
  const blocker: Blocker = !connected ? 'missing_key' : !local && !chosen ? 'missing_model' : test.state === 'bad' ? 'test_failed' : null;
  const configured = blocker === null;

  // While the browser sign-in is open, read the account until it comes back.
  useEffect(() => {
    if (!gpt?.pending) return;
    const t = window.setInterval(() => void loadModels(), PENDING_POLL_MS);
    return () => window.clearInterval(t);
  }, [gpt?.pending, loadModels]);

  // Back from the system settings: read the permissions again and say which one now works.
  const permsNow = useRef(perms);
  permsNow.current = perms;
  useEffect(() => {
    const onFocus = () => {
      const before = new Map(permsNow.current.map((p) => [p.kind, p.state]));
      void recheckPerms().then(() => {
        for (const p of permsNow.current) {
          if (GUIDE_PERMS.includes(p.kind) && p.state === 'granted' && before.get(p.kind) !== 'granted') toast(`${p.label}：已授予，${p.features.join('、')}现已可用`, { severity: 'success' });
        }
      });
      if (!restarting) void loadDiag();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [recheckPerms, loadDiag, restarting]);

  const reload = useCallback<SettingsCtxValue['reload']>((what) => {
    if (what === 'models') void loadModels();
    if (what === 'diag') void loadDiag();
  }, [loadModels, loadDiag]);
  const retryAgentd = useCallback(() => {
    void loadDiag().then((d) => d && void loadModels());
  }, [loadDiag, loadModels]);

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

  const service = local ? (kernels.find((k) => kernelId(k) === kernel)?.name ?? kernel) : (SVC.find((o) => o.value === svc)?.label ?? (svc || null));
  return { ctx, restarting, agentdOff, talks, connected, configured, blocker, test, runTest, kernels, kernel, pickKernel, service, retryAgentd };
}
