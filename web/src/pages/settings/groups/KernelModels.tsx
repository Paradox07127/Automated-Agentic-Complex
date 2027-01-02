import { useState } from 'react';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import type { WireKernelModel } from '../../../domain/wire';
import { failure, readKernelModels, type AcpAgent } from '../api';
import { StatusTag } from '../../../ui';
import { useControls } from '../controls';
import { cleanModelId } from '../cleanInput';
import { useSettings } from '../ctx';
import { KERNEL_LABEL, modelOptions, type Opt } from '../fields';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import { runtimeProblem } from '../runtimeProblem';
import { kernelBreak } from '../../../features/kernel';
import { breakLabel, usable, useChainFix, usingText } from './EngineState';
import engine from './Engine.module.css';
import styles from '../groups.module.css';

export interface KernelModels {
  lists: Readonly<Record<string, WireKernelModel[]>>;
  failed: Readonly<Record<string, string>>;
  refreshing: string | null;
  refresh: (key: string) => void;
}

const split = (key: string): [string, string | null] => (key.startsWith('acp:') ? ['acp', key.slice(4)] : [key, null]);

/** Keys name kernels as `background` does ('codex', `acp:<id>`); a new `stamp` (the saved kernel, account source or executable) reads them all again. */
export function useKernelModels(keys: readonly string[], stamp: string): KernelModels {
  const { t } = useTranslation('settingsGroups');
  const { notify } = useSettings().model;
  const qc = useQueryClient();
  const [refreshing, setRefreshing] = useState<string | null>(null);
  const wanted = [...new Set(keys.filter((k) => k && k !== 'acp:'))];
  const keyOf = (k: string) => ['settings', 'kernel-models', stamp, k];
  const reads = useQueries({ queries: wanted.map((k) => ({ queryKey: keyOf(k), queryFn: () => readKernelModels(...split(k)).then((r) => r.models), refetchOnWindowFocus: false })) });
  const refresh = (k: string) => {
    setRefreshing(k);
    void readKernelModels(...split(k), true)
      .then(
        (r) => {
          qc.setQueryData(keyOf(k), r.models);
          notify({ message: t('shared.modelsFetched', { count: r.models.length }) });
        },
        (e) => notify({ message: t('shared.modelsFetchFailed', { error: failure(e).text }), severity: 'danger' }),
      )
      .finally(() => setRefreshing((cur) => (cur === k ? null : cur)));
  };
  return {
    lists: Object.fromEntries(wanted.flatMap((k, i) => (reads[i]!.data ? [[k, reads[i]!.data]] : []))),
    failed: Object.fromEntries(wanted.flatMap((k, i) => (reads[i]!.isError ? [[k, failure(reads[i]!.error).reason]] : []))),
    refreshing,
    refresh,
  };
}

/** An agent whose own tools cannot be turned off takes no work nobody watches. */
const UNLOCKABLE = 'acp_agent_unlockable';

/** 后台用的模型: the engine and model of everything but the conversation with her and what she does in it. */
export function BackgroundRow({ agents, models }: { agents: AcpAgent[]; models: KernelModels }) {
  const { t } = useTranslation('settingsGroups');
  const { model, runtime } = useSettings();
  const c = useControls();
  const label = labelOf('background');
  const rt = runtime!;
  const saved = rt.wire.background;
  const { using, ready, error, backend } = rt.wire.routes.background;
  const cur = rt.runtimes.find((r) => r.id === backend);
  // The steps above tell of a switched-off AI 对话 and of the main engine.
  const stuck = error === UNLOCKABLE ? runtimeProblem(error, model.vals).label
    : saved && !ready && error !== 'plugin_off' ? (breakLabel(cur ? kernelBreak(cur) : -1) ?? runtimeProblem(error ?? '', model.vals).label) : null;
  const standsIn = !saved && rt.wire.backend === 'acp' && backend === 'pi';
  const moved = !ready ? null : standsIn ? t('background.standIn') : saved && using ? usingText(rt, saved, using) : null;
  const chain = useChainFix(stuck && error !== UNLOCKABLE ? cur : undefined);
  const kernel = String(model.value('background') ?? '');
  const picked = String(model.value('backgroundModel') ?? '');
  const local = agents.filter((a) => a.found);
  const withheld = local.filter((a) => !a.lockable).map((a) => a.name);
  const kernels: Opt[] = [
    { value: '', label: t('background.followMain') },
    ...rt.runtimes.filter((r) => r.id !== 'acp' && usable(r)).map((r) => ({ value: r.id, label: KERNEL_LABEL[r.id] ?? r.name })),
    ...local.filter((a) => a.lockable).map((a) => ({ value: `acp:${a.id}`, label: a.name })),
  ];
  // A saved kernel that is no longer offered still shows as itself.
  if (!kernels.some((o) => o.value === kernel)) kernels.push({ value: kernel, label: kernel.startsWith('acp:') ? (agents.find((a) => a.id === kernel.slice(4))?.name ?? kernel.slice(4)) : (KERNEL_LABEL[kernel] ?? kernel) });
  const list = models.lists[kernel];
  const why = models.failed[kernel];
  const name = t('background.model');
  return (
    <SetRow
      id="background"
      title={label}
      desc={why ? t('shared.modelsFetchFailed', { error: why }) : t('background.desc')}
      state={stuck && !/_(pending|checking)$/.test(error ?? '') && <StatusTag state="broken" label={t('engine.stop')} />}
      control={
        <>
          {/* A model kept from another kernel would be sent to this one. */}
          {c.select('background', kernels, false, label, (k) => void model.set('background', k, { backgroundModel: '' }))}
          {kernel && (list ? c.select('backgroundModel', modelOptions(list, picked), false, name) : c.text('backgroundModel', name, t('shared.defaultModel'), undefined, cleanModelId))}
        </>
      }
    >
      {(stuck ?? moved) && (
        <div className={styles.note}>
          {stuck ?? moved}
          {chain && <div>{chain.why}</div>}
          {chain && <div className={engine.acts}>{chain.acts}</div>}
        </div>
      )}
      {withheld.length > 0 && <div className={styles.note}>{t('background.withheld', { names: withheld.join(i18next.t('settings:listSep')) })}</div>}
    </SetRow>
  );
}
