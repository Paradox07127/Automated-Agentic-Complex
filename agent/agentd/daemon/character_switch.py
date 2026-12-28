from contextlib import contextmanager, suppress
import logging
import math
import os
import secrets
import threading

from brain import persona
from daemon.error_record import exception_detail
from character.binding import effective, motion_service_available, temper
from character_library import ID, read_json
from motion.chooser import MotionChooser, SEEDS
from motion.edits import motion_graph
from motion.performer import TRIED_DIR, TriedStore
from personal.memory import CHARACTER_OWNER_PREFIX
from infra import plugins
from infra.localtime import wall
from voice.voice_provider import NoVoice, unsupported

LOG = logging.getLogger(__name__)
LAST_WORDS = 25.0  # seconds a switch waits for the line it cut to end before it goes on without it


class CharacterSwitchMixin:
    rebuild_voice = None  # cid -> makes cid's provider server.voice and server.speech; None keeps the voice
    voice_kind = None
    motion_holds = 0  # motions under way that need the graphics memory of her voice's model
    _voice_lock = threading.Lock()  # one voice rebuild at a time
    _motion_key = None

    def user_title(self):
        title = self.memory.title()
        card = persona.localized(self.characters.load_card(self.character), self.word_language())
        return persona.prompt_user(persona.called(card, title))

    def history_retention(self):
        """Seconds trace events are kept; None keeps them all."""
        return None if self.character_agent is None else self.character_agent.retention()

    def forget_character(self, cid):
        """(status, reply). What only she remembers goes, with the motions tried on her."""
        with self._switch_lock:
            # The last one has nobody to give way to, and a damaged one may have no renderer to switch with.
            if cid == self.character and self.characters.ids() != [cid] and self.characters.available(cid):
                return 409, {"error": "character_changed"}
            tried = self.motion.tried if self.motion is not None else TriedStore(self.state_dir / TRIED_DIR)
            tried.forget_character(cid)
            hers = "all", CHARACTER_OWNER_PREFIX + cid
            facts = self.memory.ids(*hers)
            self.delete_facts(facts, lambda: self.memory.clear(*hers))
            self.mood.reset(cid)
        return 200, {"facts_deleted": len(facts)}

    def finish_removals(self):
        """Characters an earlier version took out of the library before it had deleted their memories as asked."""
        library = self.characters.catalog and self.characters.library()
        if library is None or not (folder := library.root / ".uninstall-cleanup").exists():
            return
        state_dir = os.path.normcase(str(self.state_dir.resolve()))
        installed = None
        for path in folder.glob("character-*.json"):
            try:
                record = read_json(path)
            except ValueError as error:
                LOG.warning("Cannot read removal record %s: %s", path, error)
                continue
            cid = path.stem.removeprefix("character-")
            if not isinstance(record, dict) or record.get("state_dir") != state_dir \
                    or record.get("stage") not in ("facts", "state") or not ID.fullmatch(cid):
                continue
            if installed is None:
                try:
                    current = library.snapshot()
                except (OSError, ValueError) as error:
                    LOG.warning("Cannot check removed characters: %s", error)
                    current = None
                if current is None or current["revision"] < 1:
                    if self.memory.ids("all", CHARACTER_OWNER_PREFIX + cid):
                        return False
                    continue
                if current["unread"]:  # she may still be installed, but her unreadable entry cannot run a job
                    return
                installed = {entry["id"] for entry in current["characters"]}
            if cid not in installed and self.forget_character(cid)[0] != 200:
                return False
            path.unlink()
        with suppress(OSError):
            folder.rmdir()

    def set_character(self, cid):
        """ValueError or FileNotFoundError for a character that does not load, before anything is cancelled; whether she changed."""
        self.characters.load_card(cid)
        with self._switched:
            self._switching += 1  # no line starts until the last one asked for stands
        try:
            with self._one_switch:
                with self._switch_lock:
                    if cid == self.character:
                        return False
                    mouth = self._new_mouth(cid)
                    self._switch_cut()
                with self._mouth_cv:
                    if not self._mouth_cv.wait_for(lambda: self._streaming_lines == 0, LAST_WORDS):
                        LOG.warning("character switch to %s: a line of %s did not end in %s s", cid, self.character, LAST_WORDS)
                        self._mouth_left += 1
                        self._streaming_lines = 0
                        self._mouth_cv.notify_all()
                with self._mouth_lock:
                    with self._switch_lock:
                        for line in tuple(self._live_lines):
                            line.set()
                        self._swap_held(cid, mouth)
        finally:
            with self._switched:
                self._switching -= 1
                self._switched.notify_all()
        if self.thoughts is not None:
            self.thoughts.forget()
        self._follow_voice()
        return True

    @contextmanager
    def _no_switch(self):
        """Holds the switch lock once no switch waits or runs."""
        with self._switched:
            self._switched.wait_for(lambda: not self._switching)
            yield

    def _new_mouth(self, cid):
        return None if self.mouth_factory is None else self.mouth_factory(cid)

    def _leave_table(self, reason):
        if self.card_table is not None:
            from api.play import leave_table
            leave_table(self, reason)

    def _switch_cut(self):
        self.live.stop("character_switch")
        self._leave_table("leave")
        self._cut("switch")
        self.spatial.cancel_all("character_switch")

    def motion_chooser(self, cid, package=None):
        """None for no character or a package without motion tables."""
        if cid is None:
            return None
        if package is None:
            package = self.characters.body(cid)
        seeds = {stream: secrets.randbits(32) for stream in SEEDS}
        if not (package.root / "animation" / "intent-motion-map.json").is_file():
            return None
        links = {} if self.motion_edits is None else self.motion_edits.links(cid)
        chooser = MotionChooser(package.root, seeds, links, motion_graph(package, links) if links else None)
        chooser.package_key = package.key_text
        if self.motion is not None:
            chooser.walks = self.motion.walks(package)
        if self.motion_edits is not None:
            self.motion_edits.apply(cid, chooser)
        return chooser

    def _use_motion(self, key, chooser, reactions=None):
        self.spatial.use_motion(chooser, reactions=reactions)
        self._motion_key = key

    def _motion_package_due(self):
        with self._switch_lock:
            cid = self.character
            if cid is None:
                return
            try:
                package = self.characters.body(cid)
                key = package.key
                if key == self._motion_key:
                    return
                self.mood.take_temper(cid, temper(self, cid))
            except (ValueError, OSError):
                return
            LOG.info("motion package of %s: %s -> %s", cid, self._motion_key, key)
            self.spatial.reload_motion(self.motion_chooser(cid, package))
            self._motion_key = key
            self.registry.feed_again()
        if motion_service_available(self):
            self.motion.prewarm(effective(self, cid)["motion"]["driver"])

    def _swap_held(self, cid, mouth):
        package = self.characters.body(cid)
        key, chooser = package.key, self.motion_chooser(cid, package)
        reactions = self.spatial.prepare_motion(chooser)
        bindings = getattr(self, "bindings", None)
        voice = self.characters.voice(cid) if bindings is None else bindings.voice(cid)
        self.mood.take_temper(cid, temper(self, cid))
        with self._write_lock:
            if plugins.on("light_ai"):
                with self.history.lock, self.history.db:
                    self.history.conversations._active(cid)
                self.history.conversations.character_id = cid
            self.character_voice_enabled = voice is not None
            if mouth is not None:
                self.mouth = mouth
            with self.worklog.changing_character():
                self.character, self.character_since = cid, self.clock()
                self._gift_pending = None
        # She has changed: a step failing from here is logged and the switch still answers 200.
        steps = (("noting the character's time", lambda: self.memory.character_came(cid)),
                 ("leaving the card table", lambda: self._leave_table("leave")),
                 ("retiring foreground", self.retire_foreground),
                 ("character agent switch", lambda: self.character_agent.restart_lines()),
                 ("motion chooser", lambda: self._use_motion(key, chooser, reactions)),
                 ("feed replay", self.registry.feed_again),
                 ("motion prewarm", lambda: motion_service_available(self)
                  and self.motion.prewarm(effective(self, cid)["motion"]["driver"])))
        for name, step in steps:
            try:
                step()
            except Exception as error:
                LOG.error("character switch to %s: %s failed: %s", cid, name, exception_detail(error))

    def _follow_voice(self):
        """Outside the switch and mouth locks."""
        if self.rebuild_voice is None:
            return
        with self._voice_lock:
            with self._switch_lock:
                self.character_voice_enabled = self.character is not None and self.bindings.voice(self.character) is not None
            voice = self.voice
            held = voice.reason if isinstance(voice, NoVoice) and voice.reason.startswith("unsupported:") else None
            if self.bindings.voice_provider != self.voice_kind \
                    or unsupported(self.bindings, self.character) != held:
                self._rebuild_voice_locked()

    def renew_voice(self):
        with self._voice_lock:
            self._rebuild_voice_locked()

    def _rebuild_voice_locked(self):
        old = self.voice
        self.rebuild_voice(self.character)
        # closed once replaced, so no new line starts the old engine again
        cut = old.close() or ()
        for clauses in cut:
            self._speech_cancelled(clauses[0], "voice_closed", old.relay())  # the renderer still plays what it holds of it
            for speech_id in map(old.relay().added_as, clauses):  # no receipt comes for it: what it points at shows now
                self.live.reached(speech_id, started=False)
                self.guide.reached(speech_id)
        if cut:
            self.spatial.motion({"kind": "voice", "on": False})

    def set_avatar(self, visible, reason):
        since = self.avatar["since"] if visible == self.avatar["visible"] else wall(self.clock())
        hiding = self.avatar["visible"] and not visible
        showing = visible and not self.avatar["visible"]
        if hiding or showing:
            self._hides = self._spans(self._hides, math.inf if hiding else None)
        self.avatar = {"visible": visible, "reason": reason, "since": since}
        if self.motion is not None and self.motion.show(visible and self.character is not None) and motion_service_available(self):
            self.motion.prewarm(effective(self)["motion"]["driver"])
        self.avatar_reported.set()
        self.user_now.set_overrides(hidden=not visible)
        self.spatial.wake()
        self.desk.visible(visible)
        voiced = self._voiced
        if hiding and voiced is not None and self.of_her_own(voiced[0]):
            self._cut("hide")
        if hiding:
            self._withdraw_screen("hidden")
            self._leave_table("hidden")
        return dict(self.avatar)
