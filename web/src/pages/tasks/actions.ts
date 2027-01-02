import type { Dispatch, SetStateAction } from 'react';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { getBridge } from '../../bridge';
import { AgentdCallError, post, seg, stopWork } from '../../bridge/agentd';
import type { WorkSendResponse } from '../../bridge/agentd-routes.generated';
import { appNow } from '../../bridge/clock';
import { AGENT_NAME, interactionDismiss, isEnded, type Approval, type Artifact, type PendingItem, type Question, type Session, type Task, versionOf } from '../../domain';
import { answer as sendAnswer, decide as sendDecision } from '../../features/approval/decide';
import { labelTable } from '../../features/labelTable';
import { bridgeFailure, codeText, explain, isConflict } from '../../domain/errorText';
import i18next from '../../i18n';
import { isPluginOff } from '../../shell/plugins';
import { toast } from '../../shell/toast';
import { nextAfter, pendingOf, stopMark, type TasksLocal, type TasksView } from './model';

export interface ActionDeps {
  view: TasksView;
  setLocal: Dispatch<SetStateAction<TasksLocal>>;
  /** Task rows in drawn order, for picking the row that takes a decided item's task's place. */
  order: string[];
  /** What the detail shows now. */
  selected: () => string | null;
  tab: () => string;
  /** After a decision the row that took its task's place, after a word the work that has it now. */
  select: (id: string | null, keepNote?: boolean) => void;
  /** Reads the snapshot and the open detail again. */
  reload: () => Promise<unknown> | void;
}

/** Toast text for a failed write: offline, someone else's change, or a short reason; null when its plug-in is off. `own`: the caller's words for a code. */
export function failMessage(e: unknown, own: Readonly<Record<string, string>> = {}): string | null {
  if (!(e instanceof AgentdCallError)) {
    const { code, detail } = bridgeFailure(e);
    const message = code === 'failed' ? detail : code ? codeText(code) : e instanceof Error ? e.message : '';
    return message ? i18next.t('tasks:actions.incompleteWith', { message }) : i18next.t('tasks:actions.incomplete');
  }
  if (isPluginOff(e) && !own[e.code]) return null;
  return explain(e, own).text;
}

/** Whether a failure's toast is a generic sentence that does not name the cause. */
function unknownCause(e: unknown): boolean {
  if (!(e instanceof AgentdCallError)) return !(e instanceof Error && e.message);
  return explain(e).code !== null;
}

const copyDiagnostics = () => ({
  action: {
    label: i18next.t('tasks:actions.copyCode'),
    onClick: () =>
      void getBridge()
        .app.action('copy_diagnostics')
        .then(
          () => toast(i18next.t('tasks:actions.copiedCode')),
          () => toast(i18next.t('tasks:actions.copyCodeFailed'), { severity: 'danger' }),
        ),
  },
});

function sayFailed(e: unknown, own?: Readonly<Record<string, string>>) {
  const text = failMessage(e, own);
  if (text !== null) toast(text, { severity: 'danger', ...(unknownCause(e) ? copyDiagnostics() : {}) });
}

/** An external session's 会话 ↗: its terminal comes forward, and agentd marks the session seen. */
export const jumpTo = (s: Pick<Session, 'id' | 'agent' | 'title'>) =>
  getBridge()
    .open.jumpToSession(s.id)
    .then((note) => {
      void post('/desktop/sessions/seen', { session_id: s.id }).catch(sayFailed);
      toast(note || i18next.t('tasks:actions.jumped', { agent: s.agent, title: s.title }));
    }, sayFailed);

/** Why agentd did not pass a word on (`/work/:id/send`), where the page can say more than the shared sentence. */
const NOT_SENT = labelTable(
  ['plugin_off', 'already_answered', 'archived', 'not_started', 'character_busy', 'session_busy', 'session_unknown', 'session_closed', 'job_not_resumable', 'unknown_work'] as const,
  (code) => i18next.t(`tasks:actions.notSent.${code}`),
);

export type Verdict = 'allow' | 'allow_session' | 'deny';

export function createTasksActions(d: ActionDeps) {
  const place = () => ({ tab: d.tab(), sel: d.selected() });
  /** Selects the row that takes the place of `itemId`'s own; an item inside a listed task leaves that task selected, or the next
   *  message typed there would go to another one. `from` was there when the decision was sent: another tab or item opened since stays. */
  const leave = (itemId: string, from: ReturnType<typeof place>) => {
    const now = place();
    // Nothing selected on the same tab: the decided row has left the list.
    if (now.sel === null ? now.tab !== from.tab : now.sel !== from.sel) return;
    const next = (!d.order.includes(itemId) && d.view.tasks.find((t) => d.order.includes(t.id) && pendingOf(d.view, t).some((p) => p.id === itemId))?.id) || nextAfter(d.order, itemId);
    d.select(next, next === now.sel);
  };
  const resolve = (p: PendingItem) => d.setLocal((l) => ({ ...l, resolved: { ...l.resolved, [versionOf(p)]: true } }));
  const fail = (e: unknown, own?: Readonly<Record<string, string>>) => {
    sayFailed(e, own);
    if (isConflict(e)) void d.reload();
  };

  const stopNow = async (task: Task) => {
    try {
      if (await stopWork(task.id)) {
        const at = appNow();
        d.setLocal((l) => ({ ...l, stopped: { ...l.stopped, [task.id]: { at, mark: stopMark(task, d.view.sessions) } } }));
        toast(i18next.t('tasks:actions.stoppedOne', { title: task.title, time: formatClock(at) }));
      } else toast(i18next.t('features:task.stop.hadEnded'), { severity: 'danger' });
    } catch (e) {
      fail(e);
    }
    void d.reload();
  };

  const approve = async (a: Approval, decision: Verdict, mode?: string, reason?: string) => {
    const from = place();
    try {
      await sendDecision(a, decision, mode, reason);
    } catch (e) {
      fail(e);
      return;
    }
    resolve(a);
    leave(a.id, from);
    const session = d.view.sessions.find((s) => s.id === a.session_id || s.id === a.display_session)?.title || (a.work ? i18next.t('common:nav.operator') : AGENT_NAME[a.agent] ?? a.agent);
    toast(i18next.t(decision === 'deny' ? 'tasks:actions.denied' : 'tasks:actions.approved', { session }));
    void d.reload();
  };

  const answer = async (q: Question, answers: Record<string, string[]>) => {
    const from = place();
    try {
      await sendAnswer(q, answers);
    } catch (e) {
      fail(e);
      return;
    }
    resolve(q);
    leave(q.id, from);
    toast(i18next.t('tasks:actions.answered', { answer: Object.values(answers).flat()[0] ?? '' }));
    void d.reload();
  };

  return {
    stopNow,
    answer,
    approve,
    cancelQuestion: async (q: Question) => {
      const from = place();
      try {
        await post(`/agent/interactions/${seg(q.id)}/dismiss`, interactionDismiss(q));
      } catch (e) {
        fail(e);
        return;
      }
      toast(i18next.t('tasks:actions.questionCanceled'));
      void d.reload();
      resolve(q);
      leave(q.id, from);
    },
    /** The user's words into the task, whatever it does now. Resolves true once agentd took them, so their composer can clear; the note closes with the selection. */
    send: async (task: Task, text: string) => {
      let now: string;
      try {
        now = (await post<WorkSendResponse>(`/work/${seg(task.id)}/send`, { text })).id;
      } catch (e) {
        fail(e, NOT_SENT);
        void d.reload();
        return false;
      }
      toast(i18next.t(task.engine && !isEnded(task) ? 'tasks:actions.sentToSession' : 'tasks:actions.noteSent'));
      const read = d.reload();
      // A chat's task goes on under a new id, listed once the page has read again.
      if (now !== task.id) await read;
      // The user may have opened another task meanwhile.
      if (d.selected() === task.id) d.select(now);
      return true;
    },
    /** The user opened a file of the task. */
    opened: (task: Task, a: Artifact) => post(`/work/${seg(task.id)}/opened`, { path: a.path }).then(() => void d.reload()),
    reload: d.reload,
  };
}
