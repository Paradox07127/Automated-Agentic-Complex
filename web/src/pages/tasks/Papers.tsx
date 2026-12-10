// White decision papers inside a task's detail: approve a call, review a version, answer a question, accept a coding result.
import { useState, type CSSProperties, type KeyboardEvent } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { AGENT_NAME, type Approval, type Delivery, type Question } from '../../domain';
import { verifyText } from '../../domain/errorText';
import { DiffPreview, QuestionBox, ruleLine } from '../../features/approval';
import { CmdBlock } from '../../features/approval/CmdBlock';
import { useCountdown } from '../../features/approval/useCountdown';
import { DECIDE_FAIL, RejectBox, type DecideFailCode, type TaskAction } from '../../features/task';
import { Btn, InfoTip, Kbd } from '../../ui';
import styles from './Paper.module.css';

/** A broker approval, or a role's exact-call approval (an interaction of kind approval). */
export type AskItem = Approval | (Question & { interaction_kind: 'approval' });

export type Verdict = 'allow' | 'allow_session' | 'deny';

/** agentd sends a role call's preview as indented JSON; the tool is its `tool` (or `server │ tool`). */
function callTool(preview: string | undefined): string | null {
  try {
    const o = JSON.parse(preview ?? '') as Record<string, unknown>;
    const parts = [o.server, o.tool].filter((x): x is string => typeof x === 'string' && x !== '');
    return parts.length > 0 ? parts.join(' │ ') : null;
  } catch {
    return null;
  }
}

/** Dispatch modes with a label; others show their id. */
const MODES = ['read_only', 'workspace_write'] as const;
const isMode = (m: string): m is (typeof MODES)[number] => (MODES as readonly string[]).includes(m);

export interface ApprovalPaperProps {
  item: AskItem;
  /** Who asks: the coding tool, or the role kernel's name. */
  kernelName?: string | undefined;
  /** 「本对话都允许」 for a role run of a conversation, 「这个任务里都允许」 for another role run, 「这次会话都允许」 for a coding session. */
  scopeLabel: string;
  onDecide: (verdict: Verdict, mode?: string) => void;
  /** ⏎ on a dangerous card. */
  onMouseOnly: () => void;
  /** Another decision on screen holds the one yellow button. */
  quiet?: boolean | undefined;
}

/** The approval paper: what she wants to call, the countdown, 批准 / 放开范围 / 拒绝; ⏎ on the paper approves, Esc never denies. */
export function ApprovalPaper({ item, kernelName, scopeLabel, onDecide, onMouseOnly, quiet }: ApprovalPaperProps) {
  const { t } = useTranslation(['tasks', 'common', 'plugins', 'shell']);
  const broker = item.kind === 'approval' ? item : null;
  const role = item.kind === 'question' ? item : null;
  const left = useCountdown(item.seconds_left);
  const windowS = broker ? broker.window_s : role?.expires_at != null ? Math.max(1, Math.round((role.expires_at - role.since) / 1000)) : null;
  const danger = !!item.dangerous;
  const scope = !danger && (broker ? !!broker.scope_ok && broker.options.includes('allow_session') : !!role?.approval_answers?.includes('allow_session'));
  const [mode, setMode] = useState(broker?.dispatch?.mode);
  const expired = left != null && left <= 0;
  const who = broker ? (AGENT_NAME[broker.agent] ?? broker.agent ?? t('papers.session')) : t('papers.kernel', { name: kernelName ?? t('common:nav.operator') });
  const tool = broker ? broker.tool : callTool(role?.preview_text);
  const rule = item.danger_rule ? ruleLine(item.danger_rule) : null;
  const decide = (v: Verdict) => onDecide(v, broker?.dispatch ? mode : undefined);
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Enter' || e.target !== e.currentTarget || expired) return;
    e.preventDefault();
    if (danger) onMouseOnly();
    else decide('allow');
  };
  return (
    <div className={styles.paper} data-depth="" data-theme="light" data-warn={danger || undefined} tabIndex={0} onKeyDown={onKey} data-focus-card aria-label={t(danger ? 'papers.ask.danger' : 'papers.ask.enter', { title: item.title })}>
      <h4>{item.title}</h4>
      <p>
        {tool ? <Trans t={t} i18nKey="papers.requestsTool" values={{ who, tool }} components={{ code: <code /> }} /> : t('papers.requestsAnyTool', { who })}
      </p>
      {rule && <p className={styles.rule}>{rule}</p>}
      {broker?.cmd && <CmdBlock cmd={broker.cmd} truncated={broker.summary_truncated} origLen={broker.orig_len} paper />}
      {broker?.content_preview && <DiffPreview preview={broker.content_preview} defaultOpen />}
      {broker?.dispatch && <pre className={styles.pv}>{broker.dispatch.prompt}</pre>}
      {role?.preview_text && <pre className={styles.pv}>{role.preview_text}</pre>}
      {broker?.dispatch && broker.dispatch.modes.length > 1 && (
        <div className={styles.btns} role="radiogroup" aria-label={t('papers.runMode')}>
          {broker.dispatch.modes.map((m) => (
            <Btn key={m} size="sm" variant={m === mode ? 'ghost' : 'text'} onClick={() => setMode(m)}>
              {isMode(m) ? t(`papers.mode.${m}`) : m}
            </Btn>
          ))}
        </div>
      )}
      <div className={styles.cd}>
        <span className="num">{left == null ? t('papers.noLimit') : expired ? t('papers.expired') : t('papers.expiresIn', { count: left })}</span>
        {left != null && windowS != null && <i style={{ '--left': `${Math.round((Math.max(0, left) / windowS) * 100)}%` } as CSSProperties} />}
      </div>
      {!expired && (
        <div className={styles.btns}>
          <Btn size="sm" variant={danger ? 'danger' : quiet ? 'ghost' : 'primary'} mouseOnly={danger} onClick={() => decide('allow')}>
            {t('common:actions.approve')}
          </Btn>
          {scope && (
            <Btn size="sm" variant="ghost" onClick={() => decide('allow_session')}>
              {scopeLabel}
            </Btn>
          )}
          <Btn size="sm" variant="secondary" onClick={() => decide('deny')}>
            {t('common:actions.deny')}
          </Btn>
          <span className={styles.sp} />
          <span className={styles.hint}>{danger ? t('papers.dangerHint') : <><Kbd>⏎</Kbd> {t('common:actions.approve')}</>}</span>
        </div>
      )}
    </div>
  );
}

export interface ReviewPaperProps {
  review: Delivery;
  kernelName?: string | undefined;
  busy: boolean;
  decideFail: DecideFailCode | null;
  onAction: (a: TaskAction) => void;
  quiet?: boolean | undefined;
}

/** 复核 v2: accept it, or 驳回 with a note she continues from. */
export function ReviewPaper({ review, kernelName, busy, decideFail, onAction, quiet }: ReviewPaperProps) {
  const { t } = useTranslation(['tasks', 'common', 'plugins', 'shell']);
  const [rej, setRej] = useState(false);
  const seen = review.artifacts.filter((a) => a.opened).length;
  const fail = decideFail ? DECIDE_FAIL[decideFail] : null;
  const first = review.artifacts[0]?.name;
  const check = review.verification_source === 'auto' ? t('verify.auto') : t('verify.none');
  return (
    <div className={styles.paper} data-depth="" data-theme="light">
      <h4>{first ? t('papers.review.titleWith', { version: review.version, name: first }) : t('papers.review.title', { version: review.version })}</h4>
      <p>
        {review.artifacts.length > 0 ? (
          <Trans t={t} i18nKey="papers.review.bodyFiles" values={{ check, seen, total: review.artifacts.length }} components={{ b: <b className="num" /> }} />
        ) : (
          check
        )}{' '}
        <InfoTip>{t('papers.review.help')}</InfoTip>
      </p>
      <div className={styles.btns}>
        <Btn size="sm" variant={quiet ? 'ghost' : 'primary'} disabled={busy} disabledReason={t('papers.review.submitting')} onClick={() => onAction({ kind: 'accept', deliveryId: review.id })}>
          {t('papers.review.accept', { version: review.version })}
        </Btn>
        <Btn size="sm" variant="secondary" onClick={() => setRej(!rej)}>
          {rej ? t('papers.review.collapse') : t('papers.review.reject')}
        </Btn>
      </div>
      {fail && (
        <p className={styles.err} role="alert">
          {fail.text}
          {fail.next && fail.action && (
            <>
              {' '}
              <Btn size="sm" variant="text" onClick={() => fail.action && onAction(fail.action)}>
                {fail.next}
              </Btn>
            </>
          )}
        </p>
      )}
      {rej && (
        <RejectBox
          kernelName={kernelName}
          busy={busy}
          onCancel={() => setRej(false)}
          onSubmit={(note, useCurrentKernel) => onAction({ kind: 'reject', deliveryId: review.id, note, useCurrentKernel })}
        />
      )}
    </div>
  );
}

/** A coding task that needs 验收: its check result, 验收 or 驳回. */
export function CodeReviewPaper({ verify, onReview }: { verify: { exit_code: number | null; reason: string | null } | null; onReview: (v: 'accept' | 'reject') => void }) {
  const { t } = useTranslation(['tasks', 'common', 'plugins', 'shell']);
  return (
    <div className={styles.paper} data-depth="" data-theme="light">
      <h4>{t('papers.code.title')}</h4>
      <p>{verify ? (verify.reason === 'no_verify_cmd' ? t('papers.code.pendingReview', { check: verifyText(verify) }) : verifyText(verify)) : t('papers.code.noCheck')}</p>
      <div className={styles.btns}>
        <Btn size="sm" variant="primary" onClick={() => onReview('accept')}>
          {t('papers.code.accept')}
        </Btn>
        <Btn size="sm" variant="secondary" onClick={() => onReview('reject')}>
          {t('common:actions.reject')}
        </Btn>
      </div>
    </div>
  );
}

/** Her question: QuestionBox on paper. */
export function QuestionPaper({ question, now, onAnswer, onCancel }: { question: Question; now: number; onAnswer: (a: Record<string, string[]>) => void; onCancel: () => void }) {
  return (
    <div className={styles.paper} data-depth="" data-theme="light" data-focus-card tabIndex={-1}>
      <QuestionBox question={question} now={now} onAnswer={onAnswer} onCancel={onCancel} />
    </div>
  );
}
