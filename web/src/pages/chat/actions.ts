import type { Dispatch, SetStateAction } from 'react';
import { getBridge } from '../../bridge';
import { del, isConflict, post, put, seg } from '../../bridge/agentd';
import { revealText } from '../../bridge/platformText';
import {
  conversationCancel,
  conversationCreate,
  conversationDelete,
  conversationPatch,
  deliveryDecision,
  ellipsize,
  fromConversation,
  interactionDismiss,
  type ActiveRun,
  type Conversation,
  type Question,
  type Task,
  type WireConversation,
} from '../../domain';
import { answer } from '../../features/approval/decide';
import type { TaskAction } from '../../features/task';
import i18next from '../../i18n';
import { navigate } from '../../shell/nav';
import { getPlugins } from '../../shell/plugins';
import { resolveWorkRoute } from '../../shell/resolveWorkRoute';
import type { PushToast } from '../../shell/toast';
import { sendOpened } from '../tasks/deliveryCalls';
import type { TasksLocal, TasksView } from '../tasks/model';
import type { SendOptions } from './Composer';
import { bringOut, createDeliver } from './deliver';
import { kernelReasonOf, reasonOf } from './reasons';
import { clock, type ChatRuntime } from './useChatData';
import type { LiveReply } from './useChatFeed';


/** A line that failed to send, with where it was going: 「重新发送」 goes there, and only that topic shows it. */
export interface Failed {
  /** The send it came from; a resend that fails again keeps it. */
  id: string;
  text: string;
  reason: string;
  code?: string;
  options?: SendOptions;
  conv: string | null;
  character: string | null;
}

/** The topic and character a line is for; null topic: the first line opens one. */
export interface SendTarget {
  conv: string | null;
  character: string | null;
  /** The failed line this send retries. */
  failed?: string;
}

/** What 停止 stops, fixed when its dialog opens: a background job through its own cancel, else the run of `conv`. */
export interface StopTarget {
  conv: string;
  run_id: string;
  generation: number;
  job_id: string | null;
}

export interface ChatDeps {
  conv: Conversation | null;
  /** The topic on screen now (null: none); the actions are made per render, a request outlives them. */
  shown: () => string | null;
  /** The selected tab's character, whose conversations the page shows; null before the character list is read. */
  character: string | null;
  /** `/state` character, the one on the desktop; null before it is read. */
  present: string | null;
  /** Shows the swap card for a line to the selected character, who is not on the desktop; true once the user asks to bring her out. On no, the line stays in the input. */
  askSwap: (text: string) => Promise<boolean>;
  task: Task | null;
  run: ActiveRun | null;
  view: TasksView | null;
  /** A foreground run is going (any conversation): a new line gets a read-only side answer. */
  busy: boolean;
  setLocal: Dispatch<SetStateAction<TasksLocal>>;
  setAnswered: Dispatch<SetStateAction<Record<string, string>>>;
  setCancelled: Dispatch<SetStateAction<Record<string, boolean>>>;
  /** Keeps a failed line in its topic, in place of the one with its id. */
  setFailed: (f: Failed) => void;
  /** Takes back the failed line with this id. */
  dropFailed: (id: string) => void;
  /** Marks `topic` ('' for none yet) as sending or done. */
  setSending: (topic: string, on: boolean) => void;
  setBusyDecide: (b: boolean) => void;
  setNotice: (n: string | null) => void;
  select: (id: string | null) => void;
  /** Opens the row's title box. */
  editTitle: (id: string) => void;
  addReply: (r: Omit<LiveReply, 'text' | 'items' | 'final' | 'error' | 'cancelled'>) => void;
  /** Puts the 202's fields on the entry added under a local id; `null` takes it back out. */
  settleReply: (id: string, r: Partial<LiveReply> | null) => void;
  /** `runtime(true)`: 重新检测, the rescanning read. */
  reload: { list: () => void | Promise<unknown>; turns: () => void; tasks: () => void; present: () => void; runtime: (refresh?: boolean) => Promise<ChatRuntime | undefined> };
  push: PushToast;
  /** Demo `sendfail`: sends fail. */
  failSend: boolean;
}

const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

export function createChatActions(d: ChatDeps) {
  const failed = (e: unknown, what: string, reason = reasonOf(e)) => {
    d.push(i18next.t('chat:actions.failed', { what, reason }), { severity: 'warning' });
    if (isConflict(e)) {
      d.reload.list();
      d.reload.tasks();
    }
  };
  const attempt = async (what: string, fn: () => Promise<void>, why: (e: unknown) => string = reasonOf) => {
    try {
      await fn();
    } catch (e) {
      failed(e, what, why(e));
    }
  };

  /** A note after a return or for a running task: a role job resumes, a ledger task continues (http.py:157-206). */
  const carryOn = async (task: Task, note: string, useCurrentKernel: boolean) => {
    if (task.job_id) await post(`/agent/jobs/${seg(task.job_id)}/resume`, { text: note, use_current_backend: useCurrentKernel });
    else if (task.task_id) await post(`/tasks/${seg(task.task_id)}/continue`, { text: note });
  };

  const deliver = createDeliver(d);

  return {
    send: (text: string, options: Partial<SendOptions> = {}) => deliver(text, options, d.failSend),
    resend: (text: string, options: Partial<SendOptions> = {}, to?: SendTarget) => deliver(text, options, false, to),

    stop: (t: StopTarget, title: string) =>
      attempt(i18next.t('chat:actions.stopFailed'), async () => {
        // agentd's conversation cancel leaves the conversation's jobs running (integration.py _cancel_conversation).
        if (t.job_id) {
          const { cancelled } = await post<{ cancelled: boolean }>(`/agent/jobs/${seg(t.job_id)}/cancel`, {});
          if (!cancelled) throw { code: 'not_stopped' };
        } else await post(`/conversations/${seg(t.conv)}/cancel`, conversationCancel(t));
        d.push(i18next.t('chat:actions.stopRequested', { title }));
        d.reload.tasks();
      }),

    answer: (q: Question, answers: Record<string, string[]>) =>
      attempt(i18next.t('chat:actions.answerFailed'), async () => {
        const { resume } = await answer(q, answers);
        const txt = Object.values(answers).flat().join(' │ ');
        d.setLocal((l) => ({ ...l, resolved: { ...l.resolved, [q.id]: true } }));
        d.setAnswered((m) => ({ ...m, [q.id]: txt }));
        const onResume = (go: () => Promise<void>) =>
          go().then(
            () => {
              d.push(i18next.t('chat:actions.resumed'));
              d.reload.tasks();
            },
            (e: unknown) => failed(e, i18next.t('chat:actions.resumeFailed'), kernelReasonOf(e)),
          );
        d.push(i18next.t('chat:question.answeredWith', { answer: txt }), resume ? { action: { label: i18next.t('common:actions.continue'), onClick: () => void onResume(resume) } } : undefined);
        d.reload.tasks();
      }),

    /** Called by QuestionCard once its 5 s undo window has passed; the card itself shows the receipt. */
    dismiss: (q: Question) =>
      attempt(i18next.t('chat:actions.dismissFailed'), async () => {
        await post(`/agent/interactions/${seg(q.id)}/dismiss`, interactionDismiss(q));
        d.setLocal((l) => ({ ...l, resolved: { ...l.resolved, [q.id]: true } }));
        d.setCancelled((m) => ({ ...m, [q.id]: true }));
        d.reload.tasks();
      }),

    queueSide: (text: string) =>
      attempt(i18next.t('chat:actions.queueFailed'), async () => {
        // /agent/jobs names no conversation: it works for the character on the desktop.
        if (d.character != null && d.present != null && d.character !== d.present) throw { code: 'character_not_present' };
        const title = ellipsize(text, 16);
        await post('/agent/jobs', { title, text });
        d.push(i18next.t('chat:actions.queued', { title }), { action: { label: i18next.t('chat:taskCard.view'), onClick: () => navigate(resolveWorkRoute(getPlugins(), { kind: 'jobs' })) } });
        d.reload.tasks();
      }, kernelReasonOf),

    /** `forTab`: a tab's menu, which switches to that tab as it calls this. */
    newConversation: (forTab?: string) => {
      const character = forTab ?? d.character;
      const from = d.shown();
      return attempt(i18next.t('chat:actions.newFailed'), async () => {
        const row = await post<WireConversation>('/conversations', character ? conversationCreate(character) : {});
        // Selected before the list has it, the page would lose the open topic and look for the row elsewhere.
        await d.reload.list();
        // The user opened another topic or tab meanwhile: the new row waits in its list. agentd makes the new row active, so an unpicked page already shows it.
        if (forTab != null || d.shown() === from || d.shown() === row.id) {
          d.select(row.id);
          d.editTitle(row.id);
        }
      });
    },

    pin: (c: Conversation) =>
      attempt(c.pinned ? i18next.t('chat:actions.unpinFailed') : i18next.t('chat:actions.pinFailed'), async () => {
        await put(`/conversations/${seg(c.id)}`, conversationPatch(c, { pinned: !c.pinned }));
        d.reload.list();
        d.push(i18next.t(c.pinned ? 'chat:actions.unpinned' : 'chat:actions.pinned', { title: c.title }));
      }),

    rename: (c: Conversation, title: string) =>
      attempt(i18next.t('chat:actions.renameFailed'), async () => {
        await put(`/conversations/${seg(c.id)}`, conversationPatch(c, { title }));
        d.reload.list();
        d.push(i18next.t('chat:actions.renamed', { title }));
      }),

    restore: (c: Conversation) =>
      attempt(i18next.t('chat:actions.restoreFailed'), async () => {
        await put(`/conversations/${seg(c.id)}`, conversationPatch(c, { archived: false }));
        d.reload.list();
        d.push(i18next.t('chat:actions.restored', { title: c.title }));
      }),

    archive: (c: Conversation) =>
      attempt(i18next.t('chat:actions.archiveFailed'), async () => {
        const row = await put<WireConversation>(`/conversations/${seg(c.id)}`, conversationPatch(c, { archived: true }));
        if (d.shown() === c.id) d.select(null);
        d.reload.list();
        const undo = () =>
          void attempt(i18next.t('chat:actions.undoFailed'), async () => {
            await put(`/conversations/${seg(c.id)}`, conversationPatch(fromConversation(row, clock()), { archived: false }));
            d.reload.list();
            d.push(i18next.t('chat:actions.restored', { title: c.title }));
          });
        d.push(i18next.t('chat:actions.archived', { title: c.title }), { action: { label: i18next.t('common:actions.undo'), onClick: undo } });
      }),

    remove: (c: Conversation) =>
      attempt(i18next.t('chat:actions.deleteFailed'), async () => {
        await del(`/conversations/${seg(c.id)}`, conversationDelete(c));
        if (d.shown() === c.id) d.select(null);
        d.reload.list();
        d.push(i18next.t('chat:actions.deleted', { title: c.title }));
      }),

    /** 换她出来 from her tab. */
    swap: (id: string, name: string) =>
      attempt(i18next.t('chat:actions.swapFailed'), async () => {
        await bringOut(id);
        d.reload.present();
        d.reload.list();
        d.push(i18next.t('chat:actions.swapped', { name }));
      }),

    /** Opening a topic: make it its character's active one. */
    activate: (c: Conversation) =>
      attempt(i18next.t('chat:actions.activateFailed'), async () => {
        await post(`/conversations/${seg(c.id)}/activate`, conversationDelete(c));
        d.reload.list();
        d.reload.turns();
      }),

    async recheck() {
      const r = await d.reload.runtime(true).catch(() => undefined);
      // agentd answers a line through the chat route, whatever the main kernel is.
      if (r?.wire.routes.chat.ready) d.push(i18next.t('chat:actions.kernelReady'), { severity: 'success' });
      else d.push(r ? i18next.t('chat:actions.mainKernelNotReady') : i18next.t('chat:actions.kernelNotReady'), { severity: 'warning' });
    },

    async onDrawer(a: TaskAction) {
      const bridge = getBridge();
      const task = d.task;
      switch (a.kind) {
        case 'accept':
        case 'reject': {
          const delivery = d.view?.deliveries.find((x) => x.id === a.deliveryId);
          if (!task || !delivery) return;
          d.setBusyDecide(true);
          await attempt(a.kind === 'accept' ? i18next.t('chat:actions.acceptFailed') : i18next.t('chat:actions.rejectFailed'), async () => {
            if (a.kind === 'accept') await post(`/agent/tasks/${seg(task.id)}/accept`, deliveryDecision(delivery));
            else await post(`/agent/tasks/${seg(task.id)}/reject`, deliveryDecision(delivery));
            d.setLocal((l) => ({ ...l, decided: { ...l.decided, [delivery.id]: { state: a.kind === 'accept' ? 'accepted' : 'rejected', at: clock() } } }));
            d.push(a.kind === 'accept' ? i18next.t('chat:actions.accepted', { version: delivery.version }) : i18next.t('chat:actions.rejected', { version: delivery.version }));
            d.reload.tasks();
            if (a.kind === 'reject' && a.note.trim()) {
              await attempt(i18next.t('chat:actions.rejectNoteFailed'), async () => {
                await carryOn(task, a.note.trim(), a.useCurrentKernel);
                d.reload.tasks();
              });
            }
          });
          d.setBusyDecide(false);
          return;
        }
        case 'continue':
          return attempt(i18next.t('chat:actions.noteFailed'), async () => {
            if (!task || (!task.job_id && !task.task_id)) throw { code: 'no_task' };
            await carryOn(task, a.note, a.useCurrentKernel);
            d.push(i18next.t('chat:actions.noteSent'));
            d.reload.tasks();
          });
        case 'open_artifact':
          return attempt(i18next.t('chat:actions.openFailed'), async () => {
            await bridge.open.artifact(a.path);
            d.push(i18next.t('chat:actions.opened', { name: fileName(a.path) }));
            const view = d.view;
            if (!task || !view) return;
            await attempt(i18next.t('chat:actions.markOpenedFailed'), async () => {
              if (await sendOpened(view.deliveries, task.id, a.path)) d.reload.tasks();
            });
          });
        case 'reveal_artifact':
          return attempt(i18next.t('chat:actions.revealFailed'), async () => {
            await bridge.open.revealInFinder(a.path);
            d.push(revealText(i18next.t('chat:actions.revealed', { name: fileName(a.path) })));
          });
        case 'copy_path':
          return attempt(i18next.t('chat:actions.copyPathFailed'), async () => {
            await bridge.clipboard.writeText(a.path);
            d.push(i18next.t('chat:actions.copiedPath', { path: a.path }));
          });
        case 'open_settings':
          navigate({ page: 'settings', group: a.group, ...(a.item ? { item: a.item } : {}) });
          return;
        default:
          if (task) navigate({ page: 'tasks', sel: task.id });
      }
    },
  };
}
