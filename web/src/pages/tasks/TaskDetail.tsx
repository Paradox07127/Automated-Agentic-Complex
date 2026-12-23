// One task's detail (MissionInfoNode): the title, a yellow location line with its times and the state tag; then failure,
// queue, result, the coding session's last lines, the goal list with the decision she waits on under its step, the check,
// the notes; the delivered files as the reward strip at the bottom. Accepting or rejecting a version is in the foot bar.
import { useState, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { formatDuration, type Question, type Task } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { verifyText } from '../../domain/errorText';
import { unmarked } from '../../domain/markers';
import { useDeliveryVisibility } from '../../features/delivery';
import { canContinue, RejectBox } from '../../features/task';
import { Btn, Field, Fold, Pill, SecHead, Spinner, type PillProps } from '../../ui';
import { KitGlyph } from '../../ui/game';
import { MessageText } from '../../features/message';
import { Artifacts } from './Artifacts';
import { Clock, Warn } from './Glyphs';
import { AskPaper, DecideFail, isAsk, RejectPaper, StepQuestion, waitsOf, type AskItem } from './Papers';
import { endState } from './rows';
import { dayText } from './schedules';
import { SessionMenu } from './SessionMenu';
import { Steps } from './Steps';
import type { TaskDesk } from './useTaskDesk';
import { SHOWN_LINES, useJobReason, useSessionLines, useTaskExtras } from './useTasksData';
import page from './Page.module.css';
import paper from './Paper.module.css';
import styles from './Detail.module.css';

export interface TaskDetailProps {
  task: Task;
  desk: TaskDesk;
  /** The role's name on the location line. */
  who: string;
  convTitle: (id: string) => string | null;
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
  /** `board=1`: her question shows its first option picked, as the mockup draws it. */
  board?: boolean | undefined;
}

export function TaskDetail({ task, desk, who, convTitle, note, onNote, reject, onReject, focus, onOpenTurn, board }: TaskDetailProps) {
  const { t } = useTranslation(['tasks', 'common', 'plugins', 'shell']);
  const view = desk.view!;
  const actions = desk.actions!;
  const extras = useTaskExtras(task, false, desk.retry, 1).data;
  const jobReason = useJobReason(task);
  const { stopped, asks, questions, latest, review, codeReview } = waitsOf(view, task);
  const visible = useDeliveryVisibility<HTMLDivElement>(latest, desk.receipt, 'viewed');
  const eff = view.effective[task.id] ?? 'running';
  const decideFail = desk.decideFailFor(task.id);
  const stoppedAt = view.stopped[task.id] ?? null;
  const session = view.sessions.find((s) => s.task_id === task.id) ?? null;
  const codeLive = task.source === 'code' && task.status === 'running' && !stopped;
  const lines = useSessionLines(codeLive && session?.own ? session.id : null, desk.retry);
  const [msg, setMsg] = useState('');
  const [sendingMsg, setSendingMsg] = useState(false);
  const [noteBusy, setNoteBusy] = useState(false);
  const steps = task.steps.length > 0 ? task.steps : (extras?.plan?.steps ?? []);
  const failure = task.failure ?? extras?.failure ?? null;
  const ended = ['done', 'failed', 'stopped'].includes(eff);
  const end = endState(task, view);
  const code = task.source === 'code';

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
            onDecide={(v, m, r) => actions.decideAsk(shown, v, m, r)}
            // Its own session is this task: the card is already where 会话 ↗ would go.
            sessionReason={t('detail.sessionHere')}
            onOpenTimeline={onOpenTurn && shown.kind === 'approval' && shown.trace_id ? () => onOpenTurn(shown.trace_id!) : undefined}
          />,
        ]
      : [<StepQuestion key={shown.id} question={shown} now={desk.now} shownPick={board ? shown.questions[0]?.options[0]?.label : undefined} onAnswer={(ans) => actions.answer(shown, ans)} />];
  const decision = shown ? { title: shown.title, note: t(isAsk(shown) ? 'steps.waitApproval' : 'steps.waitAnswer'), papers } : null;

  // The state word in its colour: yellow waits on you, blue runs, red failed, grey otherwise.
  const tag: { tone: NonNullable<PillProps['tone']>; text: string } = eff === 'waiting'
    ? { tone: 'attention', text: t(asks.length ? 'board.wait.approval' : review || codeReview ? 'board.wait.review' : questions.length ? 'board.wait.question' : 'common:status.pending') }
    : ended
      ? { tone: end.err ? 'danger' : 'paper', text: end.text }
      : task.status === 'queued'
        ? { tone: 'paper', text: t('rows.queued') }
        : eff === 'idle'
          ? { tone: 'paper', text: t('common:status.idle') }
          : { tone: 'mission', text: t('common:status.inProgress') };
  const conv = task.conversation_id;
  const from = conv ? t('detail.fromConv', { title: convTitle(conv) ?? t('common:nav.chat') }) : t('detail.standalone');
  // Who and where, each a text of the line itself between rules (.t-det .meta).
  const agent = t('detail.whereCode', { agent: task.agent ?? t('detail.agent') });
  const where = code ? (
    <span className={styles.cut} title={task.cwd ? `${agent} │ ${task.cwd}` : agent}>
      {agent}
      {task.cwd && (
        <>
          <i className={styles.rule} />
          <span className="num">{task.cwd}</span>
        </>
      )}
    </span>
  ) : (
    <span className={styles.cut} title={`${who} │ ${from}`}>
      {who}
      <i className={styles.rule} />
      {from}
    </span>
  );
  const endAt = stoppedAt ?? task.ended_at ?? (ended ? task.updated_at : null);
  const when =
    eff === 'idle' && session
      ? t('detail.endedAt', { when: dayText(session.since, desk.now), state: t('common:status.idle') })
      : ended && endAt != null
        ? task.started_at != null
          ? t('detail.endedUsed', { when: dayText(endAt, desk.now), state: end.done ? t('common:status.completed') : end.text, used: formatDuration(endAt - task.started_at) })
          : t('detail.endedAt', { when: dayText(endAt, desk.now), state: end.done ? t('common:status.completed') : end.text })
        : task.started_at != null
          ? t('detail.startedUsed', { time: formatClock(task.started_at), used: formatDuration((endAt ?? desk.now) - task.started_at) })
          : t('detail.notStarted');
  const v = task.verify ?? null;
  const ran = v ? (v.exit_code != null ? t('detail.exitCode', { check: verifyText(v), code: v.exit_code }) : verifyText(v)) : '';
  const checkText = codeReview ? (v ? (v.reason === 'no_verify_cmd' ? t('papers.code.pendingReview', { check: verifyText(v) }) : ran) : t('papers.code.noCheck')) : ran;
  const checkTitle = codeReview ? t('papers.code.title') : t('detail.check');
  const summary = task.summary ? unmarked(task.summary, true).trim() : undefined;

  return (
    <>
      <div className={styles.head}>
        <div className={styles.trow}>
          <h2 title={task.title}>{task.title}</h2>
          {code && session?.own && <SessionMenu sessionId={session.id} />}
        </div>
        <div className={styles.where}>
          <KitGlyph name="location" size={13} height={18} />
          {where}
          <i className={styles.rule} />
          <span className={styles.when} title={when}>
            {when}
          </span>
          <span className={styles.tag}>
            <Pill tone={tag.tone}>{tag.text}</Pill>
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
            <Trans t={t} i18nKey={canContinue(task) ? 'detail.stoppedContinue' : 'detail.stopped'} values={{ time: endAt != null ? formatClock(endAt) : '—' }} components={{ num: <span className="num" /> }} />
          </p>
        )}
        {task.status === 'interrupted' && (
          <p className={styles.desc} data-dim="" role="status">
            <Trans t={t} i18nKey={jobReason === 'plugin_off' ? 'detail.interruptedPluginOff' : 'detail.interrupted'} values={{ time: endAt != null ? formatClock(endAt) : '—' }} components={{ num: <span className="num" /> }} />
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
        {review && decideFail && <DecideFail code={decideFail} onAction={actions.onTask(task)} />}
        {review && reject && <RejectPaper key={review.id} review={review} kernelName={desk.kernel.data ?? undefined} kernelSwitch={!!task.job_id} busy={desk.busy} onAction={actions.onTask(task)} onClose={() => onReject(false)} />}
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
            <pre className={styles.logs}>{lines.isError ? t('detail.linesFailed') : lines.data == null ? <><Spinner label={t('detail.linesLoading')} /> {t('detail.linesLoadingText')}</> : lines.data.length ? lines.data.slice(-SHOWN_LINES).map((l) => `› ${l}`).join('\n') : t('detail.noOutput')}</pre>
            {!session.archived && (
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
            )}
          </>
        )}
        <Steps steps={steps} decision={decision} folded={ended && eff !== 'failed'} />
        {/* A coding task's result with only a reason is a check that did not run; another task's reason says why it ended. */}
        {(codeReview || (v != null && (code || v.output_tail || v.exit_code != null))) && (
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
              busy={noteBusy}
              onSubmit={async (text, useCurrentKernel) => {
                if (noteBusy) return;
                setNoteBusy(true);
                try {
                  if (await actions.onTask(task)({ kind: 'continue', note: text, useCurrentKernel })) onNote(false);
                } finally {
                  setNoteBusy(false);
                }
              }}
            />
          </div>
        )}
      </div>
      {/* The reward strip is a box with layout: the viewed receipt watches it. */}
      {latest != null && (
        <div ref={visible} className={styles.rw}>
          <Artifacts
            delivery={latest}
            canReveal={getBridge().capabilities.revealInFinder}
            nativeOff={desk.nativeOff}
            onOpen={(path) => actions.onTask(task)({ kind: 'open_artifact', path })}
            onReveal={(path) => actions.onTask(task)({ kind: 'reveal_artifact', path })}
            onCopy={(path) => actions.onTask(task)({ kind: 'copy_path', path })}
            onRevert={(d, a) => actions.revert(d, a)}
          />
        </div>
      )}
    </>
  );
}
