// One task's detail (MissionInfoNode): the title, a yellow location line with its times and the state tag; then failure,
// queue, result, the coding session's last lines, the goal list with the decision she waits on under its step, the check,
// the notes; the delivered files as the reward strip at the bottom. Accepting or rejecting a version is in the foot bar.
import { useState, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { formatClock, formatDuration, type Question, type Task } from '../../domain';
import type { VisualStateKey } from '../../domain/states';
import { verifyText } from '../../domain/errorText';
import { useDeliveryVisibility } from '../../features/delivery';
import { RejectBox } from '../../features/task';
import { Btn, Field, Fold, SecHead, Spinner, StatusTag } from '../../ui';
import { MessageText } from '../../features/message';
import { Artifacts } from './Artifacts';
import { Clock, Pin, Warn } from './Glyphs';
import { askAnswer, AskPaper, DecideFail, isAsk, QuestionPaper, RejectPaper, waitsOf, type AskItem, type Verdict } from './Papers';
import { endState } from './rows';
import { dayText } from './schedules';
import { SessionMenu } from './SessionMenu';
import { Steps } from './Steps';
import type { TaskDesk } from './useTaskDesk';
import { useSessionLines, useTaskExtras } from './useTasksData';
import page from './Page.module.css';
import paper from './Paper.module.css';
import styles from './Detail.module.css';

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
  /** 驳回 from the foot bar opens the note the version goes back with. */
  reject: boolean;
  onReject: (open: boolean) => void;
  /** The open item the address named; its card comes first. */
  focus?: string | undefined;
  /** 时间线 ↗ of a card asked in a turn; only in 开发者模式. */
  onOpenTurn?: ((trace: string) => void) | undefined;
}

export function TaskDetail({ task, desk, who, convTitle, onGoChat, note, onNote, reject, onReject, focus, onOpenTurn }: TaskDetailProps) {
  const { t } = useTranslation(['tasks', 'common', 'plugins', 'shell']);
  const view = desk.view!;
  const actions = desk.actions!;
  const extras = useTaskExtras(task, false, desk.retry, 1).data;
  const { stopped, asks, questions, deliveries, latest, review, codeReview } = waitsOf(view, task);
  const visible = useDeliveryVisibility<HTMLDivElement>(latest, desk.receipt, 'viewed');
  const eff = view.effective[task.id] ?? 'running';
  const stoppedAt = view.stopped[task.id] ?? null;
  const session = view.sessions.find((s) => s.task_id === task.id) ?? null;
  const codeLive = task.source === 'code' && task.status === 'running' && !stopped;
  const lines = useSessionLines(codeLive && session?.own ? session.id : null, desk.retry);
  const [msg, setMsg] = useState('');
  const [sendingMsg, setSendingMsg] = useState(false);
  const steps = task.steps.length > 0 ? task.steps : (extras?.plan?.steps ?? []);
  const failure = task.failure ?? extras?.failure ?? null;
  const ended = ['done', 'failed', 'stopped'].includes(eff);
  const end = endState(task, view);
  const code = task.source === 'code';

  const decide = (a: AskItem, v: Verdict, mode?: string, reason?: string) => (a.kind === 'approval' ? actions.approve([a.id], v, mode, reason) : actions.answer(a, askAnswer(a, v)));
  // One paper on screen: the item the address named, else the first; the rest come up as each is decided.
  const waits: Array<AskItem | Question> = [...asks, ...questions];
  const shownAt = Math.max(0, waits.findIndex((w) => w.id === focus));
  const shown = waits[shownAt];
  const papers: ReactNode[] = !shown
    ? []
    : isAsk(shown)
      ? [
          <AskPaper
            key={shown.id}
            item={shown}
            position={waits.length > 1 ? { index: shownAt + 1, total: waits.length } : undefined}
            onDecide={(v, m, r) => decide(shown, v, m, r)}
            // Its own session is this task: the card is already where 会话 ↗ would go.
            sessionReason={t('detail.sessionHere')}
            onOpenTimeline={onOpenTurn && shown.kind === 'approval' && shown.trace_id ? () => onOpenTurn(shown.trace_id!) : undefined}
          />,
        ]
      : [<QuestionPaper key={shown.id} question={shown} now={desk.now} onAnswer={(ans, unmounted?: boolean) => actions.answer(shown, ans, unmounted)} onCancel={() => void actions.cancelQuestion(shown)} />];
  const decision = shown ? { title: shown.title, note: t(isAsk(shown) ? 'common:status.awaitingApproval' : 'common:status.awaitingAnswer'), papers } : null;

  // The state word in its colour: yellow waits on you, blue runs, red failed, grey otherwise.
  const tag: { state: VisualStateKey; text: string } = eff === 'waiting'
    ? { state: 'waiting', text: t(asks.length ? 'common:status.awaitingApproval' : review || codeReview ? 'board.awaitingReview' : questions.length ? 'common:status.awaitingAnswer' : 'common:status.pending') }
    : ended
      ? { state: end.err ? 'failed' : end.shape === 'ok' ? 'done' : 'stopped', text: end.text }
      : task.status === 'queued'
        ? { state: 'queued', text: t('rows.queued') }
        : { state: 'running', text: t('common:status.inProgress') };
  const conv = task.conversation_id;
  const convText = conv ? t('detail.convTitle', { title: convTitle(conv) ?? t('common:nav.chat') }) : '';
  const where = code ? (
    <span title={`${t('detail.whereCode', { agent: task.agent ?? t('detail.agent') })}${task.cwd ? ` │ ${task.cwd}` : ''}`}>
      {t('detail.whereCode', { agent: task.agent ?? t('detail.agent') })}
      {task.cwd ? <> │ <span className="num">{task.cwd}</span></> : null}
    </span>
  ) : (
    <span title={`${who} │ ${conv ? `${t('detail.fromConv')} ${convText}` : t('detail.standalone')}`}>
      {who} │{' '}
      {conv ? (
        <>
          {t('detail.fromConv')}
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
  const ran = v ? (v.exit_code != null ? t('detail.exitCode', { check: verifyText(v), code: v.exit_code }) : verifyText(v)) : '';
  const checkText = codeReview ? (v ? (v.reason === 'no_verify_cmd' ? t('papers.code.pendingReview', { check: verifyText(v) }) : ran) : t('papers.code.noCheck')) : ran;
  const checkTitle = codeReview ? t('papers.code.title') : t('detail.check');
  const summary = task.summary?.replace(/^(?:\s*\[(?:int(?:ent)?|motion|point):[^\]\r\n]{1,200}\])+\s*/, '');

  return (
    <>
      <div className={styles.head}>
        <div className={styles.trow}>
          <h2 title={task.title}>{task.title}</h2>
          {code && session?.own && <SessionMenu sessionId={session.id} />}
        </div>
        <div className={styles.where}>
          <Pin />
          {where}
          <span className={styles.when}>
            {ended && endAt != null ? (
              <Trans t={t} i18nKey="detail.ended" values={{ when: dayText(endAt, desk.now), state: end.done ? t('common:status.completed') : end.text }} components={{ b: <b /> }} />
            ) : task.started_at != null ? (
              <Trans t={t} i18nKey="detail.started" values={{ time: formatClock(task.started_at) }} components={{ b: <b /> }} />
            ) : (
              t('detail.notStarted')
            )}
            {task.started_at != null && (
              <>
                {' '}
                <Trans t={t} i18nKey={ended ? 'detail.total' : 'detail.elapsed'} values={{ time: formatDuration((endAt ?? desk.now) - task.started_at) }} components={{ b: <b /> }} />
              </>
            )}
          </span>
          <span className={styles.tag}>
            <StatusTag state={tag.state} label={tag.text} />
          </span>
        </div>
      </div>
      <div className={styles.scroll} data-detail-scroll="">
        {failure && (
          <div className={page.tipsR} role="status">
            <Warn />
            <span>
              <b>{failure.reason}</b>
              {failure.detail && <span className={styles.cause}>{failure.detail}</span>}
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
        {review && desk.decideFail && <DecideFail code={desk.decideFail} onAction={actions.onTask(task)} />}
        {review && reject && <RejectPaper key={review.id} review={review} kernelName={desk.kernel.data ?? undefined} busy={desk.busy} onAction={actions.onTask(task)} onClose={() => onReject(false)} />}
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
              <Btn size="sm" variant="ghost" loading={sendingMsg} disabled={!msg.trim() || sendingMsg} disabledReason={t('detail.sendEmpty')} onClick={async () => {
                if (sendingMsg) return;
                const sent = msg;
                setSendingMsg(true);
                try {
                  if (await actions.onTask(task)({ kind: 'send_session', text: sent.trim() })) setMsg((m) => (m === sent ? '' : m));
                } finally {
                  setSendingMsg(false);
                }
              }}>
                {t('detail.send')}
              </Btn>
            </div>
          </>
        )}
        <Steps steps={steps} decision={decision} folded={ended && eff !== 'failed'} />
        {(codeReview || (v && (v.output_tail || v.exit_code != null))) && (
          v?.output_tail ? (
            <Fold variant="head" id="check" label={checkTitle} right={checkText}>
              <pre className={styles.logs}>{v.output_tail}</pre>
            </Fold>
          ) : (
            <section aria-label={checkTitle}>
              <SecHead title={checkTitle} right={checkText} />
            </section>
          )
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
      {/* The reward strip is a box with layout: the viewed receipt watches it. */}
      {deliveries.length > 0 && (
        <div ref={visible} className={styles.rw}>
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
    </>
  );
}
