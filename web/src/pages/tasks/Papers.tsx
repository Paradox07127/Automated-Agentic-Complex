// White decision papers inside a task's detail: approve a call, review a version, answer a question, accept a coding result.
import { useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import type { Approval, Delivery, PendingItem, Question } from '../../domain';
import { verifyText } from '../../domain/errorText';
import { ApprovalCard, approvalView, QuestionBox } from '../../features/approval';
import PROTOCOL from '../../features/approval/protocolWords.json';
import { DECIDE_FAIL, RejectBox, type DecideFailCode, type TaskAction } from '../../features/task';
import { Btn, InfoTip } from '../../ui';
import styles from './Paper.module.css';

/** A broker approval, or a role's exact-call approval (an interaction of kind approval). */
export type AskItem = Approval | (Question & { interaction_kind: 'approval' });

export type Verdict = 'allow' | 'allow_session' | 'deny';

export const isAsk = (p: PendingItem): p is AskItem => p.kind === 'approval' || (p.kind === 'question' && p.interaction_kind === 'approval');

/** The option a role approval's answer names: its own 允许 / 拒绝 label, or `allow_session`. */
export function askAnswer(q: Question, v: Verdict): Record<string, string[]> {
  const item = q.questions[0]!;
  const labels = item.options.map((o) => o.label);
  const pick = v === 'allow_session' ? 'allow_session' : (labels.find((l) => (v === 'allow' ? /允许/.test(l) && !/都/.test(l) : /拒绝/.test(l))) ?? PROTOCOL.answers[v]);
  return { [item.id]: [pick] };
}

export interface AskPaperProps {
  item: AskItem;
  /** 「1/3」 when more decisions wait behind this one. */
  position?: { index: number; total: number } | undefined;
  /** Settles once agentd has answered; the card's buttons stay off until then. */
  onDecide: (verdict: Verdict, mode?: string, reason?: string) => Promise<unknown>;
  onOpenSession?: (() => void) | undefined;
  sessionReason?: string | undefined;
  onOpenTimeline?: (() => void) | undefined;
}

/** The approval card on paper, as every approval in the main window reads: the call, its rule in words, 详情 │ 拒绝 │ 批准. */
export function AskPaper({ item, position, onDecide, onOpenSession, sessionReason, onOpenTimeline }: AskPaperProps) {
  const [busy, setBusy] = useState(false);
  const send = (v: Verdict, mode?: string, reason?: string) => {
    setBusy(true);
    void onDecide(v, mode, reason).finally(() => setBusy(false));
  };
  const links = { onOpenSession, sessionReason, onOpenTimeline };
  return (
    <div className={styles.paper} data-depth="" data-theme="light" data-warn={item.dangerous || undefined}>
      {item.kind === 'approval' ? (
        <ApprovalCard approval={item} position={position} busy={busy} onDecide={send} {...links} />
      ) : (
        // A role call's preview and danger rule; its ⋯ actions belong to the desktop stack.
        <ApprovalCard view={{ ...approvalView({ id: item.id, kind: 'question', at: item.since, item }), extra: [] }} position={position} busy={busy} onDecide={(v) => send(v)} />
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
export function QuestionPaper({ question, now, onAnswer, onCancel }: { question: Question; now: number; onAnswer: (a: Record<string, string[]>) => void | Promise<unknown>; onCancel: () => void }) {
  return (
    <div className={styles.paper} data-depth="" data-theme="light" data-focus-card tabIndex={-1}>
      <QuestionBox question={question} now={now} onAnswer={onAnswer} onCancel={onCancel} />
    </div>
  );
}
