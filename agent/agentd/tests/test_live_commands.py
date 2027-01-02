"""What the model writes, read as commands (live/commands.py), and what the system opens by name (live/intent.py)."""
import json
import unittest
from unittest.mock import patch

import support  # noqa: F401
from live.commands import GAME_TEXT, PAGE_TEXT, Lines, key_of
from live.intent import launch_target
from live.turn import KINDS


def read(text, pieces=1, size=(800, 450)):
    lines, out = Lines(1, *size), []
    step = max(1, len(text) // pieces)
    for i in range(0, len(text), step):
        out += lines.feed(text[i:i + step])
    return [(c.op, *c.args) for c in [*out, *lines.feed("", final=True)]]


class LinesTest(unittest.TestCase):
    def test_a_line_counts_only_once_it_is_whole(self):
        lines = Lines(1, 800, 450)
        self.assertEqual(list(lines.feed('["click",10,2')), [])
        self.assertEqual([c.args for c in lines.feed('0]\n["ty')], [(10, 20)])

    def test_several_commands_beside_each_other_or_in_one_list_are_read_in_order(self):
        for text in ('["click",1,2]["type","a"]', '[["click",1,2],["type","a"]]', '["click",1,2], ["type","a"]', '```json\n["click",1,2]\n["type","a"]\n```'):
            with self.subTest(text):
                self.assertEqual(read(text, 5), [("click", 1, 2), ("type", "a")])

    def test_words_with_no_command_at_all_are_said_and_those_around_commands_are_not(self):
        self.assertEqual(read("这是计算器。"), [("say", "这是计算器。")])
        self.assertEqual(read('好的：\n["key","cmd+s"]'), [("key", "cmd+s")])
        self.assertEqual(read('按 [确定] 就行'), [("say", "按 [确定] 就行")])

    def test_a_command_behind_a_number_or_a_word_is_read_too(self):
        self.assertEqual(read('1. ["hold",1,2,"付款"]\nNext: ["click",1,2]\n- [["key","tab"],["type","a"]]'),
                         [("hold", 1, 2, "付款"), ("click", 1, 2), ("key", "tab"), ("type", "a")])

    def test_a_line_that_cannot_be_carried_out_does_not_hide_the_ones_after_it(self):
        self.assertEqual([c[0] for c in read('["click",900,20]\n["hug"]\n["click",1\n["say","好"]')], ["invalid", "invalid", "invalid", "say"])
        self.assertEqual([c[0] for c in read('["type","' + "a" * 9000 + '"]\n["say","好"]')], ["invalid", "say"])

    def test_nothing_of_a_line_with_a_broken_end_goes_out_and_an_object_is_not_said(self):
        for text in ('["say","\\ud83d"]', '["key","return"]oops', '1. ["key","return"] ["click",1', '{"op":"click","x":1}'):
            with self.subTest(text):
                self.assertEqual(read(text), [("invalid",)])

    def test_a_hold_needs_its_place_and_what_is_done_there(self):
        self.assertEqual([c[0] for c in read('["hold",10,20,"付款"]\n["hold",10,20,""]\n["hold",900,20,"付款"]\n["hold","付款"]')], ["hold"] + ["invalid"] * 3)

    def test_the_example_of_a_written_answer_is_one_she_can_write(self):
        for text, op in ((PAGE_TEXT, "inline"), (GAME_TEXT, "note")):
            with self.subTest(op):
                note, end = read(text.partition("Example:\n")[2])
                self.assertEqual((note[0], end[0]), (op, "done"))
                self.assertIn(end[2], KINDS)

    def test_an_end_is_read_with_any_kind_or_none(self):
        for args in ([], ["好"], ["好", "did"], ["好", "other"], ["好", ["did"]], ["好", None]):
            with self.subTest(args):
                self.assertEqual(read(json.dumps(["done", *args])), [("done", *args)])
        self.assertEqual([c[0] for c in read('["done",3]\n["done","好","did","did"]')], ["invalid"] * 2)

    def test_a_sentence_is_said_whatever_stands_where_its_feeling_goes(self):
        for args in (["好"], ["好", "happy"], ["好", "dancing"], ["好", None], ["好", ["happy"]]):
            with self.subTest(args):
                self.assertEqual(read(json.dumps(["say", *args])), [("say", *args)])
        self.assertEqual([c[0] for c in read('["say"]\n["say",3,"happy"]\n["say","好","happy","sad"]')], ["invalid"] * 3)

    def test_without_a_picture_no_place_is_a_place(self):
        self.assertEqual([c[0] for c in read('["click",0,0]\n["say","好"]', size=(0, 0))], ["invalid", "say"])

    def test_long_arguments_arrive_whole_even_when_streamed_in_pieces(self):
        body = "介绍项目的背景和下一步计划。" * 320
        link = "https://example.org/report?columns=" + ",".join(f"field{i}" for i in range(50))
        for op, value in (("open", link), ("search", "项目年度报告 " * 40), ("type", body), ("say", body), ("done", body)):
            with self.subTest(op=op):
                self.assertEqual(read(json.dumps([op, value], ensure_ascii=False), pieces=11), [(op, value)])
        self.assertEqual(read(body, pieces=11), [("say", body)])

    def test_keys_as_people_and_models_write_them(self):
        for written, key in {"Enter": ("return", ()), "cmd+S": ("s", ("cmd",)), "ctrl+shift+Esc": ("escape", ("ctrl", "shift")), "option+down": ("down", ("alt",)),
                             "cmd+cmd+a": ("a", ("cmd",)), "command+q": ("q", ("cmd",)), "hyper+x": None, "cmd+": None, "cmd++": ("=", ("cmd",)),
                             "cmd+=": ("=", ("cmd",)), "cmd+minus": ("-", ("cmd",)), "ctrl+`": ("`", ("ctrl",))}.items():
            with self.subTest(written):
                self.assertEqual(key_of(written), key)


class LaunchTest(unittest.TestCase):
    APPS = [("Notes", "/n.app", "com.apple.Notes"), ("备忘录", "/n.app", "com.apple.Notes"), ("语音备忘录", "/v.app", "com.apple.VoiceMemos"),
            ("Google Chrome", "/c.app", "com.google.Chrome"), ("WPS Office", "/w.app", "com.wps"), ("zoom.us", "/z.app", "us.zoom.xos")]

    def opened(self, name):
        with patch("live.intent.applications", return_value=iter(self.APPS)):
            return launch_target(name)

    def test_an_app_is_found_by_any_of_its_names_or_the_only_one_that_holds_the_words(self):
        for name, target in {"备忘录": "/n.app", "chrome": "/c.app", "WPS": "/w.app", "Notes.app": "/n.app", "chrome.exe": "/c.app", "Zoom.us": "/z.app"}.items():
            self.assertEqual(self.opened(name), (target, False))
        self.assertIsNone(self.opened("没有这个"))
        with patch.object(self, "APPS", [("WordPad", "/p.exe", ""), ("Notepad++", "/n.exe", "")]):
            self.assertEqual([self.opened(name) for name in ("Word", "Notepad")], [None, None])
        with patch.object(self, "APPS", self.APPS[:1]):
            self.assertIsNone(self.opened(" "))

    def test_an_address_is_opened_and_a_file_name_or_another_scheme_is_not(self):
        self.assertEqual(self.opened("bilibili.com"), ("https://bilibili.com", True))
        self.assertEqual(self.opened("http://localhost:8080/a"), ("http://localhost:8080/a", True))
        for name in ("github.com/x/README.md", "www.x.com/a.pdf", "medium.com/@x", "cash.app"):
            self.assertEqual(self.opened(name), ("https://" + name, True))
        for name in ("报告.pdf", "file:///etc/passwd", "notes.txt", "javascript:alert(1)", "mailto:a@b.co", "a@b.co", "missing.exe"):
            self.assertIsNone(self.opened(name))


if __name__ == "__main__":
    unittest.main()
