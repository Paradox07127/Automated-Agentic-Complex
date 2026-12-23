import type { Dispatch, SetStateAction } from 'react';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { getBridge } from '../../bridge';
import { AgentdCallError, isConflict, post, seg } from '../../bridge/agentd';
import { appNow } from '../../bridge/clock';
import { revealText } from '../../bridge/platformText';
import { AGENT_NAME, deliveryDecision, interactionDismiss, runCancel, type Approval, type Artifact, type Delivery, type Question, type Session, type Task } from '../../domain';
import PROTOCOL from '../../features/approval/protocolWords.json';
import { answer as sendAnswer, decide as sendDecision } from '../../features/approval/decide';
import { notStopped } from '../../features/task';
import { codeText, conflictText, failureText } from '../../domain/errorText';
import i18next from '../../i18n';
import { isPluginOff } from '../../shell/plugins';
import type { PushToast } from '../../shell/toast';
import { nextAfter, pendingOf, stopMark, type AskItem, type TasksLocal, type TasksView } from './model';

/** Delivery decision failures (deliveries.py:240-283, http.py:42-43,64) and the step that fixes each; null when there is none. */
export const DECIDE_FAIL = {
  task_not_reviewable: null,
  delivery_superseded: 'seeLatest',
  delivery_already_decided: null,
  delivery_scope_revoked: 'permSettings',
  delivery_version_changed: 'viewLatest',
  delivery_revoked: null,
  unknown_delivery: null,
  unknown_task: null,
  invalid_canonical_task: null,
  invalid_delivery_payload: null,
} as const;
export type DecideFailCode = keyof typeof DECIDE_FAIL;

export interface ActionDeps {
  view: TasksView;
  setLocal: Dispatch<SetStateAction<TasksLocal>>;
  push: PushToast;
  /** Task rows in drawn order, for picking the row that takes a decided item's task's place. */
  order: string[];
  /** After a decision: the row that took its task's place. */
  select: (id: string | null) => void;
  /** `taskId`: the task the failed decision was sent for. */
  setDecideFail: (c: DecideFailCode | null, taskId?: string) => void;
  setBusy: (b: boolean) => void;
  /** Reads the snapshot and the open detail again. */
  reload: () => Promise<unknown> | void;
}

/** Codes the task page's writes return that have a short reason of their own. */
const REASON_CODES = [
  'invalid_state',
  'task_not_active',
  'unknown_character_task',
  'unknown_session',
  'not_own',
  'idle',
  'archived',
  'start_failed',
  'character_busy',
  'personal_runtime_required',
  'checkpoint_missing',
  'invalid_payload',
  'invalid_answers',
  'invalid_approval',
  'approval_expired',
  'job_not_resumable',
  'goal_not_active',
  'job_store_unavailable',
  'not_found',
  'unknown_artifact',
  'no_previous_version',
] as const;
const hasReason = (code: string): code is (typeof REASON_CODES)[number] => (REASON_CODES as readonly string[]).includes(code);

/** Toast text for a failed write: offline, someone else's change, or a short reason; null when its plug-in is off. */
export function failMessage(e: unknown): string | null {
  if (!(e instanceof AgentdCallError)) return e instanceof Error && e.message ? i18next.t('tasks:actions.incompleteWith', { message: e.message }) : i18next.t('tasks:actions.incomplete');
  if (isPluginOff(e)) return null;
  if (e.code === 'offline') return i18next.t('tasks:actions.offline');
  if (isConflict(e)) return conflictText();
  return hasReason(e.code) ? i18next.t(`tasks:actions.reason.${e.code}`) : failureText(e).text;
}

/** Whether a failure's toast is a generic sentence that does not name the cause. */
function unknownCause(e: unknown): boolean {
  if (!(e instanceof AgentdCallError)) return !(e instanceof Error && e.message);
  return !hasReason(e.code) && !isConflict(e) && failureText(e).code !== null;
}

/** Stop by source: a job, a character ledger task, an own coding session's turn, else the live run. */
async function stopOne(t: Task, view: TasksView): Promise<void> {
  const session = view.sessions.find((s) => s.own && s.task_id === t.id);
  const run = view.activeRuns[t.id];
  if (t.job_id) {
    const { cancelled } = await post<{ cancelled: boolean }>(`/agent/jobs/${seg(t.job_id)}/cancel`, {});
    if (!cancelled) throw new Error(notStopped(t));
  } else if (t.target === 'character' && t.task_id) await post(`/tasks/${seg(t.task_id)}/cancel`, {});
  else if (session) await post(`/sessions/${seg(session.id)}/interrupt`);
  else if (run) await post(`/agent/runs/${seg(run.run_id)}/cancel`, runCancel(run));
  else throw new Error(i18next.t('tasks:actions.nothingToStop'));
}

/** The supplementary note after a reject or while running: a job resumes, a character ledger task continues. */
async function sendNote(t: Task, text: string, useCurrentKernel: boolean): Promise<void> {
  if (t.job_id) await post(`/agent/jobs/${seg(t.job_id)}/resume`, { text, use_current_backend: useCurrentKernel });
  else if (t.task_id) await post(`/tasks/${seg(t.task_id)}/continue`, { text });
  else throw new Error(i18next.t('tasks:actions.cannotNote'));
}

export type Verdict = 'allow' | 'allow_session' | 'deny';

/** The option a role approval's answer names: its own 允许 / 拒绝 label, or `allow_session`. */
function askAnswer(q: Question, v: Verdict): Record<string, string[]> {
  const item = q.questions[0]!;
  const labels = item.options.map((o) => o.label);
  const pick = v === 'allow_session' ? 'allow_session' : (labels.find((l) => (v === 'allow' ? /允许/.test(l) && !/都/.test(l) : /拒绝/.test(l))) ?? PROTOCOL.answers[v]);
  return { [item.id]: [pick] };
}

export function createTasksActions(d: ActionDeps) {
  /** Selects the row that takes the place of `itemId`'s own; an item inside a listed task leaves that task selected, or the next
   *  message typed there would go to another one. */
  const leave = (itemId: string) =>
    d.select((!d.order.includes(itemId) && d.view.tasks.find((t) => d.order.includes(t.id) && pendingOf(d.view, t.id).some((p) => p.id === itemId))?.id) || nextAfter(d.order, itemId));
  const resolve = (id: string) => d.setLocal((l) => ({ ...l, resolved: { ...l.resolved, [id]: true } }));
  const copyDiagnostics = {
    action: {
      label: i18next.t('tasks:actions.copyCode'),
      onClick: () =>
        void getBridge()
          .app.action('copy_diagnostics')
          .then(
            () => d.push(i18next.t('tasks:actions.copiedCode')),
            () => d.push(i18next.t('tasks:actions.copyCodeFailed'), { severity: 'danger' }),
          ),
    },
  };
  const fail = (e: unknown) => {
    const text = failMessage(e);
    if (text === null) return;
    d.push(text, { severity: 'danger', ...(unknownCause(e) ? copyDiagnostics : {}) });
    if (isConflict(e)) void d.reload();
  };
  /** Resolves true once agentd took the write, so its composer can clear. */
  const send = async (op: () => Promise<unknown>, done: string, onFail = fail) => {
    try {
      await op();
    } catch (e) {
      onFail(e);
      return false;
    }
    d.push(done);
    void d.reload();
    return true;
  };
  const native = async (op: Promise<void>, done: string) => {
    try {
      await op;
      d.push(done);
      return true;
    } catch (e) {
      const code = (e as { code?: string } | null)?.code;
      const known = codeText(code);
      d.push(known ?? i18next.t('tasks:actions.clientFailed'), { severity: 'danger', ...(!known && code != null ? copyDiagnostics : {}) });
      return false;
    }
  };

  const stopNow = async (task: Task) => {
    try {
      await stopOne(task, d.view);
      const at = appNow();
      d.setLocal((l) => ({ ...l, stopped: { ...l.stopped, [task.id]: { at, mark: stopMark(task, d.view) } } }));
      d.push(i18next.t('tasks:actions.stoppedOne', { title: task.title, time: formatClock(at) }));
    } catch (e) {
      fail(e);
    }
    void d.reload();
  };

  /** False when the decision did not go through; the detail then says why. */
  const decide = async (task: Task, delivery: Delivery, state: 'accepted' | 'rejected') => {
    const id = seg(task.id);
    const body = deliveryDecision(delivery);
    d.setBusy(true);
    try {
      await (state === 'accepted' ? post(`/agent/tasks/${id}/accept`, body) : post(`/agent/tasks/${id}/reject`, body));
    } catch (e) {
      if (e instanceof AgentdCallError && e.code in DECIDE_FAIL) {
        d.setDecideFail(e.code as DecideFailCode, task.id);
        if (isConflict(e)) void d.reload();
      } else fail(e);
      return false;
    } finally {
      d.setBusy(false);
    }
    d.setDecideFail(null);
    d.setLocal((l) => ({ ...l, decided: { ...l.decided, [delivery.id]: { state, at: appNow() } } }));
    leave(task.id);
    return true;
  };
  const accept = async (task: Task, delivery: Delivery) => {
    if (!(await decide(task, delivery, 'accepted'))) return;
    d.push(i18next.t('tasks:actions.accepted', { version: delivery.version }));
    void d.reload();
  };
  const reject = async (task: Task, delivery: Delivery, note: string, useCurrentKernel: boolean) => {
    if (!(await decide(task, delivery, 'rejected'))) return;
    const { version } = delivery;
    try {
      await sendNote(task, note, useCurrentKernel);
      d.push(i18next.t('tasks:actions.rejectedWithNote', { version }));
    } catch (e) {
      const reason = failMessage(e);
      if (reason !== null) d.push(i18next.t('tasks:actions.rejectedNoteFailed', { version, reason }), { severity: 'danger' });
    }
    void d.reload();
  };

  /** 验收 / 驳回 of a coding task that needs review: the ledger id, no body (server.py _task_review). */
  const review = async (task: Task & { task_id: string }, verdict: 'accept' | 'reject') => {
    d.setBusy(true);
    try {
      await (verdict === 'accept' ? post(`/tasks/${seg(task.task_id)}/accept`) : post(`/tasks/${seg(task.task_id)}/reject`));
    } catch (e) {
      fail(e);
      // A refusal can mean another client settled the review: the task is read again.
      if (!isConflict(e)) void d.reload();
      return;
    } finally {
      d.setBusy(false);
    }
    resolve(`c-${task.task_id}`);
    leave(task.id);
    d.push(i18next.t(verdict === 'accept' ? 'tasks:actions.reviewAccepted' : 'tasks:actions.reviewRejected', { title: task.title }));
    void d.reload();
  };

  const approve = async (a: Approval, decision: Verdict, mode?: string, reason?: string) => {
    try {
      await sendDecision(a, decision, mode, reason);
    } catch (e) {
      fail(e);
      return;
    }
    resolve(a.id);
    leave(a.id);
    const session = d.view.sessions.find((s) => s.id === a.session_id || s.id === a.display_session)?.title || (AGENT_NAME[a.agent] ?? a.agent);
    d.push(i18next.t(decision === 'deny' ? 'tasks:actions.denied' : 'tasks:actions.approved', { session }));
    void d.reload();
  };

  /** `unmounted`: sent by a card no longer on screen, so the selection stays where the user has gone since. */
  const answer = async (q: Question, answers: Record<string, string[]>, unmounted = false) => {
    let resume: (() => Promise<void>) | undefined;
    try {
      ({ resume } = await sendAnswer(q, answers));
    } catch (e) {
      fail(e);
      return;
    }
    resolve(q.id);
    if (!unmounted) leave(q.id);
    d.push(
      i18next.t('tasks:actions.answered', { answer: Object.values(answers).flat()[0] ?? '' }),
      resume && { action: { label: i18next.t('common:actions.continue'), onClick: () => void send(resume, i18next.t('tasks:actions.resumed')) } },
    );
    void d.reload();
  };

  return {
    stopNow,
    accept,
    reject,
    review,
    answer,
    /** An approval card's verdict: a broker approval is decided, a role's exact-call approval answered. */
    decideAsk: (item: AskItem, v: Verdict, mode?: string, reason?: string) => (item.kind === 'approval' ? approve(item, v, mode, reason) : answer(item, askAnswer(item, v))),
    cancelQuestion: async (q: Question) => {
      if (!(await send(() => post(`/agent/interactions/${seg(q.id)}/dismiss`, interactionDismiss(q)), i18next.t('tasks:actions.questionCanceled')))) return;
      resolve(q.id);
      leave(q.id);
    },
    note: (task: Task, text: string, useCurrentKernel: boolean) => send(() => sendNote(task, text, useCurrentKernel), i18next.t('tasks:actions.noteSent')),
    sendSession: (sessionId: string, text: string) =>
      send(() => post(`/sessions/${seg(sessionId)}/messages`, { text }), i18next.t('tasks:actions.sentToSession'), (e) => {
        // 409 busy: the session is still running its turn (own.py message), not someone else's change.
        if (e instanceof AgentdCallError && e.code === 'busy') d.push(i18next.t('tasks:actions.sessionBusy'), { severity: 'danger' });
        else fail(e);
      }),
    openLatest: (task: Task) => {
      d.select(task.id);
      void d.reload();
      d.push(i18next.t('tasks:actions.latest'));
    },
    openArtifact: async (delivery: Delivery, a: Artifact) => {
      if (!(await native(getBridge().open.artifact(a.absolute_path), i18next.t('tasks:actions.opened', { name: a.name })))) return;
      try {
        await post(`/agent/deliveries/${seg(delivery.id)}/opened`, { artifact_id: a.artifact_id });
        void d.reload();
      } catch (e) {
        fail(e);
      }
    },
    revealArtifact: (a: Artifact) => native(getBridge().open.revealInFinder(a.absolute_path), revealText(i18next.t('tasks:actions.revealed', { where: i18next.t('shell:platform.mac.fileManager'), name: a.name }))),
    copyPath: (a: Artifact) => native(getBridge().clipboard.writeText(a.absolute_path), i18next.t('tasks:actions.copied', { path: a.absolute_path })),
    /** An external session's 会话 ↗: its terminal comes forward, and agentd marks the session seen. */
    jumpTo: (s: Session) =>
      getBridge()
        .open.jumpToSession(s.id)
        .then(() => {
          void post('/desktop/sessions/seen', { session_id: s.id }).catch(fail);
          d.push(i18next.t('tasks:actions.jumped', { agent: s.agent, title: s.title }));
        }, fail),
    /** Writes the kept previous version back as a new version; settles once the new version is read. */
    revert: (delivery: Delivery, a: Artifact) =>
      post('/agent/artifacts/revert', { run_id: delivery.run_id, path: a.path, expected_version: a.version }).then(async () => {
        d.push(i18next.t('tasks:actions.reverted', { name: a.name, next: a.version + 1, prev: a.version - 1 }));
        await d.reload();
      }, fail),
  };
}
