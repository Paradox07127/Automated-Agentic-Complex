// One settings group's context for tests: nothing loaded, agentd up, every row writable; a test overrides only what differs.
import { useState, type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { createQueryClient } from '../../src/data/queryClient';
import { fireEvent } from '@testing-library/react';
import { PERMISSIONS } from '../../src/mock/fixtures';
import { SettingsCtx, type SettingsCtxValue } from '../../src/pages/settings/ctx';
import { diagView } from '../../src/pages/settings/diag';
import { useSettingsModel, type ModelInit } from '../../src/pages/settings/model';

const DIAG = diagView(null);

/** Opens AI 引擎's folded step sections (谁来回答, 账号, 模型), as clicking each head does. */
export function openSteps() {
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-stub="Fold"][data-variant="head"] > [data-stub="SecHead"] button[aria-expanded="false"]')) fireEvent.click(b);
}

type Over = Partial<Omit<SettingsCtxValue, 'model'>>;

export type SettingsHostProps = Over & {
  init?: ModelInit;
  /** When the running agentd started, for the model's pending-restart rows. */
  agentdStartedAt?: number | null;
  children: ReactNode;
};

/** The model starts from the context's native, runtime and models; its confirm card and toast are drawn after `children`. */
export function SettingsHost({ init = {}, agentdStartedAt, children, ...over }: SettingsHostProps) {
  const model = useSettingsModel(init, { native: over.native ?? null, runtime: over.runtime?.wire ?? null, models: over.models ?? null, agentdStartedAt });
  const runtime = over.runtime ?? null;
  // 功能's cards read GET /plugins through the query cache.
  const [client] = useState(createQueryClient);
  const ctx: SettingsCtxValue = {
    model,
    ro: false,
    agentdOff: false,
    hl: null,
    demo: null,
    item: null,
    caps: window.agenticComplex!.capabilities,
    native: null,
    runtime,
    runtimeChecking: false,
    recheckRuntime: async () => runtime,
    models: null,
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
  };
  return (
    <QueryClientProvider client={client}>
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
    </QueryClientProvider>
  );
}
