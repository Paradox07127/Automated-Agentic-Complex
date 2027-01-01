import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AgentdCallError, del, get, put, seg } from '../../bridge/agentd';
import { isConflict } from '../../domain/errorText';
import { TASKS_KEY } from '../../data/tasksBase';
import type { WireSession } from '../../domain';
import i18next from '../../i18n';
import { Confirm } from '../../shell/feedback';
import { toast } from '../../shell/toast';
import { Field, Menu } from '../../ui';
import { failMessage } from './actions';
import styles from './SessionMenu.module.css';

/** own.py TITLE_MAX. */
const TITLE_MAX = 80;

/** Why a session write failed; `busy` (a turn is running) is not someone else's change; null when its plug-in is off. */
function whyNot(e: unknown): string | null {
  if (e instanceof AgentdCallError && e.code === 'busy') return i18next.t('tasks:session.busy');
  if (e instanceof AgentdCallError && e.code === 'invalid_title') return i18next.t('tasks:session.titleLength', { max: TITLE_MAX });
  return failMessage(e);
}

/** ⋯ of an own coding session: rename, archive or unarchive, delete (asks first). PUT/DELETE /sessions/{own id} carry the revision read from GET /sessions. */
export function SessionMenu({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation(['tasks', 'common', 'plugins', 'shell']);
  const qc = useQueryClient();
  const key = ['tasks-page', 'session', sessionId];
  const row = useQuery({
    queryKey: key,
    queryFn: async () => (await get<{ sessions: WireSession[] }>('/sessions')).sessions.find((s): s is Extract<WireSession, { own: true }> => s.session_id === sessionId && s.own) ?? null,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const [dialog, setDialog] = useState<{ kind: 'rename' | 'delete'; revision: number } | null>(null);
  const [title, setTitle] = useState('');
  const s = row.data ?? null;
  const name = s?.title ?? t('session.current');
  const off = s?.revision == null ? { disabled: true, reason: row.isError ? t('session.readFailed') : t('session.reading') } : {};

  /** The dialog answers for the session as it was when it opened: a change made meanwhile is a conflict, not written over. */
  const open = (kind: 'rename' | 'delete') => setDialog({ kind, revision: s!.revision! });
  const write = async (send: Promise<unknown>, done: string) => {
    try {
      await send;
      toast(done);
    } catch (e) {
      const text = whyNot(e);
      if (text !== null) toast(text, { severity: 'danger' });
      if (!isConflict(e)) return;
    }
    void qc.invalidateQueries({ queryKey: TASKS_KEY });
  };
  const trimmed = title.trim();
  const badTitle = !trimmed || trimmed.length > TITLE_MAX;
  const rename = () => {
    setDialog(null);
    void write(put(`/sessions/${seg(sessionId)}`, { expected_version: dialog!.revision, title: trimmed }), t('session.renamed', { title: trimmed }));
  };

  return (
    <>
      <Menu
        label={t('session.menu')}
        icon="more"
        align="right"
        items={[
          { kind: 'item', label: t('session.rename'), ...off, onSelect: () => (setTitle(s?.title ?? ''), open('rename')) },
          {
            kind: 'item',
            label: s?.archived ? t('session.unarchive') : t('session.archive'),
            ...off,
            onSelect: () => void write(put(`/sessions/${seg(sessionId)}`, { expected_version: s!.revision!, archived: !s?.archived }), s?.archived ? t('session.unarchived') : t('session.archived')),
          },
          { kind: 'sep' },
          { kind: 'item', label: t('session.delete'), danger: true, ...off, onSelect: () => open('delete') },
        ]}
      />
      {dialog?.kind === 'rename' && (
        <Confirm title={t('session.renameTitle')} confirmLabel={t('common:actions.save')} off={badTitle ? t('session.titleLength', { max: TITLE_MAX }) : null} onCancel={() => setDialog(null)} onConfirm={rename}>
          <label className={styles.field} onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && !badTitle && rename()}>
            {t('session.titleLabel')}
            <Field label={t('session.titleLabel')} value={title} maxLength={TITLE_MAX + 20} onChange={setTitle} />
          </label>
        </Confirm>
      )}
      {dialog?.kind === 'delete' && (
        <Confirm
          danger
          tail="del"
          title={t('session.deleteTitle', { name })}
          note={t('session.deleteBody')}
          confirmLabel={t('common:actions.delete')}
          onCancel={() => setDialog(null)}
          onConfirm={() => {
            setDialog(null);
            void write(del(`/sessions/${seg(sessionId)}`, { expected_version: dialog.revision }), t('session.deleted'));
          }}
        />
      )}
    </>
  );
}
