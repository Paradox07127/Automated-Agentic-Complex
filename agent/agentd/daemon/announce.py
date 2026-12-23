"""Announcement slots, the tick and ledger loops, and task and commitment recovery."""
import logging
import time

from infra import plugins
from infra.loop_failures import LoopFailures
from brain.language import SUPPORTED
from character import dispatch_report
from daemon.turns import TEXT_HOLD_MAX_MS, TEXT_HOLD_MS
from observation.privacy import saved_value
from observation.summary import Summarizer
from personal.commitments import awaited
from traces.trace_store import new_trace_id
from voice.speech import TEXT_LANGUAGES
from brain.language import localized

LOG = logging.getLogger(__name__)
# The ticks' steps and the schedule submissions must not stop the loop or the announcement that ran them.
FAILURES = LoopFailures(LOG)
DIAG_EVERY = 1.0  # seconds between checks for a changed /diag/state while a stream is open
ANNOUNCE_TTL = 15.0  # seconds an announcement waits in its slot for speech to end
COUNTED = ("said",)  # the gate reason a slot's own admission sets off
# Announcement kinds that end what they report on; every other kind is progress.
TERMINAL = frozenset({"dispatch_done", "dispatch_returned", "dispatch_review", "dispatch_failed", "dispatch_closed",
                      "session_failed", "task_expired", "task_interrupted", "reminder_set", "reminder_due",
                      "reminder_missed"})
RITUAL_EVERY = 30.0  # seconds between checks for pending rituals the clock alone changed (see ritual_check)
EXPIRE_EVERY = 60.0  # seconds between timeline expiries, which otherwise run only when the timeline opens
JOB_REPORT_WITHIN = 24 * 3600.0  # seconds after a conversation job ends that she still tells its result
# Announcement headlines by reply language code; "harness" (None) takes the Chinese ones.
HEADLINES = {
    'zh-Hans': {'task_expired': '「{title}」尚未开始即已过期', 'task_interrupted': '「{title}」因服务重启而中断',
                'missed_wait': '未触发的提醒：{text}（等待 {awaited} 超过 24 小时）', 'missed_time': '未触发的提醒：{text}（原定时间：{time}）',
                'due': '日程提醒：{items}', 'separator': '；'},
    'en': {'task_expired': '"{title}" expired before it started', 'task_interrupted': '"{title}" was cut off by a restart',
           'missed_wait': 'Missed reminder: {text} (gave up after waiting 24 hours until {awaited})',
           'missed_time': 'Missed reminder: {text} (was set for {time})',
           'due': 'Reminder: {items}', 'separator': '; '},
    'ja': {'task_expired': '「{title}」は始まる前に期限切れになりました', 'task_interrupted': '「{title}」は再起動で中断されました',
           'missed_wait': 'リマインダーを逃しました：{text}（24 時間待っても{awaited}になりませんでした）',
           'missed_time': 'リマインダーを逃しました：{text}（予定 {time}）',
           'due': 'お知らせです：{items}', 'separator': '、'}}


class AnnounceMixin:
    _schedules = None  # schedules_store()'s store, kept so its next due time outlives a tick
    _reports_marker = None  # the jobs and schedules _schedules_due last reported on
    _reports_retry_at = 0.0  # time.monotonic() when a report held back by then is tried again with nothing changed

    def reply_language_code(self):
        """The code of the language fixed text is in: the reply language the user picked, else the display language
        under "auto" or while no character agent runs; None (Chinese) under "harness"."""
        agent = self.character_agent
        setting = None if agent is None else agent.settings.snapshot()['reply_language']
        if setting in (None, 'auto'):
            return self.ui_language
        return setting if setting in SUPPORTED else None

    def reply_language_now(self):
        """The language she replies in now (zh-Hans, en or ja), the one "auto" pinned included; None under "harness"
        or while no character agent runs."""
        agent = self.character_agent
        return None if agent is None else agent.reply_language.current(agent.settings.snapshot()['reply_language'])

    def _headlines(self):
        return localized(HEADLINES, self.reply_language_code())

    def _tick_loop(self, interval):
        checked = ritual_checked = privacy_checked = time.monotonic()
        presentation_checked = expired = package_checked = 0.0
        summaries = self.summarizer = Summarizer(self) if plugins.on("screen_awareness") else None
        while not self._stopped.wait(interval):
            now_mono = time.monotonic()
            self._quiet_due()
            if self._sync_privacy_due or now_mono - privacy_checked >= 1.0:
                self._sync_privacy_due = False
                privacy_checked = now_mono
                self.sync_privacy()
            if now_mono - presentation_checked >= .5:
                presentation_checked = now_mono
                controller = self.character_agent
                if controller is not None:
                    controller.refresh_presentation()
                    if controller.observation_briefs is not None:
                        with FAILURES("observation_briefs.tick"):
                            controller.observation_briefs.tick()
                else:
                    self.registry.set_role_focus(None, generation=self.turn_generation)
            if self.signals is not None:
                self.signals.tick(self.clock())
            self.registry.tick()
            if self.sessions is not None:
                self.sessions.reap()
            if summaries and self.capture is not None and not self.screen_paused() and not self.resetting:
                self.capture.tick()
            if self._diag_clients and now_mono - checked >= DIAG_EVERY:
                checked = now_mono
                with FAILURES("diag_check"):
                    self._diag_check()
            if now_mono - ritual_checked >= RITUAL_EVERY:
                ritual_checked = now_mono
                with FAILURES("ritual_check"):
                    self.ritual_check()
            with FAILURES("commitments_due"):
                if self._commitments_waiting():
                    self._commitments_due()
            with FAILURES("schedules_due"):
                marker = self._schedules_waiting() if plugins.on("personal_agent") else None
                if marker is not None:
                    self._schedules_due(marker)
            if self.timeline is not None and now_mono - expired >= EXPIRE_EVERY:
                expired = now_mono
                with FAILURES("timeline.expire"):
                    self.timeline.expire(self.clock())
            with FAILURES("summaries.tick"):
                if summaries: summaries.tick()
            with FAILURES("desk.tick"):
                if self.desk is not None:
                    self.desk.tick()
            if self.switch is not None:
                self._switch_due()
            if now_mono - package_checked >= 1.0:
                package_checked = now_mono
                with FAILURES("motion_package"):
                    self._motion_package_due()
            if self._gift_pending is not None:
                self._gift_due()
            self._focus_due()
            if self._announce_slots or self._ended:
                self._announce_due()

    def schedules_store(self):
        if self.memory is None:
            return None
        store = self._schedules
        if store is None or store.db is not self.memory.db or store.lock is not self.memory.lock:
            from personal.schedules import Schedules
            store = self._schedules = Schedules(self.memory.db, lock=self.memory.lock, clock=lambda: self.clock())
        return store

    def _commitments_waiting(self):
        """Whether _commitments_due has anything to do: an approval is waiting, a reminder can be due, or the user's dance
        that kept due ones unsaid is over."""
        commitments = self.commitments
        return commitments is not None and (bool(self.broker.pending())
                                            or commitments.next_due() <= commitments.clock()
                                            or bool(self._danced) and not self.spatial.dancing())

    def _schedules_waiting(self):
        """None when _schedules_due has nothing to do: no schedule is due, neither the jobs nor the schedules changed
        since it last ran, and no report it left untold is due to be tried again; else the marker to pass it."""
        controller, store = self.character_agent, self.schedules_store()
        if controller is None or controller.jobs is None or store is None:
            return None
        marker = (controller, controller.jobs.store, controller.jobs.store.revision, store,
                  store.revision)
        offstage = self.gate.stage == "offstage"
        if offstage and self._reports_retry_at != float("inf"):
            self._reports_retry_at = 0.0  # no timed retry while she is hidden; tried once she is shown again
        if store.next_due() <= store.clock() or marker != self._reports_marker \
                or not offstage and time.monotonic() >= self._reports_retry_at:
            return marker
        return None

    def schedule_context(self, conversation_id, scope_id):
        """The character of conversation_id, None for an unbound schedule."""
        conversation = None
        if conversation_id is not None:
            conversation = isinstance(conversation_id, str) and self.history is not None \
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
            return not self.resetting and not self.closing and self.character_agent is controller \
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
        """marker: _schedules_waiting()'s, kept until the jobs or schedules change; only a due schedule is claimed."""
        controller = self.character_agent
        if self.resetting or self.closing or controller is None or controller.jobs is None:
            return
        store = self.schedules_store()
        if store is None:
            return
        runs = store.due() if store.next_due() <= store.clock() else ()
        for run in runs:
            with FAILURES("submit_schedule"):  # each failed submission is recorded; other schedules still run
                self._submit_schedule(store, run)
        # Kept before the reports: a claimed line that ends unvoiced meanwhile clears it (_unvoiced).
        self._reports_marker, self._reports_retry_at = marker, float("inf")
        if any([self._schedule_reports(store), self._job_reports(store)]):
            # Held back (quiet, hidden, another character's): the gate's state changes without a marker of its own.
            self._reports_retry_at = time.monotonic() + RITUAL_EVERY

    def _schedules_session_done(self, announcement):
        if self.resetting or self.closing:
            return
        store = self.schedules_store()
        if store is None:
            return
        session_id = announcement.get('session_id')
        session = self.sessions.sessions.get(session_id) if self.sessions is not None else None
        task = self.tasks.get(self._origin(announcement)) if self.tasks is not None and self._origin(announcement) else None
        target = getattr(session, 'target', None) or (task or {}).get('target')
        if target not in ('claude', 'codex'):
            return
        event_key = [session_id, self._origin(announcement), announcement.get('ts'), announcement['kind']]
        for run in store.fire(target, announcement.get('project'), event_key):
            with FAILURES("submit_schedule_on_session"):
                self._submit_schedule(store, run)

    def _schedule_reports(self, store):
        """Once across restarts (the delivery's told event), like _job_reports; an unbound schedule's result goes to
        the active conversation. True when a report is left untold that a later tick may tell without a job or
        schedule changing."""
        controller = self.character_agent
        deliveries = controller.deliveries
        untold = False
        for run in store.jobs():
            key = 'schedule-report-' + run['run_id']
            with self._announce_lock:
                if key in self._reported_tasks or run['run_id'] in store.settled:
                    continue
            job = controller.jobs.store.get(run['job_id'], private=True)
            if not job or job['state'] not in ('succeeded', 'needs_review', 'failed'):
                continue
            delivery = deliveries.produce(job['run_id'])
            if delivery is None:
                untold = True
                continue
            if delivery['redacted'] or deliveries.was_told(delivery['delivery_id']):
                with self._announce_lock:
                    store.settled.add(run['run_id'])
                continue
            item = store.get(run['schedule_id'])
            if item is None:
                continue
            character = (job.get('payload') or {}).get('character_id')
            conversation_id = job.get('conversation_id')
            _, epoch = self.sync_privacy()

            def recheck(character=character, epoch=epoch, ident=run['schedule_id'], conversation_id=conversation_id):
                return self._report_allowed(epoch, character, controller) \
                    and (self.history is None or conversation_id in (None, self.history.conversations.active)) \
                    and store.get(ident) is not None

            if not recheck():
                untold = True
                continue
            kind = {'succeeded': 'dispatch_done', 'needs_review': 'dispatch_review'}.get(job['state'], 'dispatch_failed')
            result = job.get('result') or {}
            task = {'task_id': result.get('task_id') or job['job_id'], 'title': item['title'],
                    'target': 'local background job', 'cwd': ''}
            instruction, material, reason = dispatch_report.build(task, {'kind': kind, 'headline': job['state'],
                                                                        'detail': delivery['summary'] or result.get('error')},
                                                                 self.user_title())
            if not self._claim_report(key, instruction, recheck, reason=reason, material=material,
                                      conversation_id=conversation_id, resume_run_id=job['run_id'],
                                      on_voiced=lambda ident=delivery['delivery_id']: deliveries.told(ident)):
                untold = True
        return untold

    def _job_reports(self, store):
        """A job handed off in a conversation, ended: one line of hers in that conversation, once across restarts
        (the delivery's told event); _reported_tasks only keeps two ticks of this process from claiming it twice.
        True when one is left untold that a later tick may tell without a job changing."""
        controller = self.character_agent
        deliveries = controller.deliveries
        untold = False
        scheduled = {run['job_id'] for run in store.jobs()}
        for job in reversed(controller.jobs.store.results_since(self.clock() - JOB_REPORT_WITHIN)):
            if job['state'] not in ('succeeded', 'needs_review', 'failed') or not job['conversation_id'] \
                    or not (job.get('payload') or {}).get('source_run_id') or job['job_id'] in scheduled:
                continue
            key = 'job-report-' + job['job_id']
            with self._announce_lock:
                if key in self._reported_tasks:
                    continue
            delivery = deliveries.produce(job['run_id'])
            if delivery is None:
                untold = True
                continue
            if delivery['redacted'] or deliveries.was_told(delivery['delivery_id']):
                continue
            payload = job.get('payload') or {}
            character = payload.get('character_id')
            _, epoch = self.sync_privacy()

            def recheck(character=character, epoch=epoch, ident=job['job_id']):
                return self._report_allowed(epoch, character, controller) \
                    and controller.jobs.store.get(ident) is not None

            if not recheck():
                untold = True
                continue
            handoff = None
            if payload.get('source_run_id') and self.history is not None:
                try:
                    turns = self.history.conversations.turns(job['conversation_id'], limit=200, model=True)['turns']
                except ValueError:
                    continue  # its conversation is gone
                handoff = next((turn['reply'] for turn in reversed(turns)
                                if turn['turn_id'] == payload['source_run_id'] and turn['reply']), None)
            instruction, material, reason = dispatch_report.build_job(job, handoff, delivery, self.user_title())
            if not self._claim_report(key, instruction, recheck, reason=reason, material=material,
                                      conversation_id=job['conversation_id'], resume_run_id=job['run_id'],
                                      on_voiced=lambda ident=delivery['delivery_id']: deliveries.told(ident)):
                untold = True
        return untold

    def _report_allowed(self, epoch, character, controller):
        """The recheck terms of a job's report. A result the user asked for: the gate's be-quiet reasons hold it back,
        its budget does not."""
        _, current_epoch = self.sync_privacy()
        return current_epoch == epoch and character == self.character and not self.resetting \
            and not self.closing and self.quiet_until is None and not self._text_only('announce') \
            and self.character_agent is controller \
            and self.gate.check('job_report', level='P1') in (None, *COUNTED)

    def _claim_report(self, key, instruction, recheck, line_id=None, **claim):
        """claim_line for line_id (default key) with key reserved in _reported_tasks, freed when the claim fails.
        True when it is claimed now or key was reserved already."""
        with self._announce_lock:
            if key in self._reported_tasks:
                return True
            self._reported_tasks.add(key)  # reserve before claim_line can start its thread
        claimed = False
        try:
            claimed = self.claim_line(line_id or key, instruction, recheck, **claim)
            return claimed
        finally:
            if not claimed:
                with self._announce_lock:
                    self._reported_tasks.discard(key)

    def _announce_due(self):
        """One tick: expired slots are dropped; with speech idle the oldest slotted announcement is voiced."""
        with self._announce_lock:
            now = self.clock()
            for key in [key for key, (at, *_) in self._announce_slots.items() if now - at >= ANNOUNCE_TTL]:
                del self._announce_slots[key]
            for key in [key for key, at in self._ended.items() if now - at >= ANNOUNCE_TTL]:
                del self._ended[key]
            if not self._announce_slots or self.speech is None or self._text_only("announce") or self.closing \
                    or self.resetting or self.switch is not None or self.speech.busy() \
                    or self.spatial.dancing() or (self.live is not None and self.live.active()):
                return
            _, seq, headline, kind, level, danced = self._announce_slots.pop(next(iter(self._announce_slots)))
            # a gate closed since is a drop
            if not self._absent() if level == "P0" else self.gate.check(kind, level=level) in (None, *COUNTED):
                if danced:
                    self.gate.admit(kind, "P0")
                self._voice_announcement(seq, headline, kind)

    def _absent(self):
        """The screen is locked or the system asleep: nothing is voiced, P0 included. A user away from the keys still hears it."""
        return self.user_now.snapshot()["presence"] in ("locked", "asleep")

    def announce(self, announcement, held=None):
        """held: why an announcement that would be voiced now shows only its card (dancing)."""
        self._quiet_due()
        # A P0 the dance holds in its slot is recorded unsaid now and said by _announce_due once voiced.
        danced = announcement["level"] == "P0" and self.spatial.dancing() and self.speech is not None \
            and not self._text_only("announce") and not self.closing
        if announcement.get("silent"):
            speak, reason = False, None
        elif announcement["level"] == "P0" and self._absent():
            speak, reason = False, "offstage"
            self.gate.refuse(announcement["kind"], "P0", reason)
        elif held is not None:
            speak, reason = False, held
            self.gate.report(announcement["kind"], announcement["level"], held)
        elif danced:
            speak, reason = True, None
            self.gate.report(announcement["kind"], "P0", "dancing")
        else:
            speak, reason = self.gate.admit(announcement["kind"], announcement["level"])
        terminal = announcement["kind"] in TERMINAL
        origin = self._origin(announcement)
        with self._decision_lock:
            decided = self._decision_traces.get(origin)
        item = self.feed.publish("announce", {**announcement, "origin": origin, "speak": speak, "gate": reason,
                                              "state": "terminal" if terminal else "progress",
                                              "trace_id": decided["trace_id"] if decided else None})
        if self.behavior is not None and announcement["kind"] in ("dispatch_done", "dispatch_failed", "session_failed"):
            self.behavior.event(announcement["kind"])
        if self.state is not None and announcement["kind"] in ("dispatch_done", "dispatch_failed"):
            self.state.on_event(announcement["kind"])
        if announcement["kind"] in ("dispatch_done", "dispatch_returned", "dispatch_review", "dispatch_failed",
                                    "dispatch_closed"):
            self._dispatch_finished(announcement)
        if announcement['kind'] in ('dispatch_done', 'dispatch_review', 'session_failed'):
            with FAILURES("schedules_session_done"):
                self._schedules_session_done(announcement)
        if speak and announcement["kind"] == "focus_done":
            # Said as her line, so its words also show beside her and stay in the conversation; while her mouth is
            # taken it is voiced as any other announcement.
            with self._slot_lock, self._switch_lock:
                if not (self.resetting or self.switch is not None or self.live is not None and self.live.active()
                        or self.busy() or self._live_lines) \
                        and self.start_line(f"announce-{item['seq']}", "The focus session ended; she told its recap.",
                                            source="announce", scripted=("focus_done", announcement["headline"])) is not False:
                    return True
        if not speak or self.speech is None or self._text_only("announce") or self.closing:
            if speak and not self.closing:
                self._text_announcement(item["seq"], announcement["headline"], announcement["kind"])
            if held is not None:
                self._danced = (*self._danced, (item["seq"], announcement.get("commitment_revisions") or {}))
            return
        if announcement['kind'] in dispatch_report.REPORTED and self.character_agent is not None \
                and self._report_dispatch(announcement):
            return True
        session_id = announcement.get("session_id")
        if session_id and self.sessions is not None:
            session_id = self.sessions.own_id(session_id)  # one slot per own session, whichever id names it
        key = session_id or announcement.get("project") or announcement["kind"]
        with self._announce_lock:
            now = self.clock()
            ended = self._ended.get(key)
            if announcement["level"] != "P0" and not terminal and ended is not None and now - ended < ANNOUNCE_TTL:
                return  # a late progress never covers the state its key ended in
            if terminal:
                self._ended[key] = now
            self._announce_slots.pop(key, None)
            # Voiced like a mouth line; only P0 cuts a speech still playing, the rest wait in their key's slot.
            # While a character switch is open every one waits.
            if danced or self.spatial.dancing() or self.switch is not None \
                    or announcement["level"] != "P0" and (self.speech.busy() or self.live is not None and self.live.active()):
                self._announce_slots[key] = (now, item["seq"], announcement["headline"], announcement["kind"],
                                             announcement["level"], danced)
            else:
                self._voice_announcement(item["seq"], announcement["headline"], announcement["kind"])
        return True

    def _report_dispatch(self, announcement):
        task_id = self._origin(announcement)
        if self.tasks is None or task_id is None:
            return False
        with self._announce_lock:
            if task_id in self._reported_tasks:
                return True
        task = self.tasks.get(task_id)
        state = {'dispatch_done': 'succeeded', 'dispatch_review': 'needs_review',
                 'dispatch_failed': 'failed'}[announcement['kind']]
        character = self.character

        def eligible(task):
            owner = (task or {}).get('requested_by') or {}
            return task is not None and task['state'] == state and owner.get('kind') == 'agent' \
                and owner.get('character_id') == character and self.character == character

        permissions, epoch = self.sync_privacy()
        if not eligible(task) or not permissions['agent_sessions']:
            return False

        def recheck():
            permissions, current_epoch = self.sync_privacy()
            return permissions['agent_sessions'] and current_epoch == epoch and eligible(self.tasks.get(task_id)) \
                and not self.closing and not self.resetting and self.quiet_until is None \
                and not self._text_only('announce') and (not self._absent() if announcement['level'] == 'P0' else
                    self.gate.check(announcement['kind'], level=announcement['level']) in (None, *COUNTED))

        instruction, material, reason = dispatch_report.build(task, announcement, self.user_title())
        if not recheck():
            return False
        return self._claim_report(task_id, instruction, recheck, line_id=f'report-{task_id}', reason=reason,
                                  material=material)

    def _voice_announcement(self, seq, headline, kind, text_language=None):
        """text_language: the headline's, for text not in the fixed text's language."""
        if not self.voice.voiced():  # her engine's base model is not ready
            self._text_announcement(seq, headline, kind)
            return
        utterance = self._begin_utterance(f"announce-{seq}", self.turn_generation, None, "clause_end")
        # A headline is in the fixed text's language, whatever "auto" pinned the replies to.
        self._speaking = self.speech.add_clause(utterance, headline, text_language=text_language
                                                or TEXT_LANGUAGES[self.reply_language_code() or "zh-Hans"])
        self.speech.end_utterance(utterance)

    def _text_announcement(self, seq, headline, kind):
        # The host does not return to a session pose after a text line, so she greets only while idle.
        if kind == "reminder_due" and self.avatar["visible"] and not self.spatial.dancing() \
                and getattr(self.spatial, "_table", None) is None and self.registry.snapshot()["focus"]["state"] == "idle":
            self._show_announcement(seq, headline)

    def _show_announcement(self, seq, headline):
        """An announcement shown only as text: the host's body greets it as a text-only line, in the current turn."""
        line_id, generation, trace_id = f"announce-{seq}", self.turn_generation, new_trace_id()
        self._text_line(line_id, generation, trace_id)
        self._clause_intent(line_id, "greet", None, generation, trace_id, None)
        self._text_line(line_id, generation, trace_id, min(TEXT_HOLD_MAX_MS, TEXT_HOLD_MS * len(headline)))

    def _dispatch_finished(self, announcement):
        """dispatch.finished in the dispatch card's trace, once: for the first turn its own session ends, or for the
        card itself when no session started."""
        origin = self._origin(announcement)
        with self._decision_lock:
            known = origin in self._decision_traces
        if known:
            self._decision("dispatch.finished", {"request_id": origin, "result": announcement["kind"]}, origin)
            with self._decision_lock:
                self._decision_traces.pop(origin, None)

    def _origin(self, announcement):
        """The decision key an announcement comes from: its own origin, else its own session's dispatch card."""
        origin = announcement.get("origin")
        if origin is None:
            session = self.sessions.sessions.get(announcement.get("session_id")) if self.sessions is not None else None
            origin = getattr(session, "origin", None)
        return origin

    def recover_tasks(self):
        """At startup: one announcement per task the restart cut off (tasks.recover)."""
        for task_id, state in self.tasks.recover():
            task = self.tasks.get(task_id)
            kind, level = {"expired": ("task_expired", "P2"), "interrupted": ("task_interrupted", "P1")}[state]
            headline = self._headlines()[kind].format(title=task['title'])
            self.announce({"ts": time.time(), "level": level, "kind": kind, "headline": headline,
                           "project": task["cwd"], "session_id": task["session_id"], "detail": None,
                           "origin": task_id})

    _danced = ()  # (feed seq, commitment_revisions) of each due card the user's dance kept unsaid

    def _commitments_due(self):
        """One tick: a reminder the system slept through is missed as after a restart; every reminder now due in one
        announcement, so no P0 cuts another; during quiet a silent card, and with 提醒 set to 不提示 only its entry in
        最近消息.
        While the user's play plays a dance a due reminder it would voice shows only its card, and the first tick after
        the dance says those the user has neither completed nor snoozed meanwhile, once."""
        self._quiet_due()
        if self.commitments is None:
            return
        dancing = self.spatial.dancing()
        if self._danced and not dancing:
            self._say_danced()
        off = self._reminders_off()
        silent = off or self.quiet_until is not None
        waits = [a["window_s"] - a["seconds_left"] for a in self.broker.pending()]
        if waits:
            self.commitments.fire("approval_waiting", {"minutes": max(waits) / 60})
        for item in self.commitments.expire():
            self.feed.publish("commitment", {"action": "missed", "commitment": item})
            self._announce_commitment("reminder_missed", "P1", self._headlines()["missed_wait"].format(
                text=item['text'], awaited=awaited(item['trigger'], self.reply_language_code())), item["id"], silent=off)
        self._announce_missed(self.commitments.late())
        items = self.commitments.due()
        if not items:
            return
        words = self._headlines()
        headline = words["due"].format(items=words["separator"].join(i["text"] for i in items))
        held = "dancing" if dancing and not silent and not self._absent() and self.speech is not None \
            and not self._text_only("announce") and not self.closing else None
        # Outside commitments.lock, the store's lock: the announcement takes _decision_lock and _write_lock,
        # whose holders wait on the store.
        delivered = self._announce_commitment("reminder_due", "P0", headline,
                                              items[0]["id"], silent=silent,
                                              commitment_revisions={i["id"]: i["revision"] for i in items}, held=held)
        if delivered or silent:
            self.focus.count("reminders", len(items))
        with self.commitments.lock:
            current = {i["id"]: i["revision"] for i in self.commitments.list(("triggered",))}
            for item in items:
                if current.get(item["id"]) != item["revision"]:
                    continue  # the user cancelled, completed or snoozed it meanwhile
                # A repeating one re-arms even unheard, or it would stay triggered and never come again.
                if delivered or silent or item["repeat"] is not None:
                    done = self.commitments.fulfill(item["id"], "silent_card" if silent else None)
                    action = "rescheduled" if done["state"] == "armed" else "fulfilled"
                    self.feed.publish("commitment", {"action": action, "commitment": done})

    def recover_commitments(self, commitments=None):
        """At startup: one announcement per reminder the restart missed (commitments.recover).
        commitments: the store to recover and then serve; None recovers self.commitments."""
        commitments = commitments or self.commitments
        missed = commitments.recover()
        self.commitments = commitments  # only now may a tick see it, or an overdue reminder would be said as due
        self._announce_missed(missed)

    def _announce_missed(self, missed):
        for item in missed:
            self._announce_commitment("reminder_missed", "P1", self._headlines()["missed_time"].format(
                text=item['text'], time=time.strftime('%H:%M', time.localtime(item['due_at']))), item["id"],
                silent=self._reminders_off())

    def focus_start(self, minutes):
        """POST /focus: the session's public(); ValueError as Focus.start."""
        started = self.focus.start(minutes)
        self.gate.focus = True
        self.user_now.set_overrides(focus_timer=True)
        return started

    def focus_stop(self):
        """DELETE /focus: ends it early with its recap; False when none runs."""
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
        self.user_now.set_overrides(focus_timer=False)
        self.announce({"ts": time.time(), "level": "P1", "kind": "focus_done", "headline": self.focus.recap(session),
                       "project": None, "session_id": None, "detail": None, "origin": None})

    def _reminders_off(self):
        """设置 › 通知送达 › 提醒 is 不提示."""
        return saved_value(self.privacy_config, "notify_reminder") == "silent"

    def _announce_commitment(self, kind, level, headline, origin, silent=False, commitment_revisions=None, held=None):
        """silent: never voiced (quiet mode or 不提示); commitment_revisions: the triggered revision of each reminder;
        held: as announce's."""
        return self.announce({"ts": time.time(), "level": level, "kind": kind, "headline": headline, "project": None,
                              "session_id": None, "detail": None, "origin": origin,
                              **({"silent": True} if silent else {}),
                              **({"commitment_revisions": commitment_revisions} if commitment_revisions is not None else {})},
                             held=held)

    def _say_danced(self):
        """The due cards the user's dance kept unsaid, said in one line on their last card: each reminder the user has
        neither completed, snoozed nor cancelled since; with 提醒 now 不提示, quiet, locked or no voice for it none is."""
        danced, self._danced = self._danced, ()
        revisions = {c: revision for _, due in danced for c, revision in due.items()}
        # Its firing: still triggered, settled by seen alone, or a repeating one its card re-armed.
        items = [c for c in self.commitments.list() if c["id"] in revisions and c["handled_at"] is None
                 and (c["state"], c["revision"] - revisions[c["id"]]) in (("triggered", 0), ("fulfilled", 1), ("armed", 1))]
        if not items or self._reminders_off() or self.quiet_until is not None or self._absent() or self.speech is None \
                or self._text_only("announce") or self.closing:
            return
        words = self._headlines()
        self.gate.admit("reminder_due", "P0")
        self._voice_announcement(danced[-1][0], words["due"].format(items=words["separator"].join(c["text"] for c in items)),
                                 "reminder_due")
        self.focus.count("reminders", len(items))
        with self.commitments.lock:
            current = {c["id"]: c["revision"] for c in self.commitments.list(("triggered",))}
            for item in items:
                if current.get(item["id"]) == item["revision"]:  # not changed by the user meanwhile
                    self.feed.publish("commitment", {"action": "fulfilled",
                                                     "commitment": self.commitments.fulfill(item["id"], None)})
