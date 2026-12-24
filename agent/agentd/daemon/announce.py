import hashlib
import logging
import secrets
import threading
import time

from infra import plugins
from infra.loop_failures import LoopFailures
from infra.paths import before_update
from infra.store import truncate_owed
from brain.language import SUPPORTED, localized
from character import work_report
from character.moment import OWN, RESULT, TIMED
from character_agent.services import work_list
from character_agent.services.work import coding_session
from daemon.error_record import WINDOW_S
from daemon.line import TEXT_HOLD_MAX_MS, TEXT_HOLD_MS
from observation.privacy import saved_value
from observation.summary import Summarizer
from observation.user_now import ABSENT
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
                      "task_interrupted", "reminder_due", "reminder_missed", "timed_failed"})
ANSWER_AFTER = 3.0  # seconds she is free before a waiting answer goes on: that the user speaks is reported up to 2 s late
REPORT_RETRY = 30.0  # seconds
EXPIRE_EVERY = 60.0  # seconds
BEFORE_UPDATE_KEEP = 14 * 86400  # seconds the copy of what an update of the user's store replaced stays
REPORTED = ("dispatch_done", "dispatch_failed", "task_interrupted")
RESTARTED = ("shutdown", "process_restarted")  # why a job was cut off, which the user did not ask for
HEADLINES = {
    'zh-Hans': {'task_expired': '「{title}」尚未开始即已过期', 'task_interrupted': '「{title}」因为应用重启停在了半路，和我说一声就接着做',
                'work_done': '「{title}」做完了，结果在任务页', 'work_failed': '「{title}」没有做成，原因在任务页',
                'missed_time': '未触发的提醒：{text}（原定时间：{time}）',
                'due': '日程提醒：{items}', 'separator': '；',
                'missed_approval': '没等到你的批准：{agent} 想做「{what}」。它已在自己的窗口里问你',
                'missed_reminder': '没等到你的批准：{agent} 想加提醒「{what}」。提醒没有添加',
                'missed_memory': '没等到你的批准：{agent} 想让我记住「{what}」。这一条没有记下'},
    'en': {'task_expired': '"{title}" expired before it started', 'task_interrupted': '"{title}" stopped halfway when the app restarted; tell me and I go on with it',
           'work_done': '"{title}" is done; the result is on the Tasks page', 'work_failed': '"{title}" did not work out; the reason is on the Tasks page',
           'missed_time': 'Missed reminder: {text} (was set for {time})',
           'due': 'Reminder: {items}', 'separator': '; ',
           'missed_approval': 'You did not answer in time: {agent} wants to do "{what}". It now asks in its own window',
           'missed_reminder': 'You did not answer in time: {agent} wanted to add the reminder "{what}". It was not added',
           'missed_memory': 'You did not answer in time: {agent} wanted me to remember "{what}". It was not kept'},
    'ja': {'task_expired': '「{title}」は始まる前に期限切れになりました', 'task_interrupted': '「{title}」はアプリの再起動で途中で止まりました。言ってくれれば続けます',
           'work_done': '「{title}」が終わりました。結果はタスクのページにあります', 'work_failed': '「{title}」はうまくいきませんでした。理由はタスクのページにあります',
           'missed_time': 'リマインダーを逃しました：{text}（予定 {time}）',
           'due': 'リマインダーです：{items}', 'separator': '、',
           'missed_approval': '承認がないまま時間切れ：{agent} の「{what}」。{agent} 自身の画面で確認しています',
           'missed_reminder': '承認がないまま時間切れ：{agent} のリマインダー「{what}」。追加していません',
           'missed_memory': '承認がないまま時間切れ：{agent} が覚えてほしいと提案した「{what}」。覚えていません'}}


def _look_around(server):
    if server.summarizer is not None and server.capture is not None and not server.screen_paused():
        server.capture.tick(away=server.user_now.snapshot()["presence"] in ABSENT)


# (name, seconds between runs, 0 for each beat, what it does), in the order they run in
ROWS = (
    # each second: a lost notification would leave a revoked permission in force
    ("sync_privacy", 1.0, lambda s: s.sync_privacy()),
    ("quiet", 1.0, lambda s: s.quiet_tick()),
    ("answer_due", 1.0, lambda s: s._answer_due(time.monotonic())),
    ("sessions.reap", 1.0, lambda s: s.sessions and s.sessions.reap()),
    ("diag_check", 1.0, lambda s: s._diag_clients and s._diag_check()),
    ("timed_due", 1.0, lambda s: s._timed_waiting() and s._timed_due()),
    ("tell_results", 1.0, lambda s: (marker := s._results_waiting()) and s._tell_results(marker)),
    ("greet_day", 1.0, lambda s: s.greet_day()),
    ("thoughts.tick", 1.0, lambda s: s.thoughts and s.thoughts.tick()),
    ("expire", EXPIRE_EVERY, lambda s: s._expire()),
    ("errors.flush", WINDOW_S, lambda s: s.errors.flush()),
    ("summaries.tick", 1.0, lambda s: s.summarizer and s.summarizer.tick()),
    ("desk.tick", 1.0, lambda s: s.desk and s.desk.tick()),
    ("motion_package", 1.0, lambda s: s._motion_package_due()),
    ("focus", 1.0, lambda s: s._focus_due()),
    ("presentation", 0.0, lambda s: s.character_agent.refresh_presentation() if s.character_agent
        else s.registry.set_role_focus(None, generation=s.turn_generation)),
    ("signals.tick", 0.0, lambda s: s.signals and s.signals.tick(s.clock())),
    ("registry.tick", 0.0, lambda s: s.registry.tick()),
    ("capture.tick", 0.0, _look_around),
    ("gift", 0.0, lambda s: s._gift_pending and s._gift_due()),
    ("announce", 0.0, lambda s: (s._announce_slots or s._ended) and s._announce_due()),
    ("trace.flush", 0.0, lambda s: s.trace and s.trace.flush()),
)


def _told_id(key):
    return "delivery-" + hashlib.sha256(key.encode()).hexdigest()[:32]


class AnnounceMixin:
    _reports_marker = None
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
        for name, store in self.seen_stores.items():
            with FAILURES(name + ".expire"):
                store.expire(now)
        if self.state_dir is not None:
            old = before_update(self.state_dir)
            with FAILURES("before_update.expire"):
                if old.exists() and now - old.stat().st_mtime > BEFORE_UPDATE_KEEP:
                    old.unlink()

    def _expire(self):
        truncate_owed()
        self.expire_stored(self.clock())

    def _tick_loop(self, interval):
        self.summarizer = Summarizer(self) if plugins.on("screen_awareness") else None
        due = {}
        while not self._stopped.wait(interval if self.avatar["visible"] or self._announce_slots else 2 * interval):
            self._beat(time.monotonic(), due)
        if self.trace is not None:
            self.trace.store_at_once()

    def _beat(self, now, due):
        """Runs each row of ROWS that is due; due: name -> time.monotonic() of its next run."""
        for name, seconds, run in ROWS:
            if now < due.get(name, 0.0):
                continue
            due[name] = now + seconds
            with FAILURES(name):
                run(self)
                continue
            if name == "sync_privacy":  # the others would read and speak under permissions the user may have taken back
                due[name] = 0.0
                return

    def _results_waiting(self):
        """None when _tell_results has nothing to do, else the marker to pass it."""
        controller = self.character_agent
        if controller is None or controller.jobs is None or not plugins.on("personal_agent"):
            return None
        marker = (controller, controller.jobs.store, controller.jobs.store.revision)
        if marker != self._reports_marker or time.monotonic() >= self._reports_retry_at and not self._must_wait():
            return marker
        return None

    def _tell_results(self, marker):
        if self.closing:
            return
        # before the reports: a claimed line that ends unvoiced meanwhile clears it (_report_unvoiced)
        self._reports_marker, self._reports_retry_at = marker, float("inf")
        untold = [work for work in self._ended_work() if not self._tell_work(work)]
        if untold:
            self._reports_retry_at = 0.0 if self._must_wait() else time.monotonic() + REPORT_RETRY

    @staticmethod
    def _handed_over(task):
        """Whether she handed this task to a coding engine, and so tells its end."""
        return task is not None and (task["requested_by"] or {}).get("kind") == "agent" and plugins.on("personal_agent")

    def _ended_work(self):
        """The work she handed over that ended and nobody told, oldest first."""
        agent, cutoff, ended = self.character_agent, float(self.memory.setting("results_told_from")), []
        with self.memory.lock:  # of a coding task, and of a job that an earlier version told
            told = {row[0] for row in self.memory.db.execute("SELECT delivery_id FROM personal_delivery_events WHERE state='told'")}
        for job in agent.jobs.store.results_since(cutoff, limit=-1, states=("succeeded", "failed", "interrupted")):
            payload, result = job["payload"] or {}, job["result"] or {}
            if job["run_id"] in payload.get("unsaid", ()):
                result = {**result, "reply": None, "unsaid": True}  # it may repeat words since taken back
            if job["title"] and "told_at" not in result and (job["state"] != "interrupted" or result.get("reason") in RESTARTED):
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
        return [work for work in sorted(ended, key=lambda work: work["at"]) if _told_id(work["key"]) not in told]

    def _tell_work(self, work):
        """Work that ended is told once, in its own conversation, by the character it was handed to. False: a later tick tells it."""
        agent, conversations = self.character_agent, self.history.conversations
        key, conversation_id = "report-" + work["key"], work["conversation_id"]
        if key in self._reported_tasks or conversation_id and not conversations.exists(conversation_id):
            return True  # being told, or work that outlived the history the user deleted
        coding = work["run_id"] is None
        shown = None if coding else work_list.item(self, work["id"].removeprefix("job:"))
        if not coding and (shown is None or shown["withdrawn"]):
            return True
        words = {"succeeded": "work_done", "failed": "work_failed", "interrupted": "task_interrupted"}[work["state"]]
        plain = self._headlines()[words].format(title=work["title"])
        jobs = agent.jobs.store

        def told():
            if not coding:
                return jobs.told(shown["id"], work["run_id"])
            with self.memory.lock:
                self.memory.db.execute("INSERT OR IGNORE INTO personal_delivery_events VALUES(?,0,'told',?,'role')",
                                       (_told_id(work["key"]), self.clock()))
                self.memory.db.commit()
        if work["character_id"] != self.character:
            self._write_report(key, plain, work)
            told()
            return True
        if self._must_wait():
            return False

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
                reply = not work["unsaid"] and shown["summary"] or work["reply"]
            elif work["reason"] == "not_started":
                reply = localized(NOT_STARTED, self.word_language())[1]
            else:
                reply = self.sessions and self.sessions.last_text(work["session_id"])
            instruction, material = work_report.build({**work, "handoff": turn and turn["reply"], "reply": reply or "",
                                                       "artifacts": [] if coding else [
                                                           file for file in shown["files"] if file["run_id"] == work["run_id"]]}, self.user_title())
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
            with FAILURES("timed_session_done"):
                self._timed_session_done(announcement)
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
                self._later = (*self._later, (item["seq"], announcement["timed_revisions"]))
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
        relay, utterance = self._begin_utterance(f"announce-{seq}", self.turn_generation, None, "clause_end")
        if relay is None:
            return self._text_announcement(seq, headline, kind)
        self._speaking = relay.add_clause(utterance, headline, text_language=language)
        relay.end_utterance(utterance)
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
        # The task an earlier version kept beside a job is told with the job.
        ended = [(self.tasks.get(task_id), state) for task_id, state in self.tasks.recover() if not task_id.startswith("character-bg-")]
        chats = [work_list.item(self, ident) for ident in sorted(self.runs.cut_off - {task["task_id"] for task, _ in ended})]
        self.runs.cut_off.clear()
        ended += [({"task_id": work["id"], "title": work["title"], "cwd": None, "session_id": None}, "interrupted")
                  for work in chats if work and work["title"]]
        for task, state in ended:
            kind, level = {"expired": ("task_expired", OWN), "interrupted": ("task_interrupted", RESULT)}[state]
            headline = self._headlines()[kind].format(title=task['title'])
            self.announce({"ts": time.time(), "level": level, "kind": kind, "headline": headline,
                           "project": task["cwd"], "session_id": task["session_id"], "detail": None,
                           "origin": task["task_id"]})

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
