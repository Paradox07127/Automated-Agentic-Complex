import json
from pathlib import Path
import time
from types import SimpleNamespace
from unittest.mock import patch

import support
import test_c6_fixtures as c6
import test_server
from daemon.speech_control import HOLD_S
from voice import own_sounds
from voice.own_sounds import OwnSounds

SOUNDS = ("laugh_01", "laugh_02", "neutral_01", "agree_01", "thank_01", "positive_01", "sigh_01")
RATE, BLOCK, BLOCKS = 24000, 1017, 8
NOD, LAUGH = "A_actor_aster_nod", "A_actor_aster_laugh"
GREAT = {"id": "great", "sounds": ["laugh_01", "thank_01"], "intent": "celebrate", "emotion": "happy"}


class OwnSoundsTest(test_server.FeedServerCase):
    request = support.request

    def setUp(self):
        super().setUp()
        root = Path(self.tmp.name)
        take = lambda n: [n * BLOCKS, BLOCKS * BLOCK]  # noqa: E731
        (root / "sounds.adpcm").write_bytes((b"\0\0\x20\0" + b"\x73" * 508) * BLOCKS * len(SOUNDS))
        (root / "sounds.json").write_text(json.dumps({
            "rate": RATE, "block": BLOCK, "adpcm": {"file": "sounds.adpcm"}, "sounds": {name: take(n) for n, name in enumerate(SOUNDS)},
            "feelings": {"happy": ["laugh_01", "laugh_02"], "sleepy": ["sigh_01"]}, "clips": {NOD: "agree", LAUGH: "laugh"},
            "lines": [{"kind": kind, "text": "一句整话。", "take": take(0)} for kind in ("gift", "rest")]}), encoding="utf-8")
        self.package = package = SimpleNamespace(key="aster", components={"voice": {"sounds": {"file": "sounds.json"}}}, resolve=lambda ref: root / ref["file"])
        self.own = self.server.own_sounds = OwnSounds(self.server.registry.epoch, lambda: package)
        self.own.relay.lines, self.own.relay.current_generation = self.server.speech_lines, lambda: self.server.turn_generation
        self.own.relay.clock = lambda: 0.0  # a recording lasts until played() or a stop, not its third of a second
        self.server.mood.temper = lambda: SimpleNamespace(reactions={"pat": "happy"})
        self.server.characters.load_card = lambda cid: {}

    def heard(self):
        """The words or names of what was sent to be heard."""
        sent = lambda: sum(item["data"]["event"] == "complete" for item in self.server.speech_lines.since(0))  # noqa: E731
        support.until(self, lambda: sent() == len(self.own.relay._speeches))
        return [clause.text for clause in self.own.relay._speeches.values()]

    def played(self):
        """The player's word that what it was sent is over."""
        for speech_id in tuple(self.own.relay._speeches):
            self.assertEqual(self.request("POST", "/speech/playback", {"speech_id": speech_id, "state": "ended", "sample": 1, "rate": 48000})[0], 200)

    def pat(self):
        with patch.object(self.server.mood, "felt", return_value=True):
            self.request("POST", "/interaction/record", {"kind": "pat"})

    def spoken(self):
        return [text for what, _, text in self.server.speech.calls if what == "speak"]

    def give(self, topic=None):
        """topic: of the gift, for one who likes tea."""
        words = {"zh-Hans": "礼物", "en": "Gift", "ja": "贈り物"}
        gift = {} if topic is None else {"gift": {"name": words, "about": words, "pick": "", "topics": [topic]}}
        with patch("character_library.Package.taste", return_value={"picks": [], "topics": ["tea"]}):
            self.request("POST", "/interaction/gift", {"character_id": "aster", **gift})

    def test_a_pat_brings_a_sound_of_her_nature_and_never_the_same_twice(self):
        for _ in range(6):
            self.pat()
            self.heard()
            self.played()
        heard = self.heard()
        self.assertEqual((len(heard), set(heard)), (6, {"laugh_01", "laugh_02"}))
        self.assertTrue(all(a != b for a, b in zip(heard, heard[1:])), heard)

    def test_she_makes_no_sound_while_she_speaks_or_may_not_be_heard(self):
        server = self.server
        server.speech = support.FakeRelay()
        meeting = {**server.user_now.snapshot(), "doing": "meeting"}
        for name, silent in {"speaks": patch.object(server.speech, "playing", True), "muted": patch.object(server, "muted", True),
                             "hidden": patch.dict(server.avatar, visible=False), "meeting": patch.object(server.gate, "user", lambda: meeting),
                             "switched off": patch("daemon.recorded.saved_switch", return_value=False)}.items():
            with self.subTest(name), silent:
                self.pat()
                server.sound_of_clip(LAUGH)
                self.assertEqual(self.heard(), [])
                self.assertFalse(self.own.relay.busy())
        paused = SimpleNamespace(utterance_id="u", is_set=lambda: False)
        with patch.object(server, "_live_lines", (paused,)), patch.object(server, "_at_work", return_value=True):
            self.pat()
        self.assertEqual(self.heard(), [])
        self.pat()
        self.assertEqual(len(self.heard()), 1)

    def test_no_recording_begins_while_the_user_holds_to_talk(self):
        hold = lambda on: self.assertEqual(self.request("POST", "/speech/hold", {"on": on})[0], 200)  # noqa: E731
        ends = {"let go": lambda: hold(False), "said": lambda: self.request("POST", "/turn/cancel", {"reason": "barge_in"}), "never let go": lambda: None}
        for n, (name, end) in enumerate(ends.items()):
            with self.subTest(name):
                hold(True)
                self.pat()
                self.server.sound_of_clip(LAUGH)
                self.assertEqual(len(self.heard()), n)
                end()
                later = time.monotonic() + (HOLD_S if name == "never let go" else 0)
                with patch("daemon.recorded.time", SimpleNamespace(monotonic=lambda: later)):
                    self.pat()
                self.assertEqual(len(self.heard()), n + 1)
                self.played()

    def test_a_recording_ends_as_she_sits_down_to_cards(self):
        self.pat()
        self.assertEqual(len(self.heard()), 1)
        self.server.end_own_lines()
        self.assertFalse(self.own.relay.busy())

    def test_she_greets_a_return_aloud_only_where_a_welcome_back_is_wanted(self):
        gate, back = self.server.gate, lambda: self.server.returned({"why": None, "away_s": 900})
        back()
        self.assertEqual(self.heard(), [], "she speaks only when asked")
        gate.enabled = True
        gate.set_muted({"back"})
        back()
        self.assertEqual(self.heard(), [])
        gate.set_muted(())
        back()
        self.assertEqual(self.heard(), ["positive_01"])

    def test_without_a_character_nobody_greets(self):
        self.server.character = None
        with patch.object(self.server.characters, "load_card", side_effect=ValueError("unknown character")):
            self.server.sound_of_greeting()
        self.assertEqual(self.heard(), [])

    def test_a_sound_that_is_stopped_leaves_the_answers_that_wait(self):
        self.pat()
        self.heard()
        [speech_id] = self.own.relay._speeches
        with patch.object(self.server.character_agent, "drop_waiting") as drop:
            self.assertEqual(self.request("POST", "/speech/cancel", {"speech_id": speech_id})[0], 202)
        drop.assert_not_called()

    def test_a_motion_of_her_own_brings_a_sound_without_words_unless_the_user_types(self):
        self.server.sound_of_clip(NOD)
        typing = {**self.server.user_now.snapshot(), "typing": True}
        with patch.object(self.server.user_now, "snapshot", lambda: typing):
            self.server.sound_of_clip(LAUGH)
        self.assertEqual(self.heard(), [])
        self.server.sound_of_clip(LAUGH)
        self.assertIn(*self.heard(), ("laugh_01", "laugh_02"))

    def test_she_sighs_as_she_sits_down_to_rest(self):
        self.server.spatial.director.routine.plan = {"name": "quiet_sit"}
        self.server.gate.enabled = True
        for _ in range(2):
            self.server.sit_to_rest()
        self.assertEqual(self.heard(), ["sigh_01"])

    def test_her_model_answers_a_gift_and_a_word_of_thanks_does_without_one(self):
        self.server.mouth = None
        self.give("tea")
        support.until(self, lambda: self.heard() == ["thank_01"])
        self.played()
        script = support.Script(["是茶呀。"])
        self.server.mouth = support.ScriptedMouth(script)
        self.give("tea")
        support.until(self, lambda: script.calls and not self.server._live_lines)
        self.assertEqual(self.heard(), ["thank_01"])

    def send(self, text="太棒了", emote=GREAT):
        return self.request("POST", f"/conversations/{self.server.history.conversations.active}/messages", {"text": text, "emote": emote})

    def acted(self):
        """What her face and body were told, in order."""
        return [(row["intent"], row["emotion"]) for row in self.server.registry.intents_since(0) if row.get("event") == "clause_intent"]

    def turns(self):
        page = self.request("GET", f"/conversations/{self.server.history.conversations.active}/turns")[1]
        self.assertEqual(list(c6.problems(c6.schema("conversations-turns.json"), page)), [])
        return [(turn["user_text"], turn.get("emote"), turn["reply"]) for turn in page["turns"]]

    def test_an_emote_is_answered_at_once_in_her_own_voice_and_then_in_words(self):
        server, script = self.server, support.Script(["[intent:greet]哼，那当然。"])
        server.mouth, server.speech = support.ScriptedMouth(script), support.FakeRelay()
        status, said = self.send()
        self.assertEqual(status, 202, said)
        self.assertEqual((self.acted()[0], len(self.heard())), (("celebrate", "happy"), 1))
        self.assertIn(self.heard()[0], GREAT["sounds"])
        support.until(self, lambda: script.calls)
        self.assertEqual((script.past()[-1], self.spoken()), ("太棒了", []), "her words wait for the end of the sound")
        self.played()
        support.until(self, lambda: self.spoken() == ["哼，那当然。"] and not server._live_lines)
        self.assertEqual(self.turns(), [("太棒了", "great", "哼，那当然。")])
        self.assertEqual(self.request("POST", "/turn/cancel", {"reason": "client_cancel"})[0], 202)
        server.history.retract(said["line_id"])
        self.assertEqual(server.history.db.execute("SELECT * FROM conversation_settings WHERE key GLOB 'emote:*'").fetchall(), [])

    def test_without_a_model_an_emote_brings_her_sound_and_her_face_alone(self):
        self.server.mouth, unready = support.FakeMouth(["不会说的话。"]), {"ready": False, "error": "missing_api_key", "backend": "pi"}
        for name, without in {"none": patch.object(self.server, "mouth", None),
                              "not ready": patch.object(self.server.character_agent.engine, "route", lambda: unready)}.items():
            with self.subTest(name), without:
                before = len(self.heard())
                self.assertEqual(self.send(), (200, {"command": "emote"}))
                self.assertEqual((len(self.heard()), self.acted()[-1]), (before + 1, ("celebrate", "happy")))
        self.assertEqual(self.turns(), [])

    def test_an_emote_ends_what_she_says_unasked_and_the_sound_before_it(self):
        server, speech, mouth = self.server, support.FakeRelay(), support.ScriptedMouth(support.Script(["好。"]))
        speech.cancel = lambda reason, immediate=False: immediate and (setattr(speech, "playing", False), "s1")[1]
        server.speech = speech
        for n, (name, by, works) in enumerate((("no model", None, False), ("she works", mouth, True), ("a model", mouth, False)), 1):
            speech.playing = not works
            with self.subTest(name), patch.object(server, "mouth", by), patch.object(server.character_agent, "busy", lambda: works):
                self.assertEqual(self.send()[0], 202 if by else 200)
                self.assertEqual(len(self.heard()), n)
        self.played()
        support.until(self, lambda: not server._live_lines)

    def test_an_emote_is_never_taken_for_a_command(self):
        self.server.mouth = support.ScriptedMouth(support.Script(["好。"]))
        self.server.set_mute(True)
        self.assertEqual(self.send("取消静音")[0], 202)
        self.assertTrue(self.server.muted)

    def test_each_emote_sounds_also_the_same_one_again_and_one_her_package_has_no_sound_for(self):
        self.server.mouth = None
        for emote, words, sound in ((GREAT, "en", "laugh_01"), (GREAT, "en", "laugh_02"), ({**GREAT, "sounds": ["neutral_09"]}, "en", "neutral_01"),
                                    ({**GREAT, "sounds": ["sick_01"]}, "en", None)):
            with self.subTest(emote["sounds"]), patch.object(self.server, "word_language", return_value=words):
                before = len(self.heard())
                self.assertEqual(self.send(emote=emote)[0], 200)
                self.assertEqual(self.heard()[before:], [sound] if sound else [])
        self.assertEqual(self.acted(), [("celebrate", "happy")] * 4)

    def test_an_emote_is_answered_aloud_while_she_is_hidden_and_silently_where_she_may_not_be_heard(self):
        self.server.mouth = None
        with patch.dict(self.server.avatar, visible=False):
            self.send()
        self.assertEqual(len(self.heard()), 1)
        with patch("daemon.recorded.saved_switch", return_value=False):
            self.send()
        self.server.set_mute(True)
        self.send()
        self.assertEqual((len(self.heard()), len(self.acted())), (1, 3))

    def test_an_announcement_waits_for_the_end_of_a_recording(self):
        self.server.speech = support.FakeRelay()
        self.pat()
        self.assertEqual(len(self.heard()), 1)
        self.server.announce({"ts": 1.0, "level": "P1", "kind": "session_failed", "headline": "出错了", "project": "/repo",
                              "session_id": "s", "detail": None})
        self.server._announce_due()
        self.assertEqual(self.spoken(), [])
        self.played()
        self.server._announce_due()
        self.assertEqual(self.spoken(), ["出错了"])

    def test_a_recording_that_does_not_read_costs_only_itself(self):
        self.server.mouth = None
        root, whole = Path(self.tmp.name), {}
        for name in ("sounds.json", "sounds.adpcm"):
            whole[name] = (root / name).read_bytes()
        for key, (name, left) in {"no list": ("sounds.json", None), "a broken list": ("sounds.json", b"{"), "a list of another form": ("sounds.json", b"[]"),
                                  "no bank": ("sounds.adpcm", None), "a cut bank": ("sounds.adpcm", whole["sounds.adpcm"][:-100])}.items():
            with self.subTest(key):
                for file, data in whole.items():
                    (root / file).write_bytes(data)
                if left is None:
                    (root / name).unlink()
                else:
                    (root / name).write_bytes(left)
                self.package.key = key
                before = len(self.heard())
                with self.assertLogs("voice.own_sounds", "WARNING"):
                    self.assertIsNone(self.own.sound(["sigh_01"]))
                    self.server.sound_of_clip(LAUGH)
                self.assertEqual(len(self.heard()) - before, key == "a cut bank")
                self.played()
                self.assertTrue(all(utterance.closed for utterance in self.own.relay._utterances.values()))

    def test_a_recording_stopped_while_it_is_read_is_not_heard_and_not_taken_for_heard(self):
        read, begin = own_sounds.decode, self.own.relay.begin_utterance

        def during(*args):
            self.server.set_mute(True)
            return read(*args)

        def after(*args, **kwargs):
            utterance = begin(*args, **kwargs)
            self.server.set_mute(True)
            return utterance
        for name, stopped in (("while it is read", patch.object(own_sounds, "decode", during)), ("as it begins", patch.object(self.own.relay, "begin_utterance", after))):
            with self.subTest(name), stopped:
                self.assertIsNone(self.own.sound(["laugh_01"]))
                self.assertEqual(self.heard(), [])
                self.assertTrue(all(utterance.closed for utterance in self.own.relay._utterances.values()))
        self.assertEqual(self.own.sound(["laugh_01"]), "laugh_01")

