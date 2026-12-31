"""When she makes one of her recorded sounds or says a recorded line (voice.own_sounds)."""
import random
import secrets
import time

from brain import persona
from brain.language import localized
from brain.persona import BASE_LANGUAGE, cue
from daemon.line import TEXT_HOLD_MAX_MS
from observation.privacy import saved_switch
from observation.user_now import ABSENT
from traces.trace_store import new_trace_id

# touch -> the emotion of its sound where her nature names none
TOUCH_FELT = {"pat": "happy", "pinch": "surprised", "drag": "surprised", "splash": "surprised", "splash_annoyed": "sulky"}
# of these, the touches that put it on her face as well
TOUCH_FACE = {"splash", "splash_annoyed"}
RECORDED = "recorded."  # the event of a recorded line is this and what it answers
RESTS = 3  # lines about resting in a day
AWAY = 600.0  # seconds away from which she greets the user's return


class RecordedMixin:
    own_sounds = None  # voice.own_sounds.OwnSounds while the voice feature is on
    _act = None  # what her routine had her do at the last beat
    _sounds_held = 0.0  # time.monotonic() until which hold_speech keeps recordings back

    def _records_on(self):
        return self.own_sounds is not None and saved_switch(self.privacy_config, "voice_own_sounds")

    def _records_heard(self, asked=False):
        """Whether a recording may be heard now, whatever she says herself. asked: it answers what the user sent her, so what silences her
        reply alone silences it."""
        return self._records_on() and time.monotonic() >= self._sounds_held and not self.closing \
            and not self._text_only("text" if asked else "proactive", language=False) and not self.live.active() and not self._voice_trials \
            and (asked or self.gate.moment().touched and not any(self.user_now.snapshot()["flags"][why] for why in ("fullscreen", "user_speaking")))

    def _speaks_chinese(self):
        return self.word_language() == BASE_LANGUAGE

    def _hers_for_user(self):
        """What her recordings call the user, "" while the user goes by it."""
        title = self.memory.title()
        hers = persona.localized(self.characters.load_card(self.character), BASE_LANGUAGE).get("user_title", "")
        return hers if title not in (None, hers) else ""

    def sounding(self):
        """Whether her voice or a recording is heard, a mere sound too: words of hers in the same turn would cut it."""
        return self.speech is not None and self.speech.busy() or self.own_sounds is not None and self.own_sounds.relay.busy()

    def cut_recording(self):
        if self.own_sounds is not None and (speech := self.own_sounds.relay.cancel(immediate=True)):
            self._speech_cancelled(speech, "client_cancel")

    def make_sound(self, names):
        """Plays one of the sounds names, unless she talks, is about to or has paused in what she says."""
        if names and self._records_heard() and not self.talks() and all(line.utterance_id is None for line in tuple(self._live_lines)):
            self.own_sounds.sound(names, words=self._speaks_chinese())

    def answer_emote(self, emote):
        """Her sound, her face and a gesture for an emote (Message.emote) the user sent, ahead of any words."""
        self.cut_recording()
        if self._records_heard(asked=True) and not self._voice_busy():
            own, names, words = self.own_sounds, emote["sounds"], self._speaks_chinese()
            kinds = dict.fromkeys(name.rpartition("_")[0] for name in names)
            # The next best where she has none of them, or the one she has was heard last.
            own.sound(names, words) or own.sound([name for kind in kinds for name in own.kind(kind)], words)
        line_id, generation, trace_id = "emote-" + secrets.token_hex(6), self.turn_generation, new_trace_id()
        self._clause_intent(line_id, emote["intent"], emote["emotion"], generation, trace_id, None)
        self._text_line(line_id, generation, trace_id, TEXT_HOLD_MAX_MS)

    def sound_of_touch(self, kind, emotion):
        """kind: of TOUCH_FELT. emotion: what it puts on her face, None for nothing."""
        if self.own_sounds is not None:
            self.make_sound(self.own_sounds.felt(emotion or TOUCH_FELT[kind]))

    def sound_of_clip(self, clip):
        """The sound of the motion that starts on her body; none for the nods that go with the user's typing."""
        if self.own_sounds is not None and (names := self.own_sounds.of_clip(clip)) \
                and not self.gate.moment().why and not self.user_now.snapshot()["typing"]:
            self.make_sound(names)

    def sound_of_greeting(self):
        if self.own_sounds is not None and self.character is not None and not self.gate.moment().why and not self._hers_for_user():
            self.make_sound(self.own_sounds.kind("greetingendmin") or self.own_sounds.kind("positive"))

    def recorded_line(self, kind):
        """(kind, its words) of a recorded line, as _scripted_line; None in another language, without one or a character, or when it was heard last."""
        if self.character is None or not self._records_on() or not self._speaks_chinese():
            return None
        hers = self._hers_for_user()
        texts = [text for text in self.own_sounds.fresh(kind) if not hers or hers not in text]
        return (RECORDED + kind, random.choice(texts)) if texts else None

    def play_recorded(self, event, text, line_id):
        """Plays the line recorded_line gave, as its words show; its utterance_id, None when it may not be heard."""
        if self._records_heard():
            return self.own_sounds.line(event.removeprefix(RECORDED), text, line_id)

    def returned(self, record):
        """record: Return.returned()'s."""
        if record["why"] is None and record["away_s"] >= AWAY and not self.greeting_owed() and self.gate.check("back") is None:
            self.sound_of_greeting()

    def sit_to_rest(self):
        """As she goes to sit down and do nothing: a line about resting, else a sigh."""
        plan, before = self.spatial.director.routine.plan, self._act
        self._act = plan and plan["name"]
        if self._act != "quiet_sit" or before == self._act or self.own_sounds is None or self.gate.check("rest") is not None \
                or self.user_now.snapshot()["presence"] in ABSENT or self._occupied():
            return
        scripted = self._records_heard() and self.gate.said_today("rest") < RESTS and self.recorded_line("rest")
        if scripted:
            self.claim_line(secrets.token_hex(6), cue("rest", "You are going to rest for a while.", "").strip(), reason={"code": "ritual", "kind": "rest"},
                            scripted=scripted)
        else:
            self.make_sound(self.own_sounds.felt("sleepy"))
