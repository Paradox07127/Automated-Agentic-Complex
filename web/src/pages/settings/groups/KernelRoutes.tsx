import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { WireKernelModel } from '../../../domain/wire';
import { Table, TableCell, TableHead, TableRow } from '../../../ui';
import { failure, readKernelModels, type AcpAgent } from '../api';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { effortOptions, KERNEL_LABEL, modelOptions, ROUTES, routeIds, type Opt, type TableRoute } from '../fields';
import { labelOf } from '../registry';
import { Slab } from '../Slab';
import { usable } from './KernelCard';
import styles from '../groups.module.css';

/** Purposes that take the main effort on 跟随主内核; the others keep their own app default. */
const MAIN_EFFORT: ReadonlySet<TableRoute> = new Set(['chat', 'background', 'computer']);

/** Model lists by kernel, keyed as the route cells name kernels ('codex', `acp:<id>`); a kernel without one (reading or failed) has none, and
 *  `failed` says why the last read failed. */
export interface KernelModels {
  lists: Readonly<Record<string, WireKernelModel[]>>;
  failed: Readonly<Record<string, string>>;
  refreshing: string | null;
  refresh: (key: string) => void;
}

const split = (key: string): [string, string | null] => (key.startsWith('acp:') ? ['acp', key.slice(4)] : [key, null]);

/** Reads each kernel in `keys` once; a new `stamp` (the saved kernel, account source or executable) reads them all again. */
export function useKernelModels(keys: readonly string[], stamp: string): KernelModels {
  const { t } = useTranslation('settingsGroups');
  const { model } = useSettings();
  const [lists, setLists] = useState<Record<string, WireKernelModel[]>>({});
  const [failed, setFailed] = useState<Record<string, string>>({});
  const [refreshing, setRefreshing] = useState<string | null>(null);
  const asked = useRef<{ stamp: string; keys: Set<string> }>({ stamp, keys: new Set() });
  const wanted = [...new Set(keys.filter((k) => k && k !== 'acp:'))].sort().join('\n');
  useEffect(() => {
    if (asked.current.stamp !== stamp) {
      asked.current = { stamp, keys: new Set() };
      setLists({});
      setFailed({});
    }
    const round = asked.current;
    for (const k of wanted ? wanted.split('\n') : []) {
      if (round.keys.has(k)) continue;
      round.keys.add(k);
      readKernelModels(...split(k)).then(
        (r) => asked.current === round && setLists((l) => ({ ...l, [k]: r.models })),
        (e) => {
          if (asked.current !== round) return;
          // Read again on the next change of the route kernels.
          round.keys.delete(k);
          setFailed((f) => ({ ...f, [k]: failure(e).reason }));
        },
      );
    }
  }, [wanted, stamp]);
  const { notify } = model;
  const refresh = useCallback(
    (k: string) => {
      setRefreshing(k);
      void readKernelModels(...split(k), true)
        .then(
          (r) => {
            setLists((l) => ({ ...l, [k]: r.models }));
            notify({ message: t('shared.modelsFetched', { count: r.models.length }) });
          },
          (e) => notify({ message: t('shared.modelsFetchFailed', { error: failure(e).text }), severity: 'danger', persistent: true }),
        )
        .finally(() => setRefreshing((cur) => (cur === k ? null : cur)));
    },
    [notify, t],
  );
  return { lists, failed, refreshing, refresh };
}

/** 按用途指定: each purpose's kernel, model and effort; a row on 跟随主内核 runs on the kernel picked above with its model, and 对话, 后台任务 and 电脑操作 with its effort too. */
export function KernelRoutes({ agents, models }: { agents: AcpAgent[]; models: KernelModels }) {
  const { t } = useTranslation('settingsGroups');
  const { model, runtime } = useSettings();
  const c = useControls();
  // ACP agents with their own kernel are offered as that kernel.
  const kernels: Opt[] = [
    { value: '', label: t('kernelRoutes.followMain') },
    ...runtime!.runtimes.filter((r) => r.id !== 'acp' && usable(r)).map((r) => ({ value: r.id, label: KERNEL_LABEL[r.id] ?? r.name })),
    ...agents.filter((a) => a.source === 'local' && !a.native_backend).map((a) => ({ value: `acp:${a.id}`, label: a.name })),
  ];
  // A saved kernel that is no longer offered still shows as itself.
  const optionsFor = (v: string): Opt[] => (kernels.some((o) => o.value === v) ? kernels : [...kernels, { value: v, label: v.startsWith('acp:') ? v.slice(4) : (KERNEL_LABEL[v] ?? v) }]);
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
              c.select(id.model, modelOptions(list, picked), [], false, t('kernelRoutes.modelOf', { purpose }))
            ) : why ? (
              <>
                {field}
                <div className={styles.t3}>{t('shared.modelsFetchFailed', { error: why })}</div>
              </>
            ) : (
              field
            );
            // A model or effort kept from another kernel would be sent to this one; the saved kernel gets its saved ones back.
            const pickKernel = (k: string) => {
              if (k === kernel) return;
              const back = k === String(model.vals[id.kernel] ?? '');
              model.set(id.kernel, k);
              model.set(id.model, back ? (model.vals[id.model] ?? '') : '');
              model.set(id.effort, back ? (model.vals[id.effort] ?? '') : '');
            };
            return (
              <TableRow key={p} id={p}>
                <TableCell>{purpose}</TableCell>
                <TableCell>{c.select(id.kernel, optionsFor(kernel), [], false, t('kernelRoutes.kernelOf', { purpose }), pickKernel)}</TableCell>
                <TableCell>{kernel ? modelCell : follow}</TableCell>
                <TableCell>
                  {kernel ? (
                    c.select(id.effort, effortOptions(list, picked, String(model.value(id.effort) ?? '')), [], false, t('kernelRoutes.effortOf', { purpose }))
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
    </Slab>
  );
}
