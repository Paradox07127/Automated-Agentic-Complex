import type { Dispatch, SetStateAction } from 'react';
import { getBridge } from '../../bridge';
import { AgentdCallError, isConflict, post, seg } from '../../bridge/agentd';
import { revealText } from '../../bridge/platformText';
import {
  approvalDecision,
  deliveryDecision,
  formatClock,
  goalState,
  interactionAnswer,
  interactionDismiss,
  runCancel,
  type Approval,
  type Artifact,
  type Delivery,
  type Goal,
  type Question,
  type Task,
  type WireInteraction,
} from '../../domain';
import { DECIDE_FAIL, notStopped, type DecideFailCode, type TaskAction } from '../../features/task';
import { codeText, conflictText, failureText } from '../../domain/errorText';
import i18next from '../../i18n';
import { isPluginOff } from '../../shell/plugins';
import type { PushToast } from '../../shell/toast';
import { nextAfter, stopMark, type TasksLocal, type TasksView } from './model';
import { navigate } from './params';
import { sendOpened } from './deliveryCalls';

export interface ActionDeps {
  view: TasksView;
  setLocal: Dispatch<SetStateAction<TasksLocal>>;
  push: PushToast;
  /** Ids in drawn order, for picking the item that takes a decided one's place. */
  order: string[];
  /** After a decision: the item that took the decided one's place. */
  select: (id: string | null) => void;
  /** Failure code the demo forces on delivery decisions. */
  failCode: DecideFailCode | null;
  setDecideFail: (c: DecideFailCode | null) => void;
  setBusy: (b: boolean) => void;
  askStop: (ids: string[]) => void;
  retrySteps: () => void;
  /** Reads the snapshot and the open detail again. */
  reload: () => void;
  now: () => number;
  /** The shell refused a native entry; the page disables it from now on. */
  nativeOff: (entry: NativeEntry) => void;
}

export type NativeEntry = 'artifact' | 'copy' | 'jump';

/** Why a native entry is disabled once the shell refused it, read in the display language. */
export const NATIVE_OFF: Readonly<Record<NativeEntry, string>> = {
  get artifact() {
    return i18next.t('tasks:actions.nativeOff.artifact');
  },
  get copy() {
    return i18next.t('tasks:actions.nativeOff.copy');
  },
  get jump() {
    return i18next.t('tasks:actions.nativeOff.jump');
  },
};

export type NativeOff = Partial<Record<NativeEntry, string>>;

const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;

/** Codes the task page's writes return that have a short reason; others show their code. */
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
  'invalid_goal_update',
  'goal_results_not_verified',
  'goal_results_not_current',
  'job_not_resumable',
  'goal_not_active',
  'job_store_unavailable',
  'not_found',
  'unknown_artifact',
  'no_previous_version',
] as const;
type ReasonCode = (typeof REASON_CODES)[number];
const hasReason = (code: string): code is ReasonCode => (REASON_CODES as readonly string[]).includes(code);

/** Toast text for a failed write: offline, someone else's change, or a short reason; null when its plug-in is off. */
export function failMessage(e: unknown): string | null {
  if (e instanceof RangeError) return i18next.t('tasks:actions.pickEach');
  if (!(e instanceof AgentdCallError)) return e instanceof Error && e.message ? i18next.t('tasks:actions.incompleteWith', { message: e.message }) : i18next.t('tasks:actions.incomplete');
  if (isPluginOff(e)) return null;
  if (e.code === 'offline') return i18next.t('tasks:actions.offline');
  if (isConflict(e)) return conflictText();
  return hasReason(e.code) ? i18next.t(`tasks:actions.reason.${e.code}`) : failureText(e).text;
}

/** The raw code of a failure whose toast is a generic sentence; null when the sentence names the cause. */
function unmappedCode(e: unknown): string | null {
  if (!(e instanceof AgentdCallError) || hasReason(e.code) || isConflict(e)) return null;
  return failureText(e).code;
}

/** Stop by source: a job, a character ledger task, an own coding session's turn, else the live run. */
async function stopOne(t: Task, view: TasksView): Promise<void> {
  if (t.job_id) {
    const { cancelled } = await post<{ cancelled: boolean }>(`/agent/jobs/${seg(t.job_id)}/cancel`, {});
    if (!cancelled) throw new Error(notStopped(t));
    return;
  }
  if (t.target === 'character' && t.task_id) {
    await post(`/tasks/${seg(t.task_id)}/cancel`, {});
    return;
  }
  const session = view.sessions.find((s) => s.own && s.task_id === t.id);
  if (session) {
    await post(`/sessions/${seg(session.id)}/interrupt`);
    return;
  }
  const run = view.activeRuns[t.id];
  if (run) {
    await post(`/agent/runs/${seg(run.run_id)}/cancel`, runCancel(run));
    return;
  }
  throw new Error(i18next.t('tasks:actions.nothingToStop'));
}

/** The supplementary note after a reject or while running: a job resumes, a character ledger task continues. */
async function sendNote(t: Task, text: string, useCurrentKernel: boolean): Promise<void> {
  if (t.job_id) await post(`/agent/jobs/${seg(t.job_id)}/resume`, { text, use_current_backend: useCurrentKernel });
  else if (t.task_id) await post(`/tasks/${seg(t.task_id)}/continue`, { text });
  else throw new Error(i18next.t('tasks:actions.cannotNote'));
}

export function createTasksActions(d: ActionDeps) {
  const leave = (id: string) => d.select(nextAfter(d.order, id));
  const resolve = (ids: string[]) => d.setLocal((l) => ({ ...l, resolved: { ...l.resolved, ...Object.fromEntries(ids.map((i) => [i, true as const])) } }));
  const copyCode = (code: string | null) => (code ? { action: { label: i18next.t('tasks:actions.copyCode'), onClick: () => void getBridge().clipboard.writeText(code) } } : {});
  const fail = (e: unknown) => {
    const text = failMessage(e);
    if (text === null) return;
    d.push(text, { severity: 'danger', ...copyCode(unmappedCode(e)) });
    if (isConflict(e)) d.reload();
  };
  /** Native ops reject when the shell lacks them (not_implemented, op_not_allowed); then the entry goes off. */
  const native = async (entry: NativeEntry | null, op: () => Promise<void>, done: string) => {
    try {
      await op();
      d.push(done);
      return true;
    } catch (e) {
      const code = (e as { code?: string } | null)?.code;
      if ((code === 'not_implemented' || code === 'op_not_allowed') && entry) {
        d.nativeOff(entry);
        d.push(NATIVE_OFF[entry], { severity: 'danger' });
      } else {
        const known = codeText(code);
        d.push(known ?? i18next.t('tasks:actions.clientFailed'), { severity: 'danger', ...copyCode(known ? null : (code ?? null)) });
      }
      return false;
    }
  };
  const jump = (sessionId: string) => native('jump', async () => {
    await getBridge().open.jumpToSession(sessionId);
    await post('/desktop/sessions/seen', { session_id: sessionId });
  }, i18next.t('tasks:actions.jumped', { session: sessionId }));

  const stopNow = async (ids: string[]) => {
    const tasks = ids.flatMap((id) => d.view.tasks.filter((t) => t.id === id));
    const results = await Promise.allSettled(tasks.map((t) => stopOne(t, d.view)));
    const ok = tasks.filter((_, i) => results[i]?.status === 'fulfilled');
    const bad = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    const at = d.now();
    if (ok.length > 0) {
      d.setLocal((l) => ({ ...l, stopped: { ...l.stopped, ...Object.fromEntries(ok.map((t) => [t.id, at])) }, stopMark: { ...l.stopMark, ...Object.fromEntries(ok.map((t) => [t.id, stopMark(t, d.view)])) } }));
      const time = formatClock(at);
      d.push(ok.length === 1 && ok[0] ? i18next.t('tasks:actions.stoppedOne', { title: ok[0].title, time }) : i18next.t('tasks:actions.stoppedMany', { count: ok.length, time }));
    }
    if (bad) fail(bad.reason);
    d.reload();
  };

  const decide = async (task: Task, a: Extract<TaskAction, { kind: 'accept' | 'reject' }>) => {
    const delivery = d.view.deliveries.find((x) => x.id === a.deliveryId);
    if (!delivery) return;
    // `?fail=` picks the mock's failure demo; it never goes to agentd.
    const demo = d.failCode && !window.agenticComplex ? d.failCode : null;
    const id = seg(task.id);
    const body = deliveryDecision(delivery);
    d.setBusy(true);
    try {
      if (a.kind === 'accept') await (demo ? post(`/agent/tasks/${id}/accept?fail=${demo}`, body) : post(`/agent/tasks/${id}/accept`, body));
      else await (demo ? post(`/agent/tasks/${id}/reject?fail=${demo}`, body) : post(`/agent/tasks/${id}/reject`, body));
    } catch (e) {
      d.setBusy(false);
      const code = e instanceof AgentdCallError ? e.code : '';
      if (code in DECIDE_FAIL) {
        d.setDecideFail(code as DecideFailCode);
        if (isConflict(e)) d.reload();
      } else fail(e);
      return;
    }
    d.setBusy(false);
    d.setDecideFail(null);
    d.setLocal((l) => ({ ...l, decided: { ...l.decided, [a.deliveryId]: { state: a.kind === 'accept' ? 'accepted' : 'rejected', at: d.now() } } }));
    leave(`r-${a.deliveryId}`);
    const version = delivery.version;
    if (a.kind === 'accept') d.push(i18next.t('tasks:actions.accepted', { version }));
    else {
      try {
        if (a.note) await sendNote(task, a.note, a.useCurrentKernel);
        d.push(a.note ? i18next.t('tasks:actions.rejectedWithNote', { version }) : i18next.t('tasks:actions.rejected', { version }));
      } catch (e) {
        const text = failMessage(e);
        if (text !== null) d.push(i18next.t('tasks:actions.rejectedNoteFailed', { version, reason: text }), { severity: 'danger' });
      }
    }
    d.reload();
  };

  /** 验收 / 驳回 of a coding task that needs review: the ledger id, no body (server.py _task_review). */
  const review = async (task: Task, verdict: 'accept' | 'reject') => {
    if (!task.task_id) return;
    try {
      await (verdict === 'accept' ? post(`/tasks/${seg(task.task_id)}/accept`) : post(`/tasks/${seg(task.task_id)}/reject`));
    } catch (e) {
      fail(e);
      // A refusal can mean another client settled the review: the task is read again.
      if (!isConflict(e)) d.reload();
      return;
    }
    resolve([`c-${task.task_id}`]);
    d.push(verdict === 'accept' ? i18next.t('tasks:actions.reviewAccepted', { title: task.title }) : i18next.t('tasks:actions.reviewRejected', { title: task.title }));
    d.reload();
  };

  /** Resolves true once a note or a session message was taken, so its composer can clear. */
  const onTask = (task: Task) => async (a: TaskAction): Promise<boolean | void> => {
    const bridge = getBridge();
    switch (a.kind) {
      case 'accept':
      case 'reject':
        await decide(task, a);
        return;
      case 'continue':
        try {
          await sendNote(task, a.note, a.useCurrentKernel);
          d.push(i18next.t('tasks:actions.noteSent'));
          d.reload();
          return true;
        } catch (e) {
          fail(e);
        }
        return;
      case 'stop':
        d.askStop([task.id]);
        return;
      case 'open_pending':
        d.select(a.pendingId);
        return;
      case 'open_timeline':
        // 对话轮次 selects a turn by its run id (the running generation's, else the task's own); without one, the turn list.
        navigate({ page: 'diag', tab: 'turns', turn: d.view.activeRuns[task.id]?.run_id ?? task.run_id ?? undefined });
        return;
      case 'jump_terminal':
        await jump(a.sessionId);
        return;
      case 'open_artifact':
        if (!(await native('artifact', () => bridge.open.artifact(a.path), i18next.t('tasks:actions.opened', { name: fileName(a.path) })))) return;
        try {
          if (await sendOpened(d.view.deliveries, task.id, a.path)) d.reload();
        } catch (e) {
          fail(e);
        }
        return;
      case 'reveal_artifact':
        // Gated by capabilities.revealInFinder, so a refusal does not turn off opening.
        await native(null, () => bridge.open.revealInFinder(a.path), revealText(i18next.t('tasks:actions.revealed', { where: i18next.t('shell:platform.mac.fileManager'), name: fileName(a.path) })));
        return;
      case 'copy_path':
        await native('copy', () => bridge.clipboard.writeText(a.path), i18next.t('tasks:actions.copied', { path: a.path }));
        return;
      case 'open_settings':
        navigate({ page: 'settings', group: a.group, ...(a.item ? { item: a.item } : {}) });
        return;
      case 'open_latest':
        d.setDecideFail(null);
        d.select(task.id);
        d.reload();
        d.push(i18next.t('tasks:actions.latest'));
        return;
      case 'send_session': {
        const session = d.view.sessions.find((s) => s.own && s.task_id === task.id);
        if (!session) {
          d.push(i18next.t('tasks:actions.noSession'), { severity: 'danger' });
          return;
        }
        try {
          await post(`/sessions/${seg(session.id)}/messages`, { text: a.text });
          d.push(i18next.t('tasks:actions.sentToSession'));
          d.reload();
          return true;
        } catch (e) {
          // 409 busy: the session is still running its turn (own.py message), not someone else's change.
          if (e instanceof AgentdCallError && e.code === 'busy') d.push(i18next.t('tasks:actions.sessionBusy'), { severity: 'danger' });
          else fail(e);
        }
        return;
      }
      case 'retry_steps':
        d.retrySteps();
        d.push(i18next.t('tasks:actions.retryingSteps'));
        return;
    }
  };

  const approve = async (ids: string[], decision: 'allow' | 'deny' | 'allow_session', mode?: string, reason?: string) => {
    const cards = ids.flatMap((id) => d.view.pending.filter((p): p is Approval => p.id === id && p.kind === 'approval'));
    const results = await Promise.allSettled(cards.map((a) => post(`/approvals/${seg(a.id)}/decision`, approvalDecision(a, decision, mode, reason))));
    const done = cards.filter((_, i) => results[i]?.status === 'fulfilled').map((a) => a.id);
    const bad = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (done.length > 0) {
      resolve(done);
      const first = done[0] ?? '';
      const order = d.order.filter((x) => !done.slice(1).includes(x));
      d.select(nextAfter(order, first));
      const sess = cards.find((a) => a.id === first)?.session_id ?? '';
      const many = done.length > 1;
      if (decision === 'deny') d.push(many ? i18next.t('tasks:actions.deniedMany', { count: done.length, session: sess }) : i18next.t('tasks:actions.denied', { session: sess }));
      else d.push(many ? i18next.t('tasks:actions.approvedMany', { count: done.length, session: sess }) : i18next.t('tasks:actions.approved', { session: sess }));
    }
    if (bad) fail(bad.reason);
    else d.reload();
  };

  const answer = async (q: Question, answers: Record<string, string[]>) => {
    let reply: WireInteraction & { resume_required?: boolean };
    try {
      reply = await post(`/agent/interactions/${seg(q.id)}/answer`, interactionAnswer(q, answers));
    } catch (e) {
      fail(e);
      return;
    }
    resolve([q.id]);
    leave(q.id);
    const text = Object.values(answers).flat()[0] ?? '';
    // An answer that lands while another turn runs waits for an explicit 继续 (interactions.py respond).
    const resume = async () => {
      try {
        await post(`/agent/interactions/${seg(q.id)}/continue`, { expected_version: reply.revision });
        d.push(i18next.t('tasks:actions.resumed'));
        d.reload();
      } catch (e) {
        fail(e);
      }
    };
    d.push(i18next.t('tasks:actions.answered', { answer: text }), reply.resume_required ? { action: { label: i18next.t('common:actions.continue'), onClick: () => void resume() } } : undefined);
    d.reload();
  };

  const cancelQuestion = async (q: Question) => {
    try {
      await post(`/agent/interactions/${seg(q.id)}/dismiss`, interactionDismiss(q));
    } catch (e) {
      fail(e);
      return;
    }
    resolve([q.id]);
    leave(q.id);
    d.push(i18next.t('tasks:actions.questionCanceled'));
    d.reload();
  };

  const goal = async (g: Goal, action: 'pause' | 'resume' | 'complete') => {
    const status: Goal['status'] = action === 'pause' ? 'paused' : action === 'resume' ? 'active' : 'completed';
    try {
      await post(`/agent/goals/${seg(g.id)}`, goalState(g, status));
    } catch (e) {
      fail(e);
      return;
    }
    d.setLocal((l) => ({ ...l, goalStatus: { ...l.goalStatus, [g.id]: status } }));
    d.push(i18next.t(action === 'pause' ? 'tasks:actions.goal.paused' : action === 'resume' ? 'tasks:actions.goal.resumed' : 'tasks:actions.goal.completed'));
    d.reload();
  };

  /** POST /agent/artifacts/revert writes the kept previous version back as a new version. */
  const revert = (delivery: Delivery, a: Artifact) =>
    post('/agent/artifacts/revert', { run_id: delivery.run_id, path: a.path, expected_version: a.version }).then(() => {
      d.push(i18next.t('tasks:actions.reverted', { name: a.name, next: a.version + 1, prev: a.version - 1 }));
      d.reload();
    }, fail);

  return { onTask, review, approve, answer, cancelQuestion, goal, stopNow, jump, revert };
}
