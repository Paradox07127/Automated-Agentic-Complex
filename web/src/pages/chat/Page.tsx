import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { Conversation, Question, Task, WireTurn } from '../../domain';
import { resumeOf, StopConfirm } from '../../features/task';
import { getBridge } from '../../bridge';
import { NEXT, storedFailure } from '../../domain/replyFailure';
import { stopSpeech } from '../../shell/desktopOps';
import { useToast } from '../../shell/toast';
import { useDemo } from '../../shell/demo';
import { useDevMode } from '../../shell/devMode';
import { usePageParams } from '../../shell/feedback';
import { Btn, ErrBar, Skel } from '../../ui';
import { emptyLocal, type TasksLocal } from '../tasks/model';
import { navigate } from '../../shell/nav';
import { createChatActions, type StopTarget } from './actions';
import { CharTabs } from './CharTabs';
import { ChatBar } from './ChatBar';
import { ChatReadBanner } from './ChatReadBanner';
import { Composer } from './Composer';
import { DeleteCard, SwapCard } from './ConvDialogs';
import { ConvList, sameDay, whenOf } from './ConvList';
import { DlgHead, type HeadState } from './DlgHead';
import { LiveTail } from './LiveTail';
import { manageItems } from './manage';
import { Examples, MessageList } from './MessageList';
import { ChatEmpty, useChatMotion } from './motion';
import { initialRp, type Rp } from './RightPanel';
import { RosterEnd } from './RosterEnd';
import { chatStream, runEndLabel } from './stream';
import { tabMenu } from './tabMenu';
import { TaskColumn } from './TaskColumn';
import { clock, demoQuery, kernelState, useCharacters, useChatTasks, useConversations, useConvOwner, useLookOff, usePresent, useRuntime, useTurns, type ChatCharacter } from './useChatData';
import { useChatFeed } from './useChatFeed';
import { useChatReceipts, useChatTaskView } from './useChatTaskView';
import { demoSource, learnedOf, useTraceRows, useTurnFacts } from './useTurnData';
import styles from './Chat.module.css';
import { useFold, useSwapAsk } from './useFrame';
import { newTopic, useSendState } from './useSendState';
import { useStreamScroll } from './useStreamScroll';
import { useTopicOpen } from './useTopicOpen';

export function ChatPage() {
  const { t } = useTranslation(['chat', 'common']);
  const { state, demo, still } = useDemo();
  const dev = useDevMode();
  const q = usePageParams();
  const qc = useQueryClient();
  const off = state === 'loading' || state === 'empty';
  const live = !off && state !== 'error';
  const src = demoSource(demo);
  const now = clock();
  const chars = useCharacters();
  const presentQ = usePresent();
  const present = presentQ.data ?? null;
  const [pickedChar, setPickedChar] = useState<string | null>(null);
  const charList = chars.data?.list ?? [];
  const character = pickedChar ?? present ?? chars.data?.shown ?? charList[0]?.id ?? null;
  const who = charList.find((c) => c.id === character);
  const queueOff = character != null && present != null && character !== present ? t('page.notOnDesk') : null;
  const convs = useConversations(character, state === 'error', !off, demoQuery(demo === 'sparse', '&demo=sparse'));
  const [picked, setPicked] = useState<string | null>(q.get('conv'));
  // The turn a link points at: it is marked and scrolled to.
  const [aim, setAim] = useState<string | null>(q.get('turn'));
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
  const { query: runtime, recheck: recheckRuntime } = useRuntime(demo === 'kernel', live);
  const lookOff = useLookOff(live);
  const traceRows = useTraceRows(live, src);
  const facts = useTurnFacts(live, src);
  const [local, setLocal] = useState<TasksLocal>(emptyLocal);
  const [answered, setAnswered] = useState<Record<string, string>>({});
  const [cancelled, setCancelled] = useState<Record<string, boolean>>({});
  const [busyDecide, setBusyDecide] = useState(false);
  const [rp, setRp] = useState<Rp>(() => initialRp(demo));
  const [stopAsk, setStopAsk] = useState<{ target: StopTarget; task: Task | null; title: string } | null>(null);
  const [deleting, setDeleting] = useState<Conversation | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const { folded, toggle, open } = useFold();
  const { swapAsk, ask, answer } = useSwapAsk(charList, present);
  const push = useToast();
  const scroller = useRef<HTMLDivElement>(null);
  const motion = useChatMotion(conv, still);
  const [speaking, setSpeaking] = useState(false);
  useEffect(() => getBridge().avatar.onState((s) => setSpeaking(s.speaking)), []);

  const feed = useChatFeed(conv, {
    turns: () => {
      void turns.query.refetch();
      void traceRows.refetch();
      void convs.refetch();
    },
    tasks: () => refetchTasks(),
    reload: () => {
      void convs.refetch();
      void turns.query.refetch();
      refetchTasks();
      void traceRows.refetch();
    },
  });

  useEffect(() => {
    setPicked(q.get('conv'));
    setAim(q.get('turn'));
    setLocal(emptyLocal());
    setAnswered({});
    setCancelled({});
    setStopAsk(null);
    setRp(initialRp(demo));
  }, [q, demo]);

  const { view, convTasks, task, run, livePlan, headerRun, defaultTask } = useChatTaskView(tasksQ.data, local, conv, feed.plans, rp?.taskId ?? null);
  const activeTurn = tasksQ.data?.activeTurn;
  const receipt = useChatReceipts(tasksQ.data, () => refetchTasks());
  const topBusy = convs.data?.busy ?? false;
  const owner = tasksQ.data?.runConversation ?? {};
  const requests: Question[] = (tasksQ.data?.base.questions ?? []).filter((r) => (r.conversation_id ?? owner[r.run_id ?? '']) === conv);
  const messages = chatStream(turns.messages, convTasks, requests, feed.allowedTools);
  const replies = feed.replies.filter((r) => (r.conversation_id === slot || r.opened === slot) && !turns.turnIds.has(r.line_id));
  // The foreground line's run from its send reply: with 派发任务与定时任务 off there is no /agent/runs to name it.
  const liveTurn = replies.find((r) => r.run_id != null && !r.final && !r.side);
  const turnRun = activeTurn ?? (liveTurn?.run_id != null ? { run_id: liveTurn.run_id, generation: liveTurn.generation } : null);
  const stopRun = turnRun ?? headerRun;
  const stopTask = stopRun?.run_id === headerRun?.run_id ? defaultTask : null;
  const { selected, kernel } = kernelState(runtime.data);
  const findRequest = (id: string) => requests.find((r) => r.id === id);

  const wire: WireTurn[] = [...(turns.query.data?.pages ?? [])].reverse().flatMap((p) => p.turns);
  const rowOf = (turnId: string | null | undefined) => (turnId ? (traceRows.data?.get(turnId) ?? null) : null);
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
  const failureOf = (turnId: string) => {
    const f = errorLog.data && storedFailure(errorLog.data.records, turnId);
    return f ? { reason: f.reason, detail: f.detail, next: NEXT[f.code] ?? null } : null;
  };
  const memsOf = (turnId: string | undefined) => ({ mems: (turnId && facts.data?.get(turnId)) || [], learned: turnId ? learnedOf(src, turnId) : [] });

  const { failed, setFailed, dropFailed, notice, setNotice, sending, setSending, draft, setDraft, quote, setQuote, dropped, setDropped, quoteLine, quoteLive } = useSendState(q, demo, conv, character, wire, replies);
  useStreamScroll(scroller, aim, wire, conv);

  const actions = createChatActions({
    conv: current,
    shown: () => convRef.current,
    character,
    present,
    askSwap: (text) => (who ? ask(who, text) : Promise.resolve(false)),
    task,
    run,
    view,
    busy: tasksQ.data?.frontRunning ?? false,
    setLocal,
    setAnswered,
    setCancelled,
    setFailed,
    dropFailed,
    setSending,
    setBusyDecide,
    setNotice,
    select: setPicked,
    editTitle: (id) => {
      open();
      setRenaming(id);
    },
    addReply: feed.add,
    settleReply: feed.settle,
    reload: {
      list: () => qc.invalidateQueries({ queryKey: ['chat-convs'] }),
      turns: () => void turns.query.refetch(),
      tasks: () => refetchTasks(),
      present: () => void presentQ.refetch(),
      runtime: async (refresh?: boolean) => (refresh ? recheckRuntime() : (await runtime.refetch()).data),
    },
    push,
    failSend: demo === 'sendfail',
  });

  const manage = (c: Conversation) =>
    manageItems(c, topBusy, { restore: () => void actions.restore(c), pin: () => void actions.pin(c), archive: () => void actions.archive(c), rename: () => setRenaming(c.id), remove: () => setDeleting(c) });

  const pickChar = (id: string) => {
    setPickedChar(id);
    setPicked(null);
    setAim(null);
    setRp(null);
    setRenaming(null);
  };
  const working = topBusy || (tasksQ.data?.frontRunning ?? false);
  // agentd makes no topic active while she works, and a line needs its topic active.
  const waiting = topBusy && current != null && !current.active;
  const tabMenuFor = (c: ChatCharacter) =>
    tabMenu(c, present, working, () => {
      pickChar(c.id);
      void actions.newConversation(c.id);
    }, () => void ask(c, '').then((yes) => { if (yes) void actions.swap(c.id, c.name); }));
  const openTopic = useTopicOpen(topBusy, actions.activate, (c) => {
    setPicked(c.id);
    setAim(null);
    setRp(null);
  });

  const headState: HeadState = speaking ? 'speaking' : requests.some((r) => !answered[r.id] && !cancelled[r.id]) ? 'waiting' : turnRun != null || headerRun != null ? 'thinking' : 'idle';
  const deliveries = task && view ? view.deliveries.filter((d) => d.task_id === task.id) : [];
  const delivery = [...deliveries].sort((a, b) => b.version - a.version)[0] ?? null;
  const canTask = task != null && view != null && state == null;
  const empty = state === 'empty' || (convs.data != null && list.length === 0);
  const topicShown = current != null && !empty && state == null;
  const stopsRun = topicShown && stopRun != null && conv != null;
  const stopsSpeech = topicShown && speaking;
  const openTask = (taskId?: string) => {
    const id = taskId ?? defaultTask?.id;
    if (id) setRp({ taskId: id });
  };

  const retryLoad = () => {
    void convs.refetch();
    void turns.query.refetch();
    refetchTasks();
  };
  const modelError = (demo === 'nomodel' ? 'no_llm' : null) ?? failed?.code ?? replies.at(-1)?.error ?? rowOf(wire.at(-1)?.turn_id)?.error_code ?? (selected?.id === 'pi' && runtime.data?.info.error === 'pi_connection_missing' ? 'pi_connection_missing' : null);

  const roleName = who?.name ?? t('common:nav.operator');
  const headUrl = who?.head ? { headUrl: who.head } : {};
  const runEnd = feed.runEnd ? runEndLabel(feed.runEnd.phase, feed.runEnd.outcome) : null;
  const first = messages.find((m) => 'at' in m);
  const firstAt = first && 'at' in first ? first.at : null;
  const listFailed = convs.isError && !convs.data;
  // No character to read topics of, though both reads are done: an end state with its way out, not a skeleton.
  const noChar = character == null && !chars.isPending && !presentQ.isPending;
  // No topic yet: the input is there with example lines, and the first line opens a topic.
  const fresh = empty && !noChar && (state == null || state === 'empty');
  const writable = (current != null && state == null && !empty) || fresh || listFailed;
  // Only a thread that shows a writable input takes files; elsewhere a drop is left alone.
  const takesFiles = writable && !history;
  const tail = <LiveTail replies={replies} roleName={roleName} {...headUrl} frontTitle={headerRun ? (defaultTask?.title ?? null) : null} incomplete={feed.incomplete && replies.some((r) => !r.final)} runEnd={runEnd} onFront={openTask} onQueue={(t) => void actions.queueSide(t)} queueOff={queueOff} onRetry={(r) => void actions.resend(r.said, r.options)} {...(history ? {} : { onQuote: quoteLive })} {...(dev ? { onOpenTrace: (turn: string) => navigate({ page: 'diag', tab: 'turns', turn }) } : {})} />;
  let body;
  if (state === 'loading' || (!noChar && ((convs.isPending && !off) || (live && conv != null && turns.query.isPending && replies.length === 0)))) body = <Skel rows={6} />;
  else if (noChar)
    body = (
      <RosterEnd
        failed={chars.isError}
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
          firstAt != null && <div className={styles.older}>{sameDay(firstAt, now) ? t('stream.todayAt', { time: whenOf(firstAt, now) }) : whenOf(firstAt, now)}</div>
        )}
        <MessageList
          messages={messages}
          view={view}
          frontRun={headerRun}
          roleName={roleName}
          requests={requests}
          roleId={character}
          names={chars.data?.names ?? {}}
          {...headUrl}
          now={now}
          answered={answered}
          cancelled={cancelled}
          stopped={local.stopped}
          frontTitle={headerRun ? (defaultTask?.title ?? null) : null}
          memsOf={memsOf}
          failureOf={failureOf}
          openTaskId={rp != null ? (task?.id ?? null) : null}
          onOpenDrawer={openTask}
          onReceipt={receipt}
          onAnswer={(id, a) => {
            const r = findRequest(id);
            return r ? actions.answer(r, a) : undefined;
          }}
          onCancelQuestion={(id) => {
            const r = findRequest(id);
            if (r) void actions.dismiss(r);
          }}
          onQueueSide={(t) => void actions.queueSide(t)} queueOff={queueOff}
          selectedTurn={aim}
          {...(history ? {} : { onQuote: quoteLine })}
          {...(dev ? { onOpenTrace: (turn: string) => navigate({ page: 'diag', tab: 'turns', turn }) } : {})}
          {...(!history && state == null && replies.length === 0 && turns.query.data != null ? { onExample: (text: string) => setDraft({ text, topic: slot }) } : {})}
        />
        {tail}
      </>
    );

  const right =
    rp && current && !empty && canTask && task && view ? (
      <TaskColumn
        task={task}
        view={view}
        now={now}
        delivery={delivery}
        deliveries={deliveries}
        activeRun={run}
        livePlan={livePlan != null}
        demo={demo}
        kernelName={selected?.name}
        busy={busyDecide}
        onClose={() => setRp(null)}
        onAction={(a) => void actions.onDrawer(a)}
        onReceipt={receipt}
      />
    ) : null;

  return (
    <div ref={motion.ref} className={styles.root} data-page="chat" data-state={state ?? 'ok'} data-demo={demo ?? undefined} data-rp={right ? '' : undefined} data-fold={folded || undefined}>
      <ChatBar
        tabs={<CharTabs chars={charList} selected={character} present={present} onPick={pickChar} menuFor={tabMenuFor} />}
        {...(stopsRun || stopsSpeech
          ? {
              onStop: () => {
                if (stopsSpeech) void stopSpeech();
                if (!stopsRun || !stopRun || !conv) return;
                const ask = { target: { conv, run_id: stopRun.run_id, generation: stopRun.generation, job_id: stopRun.run_id.startsWith('bg-') ? (stopTask?.job_id ?? null) : null }, task: stopTask, title: stopTask?.title ?? current?.title ?? t('page.thisChat') };
                // The reply being generated stops at once; a task or background job asks first.
                if (stopRun === turnRun && !stopRun.run_id.startsWith('bg-')) void actions.stop(ask.target, ask.title);
                else setStopAsk(ask);
              },
            }
          : {})}
      />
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
            folded={folded}
            onFold={toggle}
            onSelect={openTopic}
            onNew={() => void actions.newConversation()}
            manageItems={manage}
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
        {current && !empty && state == null && <DlgHead title={current.title} state={headState} menu={manage(current)} />}
        {convs.data && state !== 'empty' && <ChatReadBanner errors={[convs.error, turns.query.error, tasksQ.error]} disconnected={convs.data.offline} readAt={convs.dataUpdatedAt} onRetry={retryLoad} />}
        {fresh && replies.length === 0 ? (
          <ChatEmpty still={still}>
            <Examples onPick={(text) => setDraft({ text, topic: slot })} />
          </ChatEmpty>
        ) : (
          <div className={styles.msgs} ref={scroller} data-g="messages">
            <div>{body}</div>
          </div>
        )}
        {writable && (
          <div className={styles.compose} data-g="composer" data-guide="chat-composer">
            <Composer
              roleName={roleName} modelError={modelError}
              history={history}
              busy={waiting}
              sideHint={(tasksQ.data?.frontRunning ?? false) && !right && !waiting}
              quietSend={right != null}
              kernel={kernel}
              failed={failed} sending={sending} notice={notice}
              lookOff={lookOff.data ?? null}
              topicId={slot}
              quote={quote} onClearQuote={() => setQuote(null)}
              onSend={(t, o) => actions.send(t, o)}
              onResend={() => failed && void actions.resend(failed.text, failed.options, { conv: failed.conv, character: failed.character, failed: failed.id })}
              onDiscardFailed={() => failed && dropFailed(failed.id)}
              onRestore={() => current && void actions.restore(current)}
              onRecheck={() => void actions.recheck()}
              draft={draft}
              onDraftUsed={() => setDraft(null)}
              dropped={dropped}
              onDroppedUsed={() => setDropped(null)}
            />
          </div>
        )}
      </section>
      {right}
      <StopConfirm
        open={stopAsk != null}
        target={stopAsk?.title ?? ''}
        resume={resumeOf(stopAsk?.task ? [stopAsk.task] : [])}
        onCancel={() => setStopAsk(null)}
        onConfirm={() => {
          setStopAsk(null);
          if (stopAsk) void actions.stop(stopAsk.target, stopAsk.title);
        }}
      />
      <DeleteCard conv={deleting} onClose={() => setDeleting(null)} onArchive={(c) => void actions.archive(c)} onDelete={(c) => void actions.remove(c)} />
      <SwapCard ask={swapAsk} onPick={answer} />
    </div>
  );
}
