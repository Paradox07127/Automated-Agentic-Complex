// Page plumbing: the page's hash query, and confirm plus toast feedback.
import { useMemo, useState, type ReactNode } from 'react';
import { useRouterState } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { Btn, Dialog, ErrBar, type BtnProps } from '../ui';
import { toast, type PushToast } from './toast';

/** Page-specific hash query (`?tab=…&ptab=…`) next to the shell's demo flags. */
export function usePageParams(): URLSearchParams {
  const search = useRouterState({ select: (s) => s.location.searchStr });
  return useMemo(() => new URLSearchParams(search), [search]);
}

/** What a confirm asks: `alarm` is the dialog's red strip over it, `warning` a bar under it. */
interface Question {
  title: string;
  list?: readonly string[];
  note?: ReactNode;
  children?: ReactNode;
  warning?: string;
  danger?: boolean;
  alarm?: string;
  confirmLabel: string;
  cancelLabel?: string;
}

export interface ConfirmSpec extends Question {
  onConfirm: () => void | Promise<void>;
  onCancel?: () => void;
}

interface ConfirmProps extends Question {
  /** The confirm key's mark. */
  tail?: BtnProps['tail'];
  /** The Esc mark on 取消, on the pages that draw it. */
  kbd?: 'esc';
  busy?: boolean;
  /** Why the confirm key cannot be pressed yet. */
  off?: string | null;
  /** A key between the two. */
  extra?: ReactNode;
  onCancel: () => void;
  onConfirm: () => void;
}

/** The confirm dialog; its page says when it is there. */
export function Confirm({ title, list, note, children, warning, danger, alarm, confirmLabel, cancelLabel, tail, kbd, busy, off, extra, onCancel, onConfirm }: ConfirmProps) {
  const { t } = useTranslation();
  return (
    <Dialog
      open
      danger={danger}
      alarm={alarm}
      title={title}
      onClose={onCancel}
      footer={
        <>
          <Btn variant="secondary" tail="close" kbd={kbd} onClick={onCancel}>
            {cancelLabel ?? t('actions.cancel')}
          </Btn>
          {extra}
          <Btn variant={danger ? 'danger' : 'primary'} tail={tail ?? (danger ? 'warn' : undefined)} loading={busy} disabled={off != null} disabledReason={off ?? undefined} onClick={onConfirm}>
            {confirmLabel}
          </Btn>
        </>
      }
    >
      {list && list.length > 0 && (
        <ul>
          {list.map((x) => (
            <li key={x}>{x}</li>
          ))}
        </ul>
      )}
      {note && <p>{note}</p>}
      {children}
      {warning && <ErrBar tone="warning" message={warning} />}
    </Dialog>
  );
}

export type Toast = PushToast;

/** Page confirm dialog plus the shell toast. */
export function useFeedback(): { toast: Toast; ask: (spec: ConfirmSpec) => void; node: ReactNode } {
  const [spec, setSpec] = useState<ConfirmSpec | null>(null);
  const close = () => setSpec(null);
  const node = spec && <Confirm {...spec} kbd="esc" onCancel={() => (close(), spec.onCancel?.())} onConfirm={() => (close(), void spec.onConfirm())} />;
  return { toast, ask: setSpec, node };
}
