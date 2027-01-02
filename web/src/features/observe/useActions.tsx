import type { ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { del, post, put, seg } from '../../bridge/agentd';
import type { BlacklistAddResponse, EpisodeDeletedResponse } from '../../bridge/agentd-routes.generated';
import { dropRecordReads, TASK_KEY } from '../../data/accessReset';
import { BLACKLIST_KEY } from '../../data/blacklist';
import { DIAG_STATE_KEY } from '../../data/diag';
import { FACTS_KEY } from '../../data/memory';
import type { Episode } from '../../domain';
import { useFeedback } from '../../shell/feedback';
import { toast } from '../../shell/toast';
import { itemLabel, type TaskGuess } from './data';
import { explain } from '../../domain/errorText';

/** Minutes an activity correction holds. */
const CORRECTION_MIN = 60;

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
  const { t, i18n } = useTranslation(['observe', 'common']);
  const qc = useQueryClient();
  const { ask, node } = useFeedback();
  const refresh = (queryKey: readonly unknown[]) => void qc.invalidateQueries({ queryKey });
  /** `undo` gets the reply and returns the undo, or undefined when this write changed nothing to take back. */
  const run = async <R,>(what: Verb, write: () => Promise<R>, done: string, key: readonly unknown[], undo?: (r: R) => (() => void) | undefined) => {
    try {
      const r = await write();
      const back = undo?.(r);
      toast(done, back ? { action: { label: t('common:actions.undo'), onClick: back } } : {});
    } catch (e) {
      toast(t(`actions.failed.${what}`, { reason: explain(e).text }), { severity: 'danger' });
    }
    refresh(key);
  };
  return {
    confirmNode: node,
    deleteEpisode: (e, memories, done) =>
      ask({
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
              const r = await del<EpisodeDeletedResponse>(`/episodes/${seg(e.id)}`);
              toast(r.facts > 0 ? t('actions.deletedFacts', { count: r.facts }) : t('actions.deleted'));
              done();
            } catch (err) {
              toast(t('actions.deleteFailed', { reason: explain(err).text }), { severity: 'danger' });
            }
            dropRecordReads(qc);
          })(),
      }),
    exclude: (app) =>
      ask({
        title: t('actions.excludeTitle', { app }),
        note: t('actions.excludeNote', { app }),
        confirmLabel: t('actions.excludeConfirm'),
        onConfirm: () =>
          void run(
            'exclude',
            () => post<BlacklistAddResponse>('/blacklist', { field: 'app_names', value: app, delete_existing: false }),
            t('actions.added', { rule: app }),
            BLACKLIST_KEY,
            (r) => (r.added.length ? () => void run('undo', async () => {
              // All of them, before the list is read again.
              const failed = (await Promise.allSettled(r.added.map((entry) => del('/blacklist', entry)))).find((x) => x.status === 'rejected');
              if (failed) throw failed.reason;
            }, t('actions.undone'), BLACKLIST_KEY) : undefined),
          ),
      }),
    correct: (code, label) =>
      void run(
        'correct',
        () => put('/context/activity', code == null ? { activity: null } : { activity: code, minutes: CORRECTION_MIN }),
        code == null ? t('actions.correctionUndone') : t('actions.corrected', { label }),
        DIAG_STATE_KEY,
      ),
    rejectGuess: (g) =>
      void run(
        'reject',
        () => post(`/task-understanding/${seg(g.id)}/reject`),
        t('actions.rejected', { task: g.task }),
        TASK_KEY,
      ),
    clearItems: (types) =>
      void (async () => {
        const results = await Promise.allSettled(types.map((type) => del(`/context/items/${seg(type)}`)));
        const failed = results.flatMap((r, i) => (r.status === 'rejected' ? [{ type: types[i]!, reason: r.reason as unknown }] : []));
        const names = (list: string[]) => new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(list.map(itemLabel));
        if (failed.length === 0) toast(t('actions.itemsCleared'));
        else if (failed.length === types.length) toast(t('actions.failed.clear', { reason: explain(failed[0]!.reason).text }), { severity: 'danger' });
        else
          toast(
            t('actions.clearedSome', {
              done: names(types.filter((type) => !failed.some((f) => f.type === type))),
              failed: names(failed.map((f) => f.type)),
              reason: explain(failed[0]!.reason).text,
            }),
            { severity: 'danger' },
          );
        refresh(DIAG_STATE_KEY);
      })(),
  };
}
