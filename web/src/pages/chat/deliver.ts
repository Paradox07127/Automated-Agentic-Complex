import { AgentdCallError, get, post, seg } from '../../bridge/agentd';
import { isConflict } from '../../domain/errorText';
import type { AgentScopeResponse, ConversationsResponse } from '../../bridge/agentd-routes.generated';
import { appNow } from '../../bridge/clock';
import { loadEmotes } from '../../data/emotes';
import { switchCharacter } from '../../features/character/switchCharacter';
import i18next from '../../i18n';
import { conversationCreate, conversationDelete, fromConversation, type Conversation, type WireConversation } from '../../domain';
import { lookTarget } from '../../shell/desktopOps';
import type { ChatDeps, SendTarget } from './actions';
import { moveDraft, type SendOptions, type SendResult } from './Composer';
import { reasonOf } from './reasons';
import { newTopic } from './useSendState';

/** Reply of `POST /conversations/{id}/messages` (turns.py say()); run_id and runtime only with the role agent on.
 * A deterministic command other than `look` answers `{command, ...}` with no line_id: no reply streams. */
interface SayReply {
  line_id?: string;
  generation: number;
  run_id?: string;
  runtime?: string;
  scope_warning?: string;
  /** A turn was already running: agentd answers this line beside it, read-only. */
  side?: boolean;
  command?: string;
}

/** Ids of lines shown before their 202; a command reply keeps its id, as it brings no line_id. */
let localIds = 0;

/** `POST /conversations/{id}/activate` with the revision of `row`. */
export const postActivate = (row: Conversation) => post(`/conversations/${seg(row.id)}/activate`, conversationDelete(row));

/** Makes `id` the active topic of `character` from its row as agentd has it now, not as the page cached it. */
async function activate(id: string, character: string | null) {
  const row = (await get<ConversationsResponse>(`/conversations?character=${encodeURIComponent(character ?? '')}`)).conversations.find((c) => c.id === id);
  if (row && !row.active) await postActivate(fromConversation(row));
}

/** How many files agentd left out of a scope whose line has not gone yet. */
const leftOut = new Map<string, number>();

/** Refusals after which the page's list of topics is wrong. */
const STALE_LIST = new Set(['archived', 'conversation_not_active']);

/** Sends `text` to `to` (the topic on screen); the swap card first when her character is not on the desktop. */
export const createDeliver = (d: ChatDeps) => async (text: string, options: Partial<SendOptions>, to: SendTarget = { conv: d.conv?.id ?? null, character: d.character }): Promise<SendResult> => {
  const who = to.character;
  const away = who != null && d.present != null && who !== d.present;
  if (away && !(await d.askSwap(text))) return 'kept';
  let convId = to.conv;
  // Where the line is kept until it has a topic: her no-topic-yet key.
  const from = convId ?? newTopic(who);
  let marked = from;
  /** The user still looks at where the line goes. */
  const here = () => [from, convId].includes(d.shown());
  d.setSending(marked, true);
  try {
    const target = options.look ? await lookTarget() : null;
    if (target && 'why' in target) {
      if (here()) d.setNotice(i18next.t('appCommon:look.fail', { reason: target.why }));
      return 'kept';
    }
    let scope_id = options.scope_id;
    // The handles are spent here, after the user has agreed to the swap.
    if (!scope_id && options.files?.length) {
      try {
        const scope = await post<AgentScopeResponse>('/agent/scopes', { files: options.files });
        scope_id = scope.scope_id;
        if (scope.unsupported.length > 0) leftOut.set(scope_id, scope.unsupported.length);
      } catch (e) {
        if (here()) d.setNotice(i18next.t('chat:send.attachFailed', { reason: reasonOf(e) }));
        // The shell gives the handles back on an HTTP refusal; on a failed connection it may have sent them already.
        return e instanceof AgentdCallError && e.status >= 400 ? 'kept' : 'spent';
      }
    }
    const sent: SendOptions = { look: !!options.look, ...(scope_id ? { scope_id } : {}), ...(options.quote_turn ? { quote_turn: options.quote_turn } : {}), ...(options.emote ? { emote: options.emote } : {}) };
    const emote = options.emote ? (d.emotes.find((e) => e.id === options.emote) ?? (await loadEmotes()).find((e) => e.id === options.emote)) : undefined;
    if (options.emote && !emote) {
      if (here()) d.setNotice(i18next.t('chat:send.emoteUnavailable'));
      return 'kept';
    }
    const local = `local-${++localIds}`;
    d.addReply({ line_id: local, conversation_id: convId, ...(convId ? {} : { opened: from }), retryOf: to.retryOf,
      run_id: null, generation: 0, said: text, options: sent, at: appNow(), side: false });
    let swapped = false;
    try {
      for (let swap = away; ; swap = true) {
        try {
          if (swap && who) {
            const refused = await switchCharacter(who);
            if (refused) throw { said: refused.reason };
            swapped = true;
            d.reload.present();
            d.reload.list();
          }
          // No topic yet: the line opens one, which the page then shows as her active one. A swap already selected one for her
          // (character_switch.py _swap_held → history.py Conversations._active), named in the desktop character's list; a POST would make a second.
          if (!convId) {
            const given = swapped ? (await get<ConversationsResponse>('/conversations')).conversations.find((c) => c.active && c.character_id === who) : undefined;
            convId = (given ?? (await post<WireConversation>('/conversations', who ? conversationCreate(who) : {}))).id;
            moveDraft(from, convId);
            d.settleReply(local, { conversation_id: convId });
            d.setSending(marked, false);
            marked = convId;
            d.setSending(marked, true);
            d.reload.list();
          }
          const body = { text, ...(target ? { look: true, look_window: target.window } : {}), ...(scope_id ? { scope_id } : {}), ...(sent.quote_turn ? { quote_turn: sent.quote_turn } : {}),
            ...(emote ? { emote: { id: emote.id, sounds: emote.sounds, intent: emote.intent, emotion: emote.emotion } } : {}) };
          const id = convId;
          const say = () => post<SayReply>(`/conversations/${seg(id)}/messages`, body);
          // Whether the topic is active is agentd's to say: the cached row lags an opening's activation and other clients.
          const r = await say().catch(async (e: unknown) => {
            if (!(e instanceof AgentdCallError && e.code === 'conversation_not_active')) throw e;
            await activate(id, who);
            d.reload.list();
            return say();
          });
          if (to.failed) d.dropFailed(to.failed);
          if (r.line_id) d.settleReply(local, { line_id: r.line_id, conversation_id: convId, run_id: r.run_id ?? null, generation: r.generation, side: r.side === true });
          // An emote she answers without a model: her sound and her face are the answer.
          else d.settleReply(local, { conversation_id: convId, note: r.command === 'emote' ? '' : i18next.t('chat:command.handled') });
          const missing = leftOut.get(scope_id ?? '');
          if (here()) d.setNotice(r.scope_warning ? i18next.t('chat:send.scopeGone') : missing ? i18next.t('chat:composer.notAttached', { count: missing }) : null);
          leftOut.delete(scope_id ?? '');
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
