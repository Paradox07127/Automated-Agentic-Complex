// One of the user's own coding sessions: what waits for the user, what this turn did, then its log; and its keys in the foot.
import { memo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { CodingSessionResponse } from '../../bridge/agentd-routes.generated';
import { MessageText } from '../../features/message';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import type { Timed } from '../../domain/timed';
import { openTaskChat } from '../../shell/chatInput';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { ellipsize } from '../../domain';
import { Btn, Empty, Fold, Icon, Pill, Region, SecHead } from '../../ui';
import { codingLook, useCodingSession, type CodingSession } from './codingSessions';
import { AskPaper } from './Papers';
import type { useTimedWrites } from './timed';
import type { TaskDesk } from './useTaskDesk';
import styles from './Detail.module.css';
import own from './SessionDetail.module.css';
import goals from './Steps.module.css';

const TONE = { trkY: 'attention', trk: 'mission', forbid: 'danger', ok: 'paper', hatch: 'paper' } as const;

interface Line {
  text: string;
  status?: 'completed' | 'failed' | 'pending';
  word?: string;
}

function Lines({ title, rows }: { title: string; rows: Line[] }) {
  return (
    <section aria-label={title}>
      <SecHead title={title} />
      <div className={goals.goals} role="list" aria-label={title}>
        {rows.map((r, i) => (
          <div key={i} className={goals.item} data-s={r.status} role="listitem">
            <div className={goals.g} data-s={r.status}>
              <span className={own.text}>{r.text}</span>
              {r.word && <small className={goals.at}>{r.word}</small>}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

const CHECK = { failed: 'failed', unknown: 'pending', passed: 'completed' } as const satisfies Record<string, Line['status']>;
const CHECK_ORDER = Object.keys(CHECK);

function Turn({ turn }: { turn: NonNullable<CodingSessionResponse['turn']> }) {
  const { t } = useTranslation('tasks');
  const { asked, said, files, checks, left } = turn;
  return (
    <>
      {(asked || said || files.length > 0) && (
        <section className={own.turn} aria-label={t('coding.turn')}>
          <SecHead title={t('coding.turn')} />
          {asked && (
            <blockquote className={own.asked} title={asked}>
              {t('coding.asked', { text: asked })}
            </blockquote>
          )}
          {said && (
            <div className={styles.res}>
              <MessageText text={said} />
            </div>
          )}
          {files.length > 0 && (
            <Fold id="session-files" label={t('coding.files', { count: files.length })} rule={false}>
              <pre className={styles.logs}>{files.join('\n')}</pre>
            </Fold>
          )}
        </section>
      )}
      {checks.length > 0 && (
        <Lines
          title={t('coding.checks')}
          rows={[...checks].sort((a, b) => CHECK_ORDER.indexOf(a.result) - CHECK_ORDER.indexOf(b.result)).map((c) => ({ text: c.command, status: CHECK[c.result], word: t(`coding.check.${c.result}`) }))}
        />
      )}
      {left.length > 0 && <Lines title={t('coding.left', { count: left.length })} rows={left.map((text) => ({ text }))} />}
    </>
  );
}

/** What the agent said is Markdown; the user's words, commands and output keep every character. */
const Steps = memo(function Steps({ steps, agent }: { steps: CodingSessionResponse['steps']; agent: string }) {
  const { t } = useTranslation('tasks');
  return (
    <div className={own.steps} role="list" aria-label={t('coding.steps')}>
      {steps.map(({ at, role, text }, i) => (
        <div key={i} className={own.step} role="listitem">
          <span className={`num ${own.at}`}>{formatClock(at * 1000)}</span>
          <span className={own.who}>{role === 'agent' ? agent : t(`coding.who.${role}`)}</span>
          {role === 'agent' && <MessageText text={text} />}
          {role === 'user' && <p className={own.words}>{text}</p>}
          {(role === 'tool' || role === 'result') && <pre className={styles.logs} data-whole="">{text}</pre>}
        </div>
      ))}
    </div>
  );
});

export function SessionDetail({ s, desk, onJump, onOpenTurn }: { s: CodingSession; desk: TaskDesk; onJump: () => void; onOpenTurn?: ((trace: string) => void) | undefined }) {
  const { t } = useTranslation(['tasks', 'common']);
  const q = useCodingSession(s.id);
  const look = codingLook(s, desk.now);
  const asks = (s.waiting_in === 'desktop' && desk.view?.pending.filter((p) => p.kind === 'approval').filter((p) => p.display_session === s.id)) || [];
  const [ask] = asks;
  return (
    <>
      <div className={styles.head}>
        <div className={styles.trow}>
          <h2 title={look.title}>{look.title}</h2>
        </div>
        <div className={styles.where}>
          <Icon name="loc" size={13} />
          <span className={styles.cut} title={[look.agent, look.folder].filter(Boolean).join(' │ ')}>
            {look.agent}
            {look.folder && (
              <>
                <i className={styles.rule} />
                <span className="num">{look.folder}</span>
              </>
            )}
          </span>
          <i className={styles.rule} />
          <span className={styles.when}>{look.when}</span>
          <span className={styles.tag}>
            <Pill tone={TONE[look.shape]}>{look.state}</Pill>
          </span>
        </div>
      </div>
      <div className={styles.scroll}>
        {ask && (
          <AskPaper
            key={ask.id}
            item={ask}
            position={asks.length > 1 ? { index: 1, total: asks.length } : undefined}
            onDecide={(v, m, r) => desk.actions!.approve(ask, v, m, r)}
            onOpenSession={s.can_jump ? onJump : undefined}
            onOpenTimeline={onOpenTurn && ask.trace_id ? () => onOpenTurn(ask.trace_id!) : undefined}
          />
        )}
        {s.waiting_in === 'app' && <p className={styles.desc}>{t('coding.answerThere', { agent: look.agent })}</p>}
        <Region q={q} what={t('reads.session')} reserve={{ rows: 3 }} isEmpty={() => false}>
          {({ pages }) => {
            const { turn, unread } = pages[0]!;
            const steps = pages.toReversed().flatMap((p) => p.steps);
            return (
              <div className={own.body}>
                {unread && <Empty inline title={t(`coding.unread.${unread}`)} />}
                {turn && <Turn turn={turn} />}
                {steps.length > 0 && (
                  <Fold variant="head" id="session-steps" label={t('coding.steps')}>
                    {q.hasNextPage && (
                      <Btn size="sm" variant="text" loading={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
                        {t('coding.earlier')}
                      </Btn>
                    )}
                    <Steps steps={steps} agent={look.agent} />
                  </Fold>
                )}
              </div>
            );
          }}
        </Region>
      </div>
    </>
  );
}

interface SessionKeysProps {
  s: CodingSession;
  now: number;
  onJump: () => void;
  /** Puts the words in the chat's input; `askOff` says why that cannot be done now. */
  onAsk: (words: string) => void;
  askOff: string | undefined;
  /** Undefined while they are not read, or cannot be set. */
  reminders: readonly Timed[] | undefined;
  writes: ReturnType<typeof useTimedWrites>;
}

export function SessionKeys({ s, now, onJump, onAsk, askOff, reminders, writes }: SessionKeysProps) {
  const { t } = useTranslation('tasks');
  const client = useQueryClient();
  const [saving, setSaving] = useState(false);
  const { group, agent, title } = codingLook(s, now);
  const usesAgent = usePlugins().personal_agent;
  const event = { kind: 'session_done' as const, agent: s.agent as 'claude' | 'codex', session_id: s.id.slice(s.agent.length + 1) };
  const set = reminders?.find((r) => r.state === 'on' && r.event?.kind === 'session_done' && !r.event.every && r.event.agent === event.agent && r.event.session_id === event.session_id);
  const remind = async () => {
    setSaving(true);
    const text = t('coding.doneText', { title: ellipsize(title, 60) });
    await writes.save(null, text, { does: 'tell', text, event });
    // Until the list has it, the key would make a second one.
    await client.invalidateQueries({ queryKey: ['timed'] });
    setSaving(false);
  };
  return (
    <>
      {s.can_jump && (
        <Btn variant="ghost" size="lg" onClick={onJump}>
          {t('coding.jump')}
        </Btn>
      )}
      {group === 'run' && reminders && (
        set ? (
          <Btn variant="ghost" size="lg" pressed tip={t('reminders.cancel', { text: set.text })} loading={writes.busy(set.id)} onClick={() => void writes.cancel(set)}>
            {t('coding.reminded')}
          </Btn>
        ) : (
          <Btn variant="ghost" size="lg" loading={saving} onClick={() => void remind()}>
            {t('coding.remind')}
          </Btn>
        )
      )}
      {s.work_id !== null && usesAgent && (
        <Btn variant="ghost" size="lg" onClick={() => navigate({ page: 'tasks', sel: s.work_id! })}>
          {t('coding.viewTask')}
        </Btn>
      )}
      <Btn variant="ghost" size="lg" {...(askOff && { icon: 'lock' as const, tip: askOff })} data-dormant={askOff ? '' : undefined} onClick={() => onAsk(t('coding.askWords', { agent, title }))}>
        {t('coding.ask')}
      </Btn>
      <Btn variant="primary" size="lg" go onClick={() => openTaskChat(t('coding.handWords', { agent, title }))}>
        {t('coding.hand')}
      </Btn>
    </>
  );
}
