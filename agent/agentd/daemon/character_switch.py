"""Her state, the character switch (prepare, commit, abort) and avatar visibility."""
import logging
import math
import secrets
import threading
import uuid

from brain import persona
from character_library import PackageError, package_failure
from daemon.error_record import exception_detail
from character.binding import effective, motion_service_available
from motion.chooser import MotionChooser, SEEDS
from infra.localtime import wall
from voice.voice_provider import NoVoice, unsupported

SWITCH_LEASE = 25.0  # seconds an open character switch waits for commit or abort before it is aborted
SWITCH_KEPT = 60.0  # seconds a committed switch_id still gets its commit answer
LOG = logging.getLogger(__name__)


class CharacterSwitchMixin:
    rebuild_voice = None  # main(): cid -> cid's voice provider made server.voice and speech; None keeps the voice
    voice_kind = None  # the binding provider server.voice was built for
    _voice_lock = threading.Lock()  # one voice rebuild at a time; agentd runs one server
    _motion_key = None  # the Package.key her chooser, or her having none, was last made from

    def character_state(self):
        """GET /character/state and the /diag/state block: her real values, whatever affects_behavior says."""
        state = self.state.snapshot() if self.state is not None else \
            {"character_id": None, "energy": None, "valence": None, "engagement": None, "activity": None,
             "labels": None, "causes": []}
        rounded = {key: None if state[key] is None else round(state[key], 2)
                   for key in ("energy", "valence", "engagement")}
        return {**state, **rounded, "causes": [{**c, "at": wall(c["at"])} for c in state["causes"]],
                "affects_behavior": self.state_affects}

    def user_title(self):
        """How the prompts name the user: the name in memory, else the shown character's card's user_title in the
        reply language, else "the user"."""
        title = None if self.memory is None else self.memory.title()
        card = persona.localized(self.characters.load_card(self.character), self.reply_language_code())
        return persona.prompt_user(persona.called(card, title))

    def history_retention(self):
        """Seconds trace events and her state log are kept (history_retention); None keeps them all."""
        return None if self.character_agent is None else self.character_agent.retention()

    def clear_state(self, everyone=False):
        """DELETE /character/state (her row) and POST /reset (every row). -> rows deleted."""
        return self.state.clear(everyone)

    def forget_character_state(self, cid, *, uninstalled=False):
        """Delete cid's state rows; the current character starts afresh."""
        with self._switch_lock:
            state = self.state
            if state is None and uninstalled and self.no_character and self.trace is not None:
                # An empty library boots without a live state; trace still owns the shared store connection.
                from character.character_state import CharacterState
                state = CharacterState(self.trace.db, None)
            if state is None:
                return 503, {"error": "no_state"}
            if self.switch is not None:
                return 409, {"error": "switching"}
            return 200, {"deleted": state.forget(cid, uninstalled=uninstalled)}

    def reset_character_state(self, expected):
        """Identity check, clear and reply share the same lock as both character switch paths."""
        with self._switch_lock:
            if self.state is None:
                return 503, {"error": "no_state"}
            if self.switch is not None:
                return 409, {"error": "switching"}
            current = self.state.snapshot()["character_id"]
            if expected != current:
                return 409, {"error": "character_changed", "character_id": current}
            self.clear_state()
            return 200, self.character_state()

    def set_character(self, cid):
        """Swap the card, voice and active conversation.
        Raises ValueError for an unknown id before anything is cancelled.
        None while a character switch is open: nothing changes."""
        self.characters.load_card(cid)
        with self._switch_lock:
            if self.switch is not None:
                return None
            if cid == self.character:
                return False
            mouth = self._new_mouth(cid)
            self._switch_cut()
        with self._mouth_cv:
            self._mouth_cv.wait_for(lambda: self._streaming_lines == 0)
        with self._mouth_lock:  # the lock order of commit_switch
            with self._switch_lock:
                if self.switch is not None:  # a character switch opened while the cut line let go of the mouth
                    return None
                for line in tuple(self._live_lines):  # a line taken in since the cut was made for the old character
                    line.set()
                self._swap_held(cid, mouth)
        if self.thoughts is not None:
            self.thoughts.forget()
        if self._follow_voice():
            self.voice.warm()
        return True

    def _new_mouth(self, cid):
        """mouth_factory's mouth for cid, its prompt rendered with cid's binding; None while the mouth is off."""
        if self.mouth_factory is None:
            return None
        mouth = self.mouth_factory(cid)
        mouth.refresh_system(effective(self, cid), service_available=motion_service_available(self))
        return mouth

    def _leave_table(self, reason):
        if self.card_table is not None:
            from api.play import leave_table
            leave_table(self, reason)

    def _switch_cut(self):
        """A character switch ends the turn: its line, and its speech as `speech_cancelled` / superseded; and she leaves
        the card table. Returns the new turn_generation."""
        self.live.stop("character_switch")
        self._leave_table("leave")
        return self._cut("switch")[1]

    def motion_chooser(self, cid):
        """The MotionChooser of cid's package, its random streams at seeds of its own; None for no character or a
        package without motion tables."""
        if cid is None:
            return None
        package = self.characters.package(cid)
        self._motion_key = package.key  # a package whose chooser fails to build is not tried again
        seeds = {stream: secrets.randbits(32) for stream in SEEDS}
        if not (package.root / "animation" / "intent-motion-map.json").is_file():
            return None
        chooser = MotionChooser(package.root, seeds)
        chooser.package_key = package.key_text
        return chooser

    def _motion_package_due(self):
        """One tick: a new version of the current character's package (the character page's chain edit publishes one in
        place) gets a chooser of its own without a character switch, also one that gains or loses its motion, and its
        reaction table goes out."""
        with self._switch_lock:
            cid = self.character
            if self.switch is not None or cid is None:
                return
            try:
                key = self.characters.package(cid).key
            except (ValueError, OSError):
                return  # unavailable now: her chooser stays until the library has her again
            if key == self._motion_key:
                return
            LOG.info("motion package of %s: %s -> %s", cid, self._motion_key, key)
            fresh = self.spatial.chooser is None  # a reload keeps the intents queued for the chooser it replaces
            self.spatial.reload_motion(self.motion_chooser(cid))
            if fresh:
                self.registry.feed_again()
        if motion_service_available(self):
            self.motion.prewarm(effective(self, cid)["motion"]["driver"])

    def _swap_held(self, cid, mouth, *, switch_id=None):
        """Prepare the new role, then publish it and its receipt under the mouth and switch locks."""
        chooser = self.motion_chooser(cid)
        reactions = self.spatial.prepare_motion(chooser)
        bindings = getattr(self, "bindings", None)
        voice = self.characters.voice(cid) if bindings is None else bindings.voice(cid)
        if voice is not None:
            speaker, language = voice
            package = cid if bindings is None else bindings.package(cid)
        done = None
        if switch_id is not None:
            now = self.clock()
            done = {"id": cid, "character_generation": self.character_generation + 1}
            committed = {key: kept for key, kept in self._committed.items() if now - kept[0] < SWITCH_KEPT}
            committed[switch_id] = (now, done)
        with self._write_lock:
            state = self.state
            next_mouth = mouth or self.mouth
            turns = self._read_window(cid, next_mouth) if self.history and next_mouth else []
            window = [turn for _, turn in turns]
            if self.history is not None:
                # History and character state share the store. Commit the new topic with the outgoing state.
                def ensure_topic():
                    self.history.conversations._active(cid)

                with self.history.lock:
                    if state is not None:
                        state.use(cid, store_write=ensure_topic)
                    else:
                        with self.history.db:
                            ensure_topic()
                self.history.conversations.character_id = cid
            elif state is not None:
                state.use(cid)
            self.character_voice_enabled = voice is not None
            self.fence_conversation()
            if mouth is not None:
                self.mouth = mouth
            if next_mouth is not None:
                next_mouth.history = window
                self._line_entries.update(turns)
            if voice is not None and self.speech is not None:
                self.speech.character, self.speech.language, self.speech.package = speaker, language, package
            self.character = cid
            if done is not None:
                self.character_generation = done["character_generation"]
                self._committed = committed
                self.switch = None
        # Written: the switch is committed, so a step failing from here is logged and the commit still answers 200.
        # Keep ticks paused until the new chooser is installed and the old foreground runtime is detached.
        try:
            self._leave_table("leave")  # a game started while the switch was open
        except Exception as error:
            LOG.error("character switch to %s: leaving the card table failed: %s", cid, exception_detail(error))
        try:
            self.retire_foreground()
        except Exception as error:
            LOG.error("character switch to %s: retiring foreground failed: %s", cid, exception_detail(error))
        if self.character_agent is not None:
            try:
                self.character_agent.character_switched()
            except Exception as error:
                LOG.error("character switch to %s: character agent switch failed: %s", cid, exception_detail(error))
        try:
            self.spatial.use_motion(chooser, reactions=reactions)
        except Exception as error:
            LOG.error("character switch to %s: motion chooser failed: %s", cid, exception_detail(error))
        try:
            self.registry.feed_again()
        except Exception as error:
            LOG.error("character switch to %s: feed replay failed: %s", cid, exception_detail(error))
        if motion_service_available(self):  # her first generated motion would otherwise fit her retarget in its budget
            try:
                self.motion.prewarm(effective(self, cid)["motion"]["driver"])
            except Exception as error:
                LOG.error("character switch to %s: motion prewarm failed: %s", cid, exception_detail(error))
        return done

    def _follow_voice(self):
        """After a switch, outside the switch and mouth locks: a voice built for another engine than the on-screen
        character's binding asks for, or one that speaks while the provider cannot speak her or the other way round,
        is rebuilt for her and the old one closed; otherwise the voice stays, which _swap_held retargeted. Whether she
        speaks follows her voice now, which a saved interface voice gives or takes. Whether the voice stayed."""
        if self.rebuild_voice is None:
            return True
        with self._voice_lock:
            with self._switch_lock:
                self.character_voice_enabled = self.bindings.voice(self.character) is not None
            voice = self.voice
            held = voice.reason if isinstance(voice, NoVoice) and voice.reason.startswith("unsupported:") else None
            if self.bindings.voice_provider == self.voice_kind \
                    and unsupported(self.bindings, self.character) == held:
                return True
            self._rebuild_voice_locked()
        return False

    def renew_voice(self):
        """Rebuilds the on-screen character's voice as a switch does, for a change her binding does not show: the
        current Breeze model."""
        with self._voice_lock:
            self._rebuild_voice_locked()

    def _rebuild_voice_locked(self):
        old, relay = self.voice, self.speech
        self.rebuild_voice(self.character)
        # Closed once replaced, so no new line starts the old engine again; a line it speaks now ends text only.
        old.close()
        if relay is not None:
            relay.wake_readers()
        elif self.speech is not None:  # the /events streams see it now and end, so their hosts ask for /speech
            with self.registry.cv:
                self.registry.cv.notify_all()

    def prepare_switch(self, cid):
        """POST /character/prepare:(status, body). Every check passes before anything changes; then the
        switch opens and the turn, speech and behaviors in flight end. The new mouth is built now, for commit."""
        try:
            known = self.characters.registered(cid)
            if known:
                self.characters.load_card(cid)
        except (ValueError, FileNotFoundError) as error:
            code, detail = package_failure(error)
            if not isinstance(error, PackageError):  # past the library's own checks, a ValueError is the persona card's
                code = "missing_or_escaping_file" if isinstance(error, FileNotFoundError) else "invalid_persona_or_lore"
            LOG.warning("character prepare %s: %s: %s", cid, code, detail)
            return 400, {"error": code, **({"detail": detail} if detail else {})}
        if not known:
            return 400, {"error": "unknown_character"}
        with self._switch_lock:
            if self.switch is not None:
                return 409, {"error": "switching"}
            if cid == self.character:
                return 409, {"error": "same_character"}
            mouth = self._new_mouth(cid)
            switch_id = f"k2-{uuid.uuid4().hex[:12]}"
            self.switch = {"switch_id": switch_id, "to": cid, "expires_at": self.clock() + SWITCH_LEASE, "mouth": mouth}
            generation = self._switch_cut()
            self.spatial.cancel_all("character_switch")
        return 200, {"switch_id": switch_id, "turn_generation": generation}

    def commit_switch(self, switch_id):
        """POST /character/commit:(status, body). Preparation failure leaves the role and lease in place."""
        with self._switch_lock:
            switch = self.switch
            if switch is None or switch["switch_id"] != switch_id:
                done = self._commit_of(switch_id)
                return (404, {"error": "unknown_switch"}) if done is None else (200, dict(done))
        # Wait for any active line to finish before taking _mouth_lock -> _switch_lock; abort and reset stay unblocked.
        with self._mouth_cv:
            self._mouth_cv.wait_for(lambda: self._streaming_lines == 0)
        with self._mouth_lock:
            with self._switch_lock:
                if self.switch is not switch:  # aborted, past its lease or reset meanwhile
                    done = self._commit_of(switch_id)
                    return (404, {"error": "unknown_switch"}) if done is None else (200, dict(done))
                try:
                    done = self._swap_held(switch["to"], switch["mouth"], switch_id=switch_id)
                except Exception as error:
                    detail = exception_detail(error)
                    LOG.error("character commit to %s failed: %s", switch["to"], detail)
                    return 500, {"error": "commit_failed", "detail": detail}
        if self.thoughts is not None:
            self.thoughts.forget()
        if self._follow_voice():
            self.voice.warm()
        return 200, dict(done)

    def abort_switch(self, switch_id):
        """POST /character/abort:(status, body); persona, voice and character_generation stay."""
        with self._switch_lock:
            if self.switch is not None and self.switch["switch_id"] == switch_id:
                self.switch = None
                return 200, {}
            done = self._commit_of(switch_id)
        return (404, {"error": "unknown_switch"}) if done is None else (409, {"error": "committed", "id": done["id"]})

    def _commit_of(self, switch_id):
        """The 200 body of switch_id's commit within SWITCH_KEPT, else None."""
        done = self._committed.get(switch_id)
        return done[1] if done is not None and self.clock() - done[0] < SWITCH_KEPT else None

    def _switch_due(self):
        """One tick: a switch past its lease is aborted."""
        with self._switch_lock:
            if self.switch is not None and self.clock() >= self.switch["expires_at"]:
                self.switch = None

    def switch_state(self):
        """GET /state `switching`: {switch_id, to, expires_at (ISO 8601)}, or None."""
        switch = self.switch
        return switch and {"switch_id": switch["switch_id"], "to": switch["to"],
                           "expires_at": wall(switch["expires_at"])}

    def set_avatar(self, visible, reason):
        """PUT /avatar/visibility:the new {visible, reason, since}. Hiding stops at once the speech of a
        proactive line or an announcement; a user's line plays on, and the local engine stops once it has ended."""
        since = self.avatar["since"] if visible == self.avatar["visible"] else wall(self.clock())
        hiding = self.avatar["visible"] and not visible
        showing = visible and not self.avatar["visible"]
        if hiding or showing:
            self._hides = self._spans(self._hides, math.inf if hiding else None)
        if showing:
            with self._ritual_lock:
                self._ritual_kinds = None  # the shell may have dropped her cue while she was hidden
        self.avatar = {"visible": visible, "reason": reason, "since": since}
        self.avatar_reported.set()
        self.user_now.set_overrides(hidden=not visible)
        if hiding or showing:
            self.voice.set_hidden(hiding)
        self.spatial.wake()
        if self.desk is not None:
            self.desk.span("visible", visible)
        voiced = self._voiced
        if hiding and voiced is not None and not self._user_started(voiced[0]):
            self._cut("hide")
        if hiding:
            self.live.stop("hidden")
            self.guide.clear("hidden")
            self._leave_table("hidden")
        if hiding and self.capture is not None:
            self.capture.withdraw("paused")
        return dict(self.avatar)
