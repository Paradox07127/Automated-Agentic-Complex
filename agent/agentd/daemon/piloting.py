import logging
import sqlite3

from infra import plugins

LOG = logging.getLogger(__name__)


class PilotingMixin:
    """Who answers the user: a program that drives her does so in its own topic, she herself in every other.
    self.boarded and self.boarding change only under _switch_lock, and what follows compares them by identity: two programs can have one name."""

    @property
    def pilot(self):
        """The piloting.pilot.Pilot that answers the user now, or None."""
        pilot = self.boarded
        return pilot if pilot is not None and self.avatar["visible"] and pilot.topic == self._active_conversation() else None

    def pilot_for(self, said):
        """The one that answers said, a daemon.line.Message. What she wrote for a button goes to no program, for the user saw other words,
        nor does the answer to a question she asked."""
        return self.pilot if said.shown in (None, said.text) and not said.question else None

    def connect_bot(self, ident, make):
        """Connects the user's bot and has it drive her: why it does not, "" when that was called off meanwhile, None once it does.
        make: what bots.get() gives -> its Pilot."""
        with self._switch_lock:
            if self.closing or not plugins.on("external_access"):
                return ""
            if not self.avatar["visible"]:
                return "hidden"
            ticket = self.boarding = [ident]  # before the bot is read: an edit from here on calls this off
        pilot = None
        try:
            if (found := self.bots.get(ident)) is None:
                return ""
            reached = make(*found)
            with self._switch_lock:
                if self.boarding is not ticket or self.closing:
                    return ""  # before connect() sends the key
            if (refused := reached.connect()) is not None:
                return refused
            pilot = reached
            with self._switch_lock:
                if self.boarding is not ticket or self.closing:
                    return ""
                self.take_back()
                return self.board(pilot)
        finally:
            with self._switch_lock:
                if self.boarding is ticket:
                    self.boarding = None
            if pilot is not None and self.boarded is not pilot:
                pilot.left()

    def board(self, pilot):
        """Why pilot may not drive her, or None once it does."""
        with self._switch_lock:
            if self.boarded is pilot and self.outside.holder is pilot:
                return None
            if self.no_character:
                return "no_character"
            if self.live.active():
                return "busy"
            refused = self.outside.hold(pilot, lambda: self.avatar["visible"] and pilot.connected())
            if refused is not None:
                return refused
            if self.boarded is not None:  # the one before let go, and its thread waits for the lock
                self._alight()
            try:
                with self._write_lock:
                    pilot.topic = self.history.conversations.open_pilots(pilot.name, pilot.talk)
                    self.boarded = pilot
                self.cancel_turn("client_cancel")
                self._topic_changed(pilot.topic)
                pilot.begin()
            except BaseException:
                self.outside.release(pilot)
                raise
        return None

    def _alight(self):
        pilot, self.boarded = self.boarded, None
        pilot.left()
        try:
            with self._write_lock:
                home = self.history.conversations.go_home(pilot.topic)
        except sqlite3.Error:
            LOG.exception("pilot_topic_not_left")  # the chat page says that nobody answers there
            home = None
        if home is not None:
            self._topic_changed(home)
        self.presence_feed.poke()

    def _topic_changed(self, ident):
        self.retire_foreground()
        self.feed.publish("conversation", {"action": "activated", "conversation_id": ident})
        self.presence_feed.poke()

    def take_back(self, bot=None):
        """The user takes her back from who drives her or is about to. bot: only from that one of their bots, by its id."""
        with self._switch_lock:
            if self.boarding is not None and bot in (None, *self.boarding):
                self.boarding = None
            pilot = self.boarded
            if pilot is None or bot is not None and (pilot.bot is None or pilot.bot["id"] != bot):
                return
            with self._turn_lock:
                voiced = self._voiced and self._voiced_lines.get(self._voiced[0])
                if pilot in (self._line.pilot, self._line.apart):
                    self.cancel_turn("stop")
                elif voiced and pilot in (voiced.pilot, voiced.apart):
                    self.cancel_run_speech(voiced.line_id)
            self.outside.release(pilot)
            if self.boarded is pilot:  # it had let go already, and its thread waits for the lock
                self._alight()

    def let_go(self):
        """No program drives or holds her any more, nor will a bot that still connects."""
        with self._switch_lock:
            self.boarding = None
            self.outside.release()

    def shut_programs_out(self):
        """No program drives or holds her any more, and none that is connected is heard."""
        with self._switch_lock:
            self.boarding = None
            self.outside.end()
