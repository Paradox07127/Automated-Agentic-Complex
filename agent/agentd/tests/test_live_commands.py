"""What the model writes, read as commands (live/commands.py), and what the system opens by name (live/intent.py)."""
import unittest
from unittest.mock import patch

import support  # noqa: F401
from live.commands import Lines, key_of
from live.desktop import Refused
from live.intent import launch_target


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

    def test_a_line_that_cannot_be_carried_out_does_not_hide_the_ones_after_it(self):
        self.assertEqual([c[0] for c in read('["click",900,20]\n["hug"]\n["click",1\n["say","好"]')], ["invalid", "invalid", "invalid", "say"])

    def test_without_a_picture_no_place_is_a_place(self):
        self.assertEqual([c[0] for c in read('["click",0,0]\n["say","好"]', size=(0, 0))], ["invalid", "say"])

    def test_long_text_in_any_language_is_typed(self):
        self.assertEqual(read('["type","' + "字" * 3000 + '"]')[0][0], "type")

    def test_keys_as_people_and_models_write_them(self):
        for written, key in {"Enter": ("return", ()), "cmd+S": ("s", ("cmd",)), "ctrl+shift+Esc": ("escape", ("ctrl", "shift")), "option+down": ("down", ("alt",)),
                             "cmd+cmd+a": ("a", ("cmd",)), "command+q": ("q", ("cmd",)), "hyper+x": None, "cmd+": None, "cmd++": ("=", ("cmd",)),
                             "cmd+=": ("=", ("cmd",)), "cmd+minus": ("-", ("cmd",)), "ctrl+`": ("`", ("ctrl",))}.items():
            with self.subTest(written):
                self.assertEqual(key_of(written), key)


class LaunchTest(unittest.TestCase):
    APPS = [("Notes", "/n.app", "com.apple.Notes"), ("备忘录", "/n.app", "com.apple.Notes"), ("语音备忘录", "/v.app", "com.apple.VoiceMemos"),
            ("Google Chrome", "/c.app", "com.google.Chrome"), ("WPS Office", "/w.app", "com.wps")]

    def opened(self, name, blacklist=None):
        with patch("live.intent.applications", return_value=iter(self.APPS)):
            return launch_target(name, blacklist)

    def test_an_app_is_found_by_any_of_its_names_or_the_only_one_that_holds_the_words(self):
        for name, target in {"备忘录": "/n.app", "chrome": "/c.app", "WPS": "/w.app"}.items():
            self.assertEqual(self.opened(name), (target, False))
        self.assertIsNone(self.opened("没有这个"))

    def test_an_address_is_opened_and_a_file_name_or_another_scheme_is_not(self):
        self.assertEqual(self.opened("bilibili.com"), ("https://bilibili.com", True))
        self.assertEqual(self.opened("http://localhost:8080/a"), ("http://localhost:8080/a", True))
        for name in ("报告.pdf", "file:///etc/passwd", "notes.txt", "javascript:alert(1)"):
            self.assertIsNone(self.opened(name))

    def test_an_app_excluded_by_one_of_its_names_is_not_opened_by_another(self):
        class Rules:
            def hides(self, window):
                return window.get("app") == "Notes" or window.get("url_host") == "bank.com"
        for name in ("备忘录", "https://bank.com/x"):
            with self.assertRaisesRegex(Refused, "blacklisted"):
                self.opened(name, Rules())


if __name__ == "__main__":
    unittest.main()
