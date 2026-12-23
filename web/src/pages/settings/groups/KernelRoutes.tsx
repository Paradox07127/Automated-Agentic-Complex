import { useState } from 'react';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { runtimeError } from '../../../domain/runtimeError';
import type { WireKernelModel, WireRoutePurpose } from '../../../domain/wire';
import { Table, TableCell, TableHead, TableRow } from '../../../ui';
import { failure, readKernelModels, type AcpAgent } from '../api';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { effortOptions, KERNEL_LABEL, modelOptions, ROUTES, routeIds, type Opt } from '../fields';
import { labelOf } from '../registry';
import { Slab } from '../Slab';
import { usable } from './KernelCard';
import styles from '../groups.module.css';

/** Purposes that take the main effort on 跟随主内核; the others keep their own app default. */
const MAIN_EFFORT: ReadonlySet<WireRoutePurpose> = new Set(['chat', 'background', 'computer']);

/** Purposes that take an agent whose own tools stay on (engine.py `route`). */
const OPEN: ReadonlySet<WireRoutePurpose> = new Set(['chat', 'computer']);
const UNLOCKABLE = 'acp_agent_unlockable';

export interface KernelModels {
  lists: Readonly<Record<string, WireKernelModel[]>>;
  failed: Readonly<Record<string, string>>;
  refreshing: string | null;
  refresh: (key: string) => void;
}

const split = (key: string): [string, string | null] => (key.startsWith('acp:') ? ['acp', key.slice(4)] : [key, null]);

/** Keys name kernels as the route cells do ('codex', `acp:<id>`); a new `stamp` (the saved kernel, account source or executable) reads them all again. */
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

export function KernelRoutes({ agents, models }: { agents: AcpAgent[]; models: KernelModels }) {
  const { t } = useTranslation('settingsGroups');
  const { model, runtime } = useSettings();
  const c = useControls();
  // ACP agents with their own kernel are offered as that kernel.
  const local = agents.filter((a) => a.source === 'local' && !a.native_backend);
  const withheld = local.filter((a) => !a.lockable).map((a) => a.name);
  const kernels = (p: WireRoutePurpose): Opt[] => [
    { value: '', label: t('kernelRoutes.followMain') },
    ...runtime!.runtimes.filter((r) => r.id !== 'acp' && usable(r)).map((r) => ({ value: r.id, label: KERNEL_LABEL[r.id] ?? r.name })),
    ...local.filter((a) => a.lockable || OPEN.has(p)).map((a) => ({ value: `acp:${a.id}`, label: a.name })),
  ];
  // A saved kernel that is no longer offered still shows as itself.
  const optionsFor = (p: WireRoutePurpose, v: string): Opt[] => {
    const offered = kernels(p);
    return offered.some((o) => o.value === v) ? offered : [...offered, { value: v, label: v.startsWith('acp:') ? v.slice(4) : (KERNEL_LABEL[v] ?? v) }];
  };
  return (
    <Slab id="routes" indent title={labelOf('routes')}>
        <Table
          label={t('kernelRoutes.label')}
          head={
            <TableHead>
              <TableCell head>{t('kernelRoutes.purposeHead')}</TableCell>
              <TableCell head>{t('shared.table.kernel')}</TableCell>
              <TableCell head>{t('shared.model')}</TableCell>
              <TableCell head>{t('kernelRoutes.effort')}</TableCell>
            </TableHead>
          }
        >
          {ROUTES.map((p) => {
            const id = routeIds(p);
            const kernel = String(model.value(id.kernel) ?? '');
            const picked = String(model.value(id.model) ?? '');
            const list = kernel ? (models.lists[kernel] ?? null) : null;
            const purpose = t(`kernelRoutes.purpose.${p}`);
            const follow = <span className={styles.t3}>{t('kernelRoutes.sameAsMain')}</span>;
            const field = c.text(id.model, t('kernelRoutes.modelOf', { purpose }), t('shared.defaultModel'));
            const why = models.failed[kernel];
            const modelCell = list ? (
              c.select(id.model, modelOptions(list, picked), false, t('kernelRoutes.modelOf', { purpose }))
            ) : why ? (
              <>
                {field}
                <div className={styles.t3}>{t('shared.modelsFetchFailed', { error: why })}</div>
              </>
            ) : (
              field
            );
            // A model or effort kept from another kernel would be sent to this one.
            const pickKernel = (k: string) => void model.set(id.kernel, k, { [id.model]: '', [id.effort]: '' });
            return (
              <TableRow key={p} id={p}>
                <TableCell>{purpose}</TableCell>
                <TableCell>
                  {c.select(id.kernel, optionsFor(p, kernel), false, t('kernelRoutes.kernelOf', { purpose }), pickKernel)}
                  {runtime!.wire.routes[p].error === UNLOCKABLE && <div className={styles.t3}>{runtimeError(UNLOCKABLE)!.label}</div>}
                </TableCell>
                <TableCell>{kernel ? modelCell : follow}</TableCell>
                <TableCell>
                  {kernel ? (
                    c.select(id.effort, effortOptions(list, picked, String(model.value(id.effort) ?? '')), false, t('kernelRoutes.effortOf', { purpose }))
                  ) : MAIN_EFFORT.has(p) ? (
                    follow
                  ) : (
                    <span className={styles.t3}>{t('kernelRoutes.appDefault')}</span>
                  )}
                </TableCell>
              </TableRow>
            );
          })}
        </Table>
        {withheld.length > 0 && <p className={styles.note}>{t('kernelRoutes.withheld', { names: withheld.join(t('kernelRoutes.nameJoin')) })}</p>}
    </Slab>
  );
}
