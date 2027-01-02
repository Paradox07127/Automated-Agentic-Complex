import datetime
import logging
import math
import threading

from character.interactions import preset
from character_agent.services.settings import CHOICES
from daemon.error_record import exception_detail
from infra import plugins
from infra.fault import fault
from infra.store import checkpoint
from observation.privacy import SPECS, read_consent, saved_settings, saved_table, scope_signature, stored_grants
from infra.localtime import wall
from traces.trace_store import TURN_TRACE, new_trace_id

LOG = logging.getLogger(__name__)
# The saved ui_language may be "system"; the shell sends the language it resolves to.
SAVED_LIVE = tuple(key for key, spec in SPECS.items() if spec.get("live") == "agentd" and key != "ui_language")
SAVE_WAIT_S = 10.0


class SwitchesMixin:
    follow_voice_settings = staticmethod(lambda provider: None)  # start_voice's: takes her voice engine and its service's address
    _quiet_by_hours = False  # the quiet hours turned the present do not disturb on
    _hours_skipped = 0.0  # clock time at which the user ended the quiet hours: a range that began by then no longer counts
    _quiet_lock = threading.RLock()

    def save_settings(self, values, run_id=None):
        """The shell, config.json's only writer, saves `values` by key: None once it has, else why not."""
        receipt = self.shell.ask("settings_save", {"run_id": run_id, "values": values}, SAVE_WAIT_S)
        return "timeout" if receipt is None else None if receipt["ok"] else receipt["reason"]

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
        with self.consent.applying:
            wanted = self.external_session_activity_allowed()
            if wanted:
                with self._closing_lock:
                    if not self.closing:
                        if self.attention is not None and self.attention.secure_input():
                            self.coding.follow(False, self.attention.secure_since())
                        else:
                            self.coding.follow(True)
                        if not logs.running:
                            logs.on_hide = self.external_changed
                            self.coding.on_forget = self._coding_forgotten
                            self.coding.on_hide = lambda key: logs.hide(*key)
                            logs.start(self._log_renamed, lambda: self.coding.follow(False))
            elif logs.running:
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
            if stored is not None and self.forget_wider([stored], scope):
                self.keep_scope()
            self._stored_scope = scope

    def forget_stored(self, coding=False):
        """Every picture and text kept of what was seen, whichever kind was taken back, also of a feature that is off now;
        the steps of the user's coding sessions only with `coding`: Agent Sessions alone governs them."""
        for name in ("timeline", "frames", *(["coding"] if coding else [])):
            if (store := self.seen_stores.get(name)) is not None:
                store.clear()

    def forget_wider(self, stored, kept):
        """Forgets what was stored under scopes that `kept` does not cover, or that cannot be read; whether there were any."""
        grants = [stored_grants(scope) for scope in stored]
        if all(granted is not None and granted <= kept for granted in grants):
            return False
        self.forget_stored(coding=None in grants or "agent_sessions" not in kept)
        self.mark_forgotten()
        return True

    def mark_forgotten(self):
        """What was seen before now was excluded, or deleted without ending the runs that read it: a record of it that is
        gone did not just age out."""
        self.memory.set_setting("observations_forgotten_at", str(self.clock()))

    def narrowed_since_stored(self):
        """The kinds the switches no longer grant since the stored scope; None when config.json cannot be read."""
        granted = stored_grants(self.memory.setting("observation_permission_signature"))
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
            self.forget_thoughts()
            checkpoint(self.memory)

    def forget_switched_off(self, kept, wait=True):
        before = self.memory.db.total_changes
        narrowed = self.narrowed_since_stored()
        self.forget_rescoped_observations()
        self._forget_narrowed_thoughts()
        if narrowed:
            self.forget_stored()
            self.mark_forgotten()
        self._forget_kinds((self.consent.capabilities().keys() - kept) | (narrowed or set()), wait)
        if narrowed:
            self.keep_scope()
        if self.memory.db.total_changes != before:
            checkpoint(self.memory)

    def _forget_kinds(self, kinds, wait=False):
        timeline = self.seen_stores.get("timeline")
        if timeline is not None:
            if "typed_text" in kinds:
                timeline.clear_typed_text()
            if "window_text" in kinds:
                timeline.clear_screen()
        if "agent_sessions" in kinds and self.coding is not None:
            self.coding.clear()
        if kinds and self.memory is not None:
            self.summaries.delete_permissions(kinds)
            self.worklog.delete_permissions(kinds)
            self._forget_derived(self.episodes.delete_permissions(kinds), wait, revoked=kinds)

    def sync_privacy(self):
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
                    if self.session_logs is not None:
                        self.session_logs.forget_hidden()
                    with self.registry.cv:
                        forgotten = [key for key, session in self.registry.sessions.items() if session.title]
                        self.registry.forget_titles()
                    for key in forgotten:
                        self.external_changed(key)
                self.forget_user_state()
                if self.thoughts is not None:
                    self.thoughts.forget()
                if self.memory is not None:
                    self.forget_thoughts()
                self.forget_stored()
                self._forget_kinds(revoked)
                if self.memory is not None:
                    checkpoint(self.memory)
                self._assembled = None
                lines = tuple(self._live_lines)
                for line in lines:
                    line.context_cut = True
                    line.set()
                if lines or self.speech is not None and self.speech.busy():
                    self.cancel_turn("context_cleared")
                self.consent.applied(revoked, read)
                self.keep_scope()
        return permissions, epoch

    def apply_saved_settings(self, ui_language):
        with self._live_lock:
            saved = saved_settings(self.privacy_config, SAVED_LIVE)
            plugins.follow(saved_table(self.privacy_config, "plugins"))
            failed = None
            try:
                self.apply_live_settings({**saved, "ui_language": ui_language})
                self.follow_voice_settings(saved["voice_provider"])
            except Exception as error:
                failed = error
            for plugin, on in tuple(plugins.owed.items()):
                try:
                    if (switched := self.on_switch.get(plugin)) is not None:
                        switched(on)
                    del plugins.owed[plugin]
                except Exception as error:
                    LOG.error("plug-in %s switched %s: %s", plugin, "on" if on else "off", exception_detail(error),
                              extra=fault(error, stage="plugin_switch"))
                    failed = failed or error
            if failed is not None:
                raise failed

    def apply_live_settings(self, settings):
        interaction = preset(settings["interaction_preset"])
        self.gate.set_interaction(settings["proactive_speech"], interaction)
        self.interaction = interaction
        self.spatial.set_interaction(interaction)
        self.mood.switch(settings["mood_changes"])
        if settings["mute"] != self.muted:
            self.set_mute(settings["mute"])
        self.voice_volume = settings["voice_volume"]
        if settings["ui_language"] != self.ui_language:
            self.character_agent.reply_language.follow(settings["ui_language"])
        self.character_agent.follow_choices({key: settings[key] for key in CHOICES})
        if self.motion is not None:
            before = self.motion.settings.backend, self.motion.settings.model
            self.motion.settings.follow(settings)
            if self.motion.installed is not None:
                if self.motion.settings.model != before[1]:
                    self.motion.renew()
                elif self.motion.settings.backend != before[0] == "generated":
                    self.motion.installed.rest()
        self.ui_language = settings["ui_language"]
        if self.egress is not None:
            self.egress.set_redact(settings["redact_sensitive"])
        awareness, capture = plugins.on("screen_awareness"), self.capture
        reads = awareness or plugins.on("screen_reading")
        # the capture lock before the consent lock, the order CaptureManager._allowed takes them in
        with capture._lock, self.consent.lock:
            self.share_screen_text = awareness and settings["share_screen_text"]
            self.share_typed_text = awareness and settings["share_typed_text"]
            self.share_agent_sessions = plugins.on("coding_sessions") and settings["share_agent_sessions"]
            self.share_screenshots = reads and settings["share_screenshots"]
            self.share_background_screenshots = awareness and settings["share_background_screenshots"]
            capture.share_text = reads and settings["share_screen_text"]
            if not (self.share_screenshots or self.share_background_screenshots):
                capture.vision = None
            elif capture.vision is None:
                from character_agent.services.semantic import SemanticVision
                capture.vision = SemanticVision(self.character_agent.semantic)
        self.sync_privacy()
        bust = settings["framing"] == "bust"
        with self._switch_lock:
            self.spatial.set_switches({"stay_in_place": bust or settings["stay_mode"] == "stay", "bust_framing": bust,
                                       **dict.fromkeys(("sit_window_top", "lean_on_edges", "window_push"), settings["window_interaction"])})

    def privacy_preview(self, revoked):
        self.consent.snapshot()
        revoked = set(revoked) | self.consent.pending()[0]
        counts = dict.fromkeys(("task_understanding", "typed_values", "episodes", "facts"), 0)
        if not revoked:
            return counts
        texts, timeline = 0, self.seen_stores.get("timeline")
        if timeline is not None:
            counts["typed_values"], texts = timeline.clear_typed_text(dry=True), timeline.clear_screen(dry=True)
        gone = self.episodes.delete_permissions(revoked, dry=True)
        with self.activity_db.lock:
            frames = self.activity_db.execute("SELECT COUNT(*) FROM observation_frames").fetchone()[0]
        steps = self.coding.clear(dry=True) if "agent_sessions" in revoked else 0
        work = len(self.worklog.delete_permissions(revoked, dry=True)) if self.worklog is not None else 0
        summaries = len(self.summaries.delete_permissions(revoked, dry=True)) if self.summaries is not None else 0
        counts["task_understanding"] = frames + steps + texts + work + summaries
        counts["episodes"], counts["facts"] = len(gone), self.memory.derived_count(gone, revoked)
        return counts

    def observation_paused(self):
        until = self.quiet_until
        return until is not None and self.clock() < until

    def _visitor_welcome(self):
        """The dragons are those of a character who draws in ink, and come to a desktop on which she might speak up by herself."""
        chooser = self.spatial.chooser
        return not self.hidden() and chooser is not None and chooser.pack.ink_clip is not None and not self.gate.moment().why

    def hidden(self):
        return not self.avatar["visible"]

    def screen_paused(self, *, since=None):
        """A pause during a controls read still applies to a picture requested after the read."""
        return self.hidden() or self.observation_paused() or since is not None and any(
            end > since for _, end in self._quiets + self._hides)

    def paused_at(self, ts):
        return any(start <= ts <= end for start, end in self._quiets + self._hides)

    def set_quiet_until(self, until):
        """Do not disturb until a clock time, math.inf for until it is ended, or None to end it."""
        with self._quiet_lock:
            if until is not None:
                self._set_quiet(until)
            elif self.quiet_until is not None:
                if self._hours_end() is not None:  # ended by hand inside the quiet hours: the next range turns it on again
                    self._skip_hours(self.clock())
                self._set_quiet(None)

    def _set_quiet(self, until, by_hours=False):
        self.quiet_until, self._quiet_by_hours = until, by_hours
        self._quiets = self._spans(self._quiets, until)
        self.sync_session_logs()
        self._trace("quiet.changed", new_trace_id(), attrs={
            "on": until is not None, "until": None if until in (None, math.inf) else wall(until)})
        # before the gate, whose end of it wakes the lines held for it
        self.user_now.set_overrides(dnd_until=until)
        self.gate.dnd = until is not None
        if until is not None:
            self._withdraw_screen("quiet")
            if self.character_agent is not None:
                self.character_agent.forget_sessions()
        if self.memory is not None:
            # a restart finds what the quiet hours turned on in the hours themselves
            self.memory.set_setting("quiet_until", None if until is None or by_hours else repr(until))
        self.feed.publish("observation_state", self.observation_state())

    def _withdraw_screen(self, reason):
        """What reads the screen by itself; a collaboration the user started goes on until she is hidden."""
        steps = [("her watching", lambda: self.watch.stop(reason)), ("her marks", lambda: self.guide.clear(reason))]
        if reason == "hidden":
            steps.insert(0, ("the collaboration", lambda: self.live.stop(reason)))
        if self.capture is not None:
            steps.append(("open requests", lambda: self.capture.withdraw("paused" if reason == "hidden" else reason)))
        if self.character_agent is not None:
            steps.append(("what is analysed", self.character_agent.semantic.recheck))
        self._each("withdrawing the screen", (*steps, ("her remark", self._cut_remark)))

    def _cut_remark(self):
        line = self._line
        if line.source == "proactive" and "view" in line.kinds:
            self.cancel_turn("context_cleared", line_id=line.line_id)

    def _hours_end(self):
        """The clock time the quiet hours that now lies in end, but for the ranges the user ended, or None."""
        on, ranges = self.gate.quiet_settings
        if not on or not plugins.on("light_ai"):
            return None
        now = datetime.datetime.fromtimestamp(self.clock())
        minute, day = now.hour * 60 + now.minute, datetime.datetime.combine(now, datetime.time())
        ends = []
        for start, end in ranges:
            crosses = start > end
            if start <= minute or minute < end if crosses else start <= minute < end:
                began = day - datetime.timedelta(days=crosses and minute < end)
                if (began + datetime.timedelta(minutes=start)).timestamp() > self._hours_skipped:
                    ends.append((began + datetime.timedelta(days=crosses, minutes=end)).timestamp())
        return max(ends, default=None)

    def _skip_hours(self, until):
        self._hours_skipped = until
        self.memory.set_setting("quiet_hours_skipped", repr(until))

    def set_quiet_hours(self, on, ranges):
        with self._quiet_lock:
            self.gate.set_quiet(on, ranges)
            if not on and self._hours_skipped:
                self._skip_hours(0.0)
            end = self._hours_end()
            if self._quiet_by_hours and end != self.quiet_until:
                self._set_quiet(end, by_hours=end is not None)

    def quiet_tick(self):
        with self._quiet_lock:
            now = self.clock()
            if self.quiet_until is not None and now < self.quiet_until:
                return
            end = self._hours_end()
            # past: in the hour that a clock change repeats, the end lies in its first pass
            if end is not None and end <= now:
                end = None
            # straight to the next end, as an off between them would wake the lines held for it
            if end != self.quiet_until:
                self._set_quiet(end, by_hours=end is not None)

    def user_event(self, event):
        if event["name"] in ("user.enter.locked", "user.enter.asleep"):
            self.watch.stop("locked")
        if event["name"].startswith("stage."):
            if event["name"] == "stage.normal":
                self.registry.feed_again()  # a quiet cleared her body's session
            self.spatial.stage_event(event["name"])
        elif event["name"] == "user.typing":
            self.spatial.user_typing()
        elif event["name"] == "user.enter.asleep" and self.timed is not None:
            self.timed.sleep = (event["ts"], math.inf)
        elif event["name"] == "user.leave.asleep" and self.timed is not None:
            self.timed.sleep = (self.timed.sleep[0], event["ts"])
        elif event["name"] == "user.enter.present":  # a start with the user here, or a return
            self._greeting_owed = True
        elif event["name"] == "user.return":
            self.mood.felt("back", key=event["data"]["absence_id"])
            if not self.live.active():
                self.returned(self.returning.returned(event))
            if self.thoughts is not None:
                self.thoughts.back(event["data"]["away_s"], self.greeting_owed())

    def egress_masked(self, counts):
        self._trace("egress.checked", TURN_TRACE.get() or new_trace_id(), attrs={"kinds": counts})

    def load_quiet(self):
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
