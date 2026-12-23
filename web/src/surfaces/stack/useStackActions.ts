// Carries out card and key actions through the bridge; every action ends in a visible change or toast.
import { baseName, errorText } from '../../../../protocol/ui-bridge/values.mts';
import { getBridge } from '../../bridge';
import { revealedKey } from '../../bridge/platformText';
import { AgentdCallError, call, post, seg } from '../../bridge/agentd';
import { addResumeNotice, collapseCard, settleCard } from '../../bridge/stackCards';
import { completeReminder, snoozeReminder } from '../../data/reminders';
import { navRoute } from '../../shell/nav';
import type { Severity } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { bridgeFailure, failureText } from '../../domain/errorText';
import i18next from '../../i18n';
import { type CanonicalTaskId, splitCanonical } from '../../domain/ids';
import type { CardAction } from '../../domain/stack';
import type { StackCard } from './model';

interface StackToast {
  text: string;
  tone: Severity;
  action?: { label: string; onClick: () => void };
}

interface StackUi {
  toast: (t: StackToast | null) => void;
}

/** The verdict a single-label answer to question `id` of a role approval gives: its option's place in approval_answers,
 *  which agentd reads as allow / deny on a row that lacks it. */
function verdictOf(q: Extract<StackCard, { kind: 'question' }>['item'], id: string, answer: string[]): string | null {
  if (answer.length !== 1) return null;
  const at = (q.questions.find((x) => x.id === id)?.options ?? []).findIndex((o) => o.label === answer[0]);
  return at < 0 ? null : (q.approval_answers ?? ['allow', 'deny'])[at] ?? null;
}

/** `cardOf` reads the stack's current card by id. */
export function useStackActions(ui: StackUi, cardOf: (id: string) => StackCard | undefined) {
  const bridge = getBridge();
  const t = i18next.t;
  const say = (text: string, tone: Severity = 'neutral') => ui.toast({ text, tone });
  // Native answers `declined` when the user said no to the confirm agentd asked for.
  const notSent = (e: unknown) => say(bridgeFailure(e).code === 'declined' ? t('surfaces:stack.toast.declined') : t('surfaces:stack.toast.notSent', { reason: errorText(e) }), 'danger');

  /** Posts a decision on agentd's card; `done` gets the reply. A card agentd already settled elsewhere (404, 409, a lapsed
   *  role approval's 400) needs no word: its next view says so. */
  const decide = async (send: () => Promise<unknown>, done: (reply: unknown) => void | Promise<void>) => {
    let reply: unknown;
    try {
      reply = await send();
    } catch (e) {
      if (e instanceof AgentdCallError && (e.status === 404 || e.status === 409 || (e.status === 400 && e.code === 'approval_expired'))) return;
      return notSent(e);
    }
    await done(reply);
  };

  /** 接受 or 退回 on a review: a delivery at its canonical task, a coding task at the ledger. A reject's note goes on as the
   *  job's resume or the ledger task's continue; a coding task has neither. */
  const review = (a: Extract<CardAction, { type: 'accept' | 'reject' }>) => {
    const card = cardOf(a.id);
    if (card?.kind !== 'review') return;
    const accept = a.type === 'accept';
    const { kind, raw } = splitCanonical(a.task_id as CanonicalTaskId);
    const coding = card.source === 'coding';
    const body = { expected_revision: a.expected_revision, generation: a.generation, delivery_id: a.delivery_id };
    const send = coding ? (accept ? () => post<unknown>(`/tasks/${seg(raw)}/accept`) : () => post<unknown>(`/tasks/${seg(raw)}/reject`))
      : accept ? () => post<unknown>(`/agent/tasks/${seg(a.task_id)}/accept`, body) : () => post<unknown>(`/agent/tasks/${seg(a.task_id)}/reject`, body);
    const note = accept ? '' : a.note.trim();
    const job = card.source === 'delivery' ? card.delivery.job_id ?? (kind === 'job' ? raw : null) : null;
    return void decide(send, async () => {
      settleCard(a.id, accept ? t('appCommon:stack.accepted') : note === '' ? t('appCommon:stack.rejected') : t('appCommon:stack.rejectedNote', { note }));
      if (note === '') return;
      const follow = coding ? null : job != null ? post(`/agent/jobs/${seg(job)}/resume`, { text: note, use_current_backend: false })
        : kind === 'task' ? post(`/tasks/${seg(raw)}/continue`, { text: note }) : null;
      // The reject went through; the note's resume or continue did not.
      await (follow ?? Promise.reject(new Error('no_target'))).catch(() => say(t('surfaces:stack.toast.partialReject'), 'warning'));
    });
  };

  /** A reminder's 延后 or 完成 agentd refused (or the bridge did not send); the card stays. */
  const reminderFailed = (e: unknown, step: 'snooze' | 'complete') => {
    const f = e instanceof AgentdCallError ? { status: e.status, code: e.code, detail: e.detail ?? null } : { status: 0 };
    say(t(step === 'snooze' ? 'surfaces:stack.toast.snoozeFailed' : 'surfaces:stack.toast.completeFailed', { reason: failureText(f).text }), 'danger');
  };

  /** The card leaves for history or folds, at agentd or on native's stack. */
  const collapse = (id: string) => void collapseCard(id).catch(notSent);

  const act = (a: CardAction) => {
    switch (a.type) {
      case 'decide': {
        const receipt = t(a.decision === 'deny' ? 'features:approval.receiptText.denied' : a.decision === 'allow_session' ? 'features:approval.receiptText.approvedSession' : 'features:approval.receiptText.approved');
        // Anything but success leaves the approval live in agentd and its buttons here.
        return void decide(() => post<unknown>(`/approvals/${seg(a.id)}/decision`, { decision: a.decision, generation: a.generation, ...(a.mode ? { mode: a.mode } : {}) }),
          () => settleCard(a.id, receipt, a.decision === 'deny' ? 'denied' : 'approved'));
      }
      case 'answer': {
        const card = cardOf(a.id);
        if (card?.kind !== 'question') return;
        const q = card.item, approval = q.interaction_kind === 'approval';
        const verdicts = Object.entries(a.answers).map(([key, answer]) => verdictOf(q, key, answer));
        const refused = verdicts.includes('deny'), session = verdicts.includes('allow_session');
        return void decide(() => post<unknown>(`/agent/interactions/${seg(a.id)}/answer`, { expected_version: a.expected_version, answers: a.answers }), (reply) => {
          settleCard(a.id, t(!approval ? 'overview:act.answered' : refused ? 'features:approval.receiptText.denied' : session ? 'overview:act.allowedChat' : 'features:approval.receiptText.approved'), approval ? (refused ? 'denied' : 'approved') : null);
          if ((reply as { resume_required?: unknown } | null)?.resume_required === true) addResumeNotice(q.id, q.job_id);
        });
      }
      case 'cancel-question': {
        // A role approval's cancel is its refusal; the receipt is in the display language, which approvalView cannot read back.
        const card = cardOf(a.id);
        const refusal = card?.kind === 'question' && card.item.interaction_kind === 'approval' ? 'denied' : null;
        return void decide(() => post<unknown>(`/agent/interactions/${seg(a.id)}/dismiss`, { expected_version: a.expected_version }), () => settleCard(a.id, t('features:approval.receiptText.cancelledRequest'), refusal));
      }
      case 'accept':
      case 'reject':
        return review(a);
      case 'collapse':
        return collapse(a.id);
      case 'dismiss':
      case 'archive': {
        // An archived error, notice or delivery moves to its stack's history, so it is not pushed again.
        const kind = cardOf(a.id)?.kind;
        if (kind === 'error' || kind === 'notice' || kind === 'delivery') collapse(a.id);
        return;
      }
      case 'download':
        return void bridge.stack.decide(a.id, { kind: 'download' }).catch(notSent);
      case 'snooze':
        Promise.all(a.commitments.map((id) => snoozeReminder(id, a.minutes))).then(
          (due) => {
            const until = formatClock(Math.max(...due) * 1000);
            // The reminder is settled in agentd.
            collapse(a.id);
            say(a.minutes === 60 ? t('surfaces:stack.toast.snoozedHour', { time: until }) : t('surfaces:stack.toast.snoozedMinutes', { count: a.minutes, time: until }));
          },
          (e: unknown) => reminderFailed(e, 'snooze'),
        );
        return;
      case 'complete':
        completeReminder(a.commitment).then(
          () => collapse(a.id),
          (e: unknown) => reminderFailed(e, 'complete'),
        );
        return;
      case 'open':
        say(a.message);
        return bridge.window.openMain(navRoute(a.to));
      case 'jump-terminal':
        bridge.open.jumpToSession(a.sessionId).then(
          () => {
            say(t('surfaces:stack.toast.jumped', { id: a.sessionId }));
            void call('POST', '/desktop/sessions/seen', { session_id: a.sessionId }).catch(() => say(t('surfaces:stack.toast.markSessionFailed'), 'warning'));
          },
          (e: unknown) => say(t('surfaces:stack.toast.jumpFailed', { reason: errorText(e) }), 'danger'),
        );
        return;
      case 'open-session':
        bridge.open.jumpToSession(a.sessionId).then(
          () => {
            say(t('surfaces:stack.toast.openedSession', { title: a.title }));
            // agentd marks only a done or error row seen; running work is untouched.
            void call('POST', '/desktop/sessions/seen', { session_id: a.sessionId }).catch(() => say(t('surfaces:stack.toast.markReadFailed'), 'warning'));
          },
          (e: unknown) => say(t('surfaces:stack.toast.openSessionFailed', { reason: errorText(e) }), 'danger'),
        );
        return;
      case 'copy':
        void bridge.clipboard.writeText(a.text);
        return say(t('surfaces:stack.toast.copied', { text: a.text }));
      case 'reveal':
        bridge.open.revealInFinder(a.path).then(
          () => say(t(revealedKey(), { name: baseName(a.path) })),
          (e: unknown) => say(t('surfaces:stack.toast.revealFailed', { reason: errorText(e) }), 'danger'),
        );
        return;
      case 'run-in-terminal':
        if (bridge.capabilities.runInTerminal) {
          bridge.open.runInTerminal(a.command).then(
            () => say(t('surfaces:stack.toast.ranInTerminal', { command: a.command })),
            (e: unknown) => {
              if (bridgeFailure(e).code !== 'declined') say(t('surfaces:stack.toast.runFailed', { reason: errorText(e) }), 'danger');
            },
          );
          return;
        }
        void bridge.clipboard.writeText(a.command);
        return say(t('surfaces:stack.toast.copiedCommand', { command: a.command }));
    }
  };

  return { act };
}
