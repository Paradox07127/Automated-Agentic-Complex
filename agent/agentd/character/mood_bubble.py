"""The face the bubble over her head shows: what she feels as she says it, what she starts and how it ends."""
import math
import threading
import time

# The first list that has a clause's intent or emotion names its face.
DEEDS = {"greet": "hello", "celebrate": "cheer", "apologize": "sorry", "reassure": "love"}
FEELINGS = {"happy": "happy", "sad": "sad", "angry": "upset", "surprised": "surprised", "afraid": "oops", "shy": "thanks",
            "worried": "flustered", "puzzled": "what", "serious": "stern", "confident": "cool",
            "sulky": "sulky", "disdain": "no", "hurt": "sigh", "sleepy": "tired"}
MANNERS = {"think": "ponder", "uncertain": "ponder", "acknowledge": "ok", "offer": "proud"}
TABLE = {"happy": "happy", "think": "ponder", "puzzled": "what", "confident": "bet", "surprised": "surprised", "sad": "sad",
         "laugh": "dazzled", "smug": "grin"}  # by the tag of her face at the card table
RUN = {"thinking": "think", "running_tool": "work", "done": "good", "error": "sulky"}
FIRST_FOR = 3.0  # seconds a change of her mood leaves the bubble to her first face
MOODS = {"low": "sad", "down": "sigh", "pleased": "proud", "happy": "happy", "delighted": "cheer"}
GAME = {"thumbsup": "good", "happy": "happy", "surprise": "surprised", "think": "think", "sad": "sad", "sigh": "sigh"}  # her package's bubble -> its face here
SHOTS = ("react", "yawn", "fidget")  # they carry a mood of their own for a moment, not hers


class MoodBubble:
    """Publishes {"face", "held", "at"} on the feed: a held face stays until the next event, the others go by themselves;
    face None ends a held one."""

    def __init__(self, publish, may, clock=time.time, at_table=lambda: False, own=dict):
        """own() -> {"happy", "plain", "sad": the game's bubble of hers}, what it gives her."""
        self._publish, self._may, self._clock, self._at_table, self._own = publish, may, clock, at_table, own
        self._lock = threading.Lock()  # _held is of the face that went out last; speech and presence have their own threads
        self._held = False
        self._seen = None  # (run state, body mood, how much waits for the user, the reminders due) of the last presence
        self._first_at = -math.inf
        self._told = (None, set())  # a run and the states of it shown

    def show(self, face, held=False):
        if face is None or not self._may():
            return
        if face in ("happy", "plain", "sad"):
            face = GAME.get(self._own().get(face), face)
            if face == "plain":
                return
        with self._lock:
            self._held = held
            self._publish("mood", {"face": face, "held": held, "at": self._clock()})

    def said(self, intent, emotion):
        self.show(DEEDS.get(intent) or FEELINGS.get(emotion) or MANNERS.get(intent) or ("plain" if emotion == "calm" else None))

    def first(self, emotion):
        """What a touch or a failure brings at once, before the mood it leaves her in."""
        self._first_at = self._clock()
        self.show(FEELINGS.get(emotion))

    def played(self, tag):
        self.show(TABLE.get(tag))

    def presence(self, value, chosen):
        """value: desktop_presence.snapshot's, each time it changed; chosen: Registry.activity."""
        role = value["role"]
        state, mood, waiting = role["state"], role["body"]["mood"], value["pending"]["waiting"]
        if self._seen is not None and chosen in SHOTS:
            mood = self._seen[1]
        due = {row["id"] for row in value["pending"]["reminders"] if row["state"] == "due"}
        before, self._seen = self._seen, (state, mood, waiting, due)
        if before is None:
            return
        if state != before[0]:
            with self._lock:
                if state != "thinking" and self._held:
                    self._held = False
                    self._publish("mood", {"face": None, "held": False, "at": self._clock()})
        if self._at_table():  # there only the game and her answers move her face
            return
        if state != before[0]:
            if role["run_id"] is None or role["run_id"] != self._told[0]:
                self._told = (role["run_id"], set())
            told = self._told[1]
            # A plain answer ends in "done" too: only work is something to be proud of.
            if state not in told and (state != "done" or "running_tool" in told):
                told.add(state)
                self.show(RUN.get(state), held=state == "thinking")
        if due - before[3]:
            self.show("hurry")
        elif waiting > before[2]:
            self.show("look")
        elif mood != before[1] and self._clock() - self._first_at >= FIRST_FOR:
            self.show(MOODS.get(mood, "grin" if before[1] in ("low", "down") else None))
