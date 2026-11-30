import { useCallback, useEffect, useRef, useState } from 'react';
import type { WireKernelModel } from '../../../domain/wire';
import { Table, TableCell, TableHead, TableRow } from '../../../ui';
import { failure, readKernelModels, type AcpAgent } from '../api';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { effortOptions, KERNEL_LABEL, modelOptions, ROUTES, routeIds, type Opt, type TableRoute } from '../fields';
import { labelOf } from '../registry';
import { Slab } from '../Slab';
import styles from '../groups.module.css';

const PURPOSE: Record<TableRoute, string> = {
  chat: '对话',
  background: '后台任务',
  judge: '主动判断',
  understand: '屏幕理解',
  memory: '记忆与日志',
  computer: '电脑操作',
};

/** Purposes that take the main effort on 跟随主内核; the others keep their own app default. */
const MAIN_EFFORT: ReadonlySet<TableRoute> = new Set(['chat', 'background', 'computer']);

/** Model lists by kernel, keyed as the route cells name kernels ('codex', `acp:<id>`); a kernel without one (reading or failed) has none. */
export interface KernelModels {
  lists: Readonly<Record<string, WireKernelModel[]>>;
  refresh: (key: string) => void;
}

const split = (key: string): [string, string | null] => (key.startsWith('acp:') ? ['acp', key.slice(4)] : [key, null]);

/** Reads each kernel in `keys` once; a new `stamp` (the saved kernel, account source or executable) reads them all again. */
export function useKernelModels(keys: readonly string[], stamp: string): KernelModels {
  const { model } = useSettings();
  const [lists, setLists] = useState<Record<string, WireKernelModel[]>>({});
  const asked = useRef<{ stamp: string; keys: Set<string> }>({ stamp, keys: new Set() });
  const wanted = [...new Set(keys.filter((k) => k && k !== 'acp:'))].sort().join('\n');
  useEffect(() => {
    if (asked.current.stamp !== stamp) {
      asked.current = { stamp, keys: new Set() };
      setLists({});
    }
    const round = asked.current;
    for (const k of wanted ? wanted.split('\n') : []) {
      if (round.keys.has(k)) continue;
      round.keys.add(k);
      readKernelModels(...split(k)).then(
        (r) => asked.current === round && setLists((l) => ({ ...l, [k]: r.models })),
        () => {},
      );
    }
  }, [wanted, stamp]);
  const { notify } = model;
  const refresh = useCallback(
    (k: string) =>
      void readKernelModels(...split(k), true).then(
        (r) => {
          setLists((l) => ({ ...l, [k]: r.models }));
          notify({ message: `已获取模型列表：${r.models.length} 个可用` });
        },
        (e) => notify({ message: `未能获取模型列表：${failure(e).text}`, severity: 'danger', persistent: true }),
      ),
    [notify],
  );
  return { lists, refresh };
}

/** 按用途指定: each purpose's kernel, model and effort; a row on 跟随主内核 runs on the kernel picked above with its model, and 对话, 后台任务 and 电脑操作 with its effort too. */
export function KernelRoutes({ agents, models }: { agents: AcpAgent[]; models: KernelModels }) {
  const { model, runtime } = useSettings();
  const c = useControls();
  if (!runtime) return null;
  // ACP agents with their own kernel are offered as that kernel.
  const kernels: Opt[] = [
    { value: '', label: '跟随主内核' },
    ...runtime.runtimes.filter((r) => r.id !== 'acp' && r.available !== false).map((r) => ({ value: r.id, label: KERNEL_LABEL[r.id] ?? r.name })),
    ...agents.filter((a) => a.source === 'local' && !a.native_backend).map((a) => ({ value: `acp:${a.id}`, label: a.name })),
  ];
  // A saved kernel that is no longer offered still shows as itself.
  const optionsFor = (v: string): Opt[] => (kernels.some((o) => o.value === v) ? kernels : [...kernels, { value: v, label: v.startsWith('acp:') ? v.slice(4) : (KERNEL_LABEL[v] ?? v) }]);
  return (
    <Slab id="routes" indent title={labelOf('routes')}>
        <Table
          label="按用途指定"
          head={
            <TableHead>
              <TableCell head>用途</TableCell>
              <TableCell head>内核</TableCell>
              <TableCell head>模型</TableCell>
              <TableCell head>强度</TableCell>
            </TableHead>
          }
        >
          {ROUTES.map((p) => {
            const id = routeIds(p);
            const kernel = String(model.value(id.kernel) ?? '');
            const picked = String(model.value(id.model) ?? '');
            const list = kernel ? (models.lists[kernel] ?? null) : null;
            const follow = <span className={styles.t3}>同主内核</span>;
            const modelCell = list ? c.select(id.model, modelOptions(list, picked), [], false, `${PURPOSE[p]}的模型`) : c.text(id.model, `${PURPOSE[p]}的模型`, '默认模型');
            return (
              <TableRow key={p} id={p}>
                <TableCell>{PURPOSE[p]}</TableCell>
                <TableCell>{c.select(id.kernel, optionsFor(kernel), [], false, `${PURPOSE[p]}的内核`)}</TableCell>
                <TableCell>{kernel ? modelCell : follow}</TableCell>
                <TableCell>
                  {kernel ? (
                    c.select(id.effort, effortOptions(list, picked, String(model.value(id.effort) ?? '')), [], false, `${PURPOSE[p]}的强度`)
                  ) : MAIN_EFFORT.has(p) ? (
                    follow
                  ) : (
                    <span className={styles.t3}>应用默认</span>
                  )}
                </TableCell>
              </TableRow>
            );
          })}
        </Table>
    </Slab>
  );
}
