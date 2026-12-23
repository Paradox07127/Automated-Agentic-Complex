import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import { Trans, useTranslation } from 'react-i18next';
import { get, isConflict, patch, seg } from '../../bridge/agentd';
import type { MemoryTaskCardResponse, MemoryTaskResponse, MemoryTasksResponse } from '../../bridge/agentd-routes.generated';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { secToMs } from '../../domain/units';
import { useDevMode } from '../../shell/devMode';
import { toast } from '../../shell/toast';
import { keyText } from '../../bridge/platformText';
import { Btn, Empty, ErrBar, InfoTip, KV, SearchField, SecHead, Skel, TextArea } from '../../ui';
import { Frame, Line, Lines, Note, Spacer, Text } from './Detail';
import detail from './Detail.module.css';
import { errorText } from './errors';
import { ymd } from './model';
import { Block, DetailCol, DetailHead, List, Lnk, Panel, Row, Glyph, useNarrow } from './parts';
import styles from './Cols.module.css';

export type WorkTask = MemoryTasksResponse['tasks'][number];
type WorkSession = MemoryTaskResponse['sessions'][number];

type Status = 'active' | 'parked' | 'done' | 'uncertain';
/** worklog.py task statuses, in the order the groups are listed, with each group's micro label. */
const STATUS: ReadonlyArray<{ id: Status; en: string }> = [
  { id: 'active', en: 'Active' },
  { id: 'parked', en: 'Parked' },
  { id: 'done', en: 'Done' },
  { id: 'uncertain', en: 'Uncertain' },
];

const statusLabel = (t: TFunction<['memory', 'common']>, s: Status) => (s === 'active' ? t('common:status.inProgress') : t(`projects.status.${s}`));

/** Search over the title, goal and progress, as the fact list searches its text. */
function projectMatches(t: WorkTask, q: string): boolean {
  const s = q.trim().toLowerCase();
  return !s || `${t.title} ${t.goal} ${t.progress}`.toLowerCase().includes(s);
}

export interface ProjectsProps {
  /** GET /memory/tasks; undefined while it loads. */
  tasks: WorkTask[] | undefined;
  error: string | null;
  onRetry: () => void;
  initialQ: string;
  /** Opens a session's summary on the briefing of its day; `at` is its start, epoch ms. */
  onSession: (id: string, at: number) => void;
}

/** 项目：搜索和按状态分组的「00.101 名称 / 项目 日期 会话数」行（空组不列），右栏目标、进展、下一步和会话；目标记错了可以改。 */
export function Projects({ tasks, error, onRetry, initialQ, onSession }: ProjectsProps) {
  const { t } = useTranslation(['memory', 'common']);
  const narrow = useNarrow();
  const [q, setQ] = useState(initialQ);
  const [sel, setSel] = useState<string | null>(null);
  const [drawer, setDrawer] = useState(false);
  const all = [...(tasks ?? [])].sort((a, b) => STATUS.findIndex((s) => s.id === a.status) - STATUS.findIndex((s) => s.id === b.status) || b.last_at - a.last_at);
  const shown = all.filter((x) => projectMatches(x, q));
  const open = shown.find((x) => x.id === sel) ?? (narrow ? undefined : shown[0]);
  const statusName = (s: Status) => statusLabel(t, s);

  let list;
  if (error != null) list = <List>{<ErrBar message={t('projects.readFailed', { reason: error })} onRetry={onRetry} />}</List>;
  else if (tasks == null)
    list = (
      <List>
        <Skel rows={6} height={58} />
      </List>
    );
  else if (tasks.length === 0) list = <List>{<Empty size="compact" title={t('projects.none')} />}</List>;
  else if (shown.length === 0) list = <List>{<Empty inline title={t('projects.noMatch')} action={<Lnk onClick={() => setQ('')}>{t('archive.clearFilter')}</Lnk>} />}</List>;
  else
    list = (
      <List label={t('common:nav.projects')}>
        {STATUS.map((s) => {
          const rows = shown.filter((x) => x.status === s.id);
          return rows.length === 0 ? null : (
            <div key={s.id} role="group" aria-label={statusName(s.id)} className={styles.grp}>
              <SecHead title={statusName(s.id)} count={rows.length} micro={s.en} />
              {rows.map((task) => (
                <div key={task.id} data-project={task.id}>
                  <Row
                    selected={open?.id === task.id}
                    lead={<Glyph name="folder" size={18} />}
                    title={
                      <>
                        <span className={detail.code} aria-hidden="true">
                          {`00.1${String(all.indexOf(task) + 1).padStart(2, '0')}`}
                        </span>
                        {task.title}
                      </>
                    }
                    sub={
                      <>
                        <span>{task.project ?? '—'}</span>
                        <span className="num">{ymd(secToMs(task.last_at))}</span>
                        <span>
                          <Trans t={t} i18nKey="projects.sessions" values={{ n: task.sessions }} components={{ num: <span className="num" /> }} />
                        </span>
                      </>
                    }
                    onClick={() => (setSel(task.id), setDrawer(narrow))}
                  />
                </div>
              ))}
            </div>
          );
        })}
      </List>
    );

  return (
    <div className={styles.body} data-wide={!open || undefined} data-flat="">
      <section className={styles.ccol} aria-label={t('common:nav.projects')}>
        <div className={styles.crow}>
          <span className={styles.search}>
            <SearchField value={q} label={t('projects.search')} placeholder={t('projects.search')} shortcut={keyText('⌘F')} maxLength={500} onChange={setQ} />
          </span>
        </div>
        <Panel>{list}</Panel>
      </section>
      {open && (
        <DetailCol narrow={narrow} open={drawer} label={t('projects.detailLabel')} onClose={() => setDrawer(false)}>
          <ProjectDetail key={open.id} task={open} onSession={onSession} {...(narrow ? { onClose: () => setDrawer(false) } : {})} />
        </DetailCol>
      )}
    </div>
  );
}

/** GET /memory/tasks/{id}: the goal, progress and next step, and the sessions that worked on it; 改目标 is PATCH with the revision. */
function ProjectDetail({ task, onSession, onClose }: { task: WorkTask; onSession: (id: string, at: number) => void; onClose?: () => void }) {
  const { t: tr } = useTranslation(['memory', 'common']);
  const dev = useDevMode();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['memory', 'task', task.id], queryFn: () => get<MemoryTaskResponse>(`/memory/tasks/${seg(task.id)}`) });
  const t = q.data?.task ?? task;
  const [goal, setGoal] = useState<string | null>(null);
  // The revision the goal edit started from, sent as expected_revision.
  const [rev, setRev] = useState(t.revision);
  const typed = useRef(goal);
  typed.current = goal;
  const [busy, setBusy] = useState(false);
  const session = (s: WorkSession) => `${s.agent_name ?? tr('common:nav.operator')} │ ${formatClock(secToMs(s.start))}`;
  const edit = () => {
    setGoal(t.goal);
    setRev(t.revision);
  };
  const save = () => {
    const sent = goal;
    const text = sent?.trim();
    if (!text || busy) return;
    setBusy(true);
    patch<MemoryTaskCardResponse>(`/memory/tasks/${seg(t.id)}`, { expected_revision: rev, goal: text })
      .then(
        (r) => {
          // Text typed while the save ran stays in the editor, now over the revision just written.
          if (typed.current === sent) setGoal(null);
          else setRev(r.revision);
          toast(tr('projects.goalUpdated'));
        },
        (e: unknown) => toast(tr('toast.failed.correct', { reason: isConflict(e) ? tr('toast.conflict') : errorText(e) }), { severity: isConflict(e) ? 'warning' : 'danger' }),
      )
      .finally(() => {
        setBusy(false);
        void qc.invalidateQueries({ queryKey: ['memory', 'tasks'] });
        void qc.invalidateQueries({ queryKey: ['memory', 'task', t.id] });
      });
  };
  const foot =
    goal != null ? (
      <>
        <Btn variant="secondary" onClick={() => setGoal(null)}>
          {tr('common:actions.cancel')}
        </Btn>
        <Btn loading={busy} disabled={!goal.trim()} disabledReason={tr('projects.goalEmpty')} onClick={save}>
          {tr('common:actions.save')}
        </Btn>
      </>
    ) : (
      <>
        <Btn onClick={edit}>{tr('projects.editGoal')}</Btn>
        <InfoTip>{tr('projects.editNote')}</InfoTip>
        <Spacer />
      </>
    );
  return (
    <Frame id={t.id} head={<DetailHead title={t.title} micro={dev ? `Task / ${t.status}` : statusLabel(tr, t.status as Status)} {...(onClose ? { onClose } : {})} />} foot={foot}>
      <Block title={tr('projects.goal')}>
        {goal != null && rev !== t.revision && (
          <Note>
            {tr('detail.updatedElsewhere', { text: t.goal })} <Lnk onClick={edit}>{tr('projects.loadLatest')}</Lnk>
          </Note>
        )}
        {goal != null ? (
          <TextArea
            label={tr('projects.goal')}
            value={goal}
            maxLength={500}
            rows={2}
            autoFocus
            onChange={setGoal}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                setGoal(null);
              }
            }}
          />
        ) : (
          <Text>{t.goal}</Text>
        )}
      </Block>
      <KV
        look="row"
        items={[
          { key: tr('projects.progress'), value: t.progress },
          { key: tr('projects.nextStep'), value: t.next_step ?? '—' },
          { key: tr('projects.project'), value: t.project ?? '—' },
        ]}
      />
      <Block
        title={tr('projects.sessionsTitle')}
        note={q.data && <Trans t={tr} i18nKey="projects.sessionCount" count={q.data.sessions.length} components={{ num: <span className="num" /> }} />}
      >
        {q.isError ? (
          <ErrBar message={tr('projects.sessionsFailed', { reason: errorText(q.error) })} onRetry={() => void q.refetch()} />
        ) : !q.data ? (
          <Skel rows={3} />
        ) : q.data.sessions.length === 0 ? (
          <Note>{tr('projects.noSessions')}</Note>
        ) : (
          <Lines>
            {q.data.sessions.map((s) => (
              <Line key={s.id} at={session(s)} end={<Lnk onClick={() => onSession(s.id, secToMs(s.start))}>{tr('projects.viewInBrief')}</Lnk>}>
                {s.title}
              </Line>
            ))}
          </Lines>
        )}
      </Block>
    </Frame>
  );
}
