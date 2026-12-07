// One task's detail (MissionInfoNode): kind, title and state plate, the yellow location line, times; then failure, queue,
// result, the decision papers inside the step she waits on, the coding session's last lines, 产物 and the continue note.
import { useState, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { formatClock, formatDuration, isCodingReview, isReviewableDelivery, type PendingItem, type Question, type Task } from '../../domain';
import { verifyText } from '../../domain/errorText';
import PROTOCOL from '../../features/approval/protocolWords.json';
import { useDeliveryVisibility } from '../../features/delivery';
import { RejectBox } from '../../features/task';
import { Btn, Field, Fold, Pill, SecHead, Spinner, type PillProps } from '../../ui';
import { MicroLabel } from '../../ui/game';
import { MessageText } from '../chat/MessageText';
import { Artifacts } from './Artifacts';
import { Clock, Pin, Warn } from './Glyphs';
import { pendingOf } from './model';
import { ApprovalPaper, CodeReviewPaper, QuestionPaper, ReviewPaper, type AskItem, type Verdict } from './Papers';
import { endState } from './rows';
import { dayText } from './schedules';
import { SessionMenu } from './SessionMenu';
import { Steps } from './Steps';
import type { TaskDesk } from './useTaskDesk';
import { useSessionLines, useTaskExtras } from './useTasksData';
import page from './Page.module.css';
import paper from './Paper.module.css';
import styles from './Detail.module.css';

const isAsk = (p: PendingItem): p is AskItem => p.kind === 'approval' || (p.kind === 'question' && p.interaction_kind === 'approval');
const isQuestion = (p: PendingItem): p is Question => p.kind === 'question' && p.interaction_kind !== 'approval';
/** State plate: tone and the shape before the word (danger brings its own「!」). */
const CHIP: Record<'wait' | 'run' | 'done' | 'err' | 'off', [NonNullable<PillProps['tone']>, string]> = {
  wait: ['attention', '◆'],
  run: ['mission', '○'],
  done: ['success', '✓'],
  err: ['danger', ''],
  off: ['paper', '□'],
};

/** The option a role approval's answer names: its own 允许 / 拒绝 label, or `allow_session`. */
function askAnswer(q: Question, v: Verdict): Record<string, string[]> {
  const item = q.questions[0];
  const labels = item ? item.options.map((o) => o.label) : q.options;
  const pick = v === 'allow_session' ? 'allow_session' : (labels.find((l) => (v === 'allow' ? /允许/.test(l) && !/都/.test(l) : /拒绝/.test(l))) ?? PROTOCOL.answers[v]);
  return { [item?.id ?? '']: [pick] };
}

export interface TaskDetailProps {
  task: Task;
  desk: TaskDesk;
  /** The role's name on the location line. */
  who: string;
  convTitle: (id: string) => string | null;
  onGoChat: (id: string) => void;
  /** 补一句 from the bottom bar opens the note paper. */
  note: boolean;
  onNote: (open: boolean) => void;
}

export function TaskDetail({ task, desk, who, convTitle, onGoChat, note, onNote }: TaskDetailProps) {
  const { t } = useTranslation(['tasks', 'common', 'plugins', 'shell']);
  const view = desk.view!;
  const actions = desk.actions!;
  const extras = useTaskExtras(task, false, desk.retry, 1).data;
  const deliveries = view.deliveries.filter((d) => d.task_id === task.id).sort((a, b) => a.version - b.version);
  const latest = deliveries.at(-1) ?? null;
  const visible = useDeliveryVisibility<HTMLDivElement>(latest, desk.receipt, 'viewed');
  const eff = view.effective[task.id] ?? 'running';
  const stoppedAt = view.stopped[task.id] ?? null;
  const stopped = task.status === 'cancelled' || stoppedAt != null;
  const session = view.sessions.find((s) => s.task_id === task.id) ?? null;
  const codeLive = task.source === 'code' && task.status === 'running' && !stopped;
  const lines = useSessionLines(codeLive && session?.own ? session.id : null, desk.retry);
  const [msg, setMsg] = useState('');
  const open = stopped ? [] : pendingOf(view, task.id).filter((p) => !p.resolved);
  const asks = open.filter(isAsk);
  const questions = open.filter(isQuestion);
  const review = latest && latest.id === task.delivery?.id && isReviewableDelivery(latest, task) && eff === 'waiting' ? latest : null;
  const codeReview = !stopped && isCodingReview(task);
  const steps = task.steps.length > 0 ? task.steps : (extras?.plan?.steps ?? []);
  const failure = task.failure ?? extras?.failure ?? null;
  const ended = ['done', 'failed', 'stopped'].includes(eff);
  const end = endState(task, view);
  const code = task.source === 'code';
  // A role grant is keyed by the run's conversation when it has one (interactions.py), else by the run.
  const scopeLabel = (a: AskItem) => t(code ? 'detail.scope.session' : a.kind === 'question' && a.conversation_id ? 'detail.scope.conv' : 'detail.scope.task');

  const decide = (a: AskItem, v: Verdict, mode?: string) => {
    if (a.kind === 'approval') void actions.approve([a.id], v, mode);
    else void actions.answer(a, askAnswer(a, v));
  };
  const mouseOnly = () => desk.push(t('detail.mouseOnly'));
  const papers: ReactNode[] = [
    // One yellow button: a question's 提交 first, then the first approval, then the review.
    ...asks.map((a, i) => <ApprovalPaper key={a.id} item={a} kernelName={desk.kernel.data ?? undefined} scopeLabel={scopeLabel(a)} onDecide={(v, m) => decide(a, v, m)} onMouseOnly={mouseOnly} quiet={i > 0 || questions.length > 0} />),
    ...questions.map((q) => <QuestionPaper key={q.id} question={q} now={desk.now} onAnswer={(ans) => void actions.answer(q, ans)} onCancel={() => void actions.cancelQuestion(q)} />),
  ];
  const first = asks[0] ?? questions[0];
  const decision = first ? { title: first.title, note: asks.length ? t('detail.decision.approval') : t('detail.decision.question'), papers } : null;

  const chip: { k: keyof typeof CHIP; text: string } = eff === 'waiting'
    ? { k: 'wait', text: t(asks.length ? 'common:status.awaitingApproval' : review || codeReview ? 'board.awaitingReview' : questions.length ? 'common:status.awaitingAnswer' : 'common:status.pending') }
    : ended
      ? { k: end.err ? 'err' : end.shape === 'ok' ? 'done' : 'off', text: end.text }
      : task.status === 'queued'
        ? { k: 'off', text: t('rows.queued') }
        : { k: 'run', text: t('common:status.inProgress') };
  const conv = task.conversation_id;
  const convText = conv ? t('detail.convTitle', { title: convTitle(conv) ?? t('common:nav.chat') }) : '';
  const where = code ? (
    <span title={`${t('detail.whereCode', { agent: task.agent ?? t('detail.agent') })}${task.cwd ? ` │ ${task.cwd}` : ''}`}>
      {t('detail.whereCode', { agent: task.agent ?? t('detail.agent') })}{task.cwd ? <> │ <span className="num">{task.cwd}</span></> : null}
    </span>
  ) : (
    <span title={`${who} │ ${t('rows.roleTask')} │ ${conv ? `${t('detail.fromConv')} ${convText}` : t('detail.standalone')}`}>
      {who} │ {t('rows.roleTask')} │{' '}
      {conv ? (
        <>
          {t('detail.fromConv')}{' '}
          <Btn size="sm" variant="text" onClick={() => onGoChat(conv)}>
            {convText}
          </Btn>
        </>
      ) : (
        t('detail.standalone')
      )}
    </span>
  );
  const endAt = stoppedAt ?? task.ended_at ?? (ended ? task.updated_at : null);
  const v = task.verify ?? null;
  const checkText = v ? (v.exit_code != null ? t('detail.exitCode', { check: verifyText(v), code: v.exit_code }) : verifyText(v)) : '';
  const summary = task.summary?.replace(/^(?:\s*\[(?:int(?:ent)?|motion|point):[^\]\r\n]{1,200}\])+\s*/, '');

  return (
    <>
      <div className={styles.head}>
        <div className={styles.kind}>
          <i aria-hidden="true" />
          <MicroLabel>{`${code ? 'Coding Session' : 'Role Task'} / ${task.id.slice(-6)}`}</MicroLabel>
        </div>
        <div className={styles.trow}>
          <h2 title={task.title}>{task.title}</h2>
          {code && session?.own && <SessionMenu sessionId={session.id} />}
          <Pill size="lg" tone={CHIP[chip.k][0]}>
            {CHIP[chip.k][1] && <span aria-hidden="true">{CHIP[chip.k][1]}</span>}
            {chip.text}
          </Pill>
        </div>
        <div className={styles.where}>
          <Pin />
          {where}
        </div>
        <div className={styles.meta}>
          {ended && endAt != null ? (
            <span>
              <Trans t={t} i18nKey="detail.ended" values={{ when: dayText(endAt, desk.now), state: end.done ? t('common:status.completed') : end.text }} components={{ b: <b /> }} />
            </span>
          ) : task.started_at != null ? (
            <span>
              <Trans t={t} i18nKey="detail.started" values={{ time: formatClock(task.started_at) }} components={{ b: <b /> }} />
            </span>
          ) : (
            <span>{t('detail.notStarted')}</span>
          )}
          {task.started_at != null && (
            <span>
              <Trans t={t} i18nKey={ended ? 'detail.total' : 'detail.elapsed'} values={{ time: formatDuration((endAt ?? desk.now) - task.started_at) }} components={{ b: <b /> }} />
            </span>
          )}
        </div>
        <div className={styles.sep} />
      </div>
      <div className={styles.scroll} data-detail-scroll="">
        {failure && (
          <div className={page.tipsR} role="status">
            <Warn />
            <span>
              <b>{failure.reason}</b>
            </span>
            {failure.fix && (
              <Btn size="sm" variant="ghost" onClick={() => actions.onTask(task)({ kind: 'open_settings', group: 'perm', item: 'scope' })}>
                {failure.fix}
              </Btn>
            )}
          </div>
        )}
        {stopped && (
          <p className={styles.desc} data-dim="" role="status">
            <Trans t={t} i18nKey="detail.stopped" values={{ time: endAt != null ? formatClock(endAt) : '—' }} components={{ num: <span className="num" /> }} />
          </p>
        )}
        {task.status === 'interrupted' && (
          <p className={styles.desc} data-dim="" role="status">
            <Trans t={t} i18nKey="detail.interrupted" values={{ time: endAt != null ? formatClock(endAt) : '—' }} components={{ num: <span className="num" /> }} />
          </p>
        )}
        {task.status === 'queued' && (
          <div className={styles.timer}>
            <Clock size={22} />
            <span>{t('detail.queued')}</span>
          </div>
        )}
        {summary && (
          <section className={styles.res} aria-label={t('detail.result')}>
            <MessageText text={summary} />
          </section>
        )}
        {codeReview && <CodeReviewPaper verify={v} onReview={(r) => void actions.review(task, r)} />}
        {review && <ReviewPaper review={review} kernelName={desk.kernel.data ?? undefined} busy={desk.busy} decideFail={desk.decideFail} onAction={actions.onTask(task)} quiet={asks.length + questions.length > 0} />}
        {codeLive && session?.own && (
          <>
            <SecHead
              title={t('detail.session')}
              right={
                lines.isError ? (
                  <Btn size="sm" variant="text" onClick={() => void lines.refetch()}>
                    {t('common:actions.retry')}
                  </Btn>
                ) : (
                  t('detail.lastLines')
                )
              }
            />
            <pre className={styles.logs}>{lines.isError ? t('detail.linesFailed') : lines.data == null ? <><Spinner label={t('detail.linesLoading')} /> {t('detail.linesLoadingText')}</> : lines.data.length ? lines.data.slice(-6).map((l) => `› ${l}`).join('\n') : t('detail.noOutput')}</pre>
            <div className={styles.send}>
              <Field label={t('detail.sendLabel')} placeholder={t('detail.sendPlaceholder')} value={msg} onChange={setMsg} />
              <Btn size="sm" variant="ghost" disabled={!msg.trim()} disabledReason={t('detail.sendEmpty')} onClick={async () => {
                const sent = msg;
                if (await actions.onTask(task)({ kind: 'send_session', text: sent.trim() })) setMsg((m) => (m === sent ? '' : m));
              }}>
                {t('detail.send')}
              </Btn>
            </div>
          </>
        )}
        <Steps steps={steps} decision={decision} folded={ended && eff !== 'failed'} />
        {v && !codeReview && (v.output_tail || v.exit_code != null) && (
          v.output_tail ? (
            <Fold variant="head" id="check" label={t('detail.check')} right={checkText}>
              <pre className={styles.logs}>{v.output_tail}</pre>
            </Fold>
          ) : (
            <section aria-label={t('detail.check')}>
              <SecHead title={t('detail.check')} right={checkText} />
            </section>
          )
        )}
        {/* A display: contents node has no box, so it would never be seen intersecting. */}
        {deliveries.length > 0 && (
          <div ref={visible} style={{ display: 'grid', gap: 'inherit' }}>
            <Artifacts
              deliveries={deliveries}
              canReveal={getBridge().capabilities.revealInFinder}
              nativeOff={desk.nativeOff}
              onOpen={(path) => actions.onTask(task)({ kind: 'open_artifact', path })}
              onReveal={(path) => actions.onTask(task)({ kind: 'reveal_artifact', path })}
              onCopy={(path) => actions.onTask(task)({ kind: 'copy_path', path })}
              onRevert={(d, a) => void actions.revert(d, a)}
            />
          </div>
        )}
        {note && (
          <div className={paper.paper} data-depth="" data-theme="light" data-task-note="">
            <h4>{ended ? t('detail.note.endedTitle') : t('detail.note.title')}</h4>
            <p>{ended ? t('detail.note.endedBody') : t('detail.note.body')}</p>
            <RejectBox
              mode="continue"
              kernelName={desk.kernel.data ?? undefined}
              onSubmit={async (text, useCurrentKernel) => {
                if (await actions.onTask(task)({ kind: 'continue', note: text, useCurrentKernel })) onNote(false);
              }}
            />
          </div>
        )}
      </div>
    </>
  );
}
