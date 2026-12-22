import { getBridge } from '../../bridge';
import { AgentdCallError, get, isConflict, post, seg } from '../../bridge/agentd';
import { appNow } from '../../bridge/clock';
import { formatScheduleTime } from '../../domain/schedules';
import i18next from '../../i18n';
import { conversationCreate, conversationDelete, fromConversation, type Conversation, type WireConversation } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { lookTarget } from '../../shell/desktopOps';
import type { WireScope } from '../settings/wire';
import type { ChatDeps, SendTarget } from './actions';
import { moveDraft, type SendOptions, type SendResult } from './Composer';
import { reasonOf } from './reasons';
import { demoQuery } from './useChatData';
import { newTopic } from './useSendState';

/** Reply of `POST /conversations/{id}/messages` (turns.py say()); run_id and runtime only with the role agent on.
 * A deterministic command other than `look` answers `{command, ...}` with no line_id: no reply streams. */
interface SayReply {
  line_id?: string;
  generation: number;
  run_id?: string;
  runtime?: string;
  scope_warning?: string;
  command?: string;
  commitment?: { text: string; due_at: number | null; trigger?: { kind: string; agent?: string | null } | null };
  reinforced?: boolean;
  skipped?: 'paused' | 'no_memory_store';
}

/** The local confirmation of a command reply that brings no line. */
function commandNote(r: SayReply): string {
  if (r.command === 'remind' && r.commitment) {
    const { due_at, trigger, text } = r.commitment;
    if (due_at !== null) {
      const today = new Date(due_at * 1000).toDateString() === new Date().toDateString();
      return i18next.t('chat:command.remindAt', { time: `${today ? formatClock(due_at * 1000) : formatScheduleTime(due_at * 1000)}`, text });
    }
    if (trigger?.kind !== 'session_done') return i18next.t('chat:command.remindLater', { text });
    return trigger.agent ? i18next.t('chat:command.remindAfter', { agent: trigger.agent, text }) : i18next.t('chat:command.remindAfterTask', { text });
  }
  if (r.command === 'remember') return r.skipped ? i18next.t(`chat:command.skipped.${r.skipped}`) : r.reinforced ? i18next.t('chat:command.exists') : i18next.t('chat:command.remembered');
  if (r.command === 'dispatch') return i18next.t('chat:command.dispatch');
  return i18next.t('chat:command.handled');
}

/** Ids of lines shown before their 202; a command reply keeps its id, as it brings no line_id. */
let localIds = 0;

/** How long a swap may take before the line gives up, and how often /state is read meanwhile, in ms. */
const SWAP_WAIT_MS = 10_000;
const SWAP_POLL_MS = 250;

/** `POST /conversations/{id}/activate` with the revision of `row`. */
export const postActivate = (row: Conversation) => post(`/conversations/${seg(row.id)}/activate`, conversationDelete(row));

/** Makes `id` the active topic of `character` from its row as agentd has it now, not as the page cached it. */
async function activate(id: string, character: string | null) {
  const row = (await get<{ conversations: WireConversation[] }>(`/conversations?character=${encodeURIComponent(character ?? '')}`)).conversations.find((c) => c.id === id);
  if (row && !row.active) await postActivate(fromConversation(row, appNow()));
}

/** Refusals after which the page's list of topics is wrong. */
const STALE_LIST = new Set(['archived', 'conversation_not_active']);

/** character.switchTo, then /state until it names her: agentd answers only the character on the desktop. */
export async function bringOut(id: string) {
  const r = await getBridge().character.switchTo(id);
  if (!r.ok) throw { code: 'switch_refused' };
  // performance.now: the page's tests freeze Date.
  const end = performance.now() + SWAP_WAIT_MS;
  while ((await get<{ character: string }>('/state')).character !== id) {
    if (performance.now() >= end) throw { code: 'switch_timeout' };
    await new Promise((done) => setTimeout(done, SWAP_POLL_MS));
  }
}

/** Sends `text` to `to` (the topic on screen); the swap card first when her character is not on the desktop. */
export const createDeliver = (d: ChatDeps) => async (text: string, options: Partial<SendOptions>, fail: boolean, to: SendTarget = { conv: d.conv?.id ?? null, character: d.character }): Promise<SendResult> => {
  const who = to.character;
  const away = who != null && d.present != null && who !== d.present;
  if (away && !(await d.askSwap(text))) return 'kept';
  const target = options.look ? await lookTarget() : null;
  if (target && 'why' in target) {
    if ((to.conv ?? newTopic(who)) === d.shown()) d.setNotice(i18next.t('appCommon:look.fail', { reason: target.why }));
    return 'kept';
  }
  let convId = to.conv;
  // Where the line is kept until it has a topic: her no-topic-yet key.
  const from = convId ?? newTopic(who);
  let marked = from;
  /** The user still looks at where the line goes. */
  const here = () => [from, convId].includes(d.shown());
  d.setSending(marked, true);
  try {
    let scope_id = options.scope_id;
    // The handles are spent here, after the user has agreed to the swap.
    if (!scope_id && options.files?.length) {
      try {
        scope_id = (await post<WireScope>('/agent/scopes', { files: options.files })).scope_id;
      } catch (e) {
        if (here()) d.setNotice(i18next.t('chat:send.attachFailed', { reason: reasonOf(e) }));
        // The shell gives the handles back on an HTTP refusal; on a failed connection it may have sent them already.
        return e instanceof AgentdCallError && e.status >= 400 ? 'kept' : 'spent';
      }
    }
    const sent: SendOptions = { look: !!options.look, ...(scope_id ? { scope_id } : {}), ...(options.quote_turn ? { quote_turn: options.quote_turn } : {}) };
    const local = `local-${++localIds}`;
    d.addReply({ line_id: local, conversation_id: convId, ...(convId ? {} : { opened: from }), run_id: null, generation: 0, said: text, options: sent, at: appNow(), side: d.busy && !away });
    let swapped = false;
    try {
      for (let swap = away; ; swap = true) {
        try {
          if (swap && who) {
            await bringOut(who);
            swapped = true;
            d.settleReply(local, { side: false });
            d.reload.present();
            d.reload.list();
          }
          // No topic yet: the line opens one, which the page then shows as her active one. A swap already selected one for her
          // (character_switch.py _swap_held → history.py Conversations._active), named in the desktop character's list; a POST would make a second.
          if (!convId) {
            const given = swapped ? (await get<{ conversations: WireConversation[] }>('/conversations')).conversations.find((c) => c.active && c.character_id === who) : undefined;
            convId = (given ?? (await post<WireConversation>('/conversations', who ? conversationCreate(who) : {}))).id;
            moveDraft(from, convId);
            d.settleReply(local, { conversation_id: convId });
            d.setSending(marked, false);
            marked = convId;
            d.setSending(marked, true);
            d.reload.list();
          }
          const body = { text, ...(target ? { look: true, look_window: target.window } : {}), ...(scope_id ? { scope_id } : {}), ...(sent.quote_turn ? { quote_turn: sent.quote_turn } : {}) };
          const id = convId;
          const say = () => post<SayReply>(`/conversations/${seg(id)}/messages${demoQuery(fail, '?fail=1')}`, body);
          // Whether the topic is active is agentd's to say: the cached row lags an opening's activation and other clients.
          const r = await say().catch(async (e: unknown) => {
            if (!(e instanceof AgentdCallError && e.code === 'conversation_not_active')) throw e;
            await activate(id, who);
            d.reload.list();
            return say();
          });
          if (to.failed) d.dropFailed(to.failed);
          if (r.line_id) d.settleReply(local, { line_id: r.line_id, conversation_id: convId, run_id: r.run_id ?? null, generation: r.generation });
          else d.settleReply(local, { conversation_id: convId, side: false, note: commandNote(r) });
          if (here()) d.setNotice(r.scope_warning ? i18next.t('chat:send.scopeGone') : null);
          return 'sent';
        } catch (e) {
          if (!(e instanceof AgentdCallError && e.code === 'character_not_present') || swapped || !who) throw e;
          if (!(await d.askSwap(text))) {
            d.settleReply(local, null);
            return scope_id ? { message: 'kept', scope_id } : 'kept';
          }
        }
      }
    } catch (e) {
      d.settleReply(local, null);
      d.setFailed({ id: to.failed ?? local, text, reason: reasonOf(e), ...(e instanceof AgentdCallError ? { code: e.code } : {}), options: sent, conv: convId, character: who });
      if (e instanceof AgentdCallError && e.status === 503) void d.reload.runtime();
      if (e instanceof AgentdCallError && ((e.status === 409 && isConflict(e)) || STALE_LIST.has(e.code))) d.reload.list();
      return 'sent';
    }
  } finally {
    d.setSending(marked, false);
  }
};
