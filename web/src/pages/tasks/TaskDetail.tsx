// One task's detail (MissionInfoNode): the title, a yellow location line with its times and the state tag; then failure,
// queue, result, the coding session's last lines, the goal list with the decision she waits on under its step, why a coding
// task ended, the notes; the delivered files as the reward strip at the bottom.
import { useEffect, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { AGENT_NAME, formatDuration, isEnded, type Task } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import i18next, { tKey } from '../../i18n';
import { canContinue, NoteBox } from '../../features/task';
import { Btn, Field, Fold, Pill, Region, SecHead, type PillProps } from '../../ui';
import { KitGlyph } from '../../ui/game';
import { keepsPage } from '../../shell/pageInUse';
import { MessageText } from '../../features/message';
import { Artifacts } from './Artifacts';
import { Clock, Warn } from './Glyphs';
import { pendingOf } from './model';
import { AskPaper, openScopes, QuestionPaper } from './Papers';
import { endState } from './rows';
import { dayText } from './timed';
import { SessionMenu } from './SessionMenu';
import { Steps } from './Steps';
import type { TaskDesk } from './useTaskDesk';
import { useSessionLines, useTaskExtras } from './useTasksData';
import page from './Page.module.css';
import paper from './Paper.module.css';
import styles from './Detail.module.css';

/** How many of a coding session's last lines show; the rest are under a fold. */
const SHOWN_LINES = 6;
const logText = (lines: string[]) => lines.map((l) => `› ${l}`).join('\n');

/** Words not sent yet, by task id, for the life of the app window. */
const drafts = new Map<string, string>();
keepsPage(() => drafts.size > 0);

export interface TaskDetailProps {
  task: Task;
  desk: TaskDesk;
  /** The role's name on the location line. */
  who: string;
  convTitle: (id: string) => string | null;
  /** 补一句 from the bottom bar opens the note paper. */
  note: boolean;
  /** Words are being typed to the task: it stays selected. */
  onWrite: () => void;
  /** Opens the note paper. */
  onNote: () => void;
  /** The open item the address named; its card comes first. */
  focus?: string | undefined;
  /** 时间线 ↗ of a card asked in a turn; only in 开发者模式. */
  onOpenTurn?: ((trace: string) => void) | undefined;
}

export function TaskDetail({ task, desk, who, convTitle, note, onWrite, onNote, focus, onOpenTurn }: TaskDetailProps) {
  const { t } = useTranslation(['tasks', 'common', 'plugins', 'shell']);
  const view = desk.view!;
  const actions = desk.actions!;
  const extras = useTaskExtras(task).data;
  const code = task.engine !== null;
  const ended = isEnded(task);
  const session = view.sessions.find((s) => s.id === task.session_id) ?? null;
  // A session of the user's own ends with each turn and takes the next word here.
  const liveSession = !ended || session?.id === task.id ? session : null;
  const lines = useSessionLines(liveSession && liveSession.id);
  const [words, setWords] = useState(drafts.get(task.id) ?? '');
  const [sending, setSending] = useState(false);
  const write = (text: string) => {
    if (text) drafts.set(task.id, text);
    else drafts.delete(task.id);
    setWords(text);
  };
  const send = async (text: string) => {
    setSending(true);
    if ((await actions.send(task, text)) && drafts.get(task.id)?.trim() === text) write('');
    setSending(false);
  };
  const field = !!liveSession && !liveSession.archived;
  // Words left here, or in the field of a session that ended, wait in the note.
  useEffect(() => {
    if (!field && words) onNote();
  }, [field]);
  const steps = task.steps.length > 0 ? task.steps : (extras?.steps ?? []);
  const failure = extras?.failure ?? null;
  const end = endState(task);

  // One paper on screen: the item the address named, else the first; the rest come up as each is decided.
  const open = pendingOf(view, task);
  const waits = [...open.filter((p) => p.kind === 'approval'), ...open.filter((p) => p.kind === 'question')];
  const shownAt = Math.max(0, waits.findIndex((w) => w.id === focus));
  const shown = waits[shownAt];
  const papers = !shown ? null : shown.kind === 'approval' ? (
    <AskPaper
      key={shown.id}
      item={shown}
      position={waits.length > 1 ? { index: shownAt + 1, total: waits.length } : undefined}
      onDecide={(v, m, r) => actions.approve(shown, v, m, r)}
      // Its own session is this task: the card is already where 会话 ↗ would go.
      sessionReason={t('detail.sessionHere')}
      onOpenTimeline={onOpenTurn && shown.kind === 'approval' && shown.trace_id ? () => onOpenTurn(shown.trace_id!) : undefined}
    />
  ) : (
    <QuestionPaper key={shown.id} question={shown} now={desk.now} onAnswer={(ans) => actions.answer(shown, ans)} />
  );
  const decision = shown ? { title: shown.title.split('\n', 1)[0]!, note: t(shown.kind === 'approval' ? 'steps.waitApproval' : 'steps.waitAnswer'), papers } : null;

  // The state word in its colour: yellow waits on you, blue runs, red failed, grey otherwise.
  const tag: { tone: NonNullable<PillProps['tone']>; text: string } = task.state === 'waiting'
    ? { tone: 'attention', text: t(waits[0] ? `board.wait.${waits[0].kind}` : 'common:status.pending') }
    : ended
      ? { tone: end.shape === 'forbid' ? 'danger' : 'paper', text: end.text }
      : task.state === 'queued'
        ? { tone: 'paper', text: t('rows.queued') }
        : { tone: 'mission', text: t('common:status.inProgress') };
  const conv = task.conversation_id;
  const from = conv ? t('detail.fromConv', { title: convTitle(conv) ?? t('common:nav.chat') }) : t('detail.standalone');
  // Who and where, each a text of the line itself between rules (.t-det .meta).
  const agent = task.engine && t('detail.whereCode', { agent: AGENT_NAME[task.engine]! });
  const where = agent ? (
    <span className={styles.cut} title={task.folder ? `${agent} │ ${task.folder}` : agent}>
      {agent}
      {task.folder && (
        <>
          <i className={styles.rule} />
          <span className="num">{task.folder}</span>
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
  const endWord = end.shape === 'ok' ? t('common:status.completed') : end.text;
  const when = task.ended_at !== null
    ? task.started_at !== null
      ? t('detail.endedUsed', { when: dayText(task.ended_at, desk.now), state: endWord, used: formatDuration(task.ended_at - task.started_at) })
      : t('detail.endedAt', { when: dayText(task.ended_at, desk.now), state: endWord })
    : task.started_at !== null
      ? t('detail.startedUsed', { time: formatClock(task.started_at), used: formatDuration(desk.now - task.started_at) })
      : t('detail.notStarted');
  const { reason } = task;
  const stopLine = task.state !== 'stopped' || reason === 'denied' || reason === 'expired' ? null
    : end.text === t('rows.end.interrupted')
      ? reason === 'plugin_off' ? 'detail.interruptedPluginOff' : reason === 'restart' || reason === 'process_restarted' || reason === 'shutdown' ? 'detail.interrupted' : 'detail.interruptedOther'
      : canContinue(task) && (!code || session) ? 'detail.stoppedContinue' : 'detail.stopped';
  // Why a coding task ended, where the line above does not say it.
  const whyKey = `domain:errorText.verify.reason.${reason}`;
  const why = code && ended && reason !== 'restart' && i18next.exists(whyKey) ? tKey(whyKey) : null;

  const strip = (task.withdrawn || task.files.length > 0 || (!code && (task.state === 'done' || task.state === 'failed'))) && (
    <div className={styles.rw}>
      <Artifacts
        task={task}
        onOpened={(a) => actions.opened(task, a)}
        reload={actions.reload}
      />
    </div>
  );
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
      <div className={styles.scroll}>
        {failure && (
          <div className={page.tipsR} role="status">
            <Warn />
            <span>
              <b>{failure.reason}</b>
              {failure.detail && <span className={styles.cause}>{failure.detail}</span>}
            </span>
            {failure.fix && (
              <Btn size="sm" variant="ghost" onClick={openScopes}>
                {failure.fix}
              </Btn>
            )}
          </div>
        )}
        {stopLine && (
          <p className={styles.desc} data-dim="" role="status">
            <Trans t={t} i18nKey={stopLine} values={{ time: formatClock(task.ended_at!) }} components={{ num: <span className="num" /> }} />
          </p>
        )}
        {task.state === 'queued' && (
          <div className={styles.timer}>
            <Clock size={22} />
            <span>{t('detail.queued')}</span>
          </div>
        )}
        {extras?.opening && task.state !== 'done' && <p className={styles.desc}>{extras.opening}</p>}
        {!liveSession && task.summary && (
          <section className={styles.res} aria-label={t('detail.result')}>
            <MessageText text={task.summary} />
          </section>
        )}
        {liveSession && (
          <>
            <SecHead title={t('detail.session')} right={t('detail.lastLines')} />
            <Region q={lines} what={t('reads.lines')} reserve={{ rows: 3 }} isEmpty={() => false}>
              {(got) => (
                <>
                  {got.length > SHOWN_LINES && (
                    <Fold id="session-lines" label={t('detail.earlierLines')} count={got.length - SHOWN_LINES} rule={false}>
                      <pre className={styles.logs}>{logText(got.slice(0, -SHOWN_LINES))}</pre>
                    </Fold>
                  )}
                  <pre className={styles.logs}>{got.length ? logText(got.slice(-SHOWN_LINES)) : t('detail.noOutput')}</pre>
                </>
              )}
            </Region>
            {field && (
              <div className={styles.send}>
                <Field label={t('detail.sendLabel')} placeholder={t('detail.sendPlaceholder')} value={words} onChange={(text) => {
                  write(text);
                  onWrite();
                }} />
                <Btn size="sm" variant="ghost" loading={sending} disabled={!words.trim()} disabledReason={t('detail.sendEmpty')} onClick={() => void send(words.trim())}>
                  {t('detail.send')}
                </Btn>
              </div>
            )}
          </>
        )}
        <Steps steps={steps} decision={decision} folded={ended && task.state !== 'failed'} />
        {why && (
          <section aria-label={t('detail.check')}>
            <SecHead title={t('detail.check')} right={why} />
          </section>
        )}
        {note && (
          <div className={paper.paper} data-theme="light">
            <h4>{code ? t('detail.sendLabel') : ended ? t('detail.note.endedTitle') : t('detail.note.title')}</h4>
            {!code && <p>{ended ? t('detail.note.endedBody') : t('detail.note.body')}</p>}
            <NoteBox
              value={words}
              onChange={write}
              busy={sending}
              onSubmit={(text) => void send(text)}
            />
          </div>
        )}
        {/* Under a card that waits: kept below the scroller it hides 批准 in a low window. */}
        {shown && strip}
      </div>
      {!shown && strip}
    </>
  );
}
