from contextlib import ExitStack
import logging
import secrets
import threading
import time

from infra import plugins
from infra.loop_failures import LoopFailures
from infra.store import truncate_owed
from brain.language import SUPPORTED, localized
from character import work_report
from character.moment import OWN, RESULT, TIMED
from character_agent.services.observation import expire as expire_observations
from character_agent.services.work import coding_session
from daemon.error_record import WINDOW_S
from daemon.lifecycle import derived_stores
from daemon.line import TEXT_HOLD_MAX_MS, TEXT_HOLD_MS
from observation.privacy import saved_value
from observation.summary import Summarizer
from observation.timeline import KEEP_S
from observation.user_now import ABSENT
from personal.commitments import awaited
from sessions.dispatch import HEADLINES as NOT_STARTED
from sessions.registry import APPS
from traces.trace_store import new_trace_id
from voice.providers.base import ENGINE_INFO
from voice.speech import TEXT_LANGUAGES

LOG = logging.getLogger(__name__)
# a step's failure must not stop the loop or the announcement that ran it
FAILURES = LoopFailures(LOG)
ANNOUNCE_TTL = 15.0  # seconds what she wants to say waits in its slot for speech to end; a result waits on
CARD_TELLS = ("dnd", "meeting", "fullscreen")  # the user is there and sees the card
TERMINAL = frozenset({"dispatch_done", "dispatch_failed", "session_failed", "task_expired",
                      "task_interrupted", "reminder_set", "reminder_due", "reminder_missed"})
ANSWER_AFTER = 3.0  # seconds she is free before a waiting answer goes on: that the user speaks is reported up to 2 s late
REPORT_RETRY = 30.0  # seconds
EXPIRE_EVERY = 60.0  # seconds
REPORTED = ("dispatch_done", "dispatch_failed", "task_interrupted")
RESTARTED = ("shutdown", "process_restarted")  # why a job was cut off, which the user did not ask for
HEADLINES = {
    'zh-Hans': {'task_expired': '「{title}」尚未开始即已过期', 'task_interrupted': '「{title}」因为应用重启停在了半路，和我说一声就接着做',
                'work_done': '「{title}」做完了，结果在任务页', 'work_failed': '「{title}」没有做成，原因在任务页',
                'missed_wait': '未触发的提醒：{text}（等待 {awaited} 超过 24 小时）', 'missed_time': '未触发的提醒：{text}（原定时间：{time}）',
                'due': '日程提醒：{items}', 'separator': '；',
                'missed_approval': '没等到你的批准：{agent} 想做「{what}」。它已在自己的窗口里问你',
                'missed_reminder': '没等到你的批准：{agent} 想加提醒「{what}」。提醒没有添加',
                'missed_memory': '没等到你的批准：{agent} 想让我记住「{what}」。这一条没有记下'},
    'en': {'task_expired': '"{title}" expired before it started', 'task_interrupted': '"{title}" stopped halfway when the app restarted; tell me and I go on with it',
           'work_done': '"{title}" is done; the result is on the Tasks page', 'work_failed': '"{title}" did not work out; the reason is on the Tasks page',
           'missed_wait': 'Missed reminder: {text} (gave up after waiting 24 hours for {awaited})',
           'missed_time': 'Missed reminder: {text} (was set for {time})',
           'due': 'Reminder: {items}', 'separator': '; ',
           'missed_approval': 'You did not answer in time: {agent} wants to do "{what}". It now asks in its own window',
           'missed_reminder': 'You did not answer in time: {agent} wanted to add the reminder "{what}". It was not added',
           'missed_memory': 'You did not answer in time: {agent} wanted me to remember "{what}". It was not kept'},
    'ja': {'task_expired': '「{title}」は始まる前に期限切れになりました', 'task_interrupted': '「{title}」はアプリの再起動で途中で止まりました。言ってくれれば続けます',
           'work_done': '「{title}」が終わりました。結果はタスクのページにあります', 'work_failed': '「{title}」はうまくいきませんでした。理由はタスクのページにあります',
           'missed_wait': 'リマインダーを逃しました：{text}（24 時間待っても条件を満たしませんでした：{awaited}）',
           'missed_time': 'リマインダーを逃しました：{text}（予定 {time}）',
           'due': 'リマインダーです：{items}', 'separator': '、',
           'missed_approval': '承認がないまま時間切れ：{agent} の「{what}」。{agent} 自身の画面で確認しています',
           'missed_reminder': '承認がないまま時間切れ：{agent} のリマインダー「{what}」。追加していません',
           'missed_memory': '承認がないまま時間切れ：{agent} が覚えてほしいと提案した「{what}」。覚えていません'}}


class AnnounceMixin:
    _schedules = None
    _reports_marker = None
    _timeline_due = 0.0  # clock time when a record of the timeline no feature has open reaches its time limit; inf: it has none
    _reports_retry_at = 0.0  # time.monotonic() when what is still untold is tried again; inf: nothing is

    def reply_language_now(self):
        """The one "auto" pinned included; None under "harness" or without a character agent."""
        agent = self.character_agent
        return None if agent is None else agent.reply_language.current(agent.settings.snapshot()['reply_language'])

    def reply_language_fixed(self):
        """The one the setting names; None when it follows the user, under "harness" or without a character agent."""
        agent = self.character_agent
        setting = None if agent is None else agent.settings.snapshot()['reply_language']
        return setting if setting in SUPPORTED else None

    def listen_language_now(self):
        """The language to recognize the user's speech in; None as in reply_language_now."""
        agent = self.character_agent
        return None if agent is None else agent.reply_language.listening(agent.settings.snapshot()['reply_language'])

    def word_language(self):
        """The language of the ready-made texts she says."""
        return self.reply_language_now() or self.ui_language

    def _speaks(self, language):
        """Whether her voice's engine reads language (zh, en, ja; None: the voice's own) aloud."""
        languages = ENGINE_INFO[self.speech.engine.provider].languages
        return languages is None or (language or self.speech.language) in languages

    def _headlines(self):
        return localized(HEADLINES, self.word_language())

    def expire_stored(self, now):
        """What was seen and typed goes at its time limit, whichever features are on now."""
        for name in ("timeline", "coding", "summaries", "tally"):
            store = getattr(self, name)
            if store is not None:
                with FAILURES(name + ".expire"):
                    store.expire(now)
        if self.activity_db is not None:
            with FAILURES("observations.expire"):
                expire_observations(self.activity_db, now)
        if self.timeline is None and self.state_dir is not None and now >= self._timeline_due:
            with FAILURES("timeline.expire"), ExitStack() as dormant:
                timeline = derived_stores(dormant, self.state_dir, self.errors, self.tally)[1]
                if timeline is not None:
                    timeline.expire(now)
                oldest = timeline and timeline.oldest()
                self._timeline_due = float("inf") if oldest is None else oldest + KEEP_S

    def _tick_loop(self, interval):
        second = expiry = errors = 0.0  # time.monotonic() when each is due
        summaries = self.summarizer = Summarizer(self) if plugins.on("screen_awareness") else None
        while not self._stopped.wait(interval if self.avatar["visible"] or self._announce_slots else 2 * interval):
            now, controller = time.monotonic(), self.character_agent
            if now >= second:
                second = now + 1.0
                self.quiet_tick()
                with FAILURES("answer_due"):
                    self._answer_due(now)
                self.sync_privacy()  # each second: a lost notification would leave a revoked permission in force
                if self.sessions is not None:
                    self.sessions.reap()
                if self._diag_clients:
                    with FAILURES("diag_check"):
                        self._diag_check()
                with FAILURES("commitments_due"):
                    if self._commitments_waiting():
                        self._commitments_due()
                with FAILURES("schedules_due"):
                    marker = self._schedules_waiting() if plugins.on("personal_agent") else None
                    if marker is not None:
                        self._schedules_due(marker)
                with FAILURES("greet_day"):
                    self.greet_day()
                if self.thoughts is not None:
                    with FAILURES("thoughts.tick"):
                        self.thoughts.tick()
                if now >= expiry:
                    expiry = now + EXPIRE_EVERY
                    truncate_owed()
                    self.expire_stored(self.clock())
                if now >= errors:
                    errors = now + WINDOW_S
                    with FAILURES("errors.flush"):
                        self.errors.flush()
                if summaries is not None:
                    with FAILURES("summaries.tick"):
                        summaries.tick()
                if self.desk is not None:
                    with FAILURES("desk.tick"):
                        self.desk.tick()
                with FAILURES("motion_package"):
                    self._motion_package_due()
                self._focus_due()
            if controller is not None:
                controller.refresh_presentation()
            else:
                self.registry.set_role_focus(None, generation=self.turn_generation)
            if self.signals is not None:
                self.signals.tick(self.clock())
            self.registry.tick()
            if summaries is not None and self.capture is not None and not self.screen_paused():
                self.capture.tick(away=self.user_now.snapshot()["presence"] in ABSENT)
            if self._gift_pending is not None:
                self._gift_due()
            if self._announce_slots or self._ended:
                self._announce_due()
            if self.trace is not None:
                with FAILURES("trace.flush"):
                    self.trace.flush()
        if self.trace is not None:
            self.trace.store_at_once()

    def schedules_store(self):
        if self.memory is None:
            return None
        store = self._schedules
        if store is None or store.db is not self.memory.db or store.lock is not self.memory.lock:
            from personal.schedules import Schedules
            store = self._schedules = Schedules(self.memory.db, lock=self.memory.lock, clock=lambda: self.clock())
        return store

    def _commitments_waiting(self):
        commitments = self.commitments
        return commitments is not None and (bool(self.broker.pending())
                                            or commitments.next_due() <= commitments.clock()
                                            or bool(self._later) and not self.spatial.dancing())

    def _schedules_waiting(self):
        """None when _schedules_due has nothing to do, else the marker to pass it."""
        controller, store = self.character_agent, self.schedules_store()
        if controller is None or controller.jobs is None or store is None:
            return None
        marker = (controller, controller.jobs.store, controller.jobs.store.revision, store,
                  store.revision)
        if store.next_due() <= store.clock() or marker != self._reports_marker \
                or time.monotonic() >= self._reports_retry_at and not self._must_wait():
            return marker
        return None

    def schedule_context(self, conversation_id, scope_id):
        """The character of conversation_id, None for an unbound schedule."""
        conversation = None
        if conversation_id is not None:
            conversation = isinstance(conversation_id, str) \
                and self.history.conversations.get(conversation_id)
            if not conversation:
                raise ValueError('schedule_conversation_unavailable')
        if scope_id is not None:
            workspace = self.character_agent and self.character_agent.workspace
            if not isinstance(scope_id, str) or not scope_id:
                raise ValueError('invalid_schedule')
            if workspace is None:
                raise ValueError('scope_unavailable')
            workspace.validate_scope(scope_id)
        return conversation and conversation['character_id']

    def _submit_schedule(self, store, run, *, manual=False):
        item = run['schedule']
        controller = self.character_agent

        def current():
            saved = store.get(item['schedule_id'])
            return not self.closing and self.character_agent is controller \
                and saved is not None and (manual or saved['enabled']) \
                and all(saved[key] == item[key] for key in ('instruction', 'trigger', 'conversation_id', 'scope_id'))

        try:
            if controller is None or not current():
                raise ValueError('schedule_unavailable')
            character_id = self.schedule_context(item['conversation_id'], item['scope_id'])
            job = controller.submit_job(item['title'], item['instruction'], item['instruction'],
                                        scope_id=item['scope_id'], character_id=character_id,
                                        conversation_id=item['conversation_id'], valid=current)
            store.submitted(run, job['job_id'])
            return job
        except Exception as exc:
            from daemon.tracing import trace_error
            error = (trace_error(getattr(exc, 'code', str(exc))) if isinstance(exc, ValueError) else None) or 'schedule_unavailable'
            store.submitted(run, error=error, halt=error in (
                'scope_expired', 'scope_revoked', 'scope_changed', 'unknown_scope', 'schedule_conversation_unavailable'))
            raise

    def _schedules_due(self, marker):
        store = self.schedules_store()
        if self.closing:
            return
        runs = store.due() if store.next_due() <= store.clock() else ()
        for run in runs:
            with FAILURES("submit_schedule"):
                self._submit_schedule(store, run)
        # before the reports: a claimed line that ends unvoiced meanwhile clears it (_report_unvoiced)
        self._reports_marker, self._reports_retry_at = marker, float("inf")
        untold = [work for work in self._ended_work() if not self._tell_work(work)]
        if untold:
            self._reports_retry_at = 0.0 if self._must_wait() else time.monotonic() + REPORT_RETRY

    def _schedules_session_done(self, announcement):
        if self.closing:
            return
        store = self.schedules_store()
        if store is None:
            return
        session_id = announcement.get('session_id')
        session = self.sessions.sessions.get(session_id) if self.sessions is not None else None
        task = self.tasks.get(self._origin(announcement)) if self._origin(announcement) else None
        target = getattr(session, 'target', None) or (task or {}).get('target')
        if target not in ('claude', 'codex'):
            return
        event_key = [session_id, self._origin(announcement), announcement.get('ts'), announcement['kind']]
        for run in store.fire(target, announcement.get('project'), event_key):
            with FAILURES("submit_schedule_on_session"):
                self._submit_schedule(store, run)

    @staticmethod
    def _handed_over(task):
        """Whether she handed this task to a coding engine, and so tells its end."""
        return task is not None and (task["requested_by"] or {}).get("kind") == "agent" and plugins.on("personal_agent")

    def _ended_work(self):
        """The work she handed over that ended and nobody told, oldest first."""
        agent, cutoff, ended = self.character_agent, float(self.memory.setting("results_told_from")), []
        for job in agent.jobs.store.results_since(cutoff, limit=-1, states=("succeeded", "failed", "interrupted")):
            payload, result = job["payload"] or {}, job["result"] or {}
            if job["run_id"] in payload.get("unsaid", ()):
                result = {**result, "reply": None, "unsaid": True}  # it may repeat words since taken back
            if job["title"] and (job["state"] != "interrupted" or result.get("reason") in RESTARTED):
                ended.append({"key": job["run_id"], "run_id": job["run_id"], "at": job["updated_at"], "state": job["state"],
                              "id": "job:" + job["job_id"], "title": job["title"], "by": "you, in the background",
                              "character_id": payload.get("character_id"), "conversation_id": job["conversation_id"],
                              "source_run_id": payload.get("source_run_id"), "asked": payload.get("user_request"),
                              "reply": result.get("reply") or result.get("error") or "", "unsaid": "unsaid" in result})
        for task in self.tasks.ended_since(cutoff):
            if self._handed_over(task) and (task["state"] != "interrupted" or not (task["result"] or {}).get("reason")):
                asked = task["requested_by"]
                # One key for each end: a task the user sent a note to ends again.
                ended.append({"key": f"{task['task_id']}-{round(task['updated_at'] * 1000)}", "run_id": None,
                              "at": task["updated_at"], "state": task["state"], "id": "task:" + task["task_id"],
                              "title": task["title"], "by": APPS.get(task["target"], task["target"]), "asked": None,
                              "character_id": asked.get("character_id"), "conversation_id": asked.get("conversation_id"),
                              "source_run_id": asked.get("run_id"), "session_id": task["session_id"],
                              "engine": task["target"], "cwd": task["cwd"], "reason": (task["result"] or {}).get("reason")})
        return [work for work in sorted(ended, key=lambda work: work["at"]) if not agent.deliveries.was_told(work["key"])]

    def _tell_work(self, work):
        """Work that ended is told once, in its own conversation, by the character it was handed to. False: a later tick tells it."""
        agent, conversations = self.character_agent, self.history.conversations
        key, conversation_id = "report-" + work["key"], work["conversation_id"]
        if key in self._reported_tasks or conversation_id and not conversations.exists(conversation_id):
            return True  # being told, or work that outlived the history the user deleted
        delivery = work["run_id"] and agent.deliveries.produce(work["run_id"])
        if delivery and delivery["redacted"]:
            return True
        if work["state"] == "succeeded" and work["run_id"] and not delivery:
            return False
        words = {"succeeded": "work_done", "failed": "work_failed", "interrupted": "task_interrupted"}[work["state"]]
        plain = self._headlines()[words].format(title=work["title"])
        told = lambda: agent.deliveries.told(work["key"])  # noqa: E731
        if work["character_id"] != self.character:
            self._write_report(key, plain, work)
            told()
            return True
        if self._must_wait():
            return False
        coding = work["run_id"] is None

        def may_share():
            return not coding or self.consent.snapshot()[0]["agent_sessions"] and not coding_session(self, work, work["cwd"])[1]
        _, epoch = self.sync_privacy()
        shared = may_share()

        def recheck():
            _, current_epoch = self.sync_privacy()
            return current_epoch == epoch and work["character_id"] == self.character and self.character_agent is agent \
                and not self.closing and (not shared or may_share()) \
                and (conversation_id is None or conversations.exists(conversation_id)) \
                and not self.gate.moment(RESULT).waits

        instruction = material = None
        if shared:
            turn = conversation_id and work["source_run_id"] and conversations.turn(conversation_id, work["source_run_id"], model=True)
            if not coding:
                reply = delivery and not work["unsaid"] and delivery["summary"] or work["reply"]
            elif work["reason"] == "not_started":
                reply = localized(NOT_STARTED, self.word_language())[1]
            else:
                reply = self.sessions and self.sessions.last_text(work["session_id"])
            instruction, material = work_report.build({**work, "handoff": turn and turn["reply"], "reply": reply or "",
                                                       "artifacts": delivery["artifacts"] if delivery else []}, self.user_title())
        with self._announce_lock:
            self._reported_tasks.add(key)  # reserve before claim_line can start its thread
        claimed = False
        try:
            # One that was cut off has a run of that id already.
            line_id = key if agent.store.get(key) is None else f"{key}-{secrets.token_hex(3)}"
            claimed = self.claim_line(line_id, instruction or plain, recheck, material=material, conversation_id=conversation_id,
                                      reason={"code": "work_report", "work_id": work["id"], "kind": work["state"]},
                                      resume_run_id=work["run_id"], on_voiced=told, plain=plain,
                                      scripted=None if shared else ("work_report", plain))
        finally:
            if not claimed:
                with self._announce_lock:
                    self._reported_tasks.discard(key)
        return claimed

    def _write_report(self, key, plain, work):
        """The line of a character who is not here: recorded, not said by the one who is."""
        now = time.time()
        with self._write_lock:
            self.history.record(turn_id=key, source="proactive", character_id=work["character_id"], persona_revision=None,
                                user_text="", reply=plain, state="completed", started_at=now,
                                conversation_id=work["conversation_id"])
        self.feed.publish("conversation", {"action": "settled", "conversation_id": work["conversation_id"]})

    def _must_wait(self):
        """Whether a result waits: she or the user is talking, the user is away or watches a film, she dances, or another character comes."""
        return self._occupied() or self._switching or self.spatial.dancing() or self.gate.moment(RESULT).waits

    def _occupied(self):
        return self.live.active() or self.busy() or bool(self._live_lines)

    def _announces_aloud(self, level=RESULT):
        return self.speech is not None and not self._text_only("announce") and not self.closing \
            and self.gate.moment(level).voice

    def between_lines(self):
        """Nothing of hers runs or is still heard, no collaboration or dance is on, and the user does not speak."""
        return not (self.closing or self._occupied() or self.spatial.dancing()
                    or self.user_now.snapshot()["flags"]["user_speaking"])

    def _answer_due(self, now):
        agent = self.character_agent
        if agent is None or not self.between_lines():
            self._free_since = None
        elif self._free_since is None:
            self._free_since = now
        elif now - self._free_since >= ANSWER_AFTER and agent.interactions.held():
            self._free_since = now
            threading.Thread(target=agent.continue_waiting, daemon=True).start()

    def _announce_due(self):
        with self._announce_lock:
            now = self.clock()
            for key in [key for key, (at, *_, level) in self._announce_slots.items() if level == OWN and now - at >= ANNOUNCE_TTL]:
                del self._announce_slots[key]
            for key in [key for key, at in self._ended.items() if now - at >= ANNOUNCE_TTL]:
                del self._ended[key]
            if not self._announces_aloud():
                self._announce_slots.clear()  # their cards tell them
                return
            if not self._announce_slots or self._switching or self.speech.busy() \
                    or self.spatial.dancing() or self.live.active():
                return
            key, (_, seq, headline, kind, level) = next(iter(self._announce_slots.items()))
            refused = self.gate.check(kind, level)
            if refused == "user_speaking":
                return
            del self._announce_slots[key]
            if refused is None and self._announces_aloud(level):
                self._voice_announcement(seq, headline, kind)

    def approval_missed(self, request, line):
        """A card of another program ended unanswered: a row in the messages says so, silently."""
        what = " ".join(self.egress.without_keys(request.tool_summary or request.tool_name or "").split())
        self.inbox.notice(f"approval-{request.request_id}", self._headlines()[line].format(
            agent=APPS.get(request.source, request.source), what=what if len(what) <= 80 else what[:79] + "…"))

    def _user_took_over(self):
        """The user speaks or writes to her: what she wanted to say goes, a result is said after her answer."""
        with self._announce_lock:
            self._announce_slots = {key: slot for key, slot in self._announce_slots.items() if slot[-1] != OWN}

    def announce(self, announcement):
        """True when it is said, now or when she is free, or its card alone tells it."""
        kind, level = announcement["kind"], announcement["level"]
        later = None  # why a due reminder waits for _say_later
        if level == TIMED and not announcement.get("silent") and self._announces_aloud():
            refused = self.gate.check(kind, level)
            if refused in (None, "user_speaking"):
                later = "dancing" if self.spatial.dancing() else refused
        if announcement.get("silent"):
            speak, reason = False, None
        elif later is not None:
            speak, reason = False, later
            self.gate.report(kind, level, reason)
        else:
            speak, reason = self.gate.admit(kind, level)
        terminal = announcement["kind"] in TERMINAL
        origin = self._origin(announcement)
        with self._decision_lock:
            decided = self._decision_traces.get(origin)
        item = self.feed.publish("announce", {**announcement, "origin": origin, "speak": speak, "gate": reason,
                                              "state": "terminal" if terminal else "progress",
                                              "trace_id": decided["trace_id"] if decided else None})
        if self.behavior is not None and announcement["kind"] in ("dispatch_done", "dispatch_failed", "session_failed"):
            self.behavior.event(announcement["kind"])
        if announcement["kind"] in ("dispatch_done", "dispatch_failed"):
            self._dispatch_finished(announcement)
        if announcement['kind'] in ('dispatch_done', 'session_failed'):
            with FAILURES("schedules_session_done"):
                self._schedules_session_done(announcement)
        if speak and announcement["kind"] == "focus_done":
            with self._switch_lock:
                if not self._occupied() \
                        and self.start_line(f"announce-{item['seq']}", "The focus session ended; its recap was told.",
                                            source="announce", scripted=("focus_done", announcement["headline"])) is not False:
                    return True
        if kind in REPORTED and self._handed_over(self.tasks.get(origin)):
            self._reports_marker = None  # she tells it herself (_tell_work)
            return True
        waits = reason == "user_speaking" and level == RESULT
        if not (speak or waits) or not self._announces_aloud(level):
            if speak and not self.closing:
                self._text_announcement(item["seq"], announcement["headline"], kind)
            if later is not None:
                self._later = (*self._later, (item["seq"], announcement["commitment_revisions"]))
            return announcement.get("silent", False) or reason in CARD_TELLS
        session_id = announcement.get("session_id")
        if session_id and self.sessions is not None:
            session_id = self.sessions.own_id(session_id)
        key = session_id or announcement.get("project") or kind
        with self._announce_lock:
            now = self.clock()
            ended = self._ended.get(key)
            if not terminal and ended is not None and now - ended < ANNOUNCE_TTL:
                return
            if terminal:
                self._ended[key] = now
            self._announce_slots.pop(key, None)
            if waits or self.spatial.dancing() or self._switching \
                    or level != TIMED and (self.speech.busy() or self.live.active()):
                self._announce_slots[key] = (now, item["seq"], announcement["headline"], kind, level)
            else:
                self._voice_announcement(item["seq"], announcement["headline"], kind)
        return True

    def _voice_announcement(self, seq, headline, kind):
        """The utterance that says it; None when it stays text."""
        language = TEXT_LANGUAGES[self.word_language()]
        if not self.voice.voiced() or not self._speaks(language):
            return self._text_announcement(seq, headline, kind)
        utterance = self._begin_utterance(f"announce-{seq}", self.turn_generation, None, "clause_end")
        self._speaking = self.speech.add_clause(utterance, headline, text_language=language)
        self.speech.end_utterance(utterance)
        return utterance

    def _text_announcement(self, seq, headline, kind):
        self._tell_unspoken("announce")
        if kind != "reminder_due" or not self.avatar["visible"] or self.spatial.dancing() \
                or self.spatial._table is not None or self.registry.snapshot()["focus"]["state"] != "idle":
            return
        line_id, generation, trace_id = f"announce-{seq}", self.turn_generation, new_trace_id()
        self._text_line(line_id, generation, trace_id)
        self._clause_intent(line_id, "greet", None, generation, trace_id, None)
        self._text_line(line_id, generation, trace_id, min(TEXT_HOLD_MAX_MS, TEXT_HOLD_MS * len(headline)))

    def _dispatch_finished(self, announcement):
        origin = self._origin(announcement)
        with self._decision_lock:
            known = origin in self._decision_traces
        if known:
            self._decision("dispatch.finished", {"request_id": origin, "result": announcement["kind"]}, origin)
            with self._decision_lock:
                self._decision_traces.pop(origin, None)

    def _origin(self, announcement):
        origin = announcement.get("origin")
        if origin is None:
            session = self.sessions.sessions.get(announcement.get("session_id")) if self.sessions is not None else None
            origin = getattr(session, "origin", None)
        return origin

    def recover_tasks(self):
        for task_id, state in self.tasks.recover():
            task = self.tasks.get(task_id)
            kind, level = {"expired": ("task_expired", OWN), "interrupted": ("task_interrupted", RESULT)}[state]
            headline = self._headlines()[kind].format(title=task['title'])
            self.announce({"ts": time.time(), "level": level, "kind": kind, "headline": headline,
                           "project": task["cwd"], "session_id": task["session_id"], "detail": None,
                           "origin": task_id})

    _later = ()  # (seq, {commitment id: revision}) of due reminders to say once the dance, or the user's words and her answer, end

    def _commitments_due(self):
        if self._later and not self.spatial.dancing():
            self._say_later()
        off = self._reminders_off()
        waits = [time.time() - a["created_at"] for a in self.broker.pending()]
        if waits:
            self.commitments.fire("approval_waiting", {"minutes": max(waits) / 60})
        for item in self.commitments.expire():
            self.feed.publish("commitment", {"action": "missed", "commitment": item})
            self._announce_commitment("reminder_missed", RESULT, self._headlines()["missed_wait"].format(
                text=item['text'], awaited=awaited(item['trigger'], self.word_language())), item["id"], silent=off)
        self._announce_missed(self.commitments.miss_late())
        items = self.commitments.due()
        if not items:
            return
        words = self._headlines()
        headline = words["due"].format(items=words["separator"].join(i["text"] for i in items))
        # outside commitments.lock, the store's: the announcement takes _decision_lock and _write_lock
        delivered = self._announce_commitment("reminder_due", TIMED, headline, items[0]["id"], silent=off,
                                              commitment_revisions={i["id"]: i["revision"] for i in items})
        if delivered:
            self.focus.count("reminders", len(items))
        with self.commitments.lock:
            current = {i["id"]: i["revision"] for i in self.commitments.list(("triggered",))}
            for item in items:
                if current.get(item["id"]) != item["revision"]:
                    continue
                if delivered or item["repeat"] is not None:
                    done = self.commitments.fulfill(item["id"], None)
                    action = "rescheduled" if done["state"] == "armed" else "fulfilled"
                    self.feed.publish("commitment", {"action": action, "commitment": done})

    def recover_commitments(self, commitments=None):
        commitments = commitments or self.commitments
        missed = commitments.miss_late(restarted=True)
        self.commitments = commitments  # only now may a tick see it, or an overdue reminder would be said as due
        self._announce_missed(missed)

    def _announce_missed(self, missed):
        for item in missed:
            self._announce_commitment("reminder_missed", RESULT, self._headlines()["missed_time"].format(
                text=item['text'], time=time.strftime('%H:%M', time.localtime(item['due_at']))), item["id"],
                silent=self._reminders_off())

    def focus_start(self, minutes):
        started = self.focus.start(minutes)
        self.gate.focus = True
        return started

    def focus_stop(self):
        session = self.focus.stop()
        if session is not None:
            self._focus_ended(session)
        return session is not None

    def _focus_due(self):
        session = self.focus.due()
        if session is not None:
            self._focus_ended(session)

    def _focus_ended(self, session):
        self.gate.focus = False
        self.announce({"ts": time.time(), "level": RESULT, "kind": "focus_done", "headline": self.focus.recap(session),
                       "project": None, "session_id": None, "detail": None, "origin": None})

    def _reminders_off(self):
        return saved_value(self.privacy_config, "notify_reminder") == "silent"

    def _announce_commitment(self, kind, level, headline, origin, silent=False, commitment_revisions=None):
        return self.announce({"ts": time.time(), "level": level, "kind": kind, "headline": headline, "project": None,
                              "session_id": None, "detail": None, "origin": origin,
                              **({"silent": True} if silent else {}),
                              **({"commitment_revisions": commitment_revisions} if commitment_revisions is not None else {})})

    def _say_later(self):
        if self.gate.check("reminder_due", TIMED) == "user_speaking" or self.speech is not None and self.speech.busy():
            return
        later, self._later = self._later, ()
        revisions = {c: revision for _, due in later for c, revision in due.items()}
        items = [c for c in self.commitments.list() if c["id"] in revisions and c["handled_at"] is None
                 and (c["state"], c["revision"] - revisions[c["id"]]) in (("triggered", 0), ("fulfilled", 1), ("armed", 1))]
        if not items or self._reminders_off() or not self._announces_aloud() \
                or not self.gate.admit("reminder_due", TIMED)[0]:
            return
        words = self._headlines()
        self._voice_announcement(later[-1][0], words["due"].format(items=words["separator"].join(c["text"] for c in items)),
                                 "reminder_due")
        self.focus.count("reminders", len(items))
        with self.commitments.lock:
            current = {c["id"]: c["revision"] for c in self.commitments.list(("triggered",))}
            for item in items:
                if current.get(item["id"]) == item["revision"]:
                    self.feed.publish("commitment", {"action": "fulfilled",
                                                     "commitment": self.commitments.fulfill(item["id"], None)})
