import json
import tempfile
import unittest
from pathlib import Path

import support  # noqa: F401  (builds the dev library's package files)

from brain.characters import Repository
from brain.lorebook import Lorebook
from brain.markers import CHAT, FELT, MarkerStream, sticker_in, unfelt, unmarked
from brain.parser import parse_command as parse
from brain.persona import called, catchphrases_in, render_persona, render_work_voice
from character.mood import EVENTS
from brain.request_bounds import about_screen, forbids_live

NAMES = Repository().names()


def parse_command(text):
    return parse(text, NAMES)


def run(chunks):
    stream = MarkerStream()
    out = [stream.feed(chunk) for chunk in chunks] + [stream.close()]
    return "".join(o[0] for o in out), [i for o in out for i in o[1]]


class MarkerStreamTest(unittest.TestCase):
    def test_shorter_fence_inside_an_example_keeps_its_markers_literal(self):
        code = "````md\n```\n[intent:greet][笑]\n````\n"
        answer = code + "[intent:explain]看这里。"
        self.assertEqual(run(list(answer)), (code + "看这里。", ["explain"]))
        self.assertEqual(unmarked(answer), code + "看这里。")

    def test_brackets_in_code_stay_literal_across_chunks(self):
        code = '`funcs[0](value)`\n```python\nprint("`[emotion:happy][笑][point:#1]")\n```'
        answer = code + '[emotion:calm][point:#2]done'
        for chunks in ([answer], list(answer)):
            with self.subTest(chunks=len(chunks)):
                stream = MarkerStream()
                out = [stream.feed(chunk) for chunk in chunks] + [stream.close()]
                self.assertEqual("".join(piece[0] for piece in out), code + "done")
                self.assertEqual([emotion for piece in out for emotion in piece[2]], ["calm"])
                self.assertEqual(stream.elements, [(len(code), "2")])
        self.assertEqual(unmarked(answer + ' [link](url)[intent:gr'), code + 'done [link](url)')

    def test_a_lone_backtick_shows_the_user_no_marker(self):
        answer = "按 ` 键[intent:greet]\n[看](url)，[`a.py`](b)"
        for chunks in ([answer], list(answer)):
            self.assertEqual(run(chunks), ("按 ` 键\n看，`a.py`", ["greet"]))
        self.assertEqual(unmarked("按 ` 键[intent:greet]\n好[笑]"), "按 ` 键\n好")

    def test_unclosed_bracket_is_flushed_as_text_but_a_cut_marker_is_dropped(self):
        self.assertEqual(run(["结尾[intent:of"]), ("结尾", []))
        self.assertEqual(run(["结尾[emotion:", "hap"]), ("结尾", []))
        self.assertEqual(run(["结尾[注"]), ("结尾[注", []))
        self.assertEqual(run(["[" + "很长" * 40]), ("[" + "很长" * 40, []))

    def test_the_brackets_of_a_formula_are_no_link(self):
        answer = (r"算子 $\left[\frac{d}{dx}\right](f)$ 和 \[x^2\](常数)，变换 $\mathcal{F}[f](\xi) = \int f(x)\,dx$、\(E[X](t)\) 和" "\n$$\n"
                  r"\mathcal{L}[f](s) = 1" "\n$$\n")
        for chunks in ([answer + "看[这里](url)。"], list(answer + "看[这里](url)。")):
            self.assertEqual(run(chunks), (answer + "看这里。", []))

    def test_a_marker_or_link_in_inline_code_or_a_formula_is_text_and_a_dollar_amount_is_no_formula(self):
        literal = "写 `[motion:wave]`，``[emotion:happy] ``，$[motion:wave]$，\\[\n[intent:greet]\n\\] 和 `a[0](b)`。"
        cases = ((literal + "\n好[motion:nods|2]的", literal + "\n好的", 1), ("It is $5. [Docs](url)", "It is $5. Docs", 0),
                 ("$5. [Docs](url) and $6. [More](url)。", "$5. Docs and $6. More。", 0), ("It is $5 [motion:nods|2]", "It is $5 ", 1),
                 ("I bought $AAPL! [motion:jumps|2]", "I bought $AAPL! ", 1), ("$x$ [Docs](url)", "$x$ Docs", 0), ("`[felt:praise|1]`[motion:nods|2]", "``", 1))
        for answer, words, motions in cases:
            for size in (1, 2, 5, len(answer)):
                with self.subTest(answer=answer, size=size):
                    stream = MarkerStream()
                    shown = [stream.feed(answer[at:at + size])[0] for at in range(0, len(answer), size)]
                    self.assertEqual(len(stream.motions), motions, "one found at the answer's end is not done")
                    self.assertEqual("".join(shown) + stream.close()[0], words)
        self.assertEqual(unmarked(cases[0][0]), cases[0][1])
        self.assertEqual(unmarked("It is $5 [motion:nods|2]"), "It is $5")
        self.assertEqual((sticker_in("写 `[sticker:wave]`"), sticker_in("$TSLA [sticker:wave]")), (None, "wave"))

    def test_whitelisted_emotion_is_lifted_out_and_an_unknown_one_dropped(self):
        stream = MarkerStream()
        self.assertEqual(stream.feed("[intent:greet][emotion:happy]你好[emotion:sul"), ("你好", ["greet"], ["happy"]))
        self.assertEqual(stream.feed("ky]哼。[emotion:bored]"), ("哼。", [], ["sulky"]))
        self.assertEqual(stream.close(), ("", [], []))

    def test_a_point_marker_names_a_numbered_control_and_any_other_place_is_dropped(self):
        stream = MarkerStream()
        self.assertEqual(stream.feed("看[point:#12]这里[point:100,200]和[point:Safari]。")[0], "看这里和。")
        self.assertEqual(stream.elements, [(1, "12")])

    def test_what_she_took_the_words_for_is_never_shown_and_only_a_good_first_one_counts_as_more_than_talk(self):
        code = '```\nfuncs[felix] [f] [emotion:happy]'
        cases = (("[intent:greet][felt:praise|2]谢谢。", "谢谢。", ("praise", 2)), ("谢谢。", "谢谢。", None),
                 ("[felt:praise|1]好[felt:insult|3]的", "好的", ("praise", 1)), ("[felt:夸奖|2]好[felt:insult|3]的", "好的", CHAT),
                 ("[felt:praise]好", "好", CHAT), ("[felt:praise|4]好", "好", CHAT), ("[felt:chat|1]好", "好", CHAT),
                 ("好[felt:pra", "好", CHAT), ("好[fe", "好", CHAT), ("[felt:praise|1 好呀，谢谢你", " 好呀，谢谢你", CHAT),
                 ("[felt:praise|1\n好呀[看](url)", "\n好呀看", CHAT), ("[felt:praise|1" + "很长" * 40 + "]", "很长" * 40 + "]", CHAT),
                 (code + "[felt:praise|1]\n```好", code + "\n```好", CHAT), (code + "[felt:pra", code, CHAT), ("`[felt:praise|1]`好", "``好", CHAT))
        for answer, words, felt in cases:
            for chunks in ([answer], list(answer)):
                with self.subTest(answer=answer, chunks=len(chunks)):
                    stream = MarkerStream()
                    shown = "".join([stream.feed(chunk)[0] for chunk in chunks] + [stream.close()[0]])
                    self.assertEqual((shown, stream.felt), (words, felt))
            self.assertNotIn("felt", unfelt(answer))
            self.assertNotIn("felt", unmarked(answer))
        self.assertEqual({kind for kind, (_, _, group) in EVENTS.items() if group == "talk"}, {*FELT, CHAT[0]})


class ParseCommandTest(unittest.TestCase):
    def test_commands(self):
        cases = {"stop": ("停下", "停", "Stop.", "やめて。"),
                 "hush": ("别说了。", "闭嘴", "Be quiet!", "shut up", "hush", "Stop talking.", "黙って", "静かにしてください"),
                 "deny": ("拒绝", "示例甲，不批准", "reject it", "却下して"),
                 "mute": ("静音", "Mute, please", "ミュートして"), "unmute": ("取消静音！", "unmute", "ミュート解除")}
        for action, texts in cases.items():
            for text in texts:
                self.assertEqual(parse_command(text), {"action": action}, text)

    def test_non_control_sentences_go_to_the_llm(self):
        for text in ("我不想停下来", "批准一下吧", "你能拒绝我吗", "", "停止任务", "Stop the task.", "pleased to meet you",
                     "I don't want to stop", "how do I mute Slack?", "止まらないで"):
            self.assertIsNone(parse_command(text), text)


class RequestBoundsTest(unittest.TestCase):
    def test_a_refusal_overrides_a_screen_question(self):
        for text in ("Don't look at my screen", "Do not read my window", "Without looking at my screen, where is the save button?",
                     "No screen reading, please", "I don't want you to read my screen", "不要看我的屏幕，讲个笑话",
                     "别读取当前窗口，这个按钮做什么", "不用读屏，怎么导出 PDF", "画面を見ないで", "ウィンドウを読まないで",
                     "解释‘下载’按钮，不要看屏幕，再解释‘上传’按钮", "'下载'按钮，不要看屏幕，再解释 '上传'按钮"):
            with self.subTest(text):
                self.assertFalse(about_screen(text))
        self.assertTrue(about_screen('What button says "do not read my window"?'))
        self.assertTrue(about_screen("Don't close this window"))

    def test_everyday_questions_need_more_than_a_location_or_question_word(self):
        for text in ("How do I make pancakes?", "Where are my keys?", "Which one tastes better?", "Is it cold here?",
                     "Can you help me cook dinner?", "你那边几点了", "今天怎么做饭", "红烧肉怎么做", "这里天气如何", "怎么保存蔬菜",
                     "どうやって料理するの", "ここはどこ", "カレーの作り方は？"):
            with self.subTest(text):
                self.assertFalse(about_screen(text))
        for text in ("这个按钮做什么", "怎么导出 PDF", "这里报错了", "这里怎么弄", "what does this button do",
                     "how do I export this", "how do I export it", "where is the save button", "このボタンは何",
                     "エクスポートはどうやるの", "どうやって保存するの", "这是什么意思", "翻译一下这段", "帮我看看",
                     "what is this", "summarize it for me", "これは何", "訳して"):
            with self.subTest(text):
                self.assertTrue(about_screen(text))

    def test_a_contraction_does_not_end_a_quoted_instruction(self):
        for text in ("Please say 'don't click that button' aloud", "Please say ‘don’t click that button’ aloud"):
            with self.subTest(text):
                self.assertFalse(about_screen(text))
        self.assertTrue(about_screen("Read the button marked 'don't click'"))

    def test_a_refusal_can_cover_any_api(self):
        for text in ("Don't use an API", "Don't use any API", "Don’t use the API"):
            with self.subTest(text):
                self.assertTrue(forbids_live(text))
        self.assertFalse(forbids_live("Say 'don't use any API' aloud"))


class PersonaTest(unittest.TestCase):
    def test_a_reply_to_the_user_is_told_the_face_that_praise_and_insult_bring_only_where_her_card_names_one(self):
        card = Repository().load_card("aster")
        plain = render_persona(card, answers_user=True)
        self.assertNotIn("your first face", plain)
        card["temper"] = {"energy": .1, "reactions": {"praise": "sulky", "insult": None, "pat": "shy"}}
        told = render_persona(card, answers_user=True)
        self.assertEqual([line for line in told.splitlines() if line not in plain.splitlines()],
                         ["When praised, your first face is sulky before anything else."])
        self.assertIn("first face is sulky", render_persona(card, answers_user=True, mood=False))
        self.assertEqual(render_persona(card), render_persona({**card, "temper": {}}))

    def test_english_catchphrases_match_words_and_chinese_matches_inside_a_sentence(self):
        card = Repository().load_card("aster")
        card["catchphrases"].extend({"phrase": phrase, "when": "greeting"} for phrase in ("But", "Hey.", "Mm!"))
        self.assertEqual(catchphrases_in(card, ["Press the button.", "They are ready.", "Here is a summary."]), [])
        self.assertEqual(catchphrases_in(card, ["说好的呀", "HEY! Mm, but why?"]), ["好的", "But", "Hey.", "Mm!"])

    def test_work_voice_stays_out_of_the_system_prompt(self):
        """A work line in the system prompt would change it between turns and end the warm session."""
        card = Repository().load_card("aster")
        card["do_dont"].append({"do": "WORK_DO", "dont": "WORK_DONT", "scene": "work"})
        card["examples"].extend({"user": f"step {n}", "reply": f"WORK_REPLY_{n}", "scene": "work"} for n in range(6))
        plain, work = render_persona(card), render_work_voice(card)
        self.assertNotIn("WORK_", plain)
        for said in ("WORK_DO", "WORK_DONT", "WORK_REPLY_0", "WORK_REPLY_5"):
            self.assertIn(said, work)

    def test_called_replaces_user_title_placeholder_without_banning_playful_nicknames(self):
        card = Repository().load_card("aster")
        card["identity"] = "陪在 {user_title} 旁边。"
        card["examples"].append({"user": "Hi", "reply": "{user_title}，来了。"})
        renamed = called(card, "阿杰")
        rendered = render_persona(renamed)
        self.assertIn("陪在 阿杰 旁边。", rendered)
        self.assertIn("阿杰，来了。", rendered)
        self.assertNotIn("only as \"阿杰\"", renamed["post_history_instructions"])
        self.assertIn("playful nickname", renamed["post_history_instructions"])

    def test_a_follow_up_keeps_the_lore_of_the_message_before_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp) / "lore.json"
            file.write_text(json.dumps({"budget_tokens": 500, "entries": [
                {"id": "hotpot", "keys": ["hotpot"], "tier": "official", "text": "She likes it."}]}), encoding="utf-8")
            lore = Lorebook(file)
            self.assertEqual(lore.select("and then?"), [])
            self.assertEqual([e["reason"] for e in lore.select("and then?", "was the hotpot good?")], ["earlier:key:hotpot"])
            self.assertEqual(len(lore.select("hotpot again", "hotpot")), 1)
