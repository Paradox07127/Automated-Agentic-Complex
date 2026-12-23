import { create } from 'zustand';
import i18next from '../i18n';
import { staysOpen, Toast, type ToastProps } from '../ui';
import { keepsPage } from './pageInUse';
import styles from './Toast.module.css';

export type ToastOptions = Omit<ToastProps, 'message' | 'onClose'>;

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
 *  replaces its first notice, and a full queue drops what times out before a failure the user has not closed. */
export const toast: PushToast = (message, opts = {}) => {
  seq += 1;
  const item = { id: seq, message, ...opts };
  useQueue.setState((s) => {
    const items = [...s.items.filter((x) => !(isUndo(item) && isUndo(x)) && !(staysOpen(x) && x.message === message)), item];
    return { items: items.length > MAX ? items.toSpliced(Math.max(0, items.findIndex((x) => !staysOpen(x))), 1) : items };
  });
};

function dismiss(id: number): void {
  useQueue.setState((s) => ({ items: s.items.filter((x) => x.id !== id) }));
}

export function ToastHost() {
  const items = useQueue((s) => s.items);
  if (items.length === 0) return null;
  return (
    <div className={styles.host} aria-live="polite">
      {items.map(({ id, ...t }) => (
        <Toast key={id} {...t} onClose={() => dismiss(id)} />
      ))}
    </div>
  );
}
