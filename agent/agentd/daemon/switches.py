"""Privacy, pause, quiet and meeting switches, the observation state, and the saved settings."""
import contextlib
import math
import threading

from character.interactions import preset
from infra import plugins
from infra.store import checkpoint
from observation.privacy import forget_rescoped, read_consent, saved_settings, stored_grants
from infra.localtime import wall
from traces.trace_store import TURN_TRACE, new_trace_id

# what apply_saved_settings takes from config.json: every live setting but the display language
SAVED_LIVE = ("mute", "proactive_speech", "interaction_preset", "redact_sensitive", "share_page_text", "share_window_text",
              "share_typed_text", "share_agent_sessions", "share_screenshots", "share_background_screenshots", "voice_volume")


class SwitchesMixin:
    _user_paused_until = None  # PUT /observation/paused's end; paused_until also covers quiet
    _pause_lock = threading.RLock()  # the pause, quiet and meeting changes, one at a time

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
        """ObservationService's clear at a changed scope, for Screen Awareness off."""
        if self.memory is None or plugins.on("screen_awareness"):
            return
        capabilities = {**dict.fromkeys(self.consent.capabilities(), True), "agent_sessions": plugins.on("coding_sessions")}
        try:
            # a run that started without the user's own switches compares nothing
            scope = self._stored_scope if self.consent.unread_at_start else read_consent(self.privacy_config, capabilities)
        except (OSError, ValueError, TypeError):
            scope = self._stored_scope  # an unreadable config.json changes no scope
        if revoked or scope != self._stored_scope:
            forget_rescoped(self.memory, None if revoked else scope)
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

    def forget_switched_off(self, permissions, wait=True):
        """What startup_privacy deletes once it knows the user's switches; wait as _forget_derived's."""
        self.forget_rescoped_observations()
        self._forget_kinds({kind for kind, on in permissions.items() if not on}, wait)

    def _forget_kinds(self, kinds, wait=False):
        """What is stored of these kinds of observation, and what was derived from it."""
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
        if kinds and (worklog := self.stored_worklog()) is not None:
            worklog.delete_permissions(kinds)
        if kinds and self.episodes is not None:
            self._forget_derived(self.episodes.delete_permissions(kinds), wait)
            checkpoint(self.episodes)  # also what forget_rescoped_observations deleted from this store

    def sync_privacy(self, revoked=()):
        """Apply saved revocations before reading context, dispatching, or accepting a late result."""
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
                    # a switch turned off since the stored scope is revoked as a running agentd does it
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
                # a restart's thoughts would read them back as her recent ones
                if (proactive_log := self.stored_proactive_log()) is not None:
                    proactive_log.forget_texts("thought")
                self._forget_kinds(revoked)
                # the memories extracted from a revoked kind of observation
                if self.memory is not None and (facts := self.memory.delete_derived((), revoked)):
                    for fact_id in facts:
                        self.feed.publish("memory", {"action": "deleted", "fact_id": fact_id})
                    checkpoint(self.memory)
                    threading.Thread(target=self._memories_changed, args=(facts, True), daemon=True).start()
                self._assembled = None
                for line in tuple(self._live_lines):
                    self._context_cut.add(line)
                    line.set()
                if self._live_lines:
                    self.cancel_turn("context_cleared")
                self.consent.applied(revoked, read)
        return permissions, epoch

    def apply_saved_settings(self, ui_language):
        """OSError or ValueError, nothing changed, when the file is unreadable."""
        saved = saved_settings(self.privacy_config, SAVED_LIVE)
        self.apply_live_settings({**saved, "ui_language": ui_language})

    def apply_live_settings(self, settings):
        """A sharing switch whose plug-in is off stays off."""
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
        """What sync_privacy(revoked) would delete now, by category; in-memory caches are not counted."""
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
            # forget_rescoped_observations takes every stored observation, or her observation service's clear
            if not plugins.on("screen_awareness") or getattr(self.character_agent, "observations", None):
                with self.memory.lock:
                    counts["task_understanding"] = self.memory.db.execute("SELECT COUNT(*) FROM observation_frames").fetchone()[0]
        counts["episodes"], counts["facts"] = len({str(ident) for ident in gone} | set(more)), len(facts)
        return counts

    def observation_paused(self):
        self._quiet_due()
        return self.observation_paused_now()

    def observation_paused_now(self):
        """observation_paused() without settling an ended quiet, which writes a setting: safe under memory.lock."""
        now, quiet, until = self.clock(), self.quiet_until, self.paused_until
        if quiet is not None and now < quiet:
            return True
        return (self.gate.meeting_manual if quiet is None else self._quiet_meeting) or until is not None and now < until

    def screen_paused(self):
        return not self.avatar["visible"] or self.observation_paused()

    def paused_at(self, ts):
        return any(start <= ts <= end for start, end in self._pauses + self._meetings + self._hides)

    def set_meeting(self, on):
        with self._pause_lock:
            self._quiet_due()  # a quiet that has run out ends first, so its end does not undo this switch
            if self.quiet_until is not None:  # quiet keeps the gate's meeting on; its end leaves this switch
                self._quiet_meeting = on
            self._set_meeting(on or self.quiet_until is not None)
            self._observation_changed()

    def _set_meeting(self, on):
        until = self.quiet_until if self.quiet_until is not None and not self._quiet_meeting else math.inf
        if on != self.gate.meeting_manual:
            self._trace("meeting.changed", new_trace_id(), attrs={"on": on})
        self._meetings = self._spans(self._meetings, until if on else None)
        self.gate.meeting_manual = on
        if on:
            self._withdraw_screen("meeting")
        # user_now keeps the user's own switch and shows quiet as dnd_until
        self.user_now.set_overrides(meeting_manual=self._quiet_meeting if self.quiet_until is not None else on,
                                    dnd_until=self.quiet_until)
        self.sync_session_logs()

    def set_paused_until(self, until):
        with self._pause_lock:
            self._set_paused_until(until)
            self._observation_changed()

    def _set_paused_until(self, user):
        """user is the user's own pause; observation stays paused until the later of it and quiet's end."""
        self._user_paused_until = user
        until = max((end for end in (user, self.quiet_until) if end is not None), default=None)
        if until != self.paused_until:
            self._trace("pause.changed", new_trace_id(), attrs={"until": None if until is None else wall(until)})
        self._pauses = self._spans(self._pauses, until)
        self.paused_until = until
        if until is not None and self.clock() < until:
            self._withdraw_screen("paused")
        # only the user's own pause freezes user_now and is saved as the pause
        self.user_now.pause(user)
        if self.memory is not None:
            self.memory.set_setting("observation_paused_until", None if user is None else repr(user))
            self.memory.set_setting("quiet_until", None if self.quiet_until is None else repr(self.quiet_until))
        self.sync_session_logs()

    def _withdraw_screen(self, reason):
        """Her places go and no look waits on the shell."""
        self.live.stop(reason)
        self.guide.clear(reason)
        if self.capture is not None:
            self.capture.withdraw("paused" if reason == "hidden" else reason)
    def set_quiet_until(self, until):
        with self._pause_lock:
            self._quiet_due()
            if until is not None:
                if self.quiet_until is None:
                    self._quiet_meeting = self.gate.meeting_manual
                self.quiet_until = until
                self._set_meeting(True)
                self._set_paused_until(self._user_paused_until)
                self.refresh_quiet()
                self._observation_changed()
            elif self.quiet_until is not None:
                self._end_quiet()

    def _quiet_due(self):
        # must not wait: a thread changing the pause may need a lock this caller holds
        if not self._pause_lock.acquire(blocking=False):
            return
        try:
            if self.quiet_until is not None and self.clock() >= self.quiet_until:
                self._end_quiet()
        finally:
            self._pause_lock.release()

    def _end_quiet(self):
        self.quiet_until = None
        self._set_meeting(self._quiet_meeting)
        user = self._user_paused_until
        self._set_paused_until(user if user is not None and self.clock() < user else None)
        self.refresh_quiet()
        self._observation_changed()

    def _observation_changed(self):
        self.feed.publish("observation", self.observation_state())

    def refresh_quiet(self):
        """Registry.quiet's only writer."""
        self.registry.set_quiet(self.user_now.snapshot()["stage"] in ("offstage", "quiet") or self.quiet_until is not None)

    def user_event(self, event):
        self.gate.stage = self.user_now.snapshot()["stage"]
        if event["name"].startswith("stage."):
            self.refresh_quiet()
            self.spatial.stage_event(event["name"])
        elif event["name"] == "user.typing":
            self.spatial.user_typing()
        elif event["name"] == "user.return":
            # a welcome takes the body before the first spoken request can point; collaboration keeps her available
            if not self.live.active():
                self.returning.returned(event, self._greeted)
            if self.proactive is not None:
                self.proactive.back(event["data"]["away_s"])
            if self.signals is not None:
                self.signals.returned()

    def egress_masked(self, counts):
        """In the trace of the turn the thread works for, else in one of its own."""
        self._trace("egress.checked", TURN_TRACE.get() or new_trace_id(), attrs={
            "result": "pass", "category": max(counts, key=counts.get), "redactions": sum(counts.values()),
            "kinds": counts})

    def _greeted(self):
        if self.desk is not None:
            self.desk.count("greet")

    def load_pause(self):
        """A saved quiet or pause that has not ended holds again; a meeting is not kept."""
        self._trace("meeting.changed", new_trace_id(), attrs={"on": False})
        if self.memory is None:
            return
        saved, quiet = self.memory.setting("observation_paused_until"), self.memory.setting("quiet_until")
        # the user's pause first: quiet's start saves the user's pause it finds back
        if saved is not None and self.clock() < float(saved):
            self.set_paused_until(float(saved))
        if quiet is not None and self.clock() < float(quiet):
            self.set_quiet_until(float(quiet))

    def observation_state(self):
        self._quiet_due()
        until = self.paused_until
        return {"paused_until": wall(until) if until is not None and self.clock() < until else None,
                "quiet_until": wall(self.quiet_until) if self.quiet_until is not None else None,
                "meeting": self.gate.meeting_manual, "off": not plugins.on("screen_awareness")}
