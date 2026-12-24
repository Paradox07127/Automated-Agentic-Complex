"""The shell sends the screen's text as it is: agentd hides the secrets in it before it stores, compares, logs or shows it."""
import contextlib
import io
import json
import logging
from pathlib import Path
import sys
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from brain.egress import EgressPolicy, redact_tree
from observation.activity import read
from observation.blacklist import DEFAULTS, Blacklist
from observation.capture import CaptureManager
import support
import test_timeline

RAW = ("sk-abcdefghijklmnopqrstuvwx", "alice@example.com", "13812345678")
SEEN = "令牌 " + "，".join(RAW)
KEPT = "令牌 [已遮蔽:密钥]，[已遮蔽:邮箱]，[已遮蔽:电话]"


class KeptTextTests(unittest.TestCase):
    request, post, save, stored = (getattr(test_timeline.TimelineServerTest, name) for name in
                                                      ("request", "post", "save", "stored"))
    tearDown = test_timeline.TimelineServerTest.tearDown

    def setUp(self):
        test_timeline.TimelineServerTest.setUp(self)
        self.save(share_screen_text=True, share_typed_text=True)
        self.server.share_screen_text = self.server.share_typed_text = True
        self.server.capture = CaptureManager(self.server.feed, self.server.attention.blacklist, lambda: None, support.budget_store(self), share_text=True)
        self.server.egress = EgressPolicy()
        self.log = io.StringIO()
        handler = logging.StreamHandler(self.log)
        logging.getLogger().addHandler(handler)
        self.addCleanup(logging.getLogger().removeHandler, handler)
        for stream in (contextlib.redirect_stderr(self.log), contextlib.redirect_stdout(self.log)):
            stream.__enter__()
            self.addCleanup(stream.__exit__, None, None, None)

    def assert_masked(self, *kept):
        """Each kept text is there, and no secret in it, in a file of the state directory or in the log."""
        for text in kept:
            self.assertIn(KEPT, text)
        for raw in RAW:
            self.assertNotIn(raw, "".join(kept) + self.log.getvalue())
            for path in Path(self.tmp.name).rglob("*"):
                self.assertNotIn(raw.encode(), path.read_bytes() if path.is_file() else b"", path.name)

    def beat(self, title):
        return self.request("POST", "/user/coarse", {"ts": self.server.clock(), "idle_s": 0.0, "window": {
            "front": {"app": "Code", "bundle_id": "x.Code", "pid": 1, "window_id": 9, "title": title}, "mouse": None, "secure_input": False}})

    def test_the_title_in_front_is_kept_masked(self):
        self.assertEqual(self.beat(SEEN)[0], 200)
        self.assert_masked(read(self.server.attention)["focus"]["title"])

    def test_a_secret_that_a_length_cut_would_halve_is_hidden_whole(self):
        self.beat("x" * 250 + " " + RAW[1])
        title = read(self.server.attention)["focus"]["title"]
        self.assertTrue(title.startswith("x" * 250 + " [已"), title)

    def test_a_recorded_action_is_kept_masked(self):
        record = test_timeline.TimelineServerTest.record(self, window_title=SEEN, doc=SEEN, text=SEEN, tree={"mode": "full", "text": SEEN}, target={
            "role": "AXTextArea", "subrole": None, "title": SEEN, "description": SEEN, "identifier": "editor", "value": SEEN})
        self.assertEqual(self.post(record), (200, {"stored": 1, "dropped": 0}))
        [row] = self.stored()
        self.assert_masked(row["window_title"], row["doc"], row["text"], row["tree"]["text"], *(row["target"][k] for k in ("title", "description", "value")))

    def test_a_windows_text_is_kept_masked(self):
        body = {"window_id": 9, "app": "Code", "bundle_id": "x.Code", "pid": 1, "title": SEEN, "url_host": None, "source": "ax", "text": SEEN,
                "incognito": False, "secure_input": False}
        self.assertEqual(self.request("POST", "/context/text", body)[0], 202)
        state, row = self.server.capture.windows[9], self.server.timeline.record(1)
        self.assert_masked(state["meta"]["title"], state["text"], row["window_title"], row["tree"]["text"])

    def test_a_windows_text_that_was_being_read_while_the_user_cleared_what_was_seen_is_not_kept(self):
        body = {"window_id": 9, "app": "Code", "bundle_id": "x.Code", "pid": 1, "title": "日记", "url_host": None, "source": "ax",
                "text": "昨天的事", "incognito": False, "secure_input": False}
        self.server.clock = self.server.timeline.clock = time.time
        read = self.server.capture.text

        def cleared_meanwhile(*args, **kwargs):
            self.server.timeline.clear()
            return read(*args, **kwargs)
        for text, count in ((cleared_meanwhile, 0), (read, 1)):
            self.server.capture.text = text
            time.sleep(0.02)  # past one tick of the Windows clock
            self.assertEqual(self.request("POST", "/context/text", body), (202, {"accepted": True}))
            self.assertEqual(self.server.timeline.db.execute("SELECT COUNT(*) FROM timeline").fetchone(), (count,))

    def test_what_was_typed_is_kept_masked_with_the_screen_text_off(self):
        self.save(share_screen_text=False, share_typed_text=True)
        self.server.sync_privacy()  # clears what the yes let in, up to now
        self.now += 1
        record = test_timeline.TimelineServerTest.record(self, kind="text_input", window_title=SEEN, doc=SEEN, text=SEEN, tree=None, target=None)
        self.assertEqual(self.post(record), (200, {"stored": 1, "dropped": 0}))
        [row] = self.server.timeline.inputs(0)
        self.assertEqual((row["window_title"], row["doc"]), (None, None))
        self.assert_masked(row["text"])

    def test_the_exclusion_list_reads_the_title_as_it_was(self):
        lists = self.server.attention.blacklist
        lists.path.write_text(json.dumps(DEFAULTS), encoding="utf-8")
        lists.add("titles", RAW[1])
        self.beat("写给 " + RAW[1])
        self.assertEqual(read(self.server.attention)["focus"]["app"], "<hidden>")
        self.assertEqual(self.post(test_timeline.TimelineServerTest.record(self, window_title="写给 " + RAW[1]))[1]["stored"], 0)

    def test_a_title_the_exclusion_list_hides_by_its_end_is_not_cut_and_judged_again(self):
        lists = self.server.attention.blacklist
        lists.path.write_text(json.dumps(DEFAULTS), encoding="utf-8")
        lists.add("titles", "机密项目")
        title = RAW[1] + " " + "x" * 600 + " 机密项目"
        self.assertEqual(self.post(test_timeline.TimelineServerTest.record(self, window_title=title, text=SEEN)), (200, {"stored": 0, "dropped": 1}))
        body = {"window_id": 9, "app": "Code", "bundle_id": "x.Code", "pid": 1, "title": title, "url_host": None, "source": "ax", "text": SEEN,
                "incognito": False, "secure_input": False}
        self.assertEqual(self.request("POST", "/context/text", body), (202, {"accepted": False, "reason": "blacklisted"}))
        self.assertEqual(self.stored(), [])

    def test_with_the_setting_off_the_text_is_kept_as_it_is(self):
        self.server.egress.set_redact(False)
        self.beat(SEEN)
        self.assertEqual(read(self.server.attention)["focus"]["title"], SEEN)


class RedactTreeTests(unittest.TestCase):
    def test_a_line_keeps_its_number_and_a_values_written_line_breaks_are_read_as_breaks(self):
        self.assertEqual(redact_tree('+\t3 AXTextArea "备注", value: 密码：\\nhunter22\n4 AXButton "发送给 alice@example.com"'),
                         '+\t3 AXTextArea "备注", value: 密码：[已遮蔽:密钥]\n4 AXButton "发送给 [已遮蔽:邮箱]"')
        # As a config file shows it: the value indented or quoted on the line under its name.
        for written in (r'config: {\n  "password":\n    "hunter22secret"\n}', r'password:\n    hunter22secret\n  port: 1'):
            masked = redact_tree(f'12 AXTextArea "config", value: {written}')
            self.assertNotIn("hunter22secret", masked)
            self.assertTrue(masked.startswith('12 AXTextArea "config", value: '), masked)
        # An open quote does not reach the next line, whose number desktop_act needs.
        self.assertEqual(redact_tree('1 AXTextField token="abc\n2 AXButton "确定"').split("\n")[1], '2 AXButton "确定"')

    def test_what_the_text_hides_as_written_or_with_its_breaks_read_as_breaks_is_hidden(self):
        for written, kept in (
                (r"Authorization: Token x password=\nhunter22secret", "Authorization: [已遮蔽:密钥]"),
                (r"password: P@ss\new1", "password: [已遮蔽:密钥]"),
                (r"卡号\n4111 1111 1111 1111\ncurl -H x\nBearer abcdef0123456789xyz\npassword:\nhunter22",
                 r"卡号\n[已遮蔽:银行卡]\ncurl -H x\nBearer [已遮蔽:密钥]\npassword:[已遮蔽:密钥]")):
            with self.subTest(written):
                self.assertEqual(redact_tree(f'12 AXTextArea "备注", value: {written}'), f'12 AXTextArea "备注", value: {kept}')

    def test_a_key_block_over_several_lines_loses_the_text_of_each(self):
        block = ['1 AXStaticText "-----BEGIN RSA PRIVATE KEY-----"', '~\t2 AXStaticText "MIIEowIBAAKCAQEAx1y2z3KEYBODY"',
                 '\t3 AXStaticText "-----END RSA PRIVATE KEY-----"', '4 AXButton "好"']
        masked = redact_tree("\n".join(block)).split("\n")
        self.assertEqual([line.split("AXStaticText")[0].split("[")[0] for line in masked[:3]], ["1 ", "~\t2 ", "\t3 "])
        self.assertNotIn("KEYBODY", "".join(masked))
        self.assertEqual(masked[3], block[3])
        putty = '1 AXStaticText "PuTTY-User-Key-File-3: ssh-ed25519"\n2 AXStaticText "KEYBODY"\n3 AXStaticText "Private-MAC: ab12"\n4 AXButton "好"'
        self.assertNotIn("KEYBODY", redact_tree(putty))
        self.assertTrue(redact_tree(putty).endswith('\n4 AXButton "好"'))

    def test_two_key_blocks_that_overlap_are_both_hidden_whole(self):
        pem, putty = ("-----BEGIN PRIVATE KEY-----", "-----END PRIVATE KEY-----"), ("PuTTY-User-Key-File-3: x", "Private-MAC: ab12")
        for first, second in ((pem, putty), (putty, pem)):
            tree = "\n".join(f'{n} AXStaticText "{text}"' for n, text in enumerate((first[0], second[0], first[1], "KEYBODY", second[1], "好"), 1))
            with self.subTest(first[0]):
                masked = redact_tree(tree)
                self.assertNotIn("KEYBODY", masked)
                self.assertTrue(masked.endswith('\n6 AXStaticText "好"'), masked)


if __name__ == "__main__":
    unittest.main()
