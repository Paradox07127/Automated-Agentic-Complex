import type { Emote } from '../../../../protocol/ui-bridge/desktop.mts';
import { del, post, postWork, put, seg, stopWork } from '../../bridge/agentd';
import { isConflict } from '../../domain/errorText';
import { appNow } from '../../bridge/clock';
import {
  conversationCancel,
  conversationCreate,
  conversationDelete,
  conversationPatch,
  ellipsize,
  fromConversation,
  type Conversation,
  type WireConversation,
} from '../../domain';
import { switchCharacter } from '../../features/character/switchCharacter';
import i18next from '../../i18n';
import { navigate } from '../../shell/nav';
import { settled, toast } from '../../shell/toast';
import { dropDraft, type SendOptions } from './Composer';
import { createDeliver, postActivate } from './deliver';
import { kernelReasonOf, reasonOf } from './reasons';
import type { ChatRuntime } from './useChatData';
import type { LiveReply } from './useChatFeed';
import { deletedTopics, forgetFailures } from './useSendState';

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
  /** A retry from history, distinct from another message with the same words. */
  retryOf?: string;
}

/** What 停止 stops, fixed when its dialog opens: a piece of her work, else the run of `conv`. */
export interface StopTarget {
  conv: string;
  run_id: string;
  generation: number;
  work_id: string | null;
}

export interface ChatDeps {
  conv: Conversation | null;
  /** The topic on screen now (null: none); the actions are made per render, a request outlives them. */
  shown: () => string | null;
  /** The emotes `SendOptions.emote` names. */
  emotes: readonly Emote[];
  /** The selected tab's character, whose conversations the page shows; null before the character list is read. */
  character: string | null;
  /** `/state` character, the one on the desktop; null before it is read. */
  present: string | null;
  /** Shows the swap card for a line to the selected character, who is not on the desktop; true once the user asks to bring her out. On no, the line stays in the input. */
  askSwap: (text: string) => Promise<boolean>;
  /** Keeps a failed line in its topic, in place of the one with its id. */
  setFailed: (f: Failed) => void;
  dropFailed: (id: string) => void;
  setSending: (topic: string, on: boolean) => void;
  setNotice: (n: string | null) => void;
  /** A function gets the topic the user picked, null while none is. */
  select: (id: string | null | ((picked: string | null) => string | null)) => void;
  editTitle: (id: string) => void;
  addReply: (r: Omit<LiveReply, 'text' | 'items' | 'final' | 'error' | 'cancelled'>) => void;
  /** Puts the 202's fields on the entry added under a local id; `null` takes it back out. */
  settleReply: (id: string, r: Partial<LiveReply> | null) => void;
  /** `runtime(true)`: 重新检测, the rescanning read. */
  reload: { list: () => void | Promise<unknown>; turns: () => void; tasks: () => void; present: () => void; runtime: (refresh?: boolean) => Promise<ChatRuntime | undefined> };
}

export function createChatActions(d: ChatDeps) {
  const attempt = async (what: string, fn: () => Promise<void>, why: (e: unknown) => string = reasonOf) => {
    try {
      await fn();
      settled(['chat']);
    } catch (e) {
      toast(i18next.t('chat:actions.failed', { what, reason: why(e) }), { severity: isConflict(e) ? 'warning' : 'danger', about: ['chat'] });
      if (isConflict(e)) {
        d.reload.list();
        d.reload.tasks();
      }
    }
  };

  const patch = (c: Conversation, change: Parameters<typeof conversationPatch>[1], failed: 'pinFailed' | 'unpinFailed' | 'renameFailed' | 'restoreFailed' | 'undoFailed', said: 'pinned' | 'unpinned' | 'renamed' | 'restored', title = c.title, done?: () => void) =>
    attempt(i18next.t(`chat:actions.${failed}`), async () => {
      await put(`/conversations/${seg(c.id)}`, conversationPatch(c, change));
      done?.();
      d.reload.list();
      toast(i18next.t(`chat:actions.${said}`, { title }));
    });

  const deliver = createDeliver(d);

  return {
    send: (text: string, options: Partial<SendOptions> = {}) => deliver(text, options),
    resend: (text: string, options: Partial<SendOptions> = {}, to?: SendTarget) => deliver(text, options, to),

    stop: (t: StopTarget, title: string) =>
      attempt(i18next.t('chat:actions.stopFailed'), async () => {
        // agentd's conversation cancel leaves the conversation's background work running (integration.py _cancel_conversation).
        if (t.work_id) {
          if (!(await stopWork(t.work_id))) throw { code: 'not_stopped' };
        } else await post(`/conversations/${seg(t.conv)}/cancel`, conversationCancel(t));
        toast(i18next.t('chat:actions.stopRequested', { title }));
        d.reload.tasks();
      }),

    queueSide: (text: string) =>
      attempt(i18next.t('chat:actions.queueFailed'), async () => {
        // POST /work names no conversation: it works for the character on the desktop.
        if (d.character != null && d.present != null && d.character !== d.present) throw { code: 'character_not_present' };
        const title = ellipsize(text, 16);
        await postWork({ title, text });
        toast(i18next.t('chat:actions.queued', { title }), { action: { label: i18next.t('chat:taskCard.view'), onClick: () => navigate({ page: 'tasks' }) } });
        d.reload.tasks();
      }, kernelReasonOf),

    /** `forTab`: a tab's menu, which switches to that tab as it calls this; `stays` turns false once the user opens another topic or tab. */
    newConversation: (forTab?: { id: string; stays: () => boolean }) => {
      const character = forTab?.id ?? d.character;
      const from = d.shown();
      return attempt(i18next.t('chat:actions.newFailed'), async () => {
        const row = await post<WireConversation>('/conversations', character ? conversationCreate(character) : {});
        // Selected before the list has it, the page would lose the open topic and look for the row elsewhere.
        await d.reload.list();
        // The user opened another topic or tab meanwhile: the new row waits in its list. agentd makes the new row active, so an unpicked page already shows it.
        if (forTab ? forTab.stays() : d.shown() === from || d.shown() === row.id) {
          d.select(row.id);
          d.editTitle(row.id);
        }
      });
    },

    pin: (c: Conversation) =>
      patch(c, { pinned: !c.pinned }, c.pinned ? 'unpinFailed' : 'pinFailed', c.pinned ? 'unpinned' : 'pinned'),
    rename: (c: Conversation, title: string) => patch(c, { title }, 'renameFailed', 'renamed', title),
    restore: (c: Conversation) => patch(c, { archived: false }, 'restoreFailed', 'restored'),

    archive: (c: Conversation) =>
      attempt(i18next.t('chat:actions.archiveFailed'), async () => {
        const row = await put<WireConversation>(`/conversations/${seg(c.id)}`, conversationPatch(c, { archived: true }));
        const open = d.shown() === c.id;
        if (open) d.select(null);
        d.reload.list();
        const undo = () => void patch(fromConversation(row, appNow()), { archived: false }, 'undoFailed', 'restored', c.title, () => open && d.select((now) => now ?? c.id));
        toast(i18next.t('chat:actions.archived', { title: c.title }), { action: { label: i18next.t('common:actions.undo'), onClick: undo } });
      }),

    remove: (c: Conversation) =>
      attempt(i18next.t('chat:actions.deleteFailed'), async () => {
        await del(`/conversations/${seg(c.id)}`, conversationDelete(c));
        deletedTopics.add(c.id);
        dropDraft(c.id);
        forgetFailures(c.id);
        if (d.shown() === c.id) d.select(null);
        d.reload.list();
        toast(i18next.t('chat:actions.deleted', { title: c.title }));
      }),

    swap: (id: string, name: string) =>
      attempt(i18next.t('chat:actions.swapFailed'), async () => {
        toast(i18next.t('chat:actions.swapping', { name }));
        const refused = await switchCharacter(id);
        if (refused) throw { said: refused.reason };
        d.reload.present();
        d.reload.list();
        toast(i18next.t('chat:actions.swapped', { name }));
      }),

    activate: (c: Conversation) =>
      attempt(i18next.t('chat:actions.activateFailed'), async () => {
        await postActivate(c);
        d.reload.list();
        d.reload.turns();
      }),

    async recheck() {
      const r = await d.reload.runtime(true).catch(() => undefined);
      if (r?.wire.routes.chat.ready) toast(i18next.t('chat:actions.kernelReady'), { severity: 'success' });
      else toast(i18next.t(r ? 'chat:actions.mainKernelNotReady' : 'chat:actions.kernelNotReady'), { severity: 'warning' });
    },
  };
}
