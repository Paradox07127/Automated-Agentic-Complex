"""Announcement slots, the tick and ledger loops, and task and commitment recovery."""
import logging
import time

from infra import plugins
from infra.loop_failures import LoopFailures
from brain.language import SUPPORTED, localized
from character import dispatch_report
from daemon.turns import TEXT_HOLD_MAX_MS, TEXT_HOLD_MS
from observation.privacy import saved_value
from observation.summary import Summarizer
from personal.commitments import awaited
from traces.trace_store import new_trace_id
from voice.speech import TEXT_LANGUAGES

LOG = logging.getLogger(__name__)
# a step's failure must not stop the loop or the announcement that ran it
FAILURES = LoopFailures(LOG)
ANNOUNCE_TTL = 15.0  # seconds an announcement waits in its slot for speech to end
COUNTED = ("said",)  # the gate reason a slot's own admission sets off
# kinds that end what they report on; every other kind is progress
TERMINAL = frozenset({"dispatch_done", "dispatch_returned", "dispatch_review", "dispatch_failed", "dispatch_closed",
                      "session_failed", "task_expired", "task_interrupted", "reminder_set", "reminder_due",
                      "reminder_missed"})
RITUAL_EVERY = 30.0  # seconds; pending rituals can change by the clock alone
EXPIRE_EVERY = 60.0  # seconds; the timeline otherwise expires only when it opens
JOB_REPORT_WITHIN = 24 * 3600.0  # seconds after a conversation job ends that she still tells its result
# by reply language code; "harness" (None) takes the Chinese ones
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
    _schedules = None
    _reports_marker = None  # the jobs and schedules _schedules_due last reported on
    _reports_retry_at = 0.0  # time.monotonic() when a report held back by then is tried again

    def reply_language_code(self):
        """The picked reply language, else the display language; None (Chinese) under "harness"."""
        agent = self.character_agent
        setting = None if agent is None else agent.settings.snapshot()['reply_language']
        if setting in (None, 'auto'):
            return self.ui_language
        return setting if setting in SUPPORTED else None

    def reply_language_now(self):
        """The one "auto" pinned included; None under "harness" or without a character agent."""
        agent = self.character_agent
        return None if agent is None else agent.reply_language.current(agent.settings.snapshot()['reply_language'])

    def _headlines(self):
        return localized(HEADLINES, self.reply_language_code())

    def _tick_loop(self, interval):
        second = expiry = 0.0  # time.monotonic() when each is due
        ritual = time.monotonic() + RITUAL_EVERY
        summaries = self.summarizer = Summarizer(self) if plugins.on("screen_awareness") else None
        # while she is hidden only the end of a quiet and an announcement that waits need each interval
        while not self._stopped.wait(interval if self.avatar["visible"] or self.quiet_until is not None
                                     or self._announce_slots else 2 * interval):
            now, controller = time.monotonic(), self.character_agent
            self._quiet_due()
            if now >= second:
                second = now + 1.0
                self.sync_privacy()  # each second: a lost notification would leave a revoked permission in force
                if controller is not None and controller.observation_briefs is not None:
                    with FAILURES("observation_briefs.tick"):
                        controller.observation_briefs.tick()
                if self.sessions is not None:
                    self.sessions.reap()
                if self._diag_clients:
                    with FAILURES("diag_check"):
                        self._diag_check()
                if now >= ritual:
                    ritual = now + RITUAL_EVERY
                    with FAILURES("ritual_check"):
                        self.ritual_check()
                with FAILURES("commitments_due"):
                    if self._commitments_waiting():
                        self._commitments_due()
                with FAILURES("schedules_due"):
                    marker = self._schedules_waiting() if plugins.on("personal_agent") else None
                    if marker is not None:
                        self._schedules_due(marker)
                if self.timeline is not None and now >= expiry:
                    expiry = now + EXPIRE_EVERY
                    with FAILURES("timeline.expire"):
                        self.timeline.expire(self.clock())
                if summaries is not None:
                    with FAILURES("summaries.tick"):
                        summaries.tick()
                if self.desk is not None:
                    with FAILURES("desk.tick"):
                        self.desk.tick()
                with FAILURES("motion_package"):
                    self._motion_package_due()
                self._focus_due()
                if summaries is not None and self.capture is not None and not self.screen_paused() \
                        and not self.resetting:
                    self.capture.tick()
            if controller is not None:
                controller.refresh_presentation()
            else:
                self.registry.set_role_focus(None, generation=self.turn_generation)
            if self.signals is not None:
                self.signals.tick(self.clock())
            self.registry.tick()
            if self.switch is not None:
                self._switch_due()
            if self._gift_pending is not None:
                self._gift_due()
            if self._announce_slots or self._ended:
                self._announce_due()
            if self.trace is not None:
                with FAILURES("trace.flush"):
                    self.trace.flush()
        if self.trace is not None:
            self.trace.close()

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
                                            or bool(self._danced) and not self.spatial.dancing())

    def _schedules_waiting(self):
        """None when _schedules_due has nothing to do, else the marker to pass it."""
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
        """marker: _schedules_waiting()'s, kept until the jobs or schedules change."""
        store = self.schedules_store()
        if self.resetting or self.closing:
            return
        runs = store.due() if store.next_due() <= store.clock() else ()
        for run in runs:
            with FAILURES("submit_schedule"):  # each failed submission is recorded; other schedules still run
                self._submit_schedule(store, run)
        # before the reports: a claimed line that ends unvoiced meanwhile clears it (_unvoiced)
        self._reports_marker, self._reports_retry_at = marker, float("inf")
        if any([self._schedule_reports(store), self._job_reports(store)]):
            # held back by the gate, whose state changes without a marker of its own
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
        """An unbound schedule's result goes to the active conversation. True when one is left untold for now."""
        jobs, untold = self.character_agent.jobs.store, False
        for run in store.jobs():
            if run['run_id'] in store.settled:
                continue
            job, item = jobs.get(run['job_id'], private=True), store.get(run['schedule_id'])
            if not job or item is None:
                continue
            conversation_id = job.get('conversation_id')

            def valid(ident=run['schedule_id'], conversation_id=conversation_id):
                return store.get(ident) is not None \
                    and (self.history is None or conversation_id in (None, self.history.conversations.active))

            def build(delivery, job=job, item=item):
                kind = {'succeeded': 'dispatch_done', 'needs_review': 'dispatch_review'}.get(job['state'],
                                                                                    'dispatch_failed')
                result = job.get('result') or {}
                task = {'task_id': result.get('task_id') or job['job_id'], 'title': item['title'],
                        'target': 'local background job', 'cwd': ''}
                ended = {'kind': kind, 'headline': job['state'], 'detail': delivery['summary'] or result.get('error')}
                return dispatch_report.build(task, ended, self.user_title())

            told = self._tell_job('schedule-report-' + run['run_id'], job, valid, build)
            if told is None:
                store.settled.add(run['run_id'])
            untold |= told is False
        return untold

    def _job_reports(self, store):
        """A job handed off in a conversation: one line of hers there. True when one is left untold for now."""
        jobs, untold = self.character_agent.jobs.store, False
        scheduled = {run['job_id'] for run in store.jobs()}
        for job in reversed(jobs.results_since(self.clock() - JOB_REPORT_WITHIN)):
            source = (job.get('payload') or {}).get('source_run_id')
            if not job['conversation_id'] or not source or job['job_id'] in scheduled:
                continue

            def build(delivery, job=job, source=source):
                handoff = None
                if self.history is not None:
                    try:
                        turns = self.history.conversations.turns(job['conversation_id'], limit=200, model=True)['turns']
                    except ValueError:
                        return None  # its conversation is gone
                    handoff = next((turn['reply'] for turn in reversed(turns)
                                    if turn['turn_id'] == source and turn['reply']), None)
                return dispatch_report.build_job(job, handoff, delivery, self.user_title())

            untold |= self._tell_job('job-report-' + job['job_id'], job,
                                     lambda ident=job['job_id']: jobs.get(ident) is not None, build) is False
        return untold

    def _tell_job(self, key, job, valid, build):
        """Once across restarts (the delivery's told event). None: told or redacted; False: untold, a later tick may."""
        if key in self._reported_tasks or job['state'] not in ('succeeded', 'needs_review', 'failed'):
            return True
        controller = self.character_agent
        deliveries = controller.deliveries
        delivery = deliveries.produce(job['run_id'])
        if delivery is None:
            return False
        if delivery['redacted'] or deliveries.was_told(delivery['delivery_id']):
            return None
        character = (job.get('payload') or {}).get('character_id')
        _, epoch = self.sync_privacy()

        def recheck():
            # The user asked for this result: the gate's be-quiet reasons hold it back, its budget does not.
            _, current_epoch = self.sync_privacy()
            return current_epoch == epoch and character == self.character and not self.resetting \
                and not self.closing and self.quiet_until is None and not self._text_only('announce') \
                and self.character_agent is controller \
                and self.gate.check('job_report', level='P1') in (None, *COUNTED) and valid()

        report = build(delivery) if recheck() else ()
        if not report:
            return report is None
        instruction, material, reason = report
        return self._claim_report(key, instruction, recheck, reason=reason, material=material,
                                  conversation_id=job.get('conversation_id'), resume_run_id=job['run_id'],
                                  on_voiced=lambda: deliveries.told(delivery['delivery_id']))

    def _claim_report(self, key, instruction, recheck, line_id=None, **claim):
        """key stays reserved in _reported_tasks unless the claim fails. True when it is claimed or was reserved."""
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

    def _occupied(self):
        """Nothing of hers may start: a reset, a character switch, live collaboration, a line or her voice."""
        return self.resetting or self.switch is not None or self.live.active() or self.busy() or bool(self._live_lines)

    def _announce_due(self):
        with self._announce_lock:
            now = self.clock()
            for key in [key for key, (at, *_) in self._announce_slots.items() if now - at >= ANNOUNCE_TTL]:
                del self._announce_slots[key]
            for key in [key for key, at in self._ended.items() if now - at >= ANNOUNCE_TTL]:
                del self._ended[key]
            if not self._announce_slots or self.speech is None or self._text_only("announce") or self.closing \
                    or self.resetting or self.switch is not None or self.speech.busy() \
                    or self.spatial.dancing() or self.live.active():
                return
            _, seq, headline, kind, level, danced = self._announce_slots.pop(next(iter(self._announce_slots)))
            # a gate closed since is a drop
            if not self._absent() if level == "P0" else self.gate.check(kind, level=level) in (None, *COUNTED):
                if danced:
                    self.gate.admit(kind, "P0")
                self._voice_announcement(seq, headline, kind)

    def _absent(self):
        """Nothing is voiced then, P0 included; a user only away from the keys still hears it."""
        return self.user_now.snapshot()["presence"] in ("locked", "asleep")

    def announce(self, announcement, held=None):
        """held: why an announcement that would be voiced now shows only its card (dancing)."""
        self._quiet_due()
        # a P0 the dance holds is recorded unsaid now and said by _announce_due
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
            # as her line its words also show and stay in the conversation; while her mouth is taken it is voiced below
            with self._slot_lock, self._switch_lock:
                if not self._occupied() \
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
            # only P0 cuts a speech still playing; while a character switch is open every one waits
            if danced or self.spatial.dancing() or self.switch is not None \
                    or announcement["level"] != "P0" and (self.speech.busy() or self.live.active()):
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
        # a headline is in the fixed text's language, whatever "auto" pinned the replies to
        self._speaking = self.speech.add_clause(utterance, headline, text_language=text_language
                                                or TEXT_LANGUAGES[self.reply_language_code() or "zh-Hans"])
        self.speech.end_utterance(utterance)

    def _text_announcement(self, seq, headline, kind):
        # The host does not return to a session pose after a text line, so she greets only while idle.
        if kind != "reminder_due" or not self.avatar["visible"] or self.spatial.dancing() \
                or self.spatial._table is not None or self.registry.snapshot()["focus"]["state"] != "idle":
            return
        line_id, generation, trace_id = f"announce-{seq}", self.turn_generation, new_trace_id()
        self._text_line(line_id, generation, trace_id)
        self._clause_intent(line_id, "greet", None, generation, trace_id, None)
        self._text_line(line_id, generation, trace_id, min(TEXT_HOLD_MAX_MS, TEXT_HOLD_MS * len(headline)))

    def _dispatch_finished(self, announcement):
        """dispatch.finished once: for the first turn its own session ends, or without a session for the card itself."""
        origin = self._origin(announcement)
        with self._decision_lock:
            known = origin in self._decision_traces
        if known:
            self._decision("dispatch.finished", {"request_id": origin, "result": announcement["kind"]}, origin)
            with self._decision_lock:
                self._decision_traces.pop(origin, None)

    def _origin(self, announcement):
        """Its own origin, else its own session's dispatch card."""
        origin = announcement.get("origin")
        if origin is None:
            session = self.sessions.sessions.get(announcement.get("session_id")) if self.sessions is not None else None
            origin = getattr(session, "origin", None)
        return origin

    def recover_tasks(self):
        for task_id, state in self.tasks.recover():
            task = self.tasks.get(task_id)
            kind, level = {"expired": ("task_expired", "P2"), "interrupted": ("task_interrupted", "P1")}[state]
            headline = self._headlines()[kind].format(title=task['title'])
            self.announce({"ts": time.time(), "level": level, "kind": kind, "headline": headline,
                           "project": task["cwd"], "session_id": task["session_id"], "detail": None,
                           "origin": task_id})

    _danced = ()  # (feed seq, commitment_revisions) of each due card the user's dance kept unsaid

    def _commitments_due(self):
        """One announcement for every reminder now due, so no P0 cuts another; quiet and 不提示 keep it silent."""
        self._quiet_due()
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
        self._announce_missed(self.commitments.miss_late())
        items = self.commitments.due()
        if not items:
            return
        words = self._headlines()
        headline = words["due"].format(items=words["separator"].join(i["text"] for i in items))
        held = "dancing" if dancing and not silent and not self._absent() and self.speech is not None \
            and not self._text_only("announce") and not self.closing else None
        # outside commitments.lock, the store's: the announcement takes _decision_lock and _write_lock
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
                # a repeating one re-arms even unheard, or it would never come again
                if delivered or silent or item["repeat"] is not None:
                    done = self.commitments.fulfill(item["id"], "silent_card" if silent else None)
                    action = "rescheduled" if done["state"] == "armed" else "fulfilled"
                    self.feed.publish("commitment", {"action": action, "commitment": done})

    def recover_commitments(self, commitments=None):
        """commitments: the store to recover and then serve; None recovers self.commitments."""
        commitments = commitments or self.commitments
        missed = commitments.miss_late(restarted=True)
        self.commitments = commitments  # only now may a tick see it, or an overdue reminder would be said as due
        self._announce_missed(missed)

    def _announce_missed(self, missed):
        for item in missed:
            self._announce_commitment("reminder_missed", "P1", self._headlines()["missed_time"].format(
                text=item['text'], time=time.strftime('%H:%M', time.localtime(item['due_at']))), item["id"],
                silent=self._reminders_off())

    def focus_start(self, minutes):
        """ValueError as Focus.start."""
        started = self.focus.start(minutes)
        self.gate.focus = True
        self.user_now.set_overrides(focus_timer=True)
        return started

    def focus_stop(self):
        """False when none runs."""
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
        """commitment_revisions: the triggered revision of each reminder; held: as announce's."""
        return self.announce({"ts": time.time(), "level": level, "kind": kind, "headline": headline, "project": None,
                              "session_id": None, "detail": None, "origin": origin,
                              **({"silent": True} if silent else {}),
                              **({"commitment_revisions": commitment_revisions} if commitment_revisions is not None else {})},
                             held=held)

    def _say_danced(self):
        """Said in one line on their last card, without those the user has completed, snoozed or cancelled since."""
        danced, self._danced = self._danced, ()
        revisions = {c: revision for _, due in danced for c, revision in due.items()}
        # its firing: still triggered, settled by seen alone, or a repeating one its card re-armed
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
