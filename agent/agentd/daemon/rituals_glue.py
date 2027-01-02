from contextlib import contextmanager
import datetime
import logging
import secrets
import sqlite3
import threading
import time

from brain.language import localized
from brain import persona
from brain.persona import BASE_LANGUAGE, cue
from character import gifts, letters, outfit
from character.binding import bound, effective
from character.moment import OWN
from character.thoughts import THOUGHTS
from character_agent.services.semantic import room
from daemon.line import TEXT_HOLD_MAX_MS
from daemon.recorded import TOUCH_FACE, TOUCH_FELT
from personal.rituals import CHANGED, SOAKED, SPRAYED_ENOUGH, SPRAYED_SAYS, TAP, TAPS, TEMPLATES, month_day, pick_line
from infra import plugins
from traces.trace_store import new_trace_id
from voice.speech import TEXT_LANGUAGES

LOG = logging.getLogger(__name__)
LETTER_RETRY = 1800.0  # seconds after a birthday letter that did not come
WORDS_OVER = 5.0  # seconds without a word of hers after which a turn under way is work

TAP_REGION_TEXT = {
    "head_top": "the top of your head",
    "head": "your head",
    "face": "your face",
    "cheek_l": "your left cheek",
    "cheek_r": "your right cheek",
    "hair": "your hair",
    "accessory": "an accessory you wear",
    "chest": "your chest",
    "waist": "your waist",
    "arm": "your arm",
    "hand_l": "your left hand",
    "hand_r": "your right hand",
    "leg": "your leg",
    "skirt": "your skirt hem",
    "body": "your body",
}
# region -> what a click there is to her mood; one elsewhere is a word to her
TAP_FELT = {"head": "pat", "head_top": "pat", "hair": "pat", "cheek_l": "pinch", "cheek_r": "pinch"}
GIFT_TEXT = {"zh-Hans": ("（送了你一份礼物）", "（送了你 {count} 份礼物）"), "en": ("(gave you a gift)", "(gave you {count} gifts)"),
             "ja": ("（プレゼントを贈った）", "（プレゼントを {count} 個贈った）")}
# the text for gifts with names, one name in it and what stands between two
GIFT_NAMED = {"zh-Hans": ("（送了你{}）", "「{}」", ""), "en": ("(gave you {})", '"{}"', ", "), "ja": ("（{}を贈った）", "「{}」", "")}


class RitualsGlueMixin:
    _sprayed_of = None  # whom the drone that is out has hit

    def _scripted_line(self, event):
        """None when this card has no matching translation."""
        if self.character is None:
            return None
        card = self.characters.load_card(self.character)
        language = self.reply_language_now() or BASE_LANGUAGE
        title = self.memory.title()
        own = persona.localized(card, language).get("user_title", "")
        if title is not None and len(own) >= 2:
            card = {**card, "lines": {event: [{language: entry[language].replace(own, title)}
                                              for entry in card.get("lines", {}).get(event, []) if language in entry]}}
        text = pick_line(card, event, language, self._last_scripted.get((self.character, event)))
        return (event, text) if text is not None else None

    def tap(self, character_id, count=1, region=None):
        lane = self._line_lane()
        with self._switch_lock:
            if character_id != self.character:
                return 409, {"error": "character_changed"}
            if self.spatial.dancing():
                self.gate.report("tap", "P1", "dancing")
                return 200, {"kind": None}
            if self.live.active():
                return 200, {"kind": None}
            if self.boarded is not None:
                if (pilot := self.pilot) is not None and self.outside.holder is pilot:
                    pilot.tap(count, region if count == 1 else None)
                return 200, {"kind": None}
            scripted = None
            if self.mouth is None or not lane:
                if region in ("cheek_l", "cheek_r"):
                    scripted = self._scripted_line("cheek_pinch") or self._scripted_line("tap")
                else:
                    scripted = self._scripted_line("head_pat" if region in ("head", "head_top", "hair") else "tap")
                if scripted is None:
                    return 200, {"kind": None}
            if self.busy() or self._live_lines:
                speaking = self._mouth_lock.locked() or self._streaming_lines > 0 or self._voice_busy()
                working = not speaking and (bool(self._live_lines) or self.character_agent.busy())
                return 409, {"error": "busy", "while": "working" if working else "speaking"}
            facts, aim = TAP if count == 1 else TAPS
            line_id = secrets.token_hex(6)
            place = TAP_REGION_TEXT[region] if region is not None else "you"
            facts = facts.format(count=count, place=place, user_title=self.user_title())
            if self.start_line(line_id, cue("tap", facts, aim, region=region, count=count),
                               reason={"code": "tap"}, source="tap", scripted=scripted) is False:
                return 409, {"error": "busy", "while": "dancing"}
        return 202, {"line_id": line_id, "kind": "tap"}

    def spray_begins(self):
        """The first water of a drone that came out reached her."""
        with self._switch_lock:
            self._sprayed_of, self._sprayed = self.character, 0

    def sprayed(self, seconds):
        """How long the user has sprayed her since then. Told of another character, or after a later time, it changes nothing."""
        with self._switch_lock:
            if self.character != self._sprayed_of or seconds <= self._sprayed:
                return
            before, self._sprayed = self._sprayed, seconds
            if before < SPRAYED_SAYS <= seconds:
                self.soaked()
        if before < SPRAYED_ENOUGH <= seconds:
            self.touched("splash_annoyed")

    def soaked(self):
        """The user has sprayed her for a while: she says a line about it where a tap would have been answered."""
        may = lambda: plugins.on("water_play") and not (self.hidden() or self.spatial.dancing() or self.spatial.at_table())  # noqa: E731
        with self._switch_lock:
            if self.character is None or self.mouth is None or not may() or not self._line_lane() or self.live.active() \
                    or self.boarded is not None or self.busy() or self._live_lines:
                return
            facts, aim = SOAKED
            self._water_line = secrets.token_hex(6)
            self.start_line(self._water_line, cue("soaked", facts.format(user_title=self.user_title()), aim), may, {"code": "tap"}, "tap")

    def garments(self, body):
        """body: C3's garments of her renderer. One of another character changes nothing."""
        with self._switch_lock:
            if (character := self.character) != body["character"]:
                return
            kinds = outfit.kinds(self, character, body["appearance"]) if body["changes"] or body["off"] else {}
            felt = self.outfit.take(character, body, kinds)
        for kind in felt:
            self.touched(kind, character)

    def garments_due(self):
        """A pull that goes on, and the line about what came off or went back on."""
        for kind in self.outfit.tick():
            self.touched(kind)
        if (changed := self.outfit.remark()) is None:
            return
        may = lambda: plugins.on("garment_pull") and not (self.hidden() or self.gate.moment().why)  # noqa: E731
        with self._switch_lock:
            if self.mouth is None or not may() or not self._line_lane() or self.boarded is not None or self._occupied() or self._talking():
                return
            (off, on), (facts, more, aim) = changed, CHANGED
            facts = " ".join(text.format(user_title=self.user_title(), what=what) for text, what in ((facts, off), (more, on)) if what)
            self._outfit_line = secrets.token_hex(6)
            if self.start_line(self._outfit_line, cue("outfit", facts, aim), may, {"code": "tap"}, "tap") is not False:
                self.outfit.said()

    def own_birthday(self):
        """Whether today is the birthday in the game's profile of the character shown."""
        package = self.characters.package(self.character) if self.character is not None else None
        if package is None or package.game_ref is None:
            return False
        if self._born is None or self._born[0] != package.key_text:
            text = next((field.get("value") for field in package.game_data()["fields"] if field["label"] == "生日"), None)
            self._born = package.key_text, month_day(text or "")
        now = datetime.datetime.fromtimestamp(self.clock())
        return self._born[1] == (now.month, now.day)

    def greeting_owed(self):
        """Whether the user is here and still waits for her first greeting of the day."""
        if self.rituals is None:
            return False
        if self._greeting_owed and not self.rituals.due():
            self._greeting_owed = False
        return self._greeting_owed

    def greet_day(self):
        """Says the first greeting of the day as soon as she may speak and has told the results that wait; it is a welcome back like any other."""
        may = lambda: self.gate.check("back") is None  # noqa: E731
        if not self._greeting_owed or not may() or self._occupied() or self.spatial.dancing() or not self.greeting_owed() \
                or self._results_waiting() is not None:
            return
        kinds, scripted = self.rituals.due(), None
        route = self.character_agent.engine.public(wait=False)["routes"]["chat"]
        if not route["ready"]:
            if (route["error"] or "").endswith(("_pending", "_checking")):
                return
            scripted = self._scripted_line("greeting_morning" if kinds[0] == "morning" else kinds[0])
            if scripted is None:
                self.sound_of_greeting()
                self._greeting_owed = False
                return

        def recheck():
            if may():
                return True
            self._greeting_owed = True
            return False
        facts, aim = TEMPLATES[kinds[0]]
        facts = facts.format(**self.rituals.facts(self.word_language(), self.own_birthday()), user_title=self.user_title())
        line_id = secrets.token_hex(6)
        self.gate.report("back", OWN, None, line_id)
        if scripted is None:
            self.sound_of_greeting()
        self._greeting_owed, self._greeting_line = False, line_id  # one that fails is not tried again before the next return
        if not self.claim_line(line_id, cue(kinds[0], facts, aim), recheck, {"code": "ritual", "kind": kinds[0]},
                               scripted=scripted, on_voiced=lambda: self.rituals.said(kinds, line_id)):
            self._greeting_owed = True

    def letter_due(self):
        """On the user's birthday she writes them one letter, in a thread of its own."""
        if None in (self.letters, self.thoughts, self.character) or not self.avatar_reported.is_set() or self.hidden() \
                or time.monotonic() < self._letter_after or self._letter_thread.is_alive() or not self.rituals.birthday() \
                or self.letters.has(self._letter_id()):
            return
        self._letter_thread = threading.Thread(target=self.write_letter, args=(self._letter_id(),), name="letter", daemon=True)
        self._letter_thread.start()

    def _letter_id(self):
        return f"letter-{datetime.date.fromtimestamp(self.clock()).year}"

    def write_letter(self, ident):
        character, agent, forgets, name = self.character, self.character_agent, self.letters.forgets, self.memory.title()

        def known():
            """No chat: the letter stays, and a message can hold what the user has since taken back or she saw on the screen."""
            if character != self.character or forgets != self.letters.forgets or name != self.memory.title() or self.hidden() \
                    or not self.rituals.birthday():
                return None
            return agent.knowledge(temporary=True).known()

        def calls():
            # The same error can come from a call or from the wait that keeps the next one out.
            return self.usage.today()["by_call"].get("letter", {}).get("calls", 0)

        before = calls()
        try:
            text, stands = letters.write(agent.semantic, known, room(letters.LONGEST, agent.semantic.reply()))
        except ValueError as error:
            if str(error) != "semantic_cancelled" and calls() > before:
                self._letter_after = time.monotonic() + LETTER_RETRY
            LOG.info("no birthday letter this time: %s", error)
            return
        with self._switch_lock:
            language = self.word_language()
            card, _ = bound(self.characters.load_card(character), effective(self, character))
            card = persona.called(persona.localized(card, language), name)
            with self.letters.db.lock:  # nothing they came from goes between the look and the write
                if stands():
                    self.letters.add(ident, character, letters.title(language, card.get("user_title")), f"{text}\n\n{card['name']}", self.clock())

    def touched(self, kind, character=None):
        """character: whom the user touched, None for the one shown."""
        if not self.mood.felt(kind, character=character):
            return
        self.together.did(kind)
        emotion = self.mood.temper().reactions.get(kind, TOUCH_FACE.get(kind))
        if kind in TOUCH_FELT:
            self.sound_of_touch(kind, emotion)
        if emotion is not None:
            self.first_face(emotion)

    def show_body(self, activity, mood, face):
        self.registry.set_activity(activity, mood, face)
        self.presence_feed.poke()

    def failure_face(self, emotion):
        if self.spatial.director.activity != "sleep":
            self.first_face(emotion)

    def first_face(self, emotion):
        """What a touch or a failure puts on her face, unless she talks or plays, and over her head."""
        if self.spatial.dancing() or self.spatial.at_table():
            return
        if not self.talks():
            line = {"line_id": "face-" + secrets.token_hex(6), "turn_generation": self.turn_generation, "trace_id": new_trace_id()}
            self.registry.publish_event("clause_intent", {**line, "utterance_id": None, "clause_id": None, "spoken_text_revision": None,
                                                          "intent": "none", "emotion": emotion})
            self.registry.publish_event("text_line", {**line, "state": "ended", "hold_ms": TEXT_HOLD_MAX_MS})
        self.mood_bubble.first(emotion)

    def gift(self, body):
        with self._switch_lock:
            if body["character_id"] != self.character:
                return 409, {"error": "character_changed"}
            if self._gift_pending is None:
                self._gift_pending = {"gift_id": secrets.token_hex(6), "count": 0, "action_ids": [], "named": []}
            gift, given = self._gift_pending, body.get("gift")
            grade = gifts.grade(given, self.characters.package(self.character).taste())
            gift["count"] += 1
            if given is not None:
                gift["named"].append((given, grade))
            self.mood.felt("gift", gifts.STRENGTH.get(grade, 1))
            self.together.did("gift", given and self._gift_told(given, grade))
            if "action_id" in body:
                gift["action_ids"].append(body["action_id"])
            gift_id = gift["gift_id"]
        if grade == "loved":
            self.first_face("happy")
        self._gift_due()
        return 202, {"gift_id": gift_id}

    def _gift_due(self):
        gift = self._gift_pending
        if gift is None:
            return
        lane = self._line_lane() and self.boarded is None
        with self._switch_lock, self._turn_lock:
            if self._gift_pending is not gift or self.closing or self._occupied():
                return
            scripted, grades = None, [grade for _, grade in gift["named"]]
            best = min(filter(None, grades), key=gifts.GRADES.index, default=None)
            if self.mouth is None or not lane:
                scripted = self._scripted_line("gift")
                if scripted is None:
                    self._gift_pending = None
                    if self.own_sounds is not None:
                        self.make_sound(self.own_sounds.kind("thank"))
                    return
            if self.start_line(secrets.token_hex(6), self._gift_text(gift), source="gift", gift=gift, scripted=scripted,
                               material="\n".join(self._gift_told(*named) for named in gift["named"]) or None,
                               emotion="happy" if best in ("loved", "liked") else None) is not False:
                self._gift_pending = None

    def _gift_text(self, gift):
        """What the conversation holds of gift, for the user too."""
        language = self.word_language()
        if len(gift["named"]) < gift["count"]:
            one, many = localized(GIFT_TEXT, language)
            return one if gift["count"] == 1 else many.format(count=gift["count"])
        text, name, between = localized(GIFT_NAMED, language)
        return text.format(between.join(name.format(localized(given["name"], language)) for given, _ in gift["named"]))

    def _gift_told(self, given, grade):
        """What a model is told of one gift with a name: what it is and how it fits."""
        name, about = (localized(given[of], self.word_language()) for of in ("name", "about"))
        return gifts.ABOUT.format(name=name, about=about) + (" " + gifts.FITS[grade] if grade else "")

    def _proactive_publish(self, event, data):
        if event != "thought":
            self.feed.redact(lambda item: None if item["data"].get("conversation_id") == THOUGHTS else item)
            return self.feed.publish(event, data)
        self.proactive_log.shown(data["id"], "thought", data["reason"], data["session_id"], data["text"],
                                 data["offer"], data["reply"],
                                 datetime.datetime.fromisoformat(data["at"]).timestamp())
        self.mood_bubble.show("ponder")
        with self._announce_lock:
            utterance, emotion = None, data.get("emotion")
            if not self.closing and not self.spatial.dancing() and not self._talking() and self._streaming_lines == 0:
                if self.speech is not None and not self._text_only("proactive"):
                    utterance = self._voice_announcement(data["id"], data["text"], event, emotion)
                if utterance is None and emotion is not None and self.avatar["visible"]:
                    self._act_text(data["id"], data["text"], "none", emotion)
            return self.feed.publish("line", {"line_id": data["id"], "text_delta": data["text"], "intents": [], "final": True,
                                              "speak": utterance is not None, "utterance_id": utterance, "cancelled": False,
                                              "error": None, "reason": {"code": event}, "lane": "character",
                                              "conversation_id": THOUGHTS, "offer": data["offer"], "reply": data["reply"]})

    def _log_proactive_line(self, line, text):
        scene, why = self.activity(), line.why
        subject = scene and (scene.get("subject") or scene.get("focus_id"))
        with self._write_lock:
            if self._current(line.trace) and line.line_id not in self._erased:
                try:
                    self.proactive_log.shown(line.line_id, "line", why and (why.get("kind") or why["code"]) or "line", subject,
                                             "" if line.apart else text, None, None, self.clock())
                except sqlite3.Error:
                    LOG.exception("proactive_log_write_failed")  # a full disk must not end her line

    def feedback(self, line_id, value):
        with self._feedback_lock:
            entry = plugins.on("light_ai") and self.proactive_log.entry(line_id)
            if not entry:
                return False
            kind, outcome = entry
            if value == outcome or value == "dismissed" and outcome in ("less", "useful"):
                return True
            self._decision("proactive.feedback", {"line_id": line_id, "value": value}, line_id)
            self.gate.feedback(kind, value)
            self.proactive_log.feedback(line_id, value, self.clock())
            return True

    def _text_only(self, source, language=True):
        """language False: whatever the language she speaks in."""
        return not self.character_voice_enabled or self.muted or not self.avatar["visible"] and source not in ("text", "voice", "gift") \
            or self.spatial.dancing() or source == "tap" and not self.gate.moment().touched \
            or language and self.speech is not None and not self._speaks(TEXT_LANGUAGES.get(self.reply_language_now()))

    def voice_awaited(self):
        """Whether a line she will speak is on its way."""
        return bool(self._live_lines) and not self._text_only("text")

    @contextmanager
    def voice_trial(self):
        trial = object()
        self._voice_trials.add(trial)
        try:
            yield
        finally:
            self._voice_trials.discard(trial)

    def speaking(self):
        """Whether her voice is in use: by a line, or by the user who tries it."""
        return self.voice_awaited() or bool(self._voice_trials) or self._voice_busy()

    def _tell_unspoken(self, source):
        """Tells the app once a run that she stays silent only because her voice does not speak the language."""
        if not self._unspoken_told and self._text_only(source) and not self._text_only(source, language=False):
            self._unspoken_told = True
            self.feed.publish("voice_unspoken", {})

    def _at_work(self, line):
        """Whether only the engine of line, the main one, works: her reply has not begun, or has paused."""
        return line is self._line and self.character_agent.busy() and time.monotonic() - line.word_at >= WORDS_OVER

    def _voice_busy(self):
        """Whether her voice says something."""
        return self.speech is not None and self.speech.busy()

    def talks(self):
        """Whether a line of hers is heard, being written or about to be."""
        return self._voice_busy() or any(not self._at_work(line) for line in tuple(self._live_lines))

    def busy(self):
        """Whether she talks or her engine works."""
        return self._mouth_lock.locked() or self._streaming_lines > 0 or self._voice_busy() or \
            (self.character_agent is not None and self.character_agent.busy())
