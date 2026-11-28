import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { get, patch, seg } from '../../bridge/agentd';
import type { MemoryTaskResponse, MemoryTasksResponse } from '../../bridge/agentd-routes.generated';
import { formatClock } from '../../domain/time';
import { secToMs } from '../../domain/units';
import { BottomBarSlot } from '../../shell/headerSlot';
import { toast } from '../../shell/toast';
import { keyText } from '../../bridge/platformText';
import { Btn, Empty, ErrBar, SearchField, SecHead, Skel, TextArea } from '../../ui';
import { IndexCell } from '../../ui/game';
import { Frame, Line, Lines, Note, Spacer, Text } from './Detail';
import detail from './Detail.module.css';
import { errorText, isConflict } from './errors';
import { LeftCol } from './Index';
import { Keys } from './Keys';
import { ymd } from './model';
import { Block, DetailCol, DetailHead, Kv, List, Lnk, Panel, Row, Sep, Glyph, useNarrow, type GlyphName } from './parts';
import styles from './Cols.module.css';

export type WorkTask = MemoryTasksResponse['tasks'][number];
type WorkSession = MemoryTaskResponse['sessions'][number];

/** worklog.py task statuses, in the order the cells are listed. */
const STATUS: ReadonlyArray<{ id: string; label: string; icon: GlyphName }> = [
  { id: 'active', label: '进行中', icon: 'arrow' },
  { id: 'parked', label: '搁置', icon: 'pause' },
  { id: 'done', label: '完成', icon: 'check' },
  { id: 'uncertain', label: '不确定', icon: 'dots' },
];
const AGENT: Readonly<Record<string, string>> = { claude: 'Claude Code', codex: 'Codex' };

/** Search over the title, goal and progress, as the fact list searches its text. */
export function projectMatches(t: WorkTask, q: string): boolean {
  const s = q.trim().toLowerCase();
  return !s || `${t.title} ${t.goal} ${t.progress}`.toLowerCase().includes(s);
}

export interface ProjectsProps {
  /** GET /memory/tasks; undefined while it loads. */
  tasks: WorkTask[] | undefined;
  error: string | null;
  onRetry: () => void;
  initialQ: string;
  /** Opens a session on 今天. */
  onSession: (id: string) => void;
}

/** 项目：左栏四种状态，中栏「00.101 名称 / 项目 日期 会话数」行，右栏目标、进展、下一步和会话；目标记错了可以改。 */
export function Projects({ tasks, error, onRetry, initialQ, onSession }: ProjectsProps) {
  const narrow = useNarrow();
  const [q, setQ] = useState(initialQ);
  const [status, setStatus] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [drawer, setDrawer] = useState(false);
  const all = [...(tasks ?? [])].sort((a, b) => STATUS.findIndex((s) => s.id === a.status) - STATUS.findIndex((s) => s.id === b.status) || b.last_at - a.last_at);
  const cur = status ?? STATUS.find((s) => all.some((t) => t.status === s.id))?.id ?? 'active';
  const shown = all.filter((t) => t.status === cur && projectMatches(t, q));
  const open = shown.find((t) => t.id === sel) ?? (narrow ? undefined : shown[0]);
  const label = STATUS.find((s) => s.id === cur)?.label ?? '';

  let list;
  if (error != null) list = <List>{<ErrBar message={`未能读取项目：${error}`} onRetry={onRetry} />}</List>;
  else if (tasks == null)
    list = (
      <List>
        <Skel rows={6} height={58} />
      </List>
    );
  else if (tasks.length === 0) list = <List>{<Empty size="compact" title="尚无项目记录，后台服务整理会话后将列于此处" />}</List>;
  else if (shown.length === 0) list = <List>{<Empty inline title={q.trim() ? '无匹配的项目' : `尚无${label}的项目`} {...(q.trim() ? { action: <Lnk onClick={() => setQ('')}>清除条件</Lnk> } : {})} />}</List>;
  else
    list = (
      <List label={label}>
        <SecHead title={label} count={shown.length} micro="Work" />
        {shown.map((t, i) => (
          <div key={t.id} data-project={t.id}>
            <Row
              i={i}
              selected={open?.id === t.id}
              lead={<Glyph name="folder" size={18} />}
              title={
                <>
                  <span className={detail.code} aria-hidden="true">
                    {`00.1${String(all.indexOf(t) + 1).padStart(2, '0')}`}
                  </span>
                  {t.title}
                </>
              }
              sub={
                <>
                  <span>{t.project ?? '—'}</span>
                  <span className="num">{ymd(secToMs(t.last_at))}</span>
                  <span>
                    会话 <span className="num">{t.sessions}</span>
                  </span>
                </>
              }
              onClick={() => (setSel(t.id), setDrawer(narrow))}
            />
          </div>
        ))}
      </List>
    );

  return (
    <div className={styles.body} data-wide={!open || undefined}>
      <LeftCol label="状态">
        <Sep en="Work / Memory" />
        {STATUS.map((s, i) => (
          <IndexCell key={s.id} i={i} icon={<Glyph name={s.icon} />} label={s.label} count={tasks ? tasks.filter((t) => t.status === s.id).length : '—'} pressed={cur === s.id} onClick={() => (setStatus(s.id), setSel(null), setDrawer(false))} />
        ))}
      </LeftCol>
      <section className={styles.ccol} aria-label="项目">
        <div className={styles.crow}>
          <span className={styles.search}>
            <SearchField value={q} label="搜索项目" placeholder="搜索项目" shortcut={keyText('⌘F')} maxLength={500} onChange={setQ} />
          </span>
        </div>
        <Panel>{list}</Panel>
      </section>
      {open && (
        <DetailCol narrow={narrow} open={drawer} label="这个项目" onClose={() => setDrawer(false)}>
          <ProjectDetail key={open.id} task={open} onSession={onSession} {...(narrow ? { onClose: () => setDrawer(false) } : {})} />
        </DetailCol>
      )}
      <BottomBarSlot
        lead={
          <Keys
            keys={[
              [['Q', 'E'], '切页签'],
              [['⌘F'], '搜索'],
              [['Esc'], '回主页'],
            ]}
          />
        }
      />
    </div>
  );
}

/** GET /memory/tasks/{id}: the goal, progress and next step, and the sessions that worked on it; 改目标 is PATCH with the revision. */
function ProjectDetail({ task, onSession, onClose }: { task: WorkTask; onSession: (id: string) => void; onClose?: () => void }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['memory', 'task', task.id], queryFn: () => get<MemoryTaskResponse>(`/memory/tasks/${seg(task.id)}`), retry: false });
  const t = q.data?.task ?? task;
  const [goal, setGoal] = useState<string | null>(null);
  // The revision the goal edit started from, sent as expected_revision.
  const [rev, setRev] = useState(t.revision);
  const typed = useRef(goal);
  typed.current = goal;
  const [busy, setBusy] = useState(false);
  const session = (s: WorkSession) => `${AGENT[s.agent ?? ''] ?? '角色'} │ ${formatClock(secToMs(s.start))}`;
  const edit = () => {
    setGoal(t.goal);
    setRev(t.revision);
  };
  const save = () => {
    const sent = goal;
    const text = sent?.trim();
    if (!text || busy) return;
    setBusy(true);
    patch<{ revision: number }>(`/memory/tasks/${seg(t.id)}`, { expected_revision: rev, goal: text })
      .then(
        (r) => {
          // Text typed while the save ran stays in the editor, now over the revision just written.
          if (typed.current === sent) setGoal(null);
          else setRev(r.revision);
          toast('已更新目标，后续将继续沿此推进');
        },
        (e: unknown) => toast(isConflict(e) ? '未能修改：已在其他位置更新，已重新读取' : `未能修改：${errorText(e)}`),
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
          取消
        </Btn>
        <Btn icon="check" loading={busy} disabled={!goal.trim()} disabledReason="目标不能为空" onClick={save}>
          保存
        </Btn>
      </>
    ) : (
      <>
        <Btn onClick={edit}>修改目标</Btn>
        <Note>如有偏差可直接修改，后续任务将沿新目标推进</Note>
        <Spacer />
      </>
    );
  return (
    <Frame id={t.id} head={<DetailHead title={t.title} micro={`Task / ${t.status}`} {...(onClose ? { onClose } : {})} />} foot={foot}>
      <div className={detail.kv}>
        <Kv k="目标">
          {goal != null && rev !== t.revision && (
            <Note>
              已在其他位置更新为「{t.goal}」 <Lnk onClick={edit}>载入最新目标</Lnk>
            </Note>
          )}
          {goal != null ? (
            <TextArea
              label="目标"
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
            t.goal
          )}
        </Kv>
        <Kv k="进展">{t.progress}</Kv>
        <Kv k="下一步">{t.next_step ?? '—'}</Kv>
        <Kv k="项目">{t.project ?? '—'}</Kv>
      </div>
      <Block
        title="会话"
        note={
          q.data && (
            <>
              <span className="num">{q.data.sessions.length}</span> 次
            </>
          )
        }
      >
        {q.isError ? (
          <ErrBar message={`未能读取会话：${errorText(q.error)}`} onRetry={() => void q.refetch()} />
        ) : !q.data ? (
          <Text>读取中…</Text>
        ) : q.data.sessions.length === 0 ? (
          <Note>尚无关联会话</Note>
        ) : (
          <Lines>
            {q.data.sessions.map((s) => (
              <Line key={s.id} at={session(s)} end={<Lnk onClick={() => onSession(s.id)}>在简报中查看 ›</Lnk>}>
                {s.title}
              </Line>
            ))}
          </Lines>
        )}
      </Block>
    </Frame>
  );
}
