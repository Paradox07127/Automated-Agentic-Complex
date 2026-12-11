// 流水线页和片段抽屉的观察写操作：删除片段、排除名单（/blacklist）、更正推断、清除本轮上下文。
import { useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { del, post, put, seg } from '../../bridge/agentd';
import { dropRecordReads } from '../../data/accessReset';
import { BLACKLIST_KEY } from '../../data/blacklist';
import { DIAG_STATE_KEY } from '../../data/diag';
import { FACTS_KEY } from '../../data/memory';
import type { Episode } from '../../domain';
import { toast } from '../../shell/toast';
import { Btn, Dialog, ErrBar } from '../../ui';
import { errorText, KEY, type TaskGuess } from './data';

/** A confirm: the question, a note and a warning under it; danger makes the confirm red. */
export interface ConfirmSpec {
  title: string;
  note?: string;
  warning?: string;
  danger?: boolean;
  confirmLabel: string;
  cancelLabel?: string;
  onConfirm: () => void;
}

/** Minutes an activity correction holds. */
const CORRECTION_MIN = 60;

/** What a failed write says it did not do (`actions.failed.*`). */
type Verb = 'exclude' | 'undo' | 'correct' | 'reject' | 'clear';

export interface ObserveActions {
  confirmNode: ReactNode;
  deleteEpisode: (e: Episode, memories: number, done: () => void) => void;
  exclude: (app: string) => void;
  correct: (code: string | null, label: string) => void;
  rejectGuess: (g: TaskGuess) => void;
  clearItems: (types: string[]) => void;
}

export function useActions(): ObserveActions {
  const { t } = useTranslation(['observe', 'common']);
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState<ConfirmSpec | null>(null);
  const refresh = (...keys: ReadonlyArray<readonly unknown[]>) => keys.forEach((queryKey) => void qc.invalidateQueries({ queryKey }));
  /** `undo` gets the reply and returns the undo, or undefined when this write changed nothing to take back. */
  const run = async <R,>(what: Verb, write: () => Promise<R>, done: string, keys: ReadonlyArray<readonly unknown[]>, undo?: (r: R) => (() => void) | undefined) => {
    try {
      const r = await write();
      const back = undo?.(r);
      toast(done, back ? { action: { label: t('common:actions.undo'), onClick: back } } : {});
    } catch (e) {
      toast(t(`actions.failed.${what}`, { reason: errorText(e) }));
    }
    refresh(...keys);
  };
  const confirmNode = confirm && (
    <Dialog
      open
      danger={confirm.danger}
      title={confirm.title}
      onClose={() => setConfirm(null)}
      footer={
        <>
          <Btn variant="secondary" kbd="esc" onClick={() => setConfirm(null)}>
            {confirm.cancelLabel ?? t('common:actions.cancel')}
          </Btn>
          <Btn
            variant={confirm.danger ? 'danger' : 'primary'}
            onClick={() => {
              setConfirm(null);
              confirm.onConfirm();
            }}
          >
            {confirm.confirmLabel}
          </Btn>
        </>
      }
    >
      {confirm.note && <p>{confirm.note}</p>}
      {confirm.warning && <ErrBar tone="warning" message={confirm.warning} />}
    </Dialog>
  );

  return {
    confirmNode,
    deleteEpisode: (e, memories, done) =>
      setConfirm({
        title: t('actions.deleteTitle', { title: e.title }),
        // `memories` counts the facts of /memory, which reads 0 until it answers.
        note:
          qc.getQueryData(FACTS_KEY) === undefined
            ? t('actions.deleteNoteUnknown')
            : memories > 0
              ? t('actions.deleteNoteFacts', { count: memories })
              : t('actions.deleteNote'),
        warning: t('actions.deleteWarning'),
        danger: true,
        confirmLabel: t('episode.delete'),
        onConfirm: () =>
          void (async () => {
            try {
              const r = await del<{ facts: number }>(`/episodes/${seg(e.id)}`);
              toast(r.facts > 0 ? t('actions.deletedFacts', { count: r.facts }) : t('actions.deleted'));
              done();
            } catch (err) {
              toast(t('actions.deleteFailed', { reason: errorText(err) }));
            }
            dropRecordReads(qc);
          })(),
      }),
    exclude: (app) =>
      setConfirm({
        title: t('actions.excludeTitle', { app }),
        note: t('actions.excludeNote', { app }),
        confirmLabel: t('actions.excludeConfirm'),
        onConfirm: () =>
          void run(
            'exclude',
            () => post<{ added: boolean }>('/blacklist', { field: 'app_names', value: app, delete_existing: false }),
            t('actions.added', { rule: app }),
            [BLACKLIST_KEY],
            (r) => (r.added === true ? () => void run('undo', () => del('/blacklist', { field: 'app_names', value: app }), t('actions.undone'), [BLACKLIST_KEY]) : undefined),
          ),
      }),
    correct: (code, label) =>
      void run(
        'correct',
        () => put('/context/activity', code == null ? { activity: null } : { activity: code, minutes: CORRECTION_MIN }),
        code == null ? t('actions.correctionUndone') : t('actions.corrected', { label }),
        [DIAG_STATE_KEY],
      ),
    rejectGuess: (g) =>
      void run(
        'reject',
        () =>
          post(`/task-understanding/${seg(g.id)}/correct`, {
            revision: g.revision,
            action: 'reject',
          }),
        t('actions.rejected', { task: g.task }),
        [KEY.task],
      ),
    clearItems: (types) => void run('clear', () => Promise.all(types.map((type) => del(`/context/items/${seg(type)}`))), t('actions.itemsCleared'), [DIAG_STATE_KEY]),
  };
}
