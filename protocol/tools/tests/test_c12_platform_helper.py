"""C12 platform-helper examples and ops.json (protocol/C12-platform-helper)."""
from pathlib import Path
import json
import sys
import unittest

C12 = Path(__file__).resolve().parents[2] / "C12-platform-helper"
sys.path.insert(0, str(C12))

from validate import check, check_hello, check_spec, load_spec  # noqa: E402

EXPECTED = {
    "bad-after-shutdown.ndjson": "line 4: message after shutdown",
    "bad-before-hello.ndjson": "line 0: screens.list before the hello response",
    "bad-duplicate-response.ndjson": "line 4: response to no outstanding request",
    "bad-error-code.ndjson": "line 3: capture.window: error code 'window_closed' not listed",
    "bad-event-before-register.ndjson": "line 2: ptt.down before a successful ptt.register",
    "bad-missing-param.ndjson": "line 2: capture.window.params.window_id missing",
    "bad-one-of.ndjson": "line 2: ocr.recognize.params needs exactly one of",
    "bad-result-type.ndjson": "line 3: windows.list.result.windows[0].bounds.width missing",
    "bad-seq.ndjson": "line 5: seq must increase",
    "bad-stream-frame.ndjson": "line 4: stream.frame.data.bounds missing",
    "bad-unanswered.ndjson": "requests without a response",
    "bad-unknown-op.ndjson": "line 2: unknown op 'screen.list'",
    "bad-unsupported-missing-param.ndjson": "line 2: browser.front_tab.params.app_id missing",
    "bad-unsupported-ok.ndjson": "line 3: browser.front_tab succeeded on windows",
    "bad-v.ndjson": "line 0: v must be 1",
}


def read(path):
    return path.read_text(encoding="utf-8").splitlines(keepends=True)


class C12Test(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.spec = load_spec()

    def test_spec_is_consistent(self):
        self.assertIsNone(check_spec(self.spec))

    def test_hello_lists_only_its_platforms_events(self):
        spec = json.loads(json.dumps(self.spec))
        spec["events"]["ptt.typed"]["platforms"] = ["macos"]
        hello = {"protocol": 1, "platform": "windows", "ops": ["hello"], "events": ["ptt.down", "ptt.typed"]}
        self.assertEqual(check_hello(hello, spec), "hello: lists ptt.typed, which windows does not emit")
        self.assertIsNone(check_hello({**hello, "platform": "macos"}, spec))
        self.assertIsNone(check_hello(hello, self.spec))

    def test_refused_keys_are_combos_of_control_acts_keys_and_modifiers(self):
        self.assertEqual(set(self.spec["refused_keys"]), set(self.spec["platforms"]))
        for combo, problem in (("cmd+qq", "refused_keys macos: cmd+qq"), ("win+r", "refused_keys macos: win+r"),
                               ("cmd+q+w", "refused_keys macos: cmd+q+w"), ("", "refused_keys macos: ")):
            spec = json.loads(json.dumps(self.spec))
            spec["refused_keys"]["macos"].append(combo)
            self.assertEqual(check_spec(spec), problem)

    def test_valid_examples_pass(self):
        paths = sorted(C12.glob("examples/ok-*.ndjson"))
        for path in paths:
            with self.subTest(path.name):
                self.assertIsNone(check(read(path), self.spec))

    def test_invalid_examples_report_their_error(self):
        names = sorted(p.name for p in C12.glob("examples/bad-*.ndjson"))
        self.assertEqual(names, sorted(EXPECTED))
        for name in names:
            with self.subTest(name):
                err = check(read(C12 / "examples" / name), self.spec)
                self.assertIsNotNone(err)
                self.assertTrue(err.startswith(EXPECTED[name]), err)

    def test_every_op_and_event_has_a_valid_example(self):
        succeeded, events, platforms = set(), set(), set()
        for path in C12.glob("examples/ok-*.ndjson"):
            pending = {}
            for line in read(path):
                msg = json.loads(line)
                if "op" in msg:
                    pending[msg["id"]] = msg["op"]
                elif msg.get("ok") is True:
                    succeeded.add(pending[msg["id"]])
                    if pending[msg["id"]] == "hello":
                        platforms.add(msg["result"]["platform"])
                elif "event" in msg:
                    events.add(msg["event"])
        self.assertEqual(sorted(set(self.spec["ops"]) - succeeded), [])
        self.assertEqual(sorted(set(self.spec["events"]) - events), [])
        self.assertEqual(platforms, set(self.spec["platforms"]))


if __name__ == "__main__":
    unittest.main()
