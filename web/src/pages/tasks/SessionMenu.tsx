import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AgentdCallError, del, get, isConflict, put, seg } from '../../bridge/agentd';
import type { WireSession } from '../../domain';
import i18next from '../../i18n';
import { useToast } from '../../shell/toast';
import { Btn, Dialog, Field, Menu } from '../../ui';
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

const conflict = (e: unknown) => isConflict(e) && (e as AgentdCallError).code !== 'busy';

/** ⋯ of an own coding session: rename, archive or unarchive, delete (asks first). PUT/DELETE /sessions/{own id} carry the revision read from GET /sessions. */
export function SessionMenu({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation(['tasks', 'common', 'plugins', 'shell']);
  const qc = useQueryClient();
  const toast = useToast();
  const key = ['tasks-page', 'session', sessionId];
  const row = useQuery({
    queryKey: key,
    queryFn: async () => (await get<{ sessions: WireSession[] }>('/sessions')).sessions.find((s): s is Extract<WireSession, { own: true }> => s.session_id === sessionId && s.own) ?? null,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const [dialog, setDialog] = useState<'rename' | 'delete' | null>(null);
  const [title, setTitle] = useState('');
  const s = row.data ?? null;
  const name = s?.title ?? t('session.current');
  const off = s?.revision == null ? (row.isError ? t('session.readFailed') : t('session.reading')) : null;

  const write = async (send: (v: number) => Promise<unknown>, done: string) => {
    if (s?.revision == null) return;
    try {
      await send(s.revision);
      toast(done);
    } catch (e) {
      const text = whyNot(e);
      if (text !== null) toast(text, { severity: 'danger' });
      if (!conflict(e)) return;
    }
    void qc.invalidateQueries({ queryKey: ['tasks-page'] });
  };
  const trimmed = title.trim();

  return (
    <>
      <Menu
        label={t('session.menu')}
        icon="more"
        align="right"
        items={[
          { kind: 'item', label: t('session.rename'), ...(off ? { disabled: true, reason: off } : {}), onSelect: () => (setTitle(s?.title ?? ''), setDialog('rename')) },
          {
            kind: 'item',
            label: s?.archived ? t('session.unarchive') : t('session.archive'),
            ...(off ? { disabled: true, reason: off } : {}),
            onSelect: () => void write((v) => put(`/sessions/${seg(sessionId)}`, { expected_version: v, archived: !s?.archived }), s?.archived ? t('session.unarchived') : t('session.archived')),
          },
          { kind: 'sep' },
          { kind: 'item', label: t('session.delete'), danger: true, ...(off ? { disabled: true, reason: off } : {}), onSelect: () => setDialog('delete') },
        ]}
      />
      {dialog === 'rename' && (
        <Dialog
          open
          title={t('session.renameTitle')}
          onClose={() => setDialog(null)}
          footer={
            <>
              <Btn variant="secondary" tail="close" onClick={() => setDialog(null)}>
                {t('common:actions.cancel')}
              </Btn>
              <Btn
                variant="primary"
                disabled={!trimmed || trimmed.length > TITLE_MAX}
                disabledReason={t('session.titleLength', { max: TITLE_MAX })}
                onClick={() => {
                  setDialog(null);
                  void write((v) => put(`/sessions/${seg(sessionId)}`, { expected_version: v, title: trimmed }), t('session.renamed', { title: trimmed }));
                }}
              >
                {t('common:actions.save')}
              </Btn>
            </>
          }
        >
          <label className={styles.field}>
            {t('session.titleLabel')}
            <Field label={t('session.titleLabel')} value={title} maxLength={TITLE_MAX + 20} onChange={setTitle} />
          </label>
        </Dialog>
      )}
      {dialog === 'delete' && (
        <Dialog
          open
          danger
          title={t('session.deleteTitle', { name })}
          onClose={() => setDialog(null)}
          footer={
            <>
              <Btn variant="secondary" tail="close" onClick={() => setDialog(null)}>
                {t('common:actions.cancel')}
              </Btn>
              <Btn
                variant="danger"
                tail="del"
                onClick={() => {
                  setDialog(null);
                  void write((v) => del(`/sessions/${seg(sessionId)}`, { expected_version: v }), t('session.deleted'));
                }}
              >
                {t('common:actions.delete')}
              </Btn>
            </>
          }
        >
          <p>{t('session.deleteBody')}</p>
        </Dialog>
      )}
    </>
  );
}
