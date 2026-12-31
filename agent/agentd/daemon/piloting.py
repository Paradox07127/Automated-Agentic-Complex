class PilotingMixin:
    """Who answers the user: a program that drives her does so in its own topic, she herself in every other."""

    @property
    def pilot(self):
        """The piloting.pilot.Pilot that answers the user now, or None."""
        pilot = self.boarded
        return pilot if pilot is not None and pilot.topic == self._active_conversation() else None

    def board(self, pilot):
        """Why pilot may not drive her, or None once it does."""
        with self._switch_lock:
            if self.no_character:
                return "no_character"
            if self.live.active():
                return "busy"
            refused = self.outside.hold(pilot, lambda: self.avatar["visible"])
            if refused is not None:
                return refused
            with self._write_lock:
                if self.outside.holder is not pilot:  # she was hidden meanwhile
                    return "hidden"
                pilot.topic = self.history.conversations.open_pilots(pilot.name)
                self.boarded = pilot
            self.cancel_turn("client_cancel")
            self._topic_changed(pilot.topic)
        pilot.begin()
        return None

    def _alight(self):
        with self._write_lock:
            pilot, self.boarded = self.boarded, None
            self.history.conversations.go_home(pilot.topic)
        pilot.left()
        self._topic_changed(pilot.topic)

    def _topic_changed(self, ident):
        self.retire_foreground()
        self.feed.publish("conversation", {"action": "activated", "conversation_id": ident})
        self.presence_feed.poke()

    def take_back(self):
        """The user takes her back, also from a bot that still connects; whether a program drove her."""
        self.boarding = None
        pilot = self.boarded
        if pilot is None:
            return False
        self.cancel_turn("stop")
        self.outside.release(pilot)
        return True
