import { create } from 'zustand';
import i18next from '../i18n';
import { Toast, type ToastProps } from '../ui';
import { keepsPage } from './pageInUse';
import styles from './Toast.module.css';

export type ToastOptions = Omit<ToastProps, 'message' | 'onClose'>;

/** Push a toast into the shell's queue; the Toast itself times out (2.5 s, 4 s with an action, errors stay) and reports back. */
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
i18next.on('languageChanged', () => useQueue.setState({ items: [] }));

const isUndo = (x: ToastOptions) => x.action?.label === i18next.t('common:actions.undo');

/** A new 撤销 toast replaces the one still showing: only the latest change can be undone from here. */
export const toast: PushToast = (message, opts = {}) => {
  seq += 1;
  const item = { id: seq, message, ...opts };
  useQueue.setState((s) => ({ items: [...(isUndo(item) ? s.items.filter((x) => !isUndo(x)) : s.items), item].slice(-MAX) }));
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
