import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { type Conversation, saidByUser, type Task, versionOf } from '../../domain';
import { canContinue, StopConfirm } from '../../features/task';
import { appNow } from '../../bridge/clock';
import { CONVERSATIONS_KEY } from '../../data/conversations';
import { useEmotes } from '../../data/emotes';
import { opensFiles } from '../../data/runtime';
import { renderedCharacter, useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import { codeText } from '../../domain/errorText';
import { canRetry, failedOf } from '../../domain/replyFailure';
import { DAY } from '../../domain/units';
import { pronounOf } from '../../i18n';
import { stopSpeech } from '../../shell/desktopOps';
import { toast } from '../../shell/toast';
import { useChatInput } from '../../shell/chatInput';
import { useDevMode } from '../../shell/devMode';
import { usePageParams } from '../../shell/feedback';
import { usePlugins } from '../../shell/plugins';
import { pluginBlock } from '../../shell/switches';
import { Btn, Menu, ReadIssue, Skel, type MenuItem } from '../../ui';
import { TimeMark } from '../../ui/game';
import { navigate } from '../../shell/nav';
import { createChatActions, type StopTarget } from './actions';
import { ChatEmpty } from './ChatEmpty';
import { CharTabs } from './CharTabs';
import { ChatApproval, ChatQuestion } from './ChatApproval';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { Composer } from './Composer';
import { DeleteCard, SwapCard, type SwapAsk } from './ConvDialogs';
import { ConvList } from './ConvList';
import { LiveTail } from './LiveTail';
import { MessageList, timeLine, useOneTabStop, walkLines } from './MessageList';
import { useChatMotion } from './motion';
import { RosterEnd } from './RosterEnd';
import { runEndLabel } from './stream';
import { kernelState, useCharacters, useChatTasks, useConversations, useConvOwner, usePiKeyMissing, usePresent, useRuntime, useStickers, useTurns, type ChatCharacter } from './useChatData';
import { useChatFeed } from './useChatFeed';
import { useSettledTurns } from './useTurnData';
import { SnsHead } from './SnsHead';
import styles from './Chat.module.css';
import { newTopic, releaseScope, useSendState } from './useSendState';
import { useStreamScroll } from './useStreamScroll';
import { useTopicOpen } from './useTopicOpen';

const openTrace = (turn: string) => navigate({ page: 'diag', tab: 'turns', turn });

const ENGINE_CHECKED: ReadonlySet<string> = new Set(['pi_connection_missing', 'native_login_required', 'local_runtime_missing']);

export function ChatPage() {
  const { t } = useTranslation(['chat', 'common']);
  const dev = useDevMode();
  const q = usePageParams();
  const qc = useQueryClient();
  const now = appNow();
  const chars = useCharacters();
  const stickers = useStickers();
  const emotes = useEmotes();
  const presentQ = usePresent();
  const present = presentQ.data ?? null;
  const [pickedChar, setPickedChar] = useState<string | null>(null);
  const charList = chars.data?.list ?? [];
  const character = charList.find((c) => c.id === pickedChar)?.id ?? present ?? chars.data?.shown ?? charList[0]?.id ?? null;
  const who = charList.find((c) => c.id === character);
  const queueOff = character != null && present != null && character !== present ? t('page.notCurrent', { ta: pronounOf(who?.gender) }) : null;
  const convs = useConversations(character);
  const [picked, setPicked] = useState<string | null>(q.get('conv'));
  // The turn a link points at: it is marked and scrolled to.
  const linked = () => (q.get('turn') ? { turn: q.get('turn')!, conv: q.get('conv') } : null);
  const [aim, setAim] = useState<{ turn: string; conv: string | null } | null>(linked);
  const list = convs.data?.conversations ?? [];
  const archived = convs.data?.archived ?? [];
  const found = picked ? [...list, ...archived].find((c) => c.id === picked) : undefined;
  // A link names a topic of another character: her tab opens.
  const holder = useConvOwner(picked, charList.map((c) => c.id).filter((id) => id !== character), picked != null && convs.data != null && found == null);
  // While the link's owner is looked up, or her tab is opening, this character's own topic is neither shown nor read.
  const seeking = picked != null && found == null && (holder.fetchStatus === 'fetching' || (holder.data != null && holder.data !== character));
  const current = found ?? (seeking ? null : (list.find((c) => c.active) ?? list[0] ?? null));
  const conv = current?.id ?? null;
  // What the input, its sending line and its failures are kept under: the topic, or hers to come.
  const slot = conv ?? newTopic(character);
  const history = current?.archived ?? false;
  useEffect(() => {
    if (holder.data && holder.data !== character) setPickedChar(holder.data);
  }, [holder.data]);
  const convRef = useRef(slot);
  convRef.current = slot;
  const turns = useTurns(conv);
  const { query: tasksQ, refetch: refetchTasks } = useChatTasks(conv);
  const { query: runtime, recheck: recheckRuntime } = useRuntime();
  const plugins = usePlugins();
  const pilot = current?.pilot ?? null;
  const lookOff = pilot !== null ? t('pilot.textOnly', { name: pilot }) : pluginBlock('screen_reading', plugins)?.reason ?? null;
  // A line whose run stopped to ask the user a question is stored as a completed turn with no words too: only a trace
  // that settled completed, today's, makes such a turn an empty reply.
  const wordless = useMemo(() => turns.messages.filter((m) => m.kind === 'ai' && m.state === 'completed' && !m.text.trim() && !m.guide_actions?.length && !m.sticker), [turns.messages]);
  const settled = useSettledTurns(wordless.flatMap((m) => ('turn_id' in m && m.turn_id && m.at >= now - DAY ? [m.turn_id] : [])));
  const [stopAsk, setStopAsk] = useState<{ target: StopTarget; task: Task | null; title: string } | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [swapAsk, setSwapAsk] = useState<Pick<SwapAsk, 'who' | 'text'> | null>(null);
  const swapAnswer = useRef<((yes: boolean) => void) | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const motion = useChatMotion(conv);
  useEffect(() => () => swapAnswer.current?.(false), []);
  const ask = (who: ChatCharacter, text: string) => new Promise<boolean>((settle) => {
    if (!motion.ref.current || swapAnswer.current) return settle(false);
    swapAnswer.current = settle;
    setSwapAsk({ who, text });
  });

  /** `newest`: a line ended, which changes only the newest page of turns. */
  const reloadTurns = (newest = false) => {
    if (newest) turns.refetchNewest();
    else turns.refetch();
    if (wordless.length > 0) void settled.refetch();
    void convs.refetch();
  };
  const reloadAll = () => {
    reloadTurns();
    refetchTasks();
  };
  const shell = useRuntimeSnapshot();
  const onDesk = shell?.visibility.hidden ? null : renderedCharacter(shell);
  const speaking = shell?.avatar.speaking === true;
  const agentd = shell?.processes.agentd;
  const textOnly = plugins.voice && shell?.tts.state === 'off' && !shell.tts.muted && shell.tts.reason === 'breeze_model_absent';
  // Backoff and failed last until agentd starts again; a quick restart's lines end with the feed's reset.
  const agentdDown = agentd?.state === 'backoff' || agentd?.state === 'failed' ? agentd : null;
  const feed = useChatFeed(conv, turns.running, { turns: () => reloadTurns(true), tasks: () => refetchTasks(), list: () => void convs.refetch(), memory: turns.refetch, deleted: turns.forget, reload: reloadAll }, agentdDown != null);

  useEffect(() => {
    setPicked(q.get('conv'));
    setAim(linked());
    setStopAsk(null);
  }, [q]);

  const defaultTask = tasksQ.data?.task ?? null;
  const headerRun = tasksQ.data?.run ?? null;
  const activeTurn = tasksQ.data?.activeTurn;
  // Both are answered at the stream's end, under the reply that waits for it.
  const requests = (tasksQ.data?.questions ?? []).filter((r) => r.conversation_id === conv);
  const asks = (tasksQ.data?.approvals ?? []).filter((a) => a.work && !a.work.job_id && a.work.conversation_id === conv);
  // What agentd kept of a turn it could not store whole is less than the live reply, which stays in its place.
  const unsaved = feed.replies.flatMap((r) => (r.unsaved ? [r.line_id] : [])).join('\n');
  const messages = useMemo(() => turns.messages.filter((m) => {
    const id = ('turn_id' in m && m.turn_id) || '';
    return !(id && unsaved.split('\n').includes(id)) && (!wordless.includes(m) || settled.data?.has(id));
  }), [turns.messages, settled.data, unsaved]);
  // A line shows under her no-topic key only until the list names the topic it opened: once that topic is deleted it stays gone.
  const named = useRef(new Set<string>());
  for (const c of [...list, ...archived]) named.current.add(c.id);
  const sentHere = feed.replies.filter((r) => r.conversation_id === slot || (r.opened === slot && !named.current.has(r.conversation_id ?? '')));
  // A command's note is never a turn: it goes once a line sent after it is, or it would sit below that line.
  const replies = sentHere.filter((r, i) => (r.unsaved || !turns.turnIds.has(r.line_id)) && !(r.note != null && sentHere.slice(i + 1).some((x) => turns.turnIds.has(x.line_id))));
  // An ended line whose turn is in, and a note gone with it, never show again; together they leave what shows as it is.
  const gone = sentHere.filter((r) => r.final && !replies.includes(r)).map((r) => r.line_id).join('\n');
  useEffect(() => {
    if (gone !== '') feed.drop(new Set(gone.split('\n')));
  }, [gone]);
  const listBusy = convs.data?.busy ?? false;
  // A line just sent, before the list says so.
  const topBusy = listBusy || replies.some((r) => !r.final);
  // The foreground line's run from its send reply: with 派发任务与定时任务 off there is no /agent/runs to name it.
  const liveTurn = replies.find((r) => r.run_id != null && !r.final && !r.side);
  const turnRun = activeTurn ?? (liveTurn?.run_id != null ? { run_id: liveTurn.run_id, generation: liveTurn.generation } : null);
  const stopRun = turnRun ?? headerRun;
  const stopTask = stopRun?.run_id === headerRun?.run_id ? defaultTask : null;
  const { selected, kernel } = kernelState(runtime.data);

  const { wire } = turns;
  // A line's own failure code, for a stored turn that agentd kept no reason for.
  const liveCodes = useRef(new Map<string, string>());
  for (const r of feed.replies) {
    const code = r.final && !r.cancelled && r.error ? failedOf(r).code : null;
    if (code) liveCodes.current.set(r.line_id, code);
  }
  const posting = useRef(new Set<string>());
  const failureOf = (turnId: string) => {
    const at = wire.findIndex((w) => w.turn_id === turnId);
    const turn = wire[at]!;
    const stored = turn.failure;
    const code = [stored?.code, liveCodes.current.get(turnId)].find((c) => codeText(c));
    const f = code ? { reason: codeText(code)!, code, detail: stored?.detail ?? null } : null;
    // Other sources store her cue as user_text, which he never said.
    const said = !history && saidByUser(turn) ? turn.user_text : undefined;
    const later = history ? [] : wire.slice(at + 1);
    const again = replies.find((r) => r.retryOf === turnId && !r.cancelled && !r.error);
    const answered = again?.final || later.some((w) => w.user_text === said && w.emote === turn.emote && w.state !== 'failed' && w.state !== 'cancelled');
    const retry = () => {
      // A double press can arrive before the new line is drawn.
      if (!said || posting.current.has(turnId)) return;
      posting.current.add(turnId);
      void resend.current(said, { emote: turn.emote }, { conv, character, retryOf: turnId }).finally(() => posting.current.delete(turnId));
    };
    const helps = canRetry(f?.code, turn.started_at * 1000, runtime.data?.wire.mended_at) || later.some((w) => w.state === 'completed');
    return { reason: f?.reason ?? t('turn.failedUnknown'), code: f?.code ?? null, detail: f?.detail ?? null, helps, ...(said && !answered ? { retry, busy: !!again } : {}) };
  };

  const { failed, setFailed, dropFailed, notice, setNotice, sending, setSending, draft, setDraft, quote, setQuote, dropped, setDropped, quoteLine, quoteLive } = useSendState(conv, character, wire);
  // The refused send the user's last 重新检测 was made for.
  const [rechecked, setRechecked] = useState<typeof failed>(null);
  useStreamScroll(scroller, aim, wire, conv);
  const { hasNextPage, isFetching, isError, isFetchNextPageError, fetchNextPage } = turns.query;
  // A turn further back than the pages read: read on until it is there. A failed read ends it; the banner's retry, or asking for the
  // turn again, goes on. The bubble's link names no topic: its turn is a new one.
  const readFrom = useRef<typeof aim>(null);
  const answering = aim != null && (replies.some((r) => r.line_id === aim.turn) || turns.running.some((r) => r.turn_id === aim.turn));
  useEffect(() => {
    if (!aim || isFetching || answering || !turns.query.data || aim.conv !== conv || turns.turnIds.has(aim.turn)) return;
    if (hasNextPage && !(isFetchNextPageError && readFrom.current === aim)) {
      readFrom.current = aim;
      void fetchNextPage();
    } else if (!hasNextPage && !isError) {
      setAim(null);
      toast(t('stream.turnGone'), { severity: 'warning' });
    }
  }, [aim, conv, answering, hasNextPage, isFetching, isError, isFetchNextPageError, turns.turnIds]);

  const actions = createChatActions({
    conv: current,
    emotes,
    shown: () => convRef.current,
    character,
    present,
    askSwap: (text) => (who ? ask(who, text) : Promise.resolve(false)),
    setFailed,
    dropFailed,
    setSending,
    setNotice,
    select: setPicked,
    editTitle: setRenaming,
    addReply: feed.add,
    // A line that went through counts as a 重新检测 for the refused send the strip still shows.
    settleReply: (id, r) => {
      feed.settle(id, r);
      if (r?.line_id) setRechecked(failed);
    },
    reload: {
      list: () => qc.invalidateQueries({ queryKey: CONVERSATIONS_KEY }),
      turns: () => turns.refetch(),
      tasks: () => refetchTasks(),
      present: () => void presentQ.refetch(),
      runtime: async (refresh?: boolean) => {
        if (!refresh) return (await runtime.refetch()).data;
        const read = await recheckRuntime();
        setRechecked(failed);
        return read;
      },
    },
  });
  // A stored reply's retry keeps the closure of the render it first showed in (TextMessage sameRow): it sends with this render's.
  const resend = useRef(actions.resend);
  resend.current = actions.resend;

  /** A topic's menu; deleting, or archiving the active one, waits for the role. */
  const manageItems = (c: Conversation): MenuItem[] => {
    const remove: MenuItem = { kind: 'item', label: t('manage.delete'), hint: c.archived ? undefined : '⌫', danger: true, disabled: topBusy, reason: t('manage.busyDelete'), onSelect: () => setDeleting(c.id) };
    if (c.archived) return [{ kind: 'item', label: t('manage.restore'), onSelect: () => void actions.restore(c) }, { kind: 'sep' }, remove];
    return [
      { kind: 'item', label: c.pinned ? t('manage.unpin') : t('manage.pin'), onSelect: () => void actions.pin(c) },
      { kind: 'item', label: t('manage.rename'), hint: 'F2', onSelect: () => setRenaming(c.id) },
      { kind: 'item', label: t('manage.archive'), disabled: topBusy && c.active, reason: t('manage.busyArchive'), onSelect: () => void actions.archive(c) },
      { kind: 'sep' },
      remove,
    ];
  };

  // Topics and tabs the user opened: a tab menu's new topic is opened only while none came after it.
  const moves = useRef(0);
  const pickChar = (id: string) => {
    moves.current += 1;
    setPickedChar(id);
    setPicked(null);
    setAim(null);
    setRenaming(null);
  };
  const working = topBusy || (tasksQ.data?.frontRunning ?? false);
  // agentd makes no topic active while she works, and a line needs its topic active.
  const waiting = listBusy && current != null && !current.active;
  const newTopicFor = (id: string) => {
    pickChar(id);
    const at = moves.current;
    void actions.newConversation({ id, stays: () => moves.current === at });
  };
  const swapTo = async (c: ChatCharacter) => {
    if (await ask(c, '')) void actions.swap(c.id, c.name);
  };
  const tabMenuFor = (c: ChatCharacter): MenuItem[] => [
    { kind: 'item', label: t('topics.new'), disabled: c.id === present && working, reason: t('topics.busyNew'), onSelect: () => newTopicFor(c.id) },
    { kind: 'item', label: t('tabMenu.switch', { name: c.name }), disabled: c.id === present, reason: t('tabMenu.current', { name: c.name }), onSelect: () => void swapTo(c) },
    { kind: 'item', label: t('tabMenu.memory', { name: c.name }), onSelect: () => navigate({ page: 'memory', view: 'about', owner: c.id }) },
  ];
  const openTopic = useTopicOpen(topBusy, actions.activate, (c) => {
    moves.current += 1;
    setPicked(c.id);
    setAim(null);
  });

  const empty = convs.data != null && list.length === 0;
  const topicShown = current != null && !empty;
  const stopsRun = topicShown && stopRun != null && conv != null;
  const stopsSpeech = topicShown && speaking;
  const openTask = () => navigate(defaultTask ? { page: 'tasks', sel: defaultTask.id } : { page: 'tasks' });
  const onStop = () => {
    if (stopsSpeech) void stopSpeech();
    if (!stopsRun || !stopRun || !conv) return;
    // The reply being generated stops at once; a task or background job asks first.
    const reply = stopRun === turnRun && !stopRun.run_id.startsWith('bg-');
    const ask = { target: { conv, run_id: stopRun.run_id, generation: stopRun.generation, work_id: reply ? null : (stopTask?.id ?? null) }, task: stopTask, title: stopTask?.title ?? current?.title ?? t('page.thisChat') };
    if (reply) void actions.stop(ask.target, ask.title);
    else setStopAsk(ask);
  };

  // With the chat route ready, a failed reply's code is out of date for the strip: its own row says why and what to do.
  // A refused send has no such row, so its code stays until the user's own 重新检测 after it reads ready.
  const chatReady = runtime.data?.info.ready === true && runtime.data.wire.routes.chat.ready;
  // agentd's ready reading checks the engine reasons itself, so for those it is enough.
  const sendError = chatReady && (rechecked === failed || (failed?.code != null && ENGINE_CHECKED.has(failed.code))) ? null : failed?.code;
  const lineError = sendError ?? (chatReady ? null : (failed?.code ?? replies.at(-1)?.error ?? wire.at(-1)?.failure?.code));
  const modelError = lineError ?? (selected?.id === 'pi' && runtime.data?.info.error === 'pi_connection_missing' ? 'pi_connection_missing' : null);
  const piKey = usePiKeyMissing(modelError === 'pi_connection_missing' && selected?.id === 'pi', runtime.data?.info.runtimes);

  const roleName = who?.name ?? t('common:nav.operator');
  const runEnd = feed.runEnd ? runEndLabel(feed.runEnd.phase, feed.runEnd.outcome) : null;
  const first = messages.find((m) => 'at' in m);
  const firstAt = first && 'at' in first ? first.at : null;
  const listFailed = convs.isError && !convs.data;
  // No character to read topics of, though both reads are done: an end state with its way out, not a skeleton.
  const noChar = character == null && !chars.isPending && !presentQ.isPending;
  // No topic yet: the input is there with example lines, and the first line opens a topic.
  const fresh = empty && !noChar;
  useOneTabStop(scroller, !(fresh && replies.length === 0));
  const writable = (current != null && !empty) || fresh || listFailed;
  const words = useChatInput((s) => s.words);
  useEffect(() => {
    if (words == null) return;
    // An archived topic has no input: her active topic opens.
    if (history) setPicked(null);
    else if (writable) {
      useChatInput.setState({ words: null });
      setDraft({ text: words, topic: slot, add: true });
    }
  }, [words, history, writable]);
  // Only a thread that shows a writable input takes files; elsewhere a drop is left alone.
  const takesFiles = writable && !history;
  const onOpenTrace = dev ? openTrace : undefined;
  const tail = (
    <>
      <LiveTail replies={replies} tools={feed.tools} roleName={roleName} headUrl={who?.head} stickers={stickers[character ?? '']} emotes={emotes} frontTitle={headerRun ? (defaultTask?.title ?? null) : null} runEnd={runEnd} onFront={openTask} onQueue={plugins.personal_agent ? (t) => void actions.queueSide(t) : undefined} queueOff={queueOff} onRetry={(r) => actions.resend(r.said, r.options)} sending={sending} mendedAt={runtime.data?.wire.mended_at} textOnly={textOnly} onQuote={history ? undefined : quoteLive} onOpenTrace={onOpenTrace} />
      {asks.map((a) => <ChatApproval key={a.id} item={a} onDone={refetchTasks} />)}
      {requests.map((r) => <ChatQuestion key={versionOf(r)} item={r} now={now} onDone={refetchTasks} />)}
    </>
  );
  let body;
  if (!noChar && (convs.isPending || (conv != null && turns.query.isPending && replies.length === 0))) body = <Skel rows={6} />;
  // The bar on top says what could not be read.
  else if (noChar ? chars.isError : listFailed || (turns.query.isLoadingError && replies.length === 0)) body = <Skel rows={6} still />;
  else if (noChar) body = <RosterEnd />;
  else if (empty) body = tail;
  else
    body = (
      <>
        {turns.query.hasNextPage ? (
          <div className={styles.older}>
            <Btn size="sm" variant="text" loading={turns.query.isFetchingNextPage} onClick={() => void turns.query.fetchNextPage()}>
              {t('page.older')}
            </Btn>
          </div>
        ) : (
          firstAt != null && <TimeMark>{timeLine(firstAt, new Date(now).toDateString())}</TimeMark>
        )}
        <MessageList
          messages={messages}
          conv={conv!}
          roleName={roleName}
          roleId={character}
          names={chars.data?.names ?? {}}
          stickers={stickers}
          emotes={emotes}
          headUrl={who?.head}
          now={now}
          failureOf={failureOf}
          selectedTurn={aim?.turn ?? null}
          textOnly={textOnly && replies.length === 0}
          onQuote={history ? undefined : quoteLine}
          onOpenTrace={onOpenTrace}
          onExample={!history && replies.length === 0 && turns.query.data != null ? (text) => setDraft({ text, topic: slot }) : undefined}
        />
        {tail}
      </>
    );

  return (
    <div ref={motion.ref} className={styles.root} data-page="chat">
      <ReadIssue shell q={chars} what={t('reads.roster')} />
      <ReadIssue q={convs} what={t('reads.conversations')} />
      <ReadIssue q={turns.query} what={t('reads.turns')} />
      <ReadIssue q={tasksQ} what={t('reads.tasks')} />
      <PageHeaderSlot tabs={<CharTabs chars={charList} selected={character} onDesk={onDesk} onPick={pickChar} menuFor={tabMenuFor} />} />
      <aside className={styles.list} data-g="list" data-guide="chat-topics">
        {listFailed || noChar ? null : (
          <ConvList
            who={roleName}
            contact={who ?? null}
            conversations={list}
            archived={archived}
            selected={current?.id ?? null}
            busy={topBusy}
            now={now}
            onSelect={openTopic}
            onTurn={(c, turn) => {
              openTopic(c);
              setAim({ turn, conv: c.id });
            }}
            onNew={() => void actions.newConversation()}
            manageItems={manageItems}
            renaming={renaming}
            onRenaming={setRenaming}
            onRename={(c, t) => void actions.rename(c, t)}
            onDelete={(c) => setDeleting(c.id)}
          />
        )}
      </aside>
      <section className={styles.thread} aria-label={t('page.messages')} data-g="dialog" onDragOver={(e) => takesFiles && e.dataTransfer.types.includes('Files') && e.preventDefault()}
        onDrop={(e) => {
          if (!takesFiles || e.dataTransfer.files.length === 0) return;
          e.preventDefault();
          setDropped({ files: [...e.dataTransfer.files], topic: slot });
        }}>{motion.node}
        {current && !empty && <SnsHead title={current.title} meta={t('head.meta', { name: roleName, count: current.turn_count })} menu={<Menu look="dots" align="right" size="disc" label={t('topics.manage', { title: current.title })} items={manageItems(current)} />} />}
        {fresh && replies.length === 0 ? (
          <ChatEmpty onPick={(text) => setDraft({ text, topic: slot })} />
        ) : (
          <div className={styles.msgs} ref={scroller} data-g="messages" role="log" aria-label={t('page.messages')} tabIndex={0} onKeyDown={walkLines}>
            <div>{body}</div>
          </div>
        )}
        {writable && (
          <div className={styles.compose} data-g="composer" data-guide="chat-composer">
            <Composer
              pilot={pilot}
              elsewhere={queueOff}
              modelError={pilot === null ? modelError : null}
              piKey={piKey}
              history={history}
              busy={waiting}
              kernel={pilot === null ? kernel : null}
              kernelError={runtime.data?.info.error}
              failed={failed} sending={sending} notice={notice}
              lookOff={lookOff}
              emotes={emotes}
              canAttach={pilot === null && opensFiles(plugins.personal_agent, runtime.data?.wire.routes.chat.backend)}
              topicId={slot}
              quote={quote} onClearQuote={() => setQuote(null)}
              onSend={(text, o) => {
                // An unread list names no topic, and a line with none would open a new one.
                if (!listFailed) {
                  setAim(null);
                  return actions.send(text, o);
                }
                toast(t('send.listUnread'), { severity: 'danger' });
                return Promise.resolve('kept' as const);
              }}
              onResend={() => failed && void actions.resend(failed.text, failed.options, { conv: failed.conv, character: failed.character, failed: failed.id })}
              onDiscardFailed={() => {
                if (!failed) return;
                dropFailed(failed.id);
                // One being sent again has its files on their way.
                if (failed.options?.scope_id && !sending) releaseScope(failed.options.scope_id);
              }}
              onRestore={() => current && void actions.restore(current)}
              onRecheck={() => void actions.recheck()}
              onStop={stopsRun || stopsSpeech ? onStop : null}
              draft={draft}
              onDraftUsed={() => setDraft(null)}
              dropped={dropped}
              onDroppedUsed={() => setDropped(null)}
            />
          </div>
        )}
      </section>
      <StopConfirm
        open={stopAsk != null}
        target={stopAsk?.title ?? ''}
        resume={!!stopAsk?.task && canContinue(stopAsk.task)}
        onCancel={() => setStopAsk(null)}
        onConfirm={() => {
          setStopAsk(null);
          if (stopAsk) void actions.stop(stopAsk.target, stopAsk.title);
        }}
      />
      <DeleteCard conv={[...list, ...archived].find((c) => c.id === deleting) ?? null} busy={topBusy} onClose={() => setDeleting(null)} onArchive={(c) => void actions.archive(c)} onDelete={(c) => void actions.remove(c)} />
      <SwapCard
        ask={swapAsk && { ...swapAsk, from: charList.find((c) => c.id === present) ?? null }}
        onPick={(yes) => {
          setSwapAsk(null);
          swapAnswer.current?.(yes);
          swapAnswer.current = null;
        }}
      />
    </div>
  );
}
