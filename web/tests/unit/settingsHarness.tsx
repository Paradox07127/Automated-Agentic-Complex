// One settings group's context for tests: nothing loaded, agentd up, every row writable; a test overrides only what differs.
import { useMemo, useState, type ReactNode } from 'react';
import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import type { PluginId } from '../../../protocol/plugins/plugins.generated.mts';
import { createQueryClient } from '../../src/data/queryClient';
import { SAVED_QUERY } from '../../src/data/settings';
import { fireEvent } from '@testing-library/react';
import type { PermissionRow } from '../../src/domain';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { runtimeView, SettingsCtx, useSettings, type SettingsCtxValue } from '../../src/pages/settings/ctx';
import { diagView } from '../../src/pages/settings/diag';
import { FeatureServices } from '../../src/pages/settings/featureState';
import { useComponents } from '../../src/pages/settings/groups/Components';
import { FeatureSettings } from '../../src/pages/settings/groups/FeatureRows';
import { useServices } from '../../src/pages/settings/groups/ServicesData';
import { useSettingsModel } from '../../src/pages/settings/model';
import type { WireModelSettings } from '../../src/pages/settings/wire';
import { useRowShown } from '../../src/pages/settings/registry';
import { pluginKey, usePlugins } from '../../src/shell/plugins';
import { SRowCompactScope } from '../../src/ui';

export const PERMISSIONS: PermissionRow[] = [
  { kind: 'screenRecording', label: '屏幕录制', state: 'granted', features: ['屏幕识读', '附上截图', '今日截图额度'] },
  { kind: 'accessibility', label: '辅助功能', state: 'granted', features: ['读窗口文字', '操作电脑'] },
  { kind: 'microphone', label: '麦克风与语音识别', state: 'granted', features: ['按住说话'] },
  { kind: 'automation', label: '自动化', state: 'denied', features: ['读浏览器网址', '在终端运行命令'] },
  { kind: 'notifications', label: '通知', state: 'granted', features: ['系统通知'] },
];

const DIAG = diagView(null);

/** Opens AI 引擎's folded step sections (谁来回答, 账号, 模型), as clicking each head does. */
export function openSteps() {
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-stub="Fold"][data-variant="head"] > [data-stub="SecHead"] button[aria-expanded="false"]')) fireEvent.click(b);
}

type Over = Partial<Omit<SettingsCtxValue, 'model'>>;

export type SettingsHostProps = Over & {
  children: ReactNode;
};

/** 功能's canvas under a router, for a SettingsHost around it in place of the page's own reads. */
export function InFeatures({ children }: { children: ReactNode }) {
  const [router] = useState(() =>
    createRouter({ routeTree: createRootRoute({ component: () => children }), history: createMemoryHistory({ initialEntries: ['/'] }) }),
  );
  return <RouterProvider router={router} />;
}

/** Each plug-in's own rows as 功能's details draw them, for a plug-in saved or running on. */
export function FeatureRows() {
  const { model } = useSettings();
  const running = usePlugins();
  const shown = useRowShown();
  const services = useServices();
  const components = useComponents();
  const ids: PluginId[] = ['light_ai', 'voice', 'screen_awareness', 'screen_reading', 'coding_sessions', 'daily_brief', 'personal_agent', 'computer_use', 'screen_live', 'motion_generation', 'motion_capture'];
  return (
    <FeatureServices.Provider value={services.runtimes}>
      {ids
        .filter((id) => (model.vals[pluginKey(id)] === true || running[id]) && shown(pluginKey(id)))
        .map((id) => (
          <SRowCompactScope key={id}><FeatureSettings plugin={id} services={services} components={components} /></SRowCompactScope>
        ))}
    </FeatureServices.Provider>
  );
}

/** The model starts from the context's native, runtime and models; its confirm card and toast are drawn after `children`. */
export function SettingsHost(props: SettingsHostProps) {
  const [client] = useState(() => {
    const made = createQueryClient();
    if (props.native) made.setQueryData(SAVED_QUERY.queryKey, props.native);
    return made;
  });
  return <QueryClientProvider client={client}><Host {...props} /></QueryClientProvider>;
}

function Host({ children, ...over }: SettingsHostProps) {
  // agentd's replies, over what the test gave.
  const [replies, setReplies] = useState<{ runtime?: WireRuntimePublic; models?: WireModelSettings }>({});
  const runtime = replies.runtime ? runtimeView(replies.runtime) : (over.runtime ?? null);
  const models = replies.models ?? over.models ?? null;
  // The test's values, then what a save put over them.
  const { data: read } = useQuery({ ...SAVED_QUERY, enabled: false });
  const native = useMemo(() => (over.native ? { ...over.native, ...read } : null), [over.native, read]);
  const model = useSettingsModel({
    native, runtime: runtime?.wire ?? null, models,
    merge: (target, reply) => setReplies((r) => ({ ...r, [target]: reply })),
  });
  const ctx: SettingsCtxValue = {
    model,
    ro: false,
    agentdOff: false,
    hl: null,
    item: null,
    caps: window.agenticComplex!.capabilities,
    native: null,
    runtimeChecking: false,
    recheckRuntime: async () => runtime,
    diag: DIAG,
    blacklist: null,
    scopes: [],
    reload: () => {},
    perms: PERMISSIONS,
    recheckPerms: async () => 'granted',
    goRow: () => {},
    goPage: () => {},
    // An override left undefined keeps the default.
    ...Object.fromEntries(Object.entries(over).filter(([, v]) => v !== undefined)),
    runtime,
    models,
  };
  return (
      <SettingsCtx.Provider value={ctx}>
        {children}
        {model.confirm && (
          <div role="dialog" aria-label={model.confirm.title}>
            {model.confirm.warning && <p>{model.confirm.warning}</p>}
            {model.confirm.list?.map((x) => <p key={x}>{x}</p>)}
            {model.confirm.note && <p>{model.confirm.note}</p>}
            <button type="button" onClick={() => void model.confirm?.onConfirm()}>
              {model.confirm.confirmLabel}
            </button>
            <button
              type="button"
              onClick={() => {
                model.confirm?.onCancel?.();
                model.ask(null);
              }}
            >
              {model.confirm.cancelLabel ?? '取消'}
            </button>
          </div>
        )}
        {model.toast && <output data-testid="toast">{model.toast.message}</output>}
        {model.toast?.action && (
          <button type="button" data-testid="toast-action" onClick={model.toast.action.onClick}>
            {model.toast.action.label}
          </button>
        )}
      </SettingsCtx.Provider>
  );
}
