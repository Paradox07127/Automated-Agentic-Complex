from concurrent.futures import Future
import contextlib
from contextlib import ExitStack
import datetime
import math
import secrets
import threading

from character.interactions import preset
from daemon.lifecycle import derived_stores
from infra import plugins
from infra.store import checkpoint
from observation.privacy import delete_stored, read_consent, same_scope, saved_plugins, saved_settings, scope_signature, stored_grants
from infra.localtime import wall
from traces.trace_store import TURN_TRACE, new_trace_id

SAVED_LIVE = ("mute", "proactive_speech", "interaction_preset", "redact_sensitive", "share_screen_text",
              "share_typed_text", "share_agent_sessions", "share_screenshots", "share_background_screenshots", "voice_volume")
SAVE_WAIT_S = 10.0
# user_now event -> the gate event lines held for it wait for
GATE_WAKES = {"user.fullscreen_ended": "fullscreen_ends", "user.user_speaking_ended": "user_speech_ends",
              "user.leave.meeting": "meeting_ends", "user.leave.sharing": "meeting_ends", "stage.normal": "stage_normal"}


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

    def screen_text_allowed(self):
        """Whether what Screen Awareness reads may be used; the text of a window she is asked to read needs the switch alone."""
        return self.share_screen_text and self.consent.snapshot()[0]["window_text"]

    def kept_allowed(self, requires):
        """Whether what was kept under these permissions may go to a model or an agent now."""
        permissions = self.consent.snapshot()[0]
        return all(self.screen_text_allowed() if kind == "window_text" else permissions.get(kind) for kind in requires)

    def external_session_activity_allowed(self):
        return plugins.on("coding_sessions") and not self.observation_paused() and self.consent.snapshot()[0]["agent_sessions"]

    def sync_session_logs(self):
        logs = self.session_logs
        if logs is None:
            return
        if self.external_session_activity_allowed():
            logs.start()
        else:
            logs.stop()

    def forget_rescoped_observations(self):
        if self.memory is None or plugins.on("screen_awareness"):
            return
        capabilities = {**dict.fromkeys(self.consent.capabilities(), True), "agent_sessions": plugins.on("coding_sessions")}
        try:
            scope = self._stored_scope if self.consent.unread_at_start else read_consent(self.privacy_config, capabilities)[1]
        except (OSError, ValueError, TypeError):
            scope = self._stored_scope
        if scope != self._stored_scope:
            self._forget_narrowed_thoughts()
            stored = self.memory.setting("observation_permission_signature")
            if stored is not None and not same_scope(stored, scope):
                self.forget_stored()
                self.mark_forgotten()
            self._stored_scope = scope

    def forget_stored(self):
        """Every picture, text and step kept of what was seen, whichever kind was taken back, also of a feature that is off now."""
        with ExitStack() as dormant:
            timeline = self.timeline if self.state_dir is None else \
                derived_stores(dormant, self.state_dir, self.errors, self.tally, self.timeline)[1]
            if timeline is not None:
                timeline.clear()
        if self.coding is not None:
            self.coding.clear()
        if self.activity_db is not None:
            delete_stored(self.activity_db)

    def mark_forgotten(self):
        """What was seen before now was excluded, or deleted without ending the runs that read it: a record of it that is
        gone did not just age out."""
        if self.memory is not None:
            self.memory.set_setting("observations_forgotten_at", str(self.clock()))

    def narrowed_since_stored(self):
        """The kinds the switches no longer grant since the stored scope; None when config.json cannot be read."""
        granted = None if self.memory is None else stored_grants(self.memory.setting("observation_permission_signature"))
        if granted is None:
            return set()
        try:
            return granted - read_consent(self.privacy_config, dict.fromkeys(self.consent.capabilities(), True))[1]
        except (OSError, ValueError, TypeError):
            return None

    def keep_scope(self):
        """Called before anything seen is stored, so nothing stored is wider than the stored scope."""
        if self.memory is None or self.consent.startup_owed:  # the scope of the last run is still to be compared
            return
        with self.memory.db.lock, self.consent.lock:
            self.consent.snapshot()
            scope = scope_signature(self.consent.kept)
            if self.memory.setting("observation_permission_signature") != scope:
                self.memory.set_setting("observation_permission_signature", scope)

    def _forget_narrowed_thoughts(self):
        """Her thoughts can quote what a switch now off let her see."""
        if self.narrowed_since_stored():
            self.proactive_log.forget_texts("thought")
            checkpoint(self.memory)

    def forget_switched_off(self, kept, wait=True):
        self.forget_rescoped_observations()
        before = None if self.memory is None else self.memory.db.total_changes
        self._forget_narrowed_thoughts()
        narrowed = self.narrowed_since_stored()
        if narrowed:
            self.forget_stored()
            self.mark_forgotten()
        self._forget_kinds((self.consent.capabilities().keys() - kept) | (narrowed or set()), wait)
        if self.memory is not None and self.memory.db.total_changes != before:
            checkpoint(self.memory)

    def _forget_kinds(self, kinds, wait=False):
        if self.timeline is not None:
            if "typed_text" in kinds:
                self.timeline.clear_typed_text()
            if "window_text" in kinds:
                self.timeline.clear_screen()
        if "agent_sessions" in kinds and self.coding is not None:
            self.coding.clear()
        if kinds and self.memory is not None:
            self.summaries.delete_permissions(kinds)
            self.worklog.delete_permissions(kinds)
            self._forget_derived(self.episodes.delete_permissions(kinds), wait, revoked=kinds)

    def sync_privacy(self, revoked=()):
        self.consent.revoke(revoked)
        permissions, epoch = self.consent.snapshot()
        if self.capture is not None:
            self.capture.consent = self.consent.snapshot
        # a second sync would clear what arrived after sharing came back; the turn lock first, as a run cancel
        with self._turn_lock, self.consent.applying:
            revoked, read = self.consent.pending()
            self.sync_session_logs()  # stopped before the revoked rows go, so none comes back from a log
            self.forget_rescoped_observations()
            if self.consent.startup_owed:
                with self.consent.lock:
                    self.consent.snapshot()
                    kept, known = self.consent.kept, self.consent.known()
                narrowed = self.narrowed_since_stored() if known else None
                if narrowed is not None:
                    self.consent.startup_owed = False
                    self.forget_switched_off(kept, wait=False)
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
                if "agent_sessions" in revoked:
                    self.registry.forget_titles()
                self.forget_user_state()
                if self.proactive is not None:
                    self.proactive.reset()
                if self.thoughts is not None:
                    self.thoughts.forget()
                if self.memory is not None:
                    self.proactive_log.forget_texts("thought")
                self.forget_stored()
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
        with self._live_lock:
            saved = saved_settings(self.privacy_config, SAVED_LIVE)
            changed = plugins.follow(saved_plugins(self.privacy_config))
            self.apply_live_settings({**saved, "ui_language": ui_language})
            for plugin, on in changed.items():
                if (switched := self.on_switch.get(plugin)) is not None:
                    switched(on)

    def apply_live_settings(self, settings):
        interaction = preset(settings["interaction_preset"])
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
        reads = awareness or plugins.on("screen_reading")
        # the capture lock before the consent lock, the order CaptureManager._allowed takes them in
        with (capture._lock if capture is not None else contextlib.nullcontext()), self.consent.lock:
            self.share_screen_text = awareness and settings["share_screen_text"]
            self.share_typed_text = awareness and settings["share_typed_text"]
            self.share_agent_sessions = plugins.on("coding_sessions") and settings["share_agent_sessions"]
            self.share_screenshots = reads and settings["share_screenshots"]
            self.share_background_screenshots = awareness and settings["share_background_screenshots"]
            if capture is not None:
                capture.share_text = reads and settings["share_screen_text"]
                if not (self.share_screenshots or self.share_background_screenshots):
                    capture.vision = None
                elif capture.vision is None:
                    from character_agent.services.semantic import SemanticVision
                    capture.vision = SemanticVision(self.character_agent.semantic)
        self.sync_privacy()

    def privacy_preview(self, revoked=()):
        self.consent.snapshot()
        revoked = set(revoked) | self.consent.pending()[0]
        counts = dict.fromkeys(("task_understanding", "typed_values", "episodes", "facts"), 0)
        if not revoked:
            return counts
        texts = 0
        if self.timeline is not None:
            counts["typed_values"], texts = self.timeline.clear_typed_text(dry=True), self.timeline.clear_screen(dry=True)
        gone = self.episodes.delete_permissions(revoked, dry=True)
        counts["task_understanding"] = self.activity_db.execute("SELECT COUNT(*) FROM observation_frames").fetchone()[0] \
            + self.coding.clear(dry=True) + texts
        counts["episodes"], counts["facts"] = len(gone), self.memory.derived_count(gone, revoked)
        return counts

    def observation_paused(self):
        until = self.quiet_until
        return until is not None and self.clock() < until

    def hidden(self):
        return not self.avatar["visible"]

    def screen_paused(self):
        return self.hidden() or self.observation_paused()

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
        self.feed.publish("observation_state", self.observation_state())

    def _withdraw_screen(self, reason):
        """What reads the screen by itself; a collaboration the user started goes on until she is hidden."""
        if reason == "hidden":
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
            end = None if now < self._hours_skipped else self._hours_end()
            # past: in the hour that a clock change repeats, the end lies in its first pass
            if end is not None and end <= now:
                end = None
            # straight to the next end, as an off between them would wake the lines held for it
            if end != self.quiet_until:
                self._set_quiet(end, by_hours=end is not None)

    def user_event(self, event):
        if event["name"] in GATE_WAKES:
            self.gate.wake(GATE_WAKES[event["name"]])
        if event["name"].startswith("stage."):
            self.registry.set_quiet(event["name"] != "stage.normal")
            self.spatial.stage_event(event["name"])
        elif event["name"] == "user.typing":
            self.spatial.user_typing()
        elif event["name"] == "user.enter.present":  # a start with the user here, or a return
            self._greeting_owed = True
        elif event["name"] == "user.return":
            if not self.live.active():
                self.returning.returned(event, self._greeted)
            told = self.proactive.back(event["data"]["away_s"], self.greeting_owed()) if self.proactive is not None else ()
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
