import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { ActiveRun, Conversation, Question, Task } from '../../domain';
import { canContinue, StopConfirm } from '../../features/task';
import { getBridge } from '../../bridge';
import { appNow } from '../../bridge/clock';
import { CONVERSATIONS_KEY } from '../../data/conversations';
import { useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import { bridgeFailure, codeText } from '../../domain/errorText';
import { canRetry, failedOf, storedFailure } from '../../domain/replyFailure';
import { pronounOf } from '../../i18n';
import { stopSpeech } from '../../shell/desktopOps';
import { toast } from '../../shell/toast';
import { useChatInput } from '../../shell/chatInput';
import { useDevMode } from '../../shell/devMode';
import { usePageParams } from '../../shell/feedback';
import { usePlugins } from '../../shell/plugins';
import { pluginBlock } from '../../shell/switches';
import { Btn, ErrBar, Skel, type MenuItem } from '../../ui';
import { MoreMenu, SnsHead, TimeMark } from '../../ui/game';
import { navigate } from '../../shell/nav';
import { createChatActions, type StopTarget } from './actions';
import { CharTabs } from './CharTabs';
import { ChatApproval } from './ChatApproval';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { ChatReadBanner } from './ChatReadBanner';
import { Composer } from './Composer';
import { DeleteCard, SwapCard, type SwapAsk } from './ConvDialogs';
import { ConvList } from './ConvList';
import { LiveTail } from './LiveTail';
import { Examples, MessageList, timeLine, useOneTabStop, walkLines } from './MessageList';
import { ChatEmpty, useChatMotion } from './motion';
import { RosterEnd } from './RosterEnd';
import { chatStream, runEndLabel } from './stream';
import { kernelState, useCharacters, useChatTasks, useConversations, useConvOwner, usePiKeyMissing, usePresent, useRuntime, useTurns, type ChatCharacter, type ChatTasks } from './useChatData';
import { useChatFeed } from './useChatFeed';
import { useTurnDemo, learnedOf, useTraceRows, useTurnFacts } from './useTurnData';
import styles from './Chat.module.css';
import { newTopic, useSendState } from './useSendState';
import { useStreamScroll } from './useStreamScroll';
import { useTopicOpen } from './useTopicOpen';

/** The topic's role task whose run goes now, a foreground one first: 停止 asks before it stops that run, and a side reply names it. */
function frontTask(data: ChatTasks | undefined, conv: string | null): { task: Task | null; run: ActiveRun | null } {
  const mine = conv == null || !data ? [] : data.tasks.filter((t) => t.conversation_id === conv && t.source === 'role' && data.activeRuns[t.id]);
  const task = mine.find((t) => !t.run_id?.startsWith('bg-')) ?? mine[0] ?? null;
  return { task, run: (task && data?.activeRuns[task.id]) ?? null };
}

const openTrace = (turn: string) => navigate({ page: 'diag', tab: 'turns', turn });

const ENGINE_CHECKED: ReadonlySet<string> = new Set(['pi_connection_missing', 'native_login_required', 'local_runtime_missing']);

export function ChatPage() {
  const { t } = useTranslation(['chat', 'common']);
  const { state, demo, off, live, src } = useTurnDemo();
  const dev = useDevMode();
  const q = usePageParams();
  const qc = useQueryClient();
  const now = appNow();
  const chars = useCharacters();
  const presentQ = usePresent();
  const present = presentQ.data ?? null;
  const [pickedChar, setPickedChar] = useState<string | null>(null);
  const charList = chars.data?.list ?? [];
  const character = pickedChar ?? present ?? chars.data?.shown ?? charList[0]?.id ?? null;
  const who = charList.find((c) => c.id === character);
  const queueOff = character != null && present != null && character !== present ? t('page.notOnDesk', { ta: pronounOf(who?.gender) }) : null;
  const convs = useConversations(character, !off);
  const [picked, setPicked] = useState<string | null>(q.get('conv'));
  // The turn a link points at: it is marked and scrolled to.
  const linked = () => (q.get('turn') ? { turn: q.get('turn')!, conv: q.get('conv') } : null);
  const [aim, setAim] = useState<{ turn: string; conv: string | null } | null>(linked);
  const list = state === 'empty' ? [] : (convs.data?.conversations ?? []);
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
  const turns = useTurns(live ? conv : null);
  const { query: tasksQ, refetch: refetchTasks } = useChatTasks(conv, live);
  const { query: runtime, recheck: recheckRuntime } = useRuntime(live);
  const plugins = usePlugins();
  const lookOff = pluginBlock('screen_reading', plugins)?.reason ?? null;
  const traceRows = useTraceRows(live, src);
  const facts = useTurnFacts(live, src);
  const [stopAsk, setStopAsk] = useState<{ target: StopTarget; task: Task | null; title: string } | null>(null);
  const [deleting, setDeleting] = useState<Conversation | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [swapAsk, setSwapAsk] = useState<(SwapAsk & { settle: (yes: boolean) => void }) | null>(null);
  /** Shows the swap card for `who`; settles with the user's answer. */
  const ask = (who: ChatCharacter, text: string) =>
    new Promise<boolean>((settle) => setSwapAsk({ who, from: charList.find((c) => c.id === present) ?? null, text, settle }));
  const scroller = useRef<HTMLDivElement>(null);
  const motion = useChatMotion(conv);

  /** `newest`: a line ended, which changes only the newest page of turns. */
  const reloadTurns = (newest = false) => {
    if (newest) turns.refetchNewest();
    else turns.refetch();
    void traceRows.refetch();
    void convs.refetch();
  };
  const reloadAll = () => {
    reloadTurns();
    refetchTasks();
  };
  const [shell] = useRuntimeSnapshot();
  const speaking = shell?.avatar.speaking === true;
  const agentd = shell?.processes.agentd;
  const textOnly = plugins.voice && shell?.tts.state === 'off' && shell.tts.reason === 'breeze_model_absent';
  // Backoff and failed last until agentd starts again; a quick restart's lines end with the feed's reset.
  const agentdDown = agentd?.state === 'backoff' || agentd?.state === 'failed' ? agentd : null;
  const feed = useChatFeed(conv, { turns: () => reloadTurns(true), tasks: () => refetchTasks(), reload: reloadAll }, agentdDown != null);

  useEffect(() => {
    setPicked(q.get('conv'));
    setAim(linked());
    setStopAsk(null);
  }, [q, demo]);

  const { task: defaultTask, run: headerRun } = frontTask(tasksQ.data, conv);
  const activeTurn = tasksQ.data?.activeTurn;
  const topBusy = convs.data?.busy ?? false;
  // Requests of this topic still waiting: the stream shows one line that leads to them on the tasks page.
  const waits: Question[] = useMemo(() => (tasksQ.data?.questions ?? []).filter((r) => r.state === 'pending' && r.conversation_id === conv), [tasksQ.data, conv]);
  // A role approval is decided at the stream's end, under the reply that waits for it.
  const asks = waits.filter((r) => r.interaction_kind === 'approval');
  const requests = useMemo(() => waits.filter((r) => r.interaction_kind !== 'approval'), [waits]);
  // A line whose run stopped to ask the user a question is stored as a completed turn with no words too: only a trace
  // that settled completed makes such a turn an empty reply.
  const kept = useMemo(() => turns.messages.filter((m) => !(m.kind === 'ai' && m.state === 'completed' && !m.text.trim() && !m.guide_actions?.length && (!m.turn_id || traceRows.data?.get(m.turn_id)?.turn_state !== 'completed'))), [turns.messages, traceRows.data]);
  const messages = useMemo(() => chatStream(kept, requests, feed.allowedTools), [kept, requests, feed.allowedTools]);
  // A line shows under her no-topic key only until the list names the topic it opened: once that topic is deleted it stays gone.
  const named = useRef(new Set<string>());
  for (const c of [...list, ...archived]) named.current.add(c.id);
  const sentHere = feed.replies.filter((r) => r.conversation_id === slot || (r.opened === slot && !named.current.has(r.conversation_id ?? '')));
  // A command's note is never a turn: it goes once a line sent after it is, or it would sit below that line.
  const replies = sentHere.filter((r, i) => !turns.turnIds.has(r.line_id) && !(r.note != null && sentHere.slice(i + 1).some((x) => turns.turnIds.has(x.line_id))));
  // An ended line whose turn is in, and a note gone with it, never show again; together they leave what shows as it is.
  const gone = sentHere.filter((r) => r.final && !replies.includes(r)).map((r) => r.line_id).join('\n');
  useEffect(() => {
    if (gone !== '') feed.drop(new Set(gone.split('\n')));
  }, [gone]);
  // The foreground line's run from its send reply: with 派发任务与定时任务 off there is no /agent/runs to name it.
  const liveTurn = replies.find((r) => r.run_id != null && !r.final && !r.side);
  const turnRun = activeTurn ?? (liveTurn?.run_id != null ? { run_id: liveTurn.run_id, generation: liveTurn.generation } : null);
  const stopRun = turnRun ?? headerRun;
  const stopTask = stopRun?.run_id === headerRun?.run_id ? defaultTask : null;
  const { selected, kernel } = kernelState(runtime.data);

  const { wire } = turns;
  // A stored failed turn keeps only its state; its reason and the service's text come from agentd's error log.
  const failedTurns = turns.messages.flatMap((m) => (m.kind === 'ai' && m.state === 'failed' && m.turn_id ? [m.turn_id] : []));
  const errorLog = useQuery({ queryKey: ['diag', 'errors'], queryFn: () => getBridge().logs.errors(), enabled: failedTurns.length > 0, placeholderData: (p) => p });
  // The log is read again when the failed turns change; the causes already read stay meanwhile.
  const failedKey = failedTurns.join();
  const readFor = useRef(failedKey);
  useEffect(() => {
    if (readFor.current === failedKey) return;
    readFor.current = failedKey;
    if (failedKey !== '') void qc.invalidateQueries({ queryKey: ['diag', 'errors'], exact: true });
  }, [failedKey]);
  // A line's own failure code outlives its live reply: agentd may write the turn's log record after the turn shows.
  const liveCodes = useRef(new Map<string, string>());
  for (const r of feed.replies) {
    const code = r.final && !r.cancelled && r.error ? failedOf(r).code : null;
    if (code) liveCodes.current.set(r.line_id, code);
  }
  // The model service's own text is raw (addresses, status, JSON): only developer mode shows it.
  const failureOf = (turnId: string) => {
    const live = liveCodes.current.get(turnId);
    const f = (errorLog.data && storedFailure(errorLog.data.records, turnId)) || (live ? { reason: codeText(live)!, code: live, detail: null } : null);
    if (!f && errorLog.isPending) return null;
    const at = history ? -1 : wire.findIndex((w) => w.turn_id === turnId);
    const turn = wire[at];
    // Other sources store her cue as user_text, which he never said.
    const said = turn && (turn.source === 'text' || turn.source === 'voice') ? turn.user_text : undefined;
    // A line already sent again and answered is not offered again.
    const answered = wire.slice(at + 1).some((w) => w.user_text === said && w.state !== 'failed');
    // A reply that came after it shows the engine answers again.
    const helps = canRetry(f?.code, (turn?.started_at ?? 0) * 1000, turn && runtime.data?.wire.mended_at) || (turn != null && wire.slice(at + 1).some((w) => w.state === 'completed'));
    return { reason: f?.reason ?? t('turn.failedUnknown'), code: f?.code ?? null, detail: dev ? (f?.detail ?? null) : null, helps, ...(said && !answered ? { retry: () => void resend.current(said) } : {}) };
  };
  const memsOf = (turnId: string | undefined) => ({ mems: facts.data?.get(turnId ?? ''), learned: src && turnId ? learnedOf(src, turnId) : undefined });

  const { failed, setFailed, dropFailed, notice, setNotice, sending, setSending, draft, setDraft, quote, setQuote, dropped, setDropped, quoteLine, quoteLive } = useSendState(q, demo, conv, character, wire);
  // The refused send the user's last 重新检测 was made for.
  const [rechecked, setRechecked] = useState<typeof failed>(null);
  useStreamScroll(scroller, aim, wire, conv);
  const { hasNextPage, isFetching, isError, isFetchNextPageError, fetchNextPage } = turns.query;
  // A turn further back than the pages read: read on until it is there. A failed read ends it; the banner's retry, or asking for the
  // turn again, goes on. The bubble's link names no topic: its turn is a new one.
  const readFrom = useRef<typeof aim>(null);
  const answering = aim != null && replies.some((r) => r.line_id === aim.turn);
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
    shown: () => convRef.current,
    character,
    present,
    askSwap: (text) => (who ? ask(who, text) : Promise.resolve(false)),
    busy: tasksQ.data?.frontRunning ?? false,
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
    const remove: MenuItem = { kind: 'item', label: t('manage.delete'), hint: c.archived ? undefined : '⌫', danger: true, disabled: topBusy, reason: t('manage.busyDelete'), onSelect: () => setDeleting(c) };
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
  const waiting = topBusy && current != null && !current.active;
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
    { kind: 'item', label: t('tabMenu.switch', { name: c.name }), disabled: c.id === present, reason: t('tabMenu.onDesk', { name: c.name }), onSelect: () => void swapTo(c) },
    { kind: 'item', label: t('tabMenu.memory', { name: c.name }), onSelect: () => navigate({ page: 'memory', view: 'about', owner: c.id }) },
  ];
  const openTopic = useTopicOpen(topBusy, actions.activate, (c) => {
    moves.current += 1;
    setPicked(c.id);
    setAim(null);
  });

  const empty = state === 'empty' || (convs.data != null && list.length === 0);
  const topicShown = current != null && !empty && state == null;
  const stopsRun = topicShown && stopRun != null && conv != null;
  const stopsSpeech = topicShown && speaking;
  const openTask = () => navigate(defaultTask ? { page: 'tasks', sel: defaultTask.id } : { page: 'tasks' });
  const onStop = () => {
    if (stopsSpeech) void stopSpeech();
    if (!stopsRun || !stopRun || !conv) return;
    const ask = { target: { conv, run_id: stopRun.run_id, generation: stopRun.generation, job_id: stopRun.run_id.startsWith('bg-') ? (stopTask?.job_id ?? null) : null }, task: stopTask, title: stopTask?.title ?? current?.title ?? t('page.thisChat') };
    // The reply being generated stops at once; a task or background job asks first.
    if (stopRun === turnRun && !stopRun.run_id.startsWith('bg-')) void actions.stop(ask.target, ask.title);
    else setStopAsk(ask);
  };

  // With the chat route ready, a failed reply's code is out of date for the strip: its own row says why and what to do.
  // A refused send has no such row, so its code stays until the user's own 重新检测 after it reads ready.
  const chatReady = runtime.data?.info.ready === true && runtime.data.wire.routes.chat.ready;
  // agentd's ready reading checks the engine reasons itself, so for those it is enough.
  const sendError = chatReady && (rechecked === failed || (failed?.code != null && ENGINE_CHECKED.has(failed.code))) ? null : failed?.code;
  const lineError = sendError ?? (chatReady ? null : (failed?.code ?? replies.at(-1)?.error ?? traceRows.data?.get(wire.at(-1)?.turn_id ?? '')?.error_code));
  const modelError = (demo === 'nomodel' ? 'no_llm' : null) ?? lineError ?? (selected?.id === 'pi' && runtime.data?.info.error === 'pi_connection_missing' ? 'pi_connection_missing' : null);
  const piKey = usePiKeyMissing(modelError === 'pi_connection_missing' && selected?.id === 'pi', runtime.data?.info.runtimes);

  const roleName = who?.name ?? t('common:nav.operator');
  const runEnd = feed.runEnd ? runEndLabel(feed.runEnd.phase, feed.runEnd.outcome) : null;
  const first = messages.find((m) => 'at' in m);
  const firstAt = first && 'at' in first ? first.at : null;
  const listFailed = convs.isError && !convs.data;
  // No character to read topics of, though both reads are done: an end state with its way out, not a skeleton.
  const noChar = character == null && !chars.isPending && !presentQ.isPending;
  // No topic yet: the input is there with example lines, and the first line opens a topic.
  const fresh = empty && !noChar && (state == null || state === 'empty');
  useOneTabStop(scroller, !(fresh && replies.length === 0));
  const writable = (current != null && state == null && !empty) || fresh || listFailed;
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
      <LiveTail replies={replies} roleName={roleName} headUrl={who?.head} frontTitle={headerRun ? (defaultTask?.title ?? null) : null} incomplete={feed.incomplete && replies.some((r) => !r.final)} runEnd={runEnd} onFront={openTask} onQueue={(t) => void actions.queueSide(t)} queueOff={queueOff} onRetry={(r) => actions.resend(r.said, r.options)} sending={sending} mendedAt={runtime.data?.wire.mended_at} textOnly={textOnly} onQuote={history ? undefined : quoteLive} onOpenTrace={onOpenTrace} />
      {asks.map((q) => <ChatApproval key={q.id} item={q} onDone={refetchTasks} />)}
    </>
  );
  let body;
  if (state === 'loading' || (!noChar && ((convs.isPending && !off) || (live && conv != null && turns.query.isPending && replies.length === 0)))) body = <Skel rows={6} />;
  else if (noChar)
    body = (
      <RosterEnd
        failed={chars.isError}
        detail={bridgeFailure(chars.error).detail}
        onRetry={() => {
          void chars.refetch();
          void presentQ.refetch();
        }}
      />
    );
  else if (listFailed) body = <ErrBar message={t('page.listFailed')} onRetry={() => void convs.refetch()} />;
  else if (empty) body = tail;
  else
    body = (
      <>
        {turns.query.hasNextPage && state == null ? (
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
          roleName={roleName}
          requests={requests}
          roleId={character}
          names={chars.data?.names ?? {}}
          headUrl={who?.head}
          now={now}
          memsOf={memsOf}
          failureOf={failureOf}
          selectedTurn={aim?.turn ?? null}
          textOnly={textOnly && replies.length === 0}
          onQuote={history ? undefined : quoteLine}
          onOpenTrace={onOpenTrace}
          onExample={!history && state == null && replies.length === 0 && turns.query.data != null ? (text) => setDraft({ text, topic: slot }) : undefined}
        />
        {tail}
      </>
    );

  return (
    <div ref={motion.ref} className={styles.root} data-page="chat" data-state={state ?? 'ok'}>
      <PageHeaderSlot tabs={<CharTabs chars={charList} selected={character} present={present} onPick={pickChar} menuFor={tabMenuFor} />} />
      <aside className={styles.list} data-g="list" data-guide="chat-topics">
        {/* A failed list read shows once, in the message area. */}
        {state === 'loading' ? (
          <Skel rows={5} />
        ) : listFailed || noChar ? null : (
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
            onDelete={setDeleting}
          />
        )}
      </aside>
      <section className={styles.thread} aria-label={t('page.messages')} data-g="dialog" onDragOver={(e) => takesFiles && e.dataTransfer.types.includes('Files') && e.preventDefault()}
        onDrop={(e) => {
          if (!takesFiles || e.dataTransfer.files.length === 0) return;
          e.preventDefault();
          setDropped({ files: [...e.dataTransfer.files], topic: slot });
        }}>{motion.node}
        {current && !empty && state == null && <SnsHead title={current.title} meta={t('head.meta', { name: roleName, count: current.turn_count })} menu={<MoreMenu label={t('topics.manage', { title: current.title })} items={manageItems(current)} />} />}
        {convs.data && state !== 'empty' && <ChatReadBanner errors={[convs.error, turns.query.error, tasksQ.error]} disconnected={convs.data.offline} agentd={agentdDown} readAt={convs.dataUpdatedAt} onRetry={reloadAll} />}
        {fresh && replies.length === 0 ? (
          <ChatEmpty>
            <Examples onPick={(text) => setDraft({ text, topic: slot })} />
          </ChatEmpty>
        ) : (
          <div className={styles.msgs} ref={scroller} data-g="messages" role="log" aria-label={t('page.messages')} tabIndex={0} onKeyDown={walkLines}>
            <div>{body}</div>
          </div>
        )}
        {writable && (
          <div className={styles.compose} data-g="composer" data-guide="chat-composer">
            <Composer
              modelError={modelError}
              piKey={piKey}
              history={history}
              busy={waiting}
              kernel={kernel}
              kernelError={runtime.data?.info.error}
              failed={failed} sending={sending} notice={notice}
              lookOff={lookOff}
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
              onDiscardFailed={() => failed && dropFailed(failed.id)}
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
      <DeleteCard conv={deleting} onClose={() => setDeleting(null)} onArchive={(c) => void actions.archive(c)} onDelete={(c) => void actions.remove(c)} />
      <SwapCard
        ask={swapAsk}
        onPick={(yes) => {
          setSwapAsk(null);
          swapAsk?.settle(yes);
        }}
      />
    </div>
  );
}
