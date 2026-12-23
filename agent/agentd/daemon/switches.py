from concurrent.futures import Future
import contextlib
import datetime
import math
import secrets
import threading

from character.interactions import preset
from infra import plugins
from infra.store import checkpoint
from observation.privacy import GONE_ROWID, forget_rescoped, read_consent, saved_plugins, saved_settings, stored_grants
from infra.localtime import wall
from traces.trace_store import TURN_TRACE, new_trace_id

SAVED_LIVE = ("mute", "proactive_speech", "interaction_preset", "redact_sensitive", "share_page_text", "share_window_text",
              "share_typed_text", "share_agent_sessions", "share_screenshots", "share_background_screenshots", "voice_volume")
SAVE_WAIT_S = 10.0
# user_now event -> the gate event lines held for it wait for
GATE_WAKES = {"user.typing_ended": "typing_stops", "user.fullscreen_ended": "fullscreen_ends",
              "user.user_speaking_ended": "user_speech_ends", "user.leave.meeting": "meeting_ends",
              "user.leave.sharing": "meeting_ends", "stage.normal": "stage_normal"}


class SwitchesMixin:
    _quiet_by_hours = False  # the quiet hours turned the present do not disturb on
    _hours_skipped = 0.0  # clock time before which the quiet hours do not turn do not disturb on
    _quiet_lock = threading.RLock()

    def save_settings(self, values, run_id=None):
        """The shell, config.json's only writer, saves `values` by key: None once it has, else why not."""
        request_id, answer = secrets.token_hex(8), Future()
        self._settings_saves[request_id] = answer
        asked = self.feed.publish("settings_save", {"request_id": request_id, "run_id": run_id, "values": values})
        try:
            return answer.result(SAVE_WAIT_S)
        except TimeoutError:
            return "timeout"
        finally:
            self._settings_saves.pop(request_id, None)
            # a shell that connects again later must not write what was answered as not saved
            self.feed.redact(lambda item: None if item is asked else item)

    def save_runtime(self, values):
        """Changes settings of the character agent, also while no plug-in runs it."""
        if self.character_agent is not None:
            self.character_agent.configure(values)
        else:
            from character_agent.services.settings import RuntimeSettings
            settings = RuntimeSettings(self.state_dir)
            settings.save({**settings.snapshot(), **values})

    def page_text_allowed(self):
        return self.consent.snapshot()[0]["page_text"]

    def external_session_activity_allowed(self):
        return plugins.on("coding_sessions") and not self.observation_paused() and self.consent.snapshot()[0]["agent_sessions"]

    def sync_session_logs(self):
        logs = self.session_logs
        if logs is None:
            return
        if self.external_session_activity_allowed():
            logs.start(lambda: self.consent.snapshot()[0]["typed_text"])
        else:
            logs.stop()

    def forget_rescoped_observations(self, revoked=()):
        if self.memory is None or plugins.on("screen_awareness"):
            return
        capabilities = {**dict.fromkeys(self.consent.capabilities(), True), "agent_sessions": plugins.on("coding_sessions")}
        try:
            scope = self._stored_scope if self.consent.unread_at_start else read_consent(self.privacy_config, capabilities)
        except (OSError, ValueError, TypeError):
            scope = self._stored_scope
        if revoked or scope != self._stored_scope:
            self._forget_narrowed_thoughts()
            forget_rescoped(self.memory, None if revoked else scope, self._stopped)
            self._stored_scope = scope

    def narrowed_since_stored(self):
        """The kinds the switches no longer grant since the stored scope; None when config.json cannot be read."""
        granted, kept_level = stored_grants(self.memory.setting("observation_permission_signature")) \
            if self.memory is not None else (None, None)
        if granted is None:
            return set()
        try:
            now, level = read_consent(self.privacy_config, dict.fromkeys(self.consent.capabilities(), True))
        except (OSError, ValueError, TypeError):
            return None
        return {kind for kind in granted if not now.get(kind)} | ({"window_text"} if kept_level == "window" != level else set())

    def _forget_narrowed_thoughts(self):
        """Her thoughts can quote what a switch now off let her see."""
        if self.narrowed_since_stored() and (proactive_log := self.stored_proactive_log()) is not None:
            proactive_log.forget_texts("thought")

    def forget_switched_off(self, permissions, wait=True):
        self.forget_rescoped_observations()
        before = None if self.memory is None else self.memory.db.total_changes
        self._forget_narrowed_thoughts()
        self._forget_kinds({kind for kind, on in permissions.items() if not on}, wait)
        if self.memory is not None and self.memory.db.total_changes != before:
            checkpoint(self.memory)

    def _forget_kinds(self, kinds, wait=False):
        if self.attention is not None:
            if "page_text" in kinds:
                self.attention.clear_browser_text()
            if "typed_text" in kinds:
                self.attention.clear_typed_text()
            if "agent_sessions" in kinds:
                self.attention.clear_agent_sessions()
        if self.timeline is not None:
            if "typed_text" in kinds:
                self.timeline.clear_typed_text()
            if "window_text" in kinds:
                self.timeline.clear_trees()
            if "page_text" in kinds:
                self.timeline.clear_pages()
        if kinds and (worklog := self.stored_worklog()) is not None:
            worklog.delete_permissions(kinds)
        if kinds:
            self._forget_derived(self.episodes.delete_permissions(kinds) if self.episodes is not None else (), wait, revoked=kinds)

    def sync_privacy(self, revoked=()):
        self.consent.revoke(revoked)
        permissions, epoch = self.consent.snapshot()
        if self.capture is not None:
            self.capture.consent = self.consent.snapshot
        # a second sync would clear what arrived after sharing came back; the turn lock first, as a run cancel
        with self._turn_lock, self.consent.applying:
            revoked, read = self.consent.pending()
            self.sync_session_logs()  # stopped before the revoked rows go, so none comes back from a log
            self.forget_rescoped_observations(revoked)
            if self.consent.startup_owed:
                with self.consent.lock:
                    now, known = self.consent.snapshot()[0], self.consent.known()
                    narrowed = self.narrowed_since_stored() if known else None
                if narrowed is not None:
                    self.consent.startup_owed = False
                    self.forget_switched_off(now, wait=False)
                    if narrowed:
                        self.consent.revoke(narrowed)
                        revoked, read = self.consent.pending()
            if revoked:
                if revoked != {"agent_sessions"}:
                    self.live.stop("privacy_revoked")
                if self.character_agent is not None:
                    self.character_agent.cancel("context_changed")
                if self.capture is not None:
                    self.capture.clear()
                if {"agent_sessions", "typed_text"} & revoked:
                    self.registry.forget_titles()
                if "typed_text" in revoked and self.session_logs is not None:
                    self.session_logs.forget_titles()
                self.forget_user_state()
                if self.proactive is not None:
                    self.proactive.reset()
                if self.thoughts is not None:
                    self.thoughts.forget()
                if (proactive_log := self.stored_proactive_log()) is not None:
                    proactive_log.forget_texts("thought")
                self._forget_kinds(revoked)
                if self.memory is not None:
                    checkpoint(self.memory)
                self._assembled = None
                for line in tuple(self._live_lines):
                    self._context_cut.add(line)
                    line.set()
                if self._live_lines:
                    self.cancel_turn("context_cleared")
                self.consent.applied(revoked, read)
        return permissions, epoch

    def apply_saved_settings(self, ui_language):
        saved = saved_settings(self.privacy_config, SAVED_LIVE)
        self.apply_live_settings({**saved, "ui_language": ui_language})
        plugins.follow_live(saved_plugins(self.privacy_config))

    def apply_live_settings(self, settings):
        interaction = preset(settings["interaction_preset"])
        with self._live_lock:
            self.gate.set_interaction(settings["proactive_speech"], interaction)
            self.interaction = interaction
            self.spatial.set_interaction(interaction)
            if settings["mute"] != self.muted:
                self.set_mute(settings["mute"])
            self.voice_volume = settings["voice_volume"]
            if settings["ui_language"] != self.ui_language and self.character_agent is not None:
                self.character_agent.reply_language.follow(settings["ui_language"])
            self.ui_language = settings["ui_language"]
            if self.egress is not None:
                self.egress.set_redact(settings["redact_sensitive"])
            awareness, capture = plugins.on("screen_awareness"), self.capture
            # the capture lock before the consent lock, the order CaptureManager._allowed takes them in
            with (capture._lock if capture is not None else contextlib.nullcontext()), self.consent.lock:
                self.share_page_text = awareness and settings["share_page_text"]
                self.share_typed_text = awareness and settings["share_typed_text"]
                self.share_agent_sessions = plugins.on("coding_sessions") and settings["share_agent_sessions"]
                self.share_screenshots = settings["share_screenshots"]
                self.share_background_screenshots = awareness and settings["share_background_screenshots"]
                if capture is not None:
                    capture.share_text = settings["share_window_text"]
                    if not (self.share_screenshots or self.share_background_screenshots):
                        capture.vision = None
                    elif capture.vision is None:
                        from character_agent.services.semantic import SemanticVision
                        capture.vision = SemanticVision(self.character_agent.semantic)
        self.sync_privacy()

    def privacy_preview(self, revoked=()):
        self.consent.snapshot()
        revoked = set(revoked) | self.consent.pending()[0]
        counts = dict.fromkeys(("task_understanding", "browser_text", "typed_values", "episodes", "facts"), 0)
        if not revoked:
            return counts
        if "page_text" in revoked and self.attention is not None:
            counts["browser_text"] = self.attention.clear_browser_text(dry=True)
        if "typed_text" in revoked and self.attention is not None:
            counts["typed_values"] = self.attention.clear_typed_text(dry=True)
        if "typed_text" in revoked and self.timeline is not None:
            counts["typed_values"] += self.timeline.clear_typed_text(dry=True)
        gone, facts, more = (), (), ()
        if self.episodes is not None:
            gone = self.episodes.delete_permissions(revoked, dry=True)
        if self.memory is not None:
            facts, more = self.memory.derived_preview(gone, gone, revoked)
            if not plugins.on("screen_awareness") or getattr(self.character_agent, "observations", None):
                with self.memory.lock:
                    counts["task_understanding"] = self.memory.db.execute(
                        f"SELECT COUNT(*) FROM observation_frames WHERE rowid>{GONE_ROWID}").fetchone()[0]
        counts["episodes"], counts["facts"] = len({str(ident) for ident in gone} | set(more)), len(facts)
        return counts

    def observation_paused(self):
        until = self.quiet_until
        return until is not None and self.clock() < until

    def screen_paused(self):
        return not self.avatar["visible"] or self.observation_paused()

    def paused_at(self, ts):
        return any(start <= ts <= end for start, end in self._quiets + self._hides)

    def set_quiet_until(self, until):
        """Do not disturb until a clock time, math.inf for until it is ended, or None to end it."""
        with self._quiet_lock:
            if until is not None:
                self._set_quiet(until)
            elif self.quiet_until is not None:
                # ended by hand inside the quiet hours: they turn it on again only the next time
                self._skip_hours(self._hours_end() or 0.0)
                self._set_quiet(None)

    def _set_quiet(self, until, by_hours=False):
        self.quiet_until, self._quiet_by_hours = until, by_hours
        self._quiets = self._spans(self._quiets, until)
        self._trace("quiet.changed", new_trace_id(), attrs={
            "on": until is not None, "until": None if until in (None, math.inf) else wall(until)})
        # before the gate, whose end of it wakes the lines held for it
        self.user_now.set_overrides(dnd_until=until)
        self.gate.dnd = until is not None
        if until is not None:
            self._withdraw_screen("quiet")
        if self.memory is not None:
            # a restart finds what the quiet hours turned on in the hours themselves
            self.memory.set_setting("quiet_until", None if until is None or by_hours else repr(until))
        self.sync_session_logs()
        self.refresh_quiet()
        self.feed.publish("observation_state", self.observation_state())

    def _withdraw_screen(self, reason):
        self.live.stop(reason)
        self.guide.clear(reason)
        if self.capture is not None:
            self.capture.withdraw("paused" if reason == "hidden" else reason)

    def _hours_end(self):
        """The clock time the quiet hours that now lies in end, or None."""
        on, ranges = self.gate.quiet_settings
        if not on or not plugins.on("light_ai"):
            return None
        now = datetime.datetime.fromtimestamp(self.clock())
        minute, day = now.hour * 60 + now.minute, datetime.datetime.combine(now, datetime.time())
        return max(((day + datetime.timedelta(days=start > end and minute >= start, minutes=end)).timestamp()
                    for start, end in ranges
                    if (start <= minute or minute < end if start > end else start <= minute < end)), default=None)

    def _skip_hours(self, until):
        self._hours_skipped = until
        if self.memory is not None:
            self.memory.set_setting("quiet_hours_skipped", repr(until))

    def set_quiet_hours(self, on, ranges):
        with self._quiet_lock:
            self.gate.set_quiet(on, ranges)
            end = self._hours_end()
            if self._quiet_by_hours and end != self.quiet_until:
                self._set_quiet(end, by_hours=end is not None)
            if self.clock() < self._hours_skipped:
                self._skip_hours(end or 0.0)

    def quiet_tick(self):
        with self._quiet_lock:
            now = self.clock()
            if self.quiet_until is not None and now < self.quiet_until:
                return
            end = None if now < self._hours_skipped or self.live.active() else self._hours_end()
            # past: in the hour that a clock change repeats, the end lies in its first pass
            if end is not None and end <= now:
                end = None
            # straight to the next end, as an off between them would wake the lines held for it
            if end != self.quiet_until:
                self._set_quiet(end, by_hours=end is not None)

    def refresh_quiet(self):
        self.registry.set_quiet(self.user_now.snapshot()["stage"] in ("offstage", "quiet") or self.gate.dnd)

    def user_event(self, event):
        if event["name"] in GATE_WAKES:
            self.gate.wake(GATE_WAKES[event["name"]])
        if event["name"].startswith("stage."):
            self.refresh_quiet()
            self.spatial.stage_event(event["name"])
        elif event["name"] == "user.typing":
            self.spatial.user_typing()
        elif event["name"] == "user.return":
            if not self.live.active():
                self.returning.returned(event, self._greeted)
            told = self.proactive.back(event["data"]["away_s"]) if self.proactive is not None else ()
            if self.signals is not None:
                self.signals.returned(told)

    def egress_masked(self, counts):
        self._trace("egress.checked", TURN_TRACE.get() or new_trace_id(), attrs={
            "result": "pass", "category": max(counts, key=counts.get), "redactions": sum(counts.values()),
            "kinds": counts})

    def _greeted(self):
        if self.desk is not None:
            self.desk.count("greet")

    def load_quiet(self):
        if self.memory is None:
            return
        self._hours_skipped = float(self.memory.setting("quiet_hours_skipped") or 0)
        # a build that paused observation by itself may have left a pause that still runs
        ends = [float(end) for key in ("quiet_until", "observation_paused_until")
                if (end := self.memory.setting(key)) is not None]
        self.memory.set_setting("observation_paused_until", None)
        if ends and self.clock() < max(ends):
            self.set_quiet_until(max(ends))
        self.quiet_tick()

    def observation_state(self):
        until, on = self.quiet_until, self.observation_paused()
        return {"quiet": on, "quiet_until": wall(until) if on and until != math.inf else None,
                "off": not plugins.on("screen_awareness")}
