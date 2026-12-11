// 流水线页和片段抽屉的观察写操作：暂停（/observation/paused）、按时间段清除（DELETE /observation）、删除片段、排除名单（/blacklist）、更正推断、清除本轮上下文。
import { useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { del, post, put, seg } from '../../bridge/agentd';
import { dropRecordReads } from '../../data/accessReset';
import { BLACKLIST_KEY } from '../../data/blacklist';
import { DIAG_STATE_KEY } from '../../data/diag';
import { FACTS_KEY } from '../../data/memory';
import { paused } from '../../domain/bodies';
import type { Episode, WireDiagState } from '../../domain';
import { toast } from '../../shell/toast';
import { Btn, Dialog, ErrBar } from '../../ui';
import { errorText, FIELD_OF, KEY, ruleLabel, type ExKind, type ExRule, type TaskGuess } from './data';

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

export type ClearRange = '15m' | '1h' | 'today';
const RANGE_KEY = { '15m': 'last15m', '1h': 'lastHour', today: 'today' } as const satisfies Record<ClearRange, string>;

/** What a failed write says it did not do (`actions.failed.*`). */
type Verb = 'resume' | 'add' | 'exclude' | 'undo' | 'remove' | 'correct' | 'reject' | 'clear' | 'pause';

export interface ObserveActions {
  confirmNode: ReactNode;
  pause: (minutes: number, until: string) => void;
  resume: () => void;
  clear: (range: ClearRange) => void;
  deleteEpisode: (e: Episode, memories: number, done: () => void) => void;
  exclude: (app: string) => void;
  addRule: (kind: ExKind, value: string) => void;
  removeRule: (r: ExRule) => void;
  correct: (code: string | null, label: string) => void;
  rejectGuess: (g: TaskGuess) => void;
  clearItems: (types: string[]) => void;
}

/** `setPausedDemo` overrides the read pause in the paused demo; undefined hands it back to /diag/state. */
export function useActions(setPausedDemo: (v: number | null | undefined) => void): ObserveActions {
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
  const range = (r: ClearRange) => t(`actions.range.${RANGE_KEY[r]}`);
  const setPause = async (minutes: number) => {
    const r = await put<{ paused_until: string | null }>('/observation/paused', paused(minutes));
    setPausedDemo(undefined);
    // Only paused_until changes: the snapshot keeps its read time, and a read under way would bring the old value back.
    // With no snapshot yet nothing is patched, and cancelling would drop the first read.
    if (qc.getQueryData(DIAG_STATE_KEY)) void qc.cancelQueries({ queryKey: DIAG_STATE_KEY });
    qc.setQueryData<WireDiagState>(DIAG_STATE_KEY, (d) => d && {
      ...d,
      observation: { ...d.observation, paused_until: r.paused_until },
    }, { updatedAt: qc.getQueryState(DIAG_STATE_KEY)?.dataUpdatedAt });
  };
  const resume = () => void run('resume', () => setPause(0), t('actions.resumed'), []);

  const addRule = (kind: ExKind, value: string, what: Verb = 'add') => {
    const field = FIELD_OF[kind];
    void run(
      what,
      () => post<{ added: boolean }>('/blacklist', { field, value, delete_existing: false }),
      t('actions.added', { rule: ruleLabel({ field, kind, value }) }),
      [BLACKLIST_KEY],
      (r) => (r.added === true ? () => void run('undo', () => del('/blacklist', { field, value }), t('actions.undone'), [BLACKLIST_KEY]) : undefined),
    );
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
    pause: (minutes, until) => void run('pause', () => setPause(minutes), t('actions.paused', { until }), [], () => resume),
    resume,
    clear: (r) =>
      setConfirm({
        title: t('actions.clearTitle', { range: range(r) }),
        note: t('actions.clearNote'),
        warning: t('actions.clearWarning'),
        danger: true,
        confirmLabel: t('common:actions.clear'),
        onConfirm: () =>
          void (async () => {
            try {
              const reply = await del<{ facts?: number }>(`/observation?range=${r}`);
              toast(reply.facts ? t('actions.clearedFacts', { range: range(r), count: reply.facts }) : t('actions.cleared', { range: range(r) }));
            } catch (e) {
              toast(t('actions.clearFailed', { reason: errorText(e) }));
            }
            // The episodes and memories it took are also copied into the briefing and timeline reads.
            dropRecordReads(qc);
          })(),
      }),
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
        onConfirm: () => addRule('app', app, 'exclude'),
      }),
    addRule: (kind, value) => addRule(kind, value),
    removeRule: (r) =>
      void run(
        'remove',
        () => del<{ removed: boolean }>('/blacklist', { field: r.field, value: r.value }),
        t('actions.removed', { rule: ruleLabel(r) }),
        [BLACKLIST_KEY],
        (reply) =>
          reply.removed === true
            ? () =>
                void run(
                  'undo',
                  () =>
                    post('/blacklist', {
                      field: r.field,
                      value: r.value,
                      delete_existing: false,
                    }),
                  t('actions.undone'),
                  [BLACKLIST_KEY],
                )
            : undefined,
      ),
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
