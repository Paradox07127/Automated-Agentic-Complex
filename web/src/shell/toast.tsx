import { create } from 'zustand';
import i18next from '../i18n';
import { staysOpen, Toast, type ToastProps } from '../ui';
import { keepsPage } from './pageInUse';
import styles from './Toast.module.css';

export interface ToastOptions extends Omit<ToastProps, 'message' | 'onClose'> {
  /** The rows whose save failed, or `chat` for a try there: once all of them are `settled` the notice goes. */
  about?: readonly string[];
}

export type PushToast = (message: string, opts?: ToastOptions) => void;

interface Item extends ToastOptions {
  id: number;
  message: string;
}

const MAX = 3;
let seq = 0;

const useQueue = create<{ items: Item[] }>(() => ({ items: [] }));
keepsPage(() => useQueue.getState().items.length > 0);
// A toast's text is in the language it was pushed in.
i18next.on('languageChanged', () => useQueue.setState((s) => ({ items: s.items.filter(staysOpen) })));

const isUndo = (x: ToastOptions) => x.action?.label === i18next.t('common:actions.undo');

/** A new 撤销 toast replaces the one still showing: only the latest change can be undone from here. The same failure again
 *  replaces its first notice and stands for the rows of both. The newest failures stay until closed, and the newest other notice shows beside them. */
export const toast: PushToast = (message, opts = {}) => {
  seq += 1;
  const id = seq;
  useQueue.setState((s) => {
    const about = [...(s.items.find((x) => staysOpen(x) && x.message === message)?.about ?? []), ...(opts.about ?? [])];
    const item = { id, message, ...opts, about };
    const items = [...s.items.filter((x) => !(isUndo(item) && isUndo(x)) && !(staysOpen(x) && x.message === message)), item];
    const open = items.filter(staysOpen).slice(-MAX), brief = items.filter((x) => !staysOpen(x)).slice(-Math.max(1, MAX - open.length));
    return { items: items.filter((x) => open.includes(x) || brief.includes(x)) };
  });
};

/** These rows are saved: a notice goes with the last of its rows. */
export function settled(rows: readonly string[]): void {
  useQueue.setState((s) => ({
    items: s.items.flatMap((x) => {
      const about = x.about?.filter((row) => !rows.includes(row));
      return x.about?.length && !about?.length ? [] : [{ ...x, about }];
    }),
  }));
}

/** The rows `<of>:<part>:<key>` whose values differ between two sets of values. */
export const changedRows = (of: string, was: object, next: object): string[] =>
  Object.entries(next).flatMap(([part, values]: [string, object | null]) => {
    const old = (was as Record<string, Record<string, unknown> | null | undefined>)[part] ?? {}, now = (values ?? {}) as Record<string, unknown>;
    return Object.keys({ ...old, ...now }).filter((k) => JSON.stringify(old[k]) !== JSON.stringify(now[k])).map((k) => `${of}:${part}:${k}`);
  });

function dismiss(id: number): void {
  useQueue.setState((s) => ({ items: s.items.filter((x) => x.id !== id) }));
}

export function ToastHost() {
  const items = useQueue((s) => s.items);
  if (items.length === 0) return null;
  return (
    <div className={styles.host} aria-live="polite">
      {items.map(({ id, about: _, ...t }) => (
        <Toast key={id} {...t} onClose={() => dismiss(id)} />
      ))}
    </div>
  );
}
