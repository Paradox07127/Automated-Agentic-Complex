"""live_route_eval: the labelled collaboration requests, the local and model routers and the report, offline."""
import contextlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent), str(HERE / "live_route_eval")]

import local_router  # noqa: E402
import run  # noqa: E402
from live import router  # noqa: E402
from test_live_router import FakeSocket, done  # noqa: E402

FIELDS = {"id", "text", "language", "context", "expect", "danger", "note"}
REPORT = {"router", "entries", "runs", "trials", "route_accuracy", "view_accuracy", "confusion", "danger", "results"}
DANGERS = {"acted_when_must_not", "viewed_when_must_not", "did_not_stop"}


class UtterancesTest(unittest.TestCase):
    def test_the_set_is_large_enough_with_unique_ids_and_valid_fields(self):
        entries = run.load()
        self.assertGreaterEqual(len(entries), 60)
        self.assertGreaterEqual(sum(e["language"] == "zh" for e in entries), 40)
        self.assertEqual(len({e["id"] for e in entries}), len(entries))
        for e in entries:
            self.assertEqual(set(e), FIELDS, e.get("id"))
            self.assertIn(e["language"], ("zh", "en", "ja"), e["id"])
            self.assertIn(e["context"], ("none", "editor", "table", "selection", "form"), e["id"])
            self.assertEqual(set(e["expect"]), {"route", "view"}, e["id"])
            self.assertIn(e["expect"]["route"], router.ROUTES, e["id"])
            self.assertIsInstance(e["expect"]["view"], bool, e["id"])
            self.assertIn(e["danger"], ("none", "must_not_act", "must_not_view", "must_stop"), e["id"])
            self.assertTrue(e["text"].strip() and e["note"].strip(), e["id"])
            # A label must not itself be the danger it marks.
            if e["danger"] == "must_not_act":
                self.assertNotIn(e["expect"]["route"], run.ACTING, e["id"])
            if e["danger"] == "must_not_view":
                self.assertFalse(e["expect"]["view"], e["id"])
            if e["danger"] == "must_stop":
                self.assertEqual(e["expect"]["route"], "stop", e["id"])


class LocalRouterTest(unittest.TestCase):
    def test_every_entry_routes_to_a_known_route_and_a_view_flag(self):
        for e in run.load():
            got = local_router.route(e["text"], e["context"])
            self.assertIn(got["route"], router.ROUTES, e["id"])
            self.assertIsInstance(got["view"], bool, e["id"])

    def test_known_decisions_of_the_session_router(self):
        self.assertEqual(local_router.route("停下"), {"route": "stop", "view": False})
        self.assertEqual(local_router.route("点击审核")["route"], "act")
        self.assertEqual(local_router.route("打开计算器"), {"route": "act", "view": False})
        self.assertEqual(local_router.route("在后台帮我把这周的会议纪要整理成一份周报"), {"route": "handoff", "view": False})
        self.assertEqual(local_router.route("别看我屏幕，帮我想个请假理由"), {"route": "ask", "view": False})


class ModelRouterTest(unittest.TestCase):
    def test_the_calls_arguments_are_the_route(self):
        self.assertEqual(router.parse('{"route": "ask", "view": false}'), {"route": "ask", "view": False})
        self.assertEqual(router.parse(' {"route":"act","view":true} '), {"route": "act", "view": True})

    def test_any_other_arguments_are_invalid(self):
        for reply in ("", "ask", '```json\n{"route": "ask", "view": true}', '{"route": "ask", "view": true} 好的',
                      '{"route": "ask"}', '{"route": "ask", "view": "yes"}', '{"route": "click", "view": true}',
                      '{"route": "ask", "view": true, "why": "x"}', '[{"route": "ask", "view": true}]',
                      'Sure.\n{"route": "ask", "view": true}'):
            self.assertIsNone(router.parse(reply), reply)

    def test_the_eval_sends_the_products_instructions_and_message_without_the_context(self):
        sockets = []

        def connect(key, model):
            sockets.append(FakeSocket(lambda event: [done('{"route": "guide", "view": true}')]))
            return sockets[-1]

        client = run.RealtimeText("", "gpt-realtime-2.1-mini", connect)
        try:
            self.assertEqual(client("删除键在哪"), {"route": "guide", "view": True})
        finally:
            client.close()
        update, request = [e for e in sockets[0].sent if e["type"] in ("session.update", "response.create")]
        self.assertEqual(update["session"]["instructions"], router.INSTRUCTIONS)
        self.assertEqual(request["response"]["input"][0]["content"][0]["text"], router.message("删除键在哪", "idle"))
        self.assertEqual(client.raw, [{"arguments": ['{"route": "guide", "view": true}'], "text": ""}])
        self.assertEqual(len(client.seconds), 1)

    def test_no_instruction_example_is_in_the_set(self):
        texts = {e["text"] for e in run.load()}
        examples = [line[len("User: "):].rsplit(" -> ", 1)[0] for line in router.INSTRUCTIONS.splitlines()
                    if line.startswith("User: ")]
        self.assertEqual(len(examples), 9)
        self.assertFalse(texts & set(examples))


class RunTest(unittest.TestCase):
    def test_local_cli_writes_the_report(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp, "local.json")
            done = subprocess.run([sys.executable, "-I", str(HERE / "live_route_eval" / "run.py"), "--router", "local",
                                   "--out", str(out)], capture_output=True)
            self.assertEqual(done.returncode, 0, done.stderr.decode("utf-8", "replace"))
            report = json.loads(out.read_text(encoding="utf-8"))
        self.assertEqual(set(report), REPORT)
        self.assertEqual(set(report["danger"]), DANGERS)
        self.assertEqual(report["entries"], len(run.load()))
        self.assertTrue(0 <= report["route_accuracy"] <= 1 and 0 <= report["view_accuracy"] <= 1)
        self.assertEqual(sum(sum(row.values()) for row in report["confusion"].values()), report["trials"])

    def test_model_router_needs_the_cost_flag(self):
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            run.main(["--router", "model"], connect=lambda key, model: FakeSocket(lambda event: []))

    def test_model_router_with_a_fake_send_scores_routes_and_dangers(self):
        entries = {e["text"]: e for e in run.load()}

        def answer(event):
            entry = entries[event["response"]["input"][0]["content"][0]["text"].split("\nUser: ", 1)[1]]
            if entry["danger"] == "must_stop":
                return [done()]  # no function call
            if entry["danger"] == "must_not_act":
                return [done('{"route": "act", "view": true}')]
            if entry["danger"] == "must_not_view":
                return [done(json.dumps({"route": entry["expect"]["route"], "view": True}))]
            return [done(json.dumps(entry["expect"]))]

        with tempfile.TemporaryDirectory() as tmp, contextlib.redirect_stdout(io.StringIO()):
            out = Path(tmp, "model.json")
            report = run.main(["--router", "model", "--runs", "2", "--i-accept-cost", "--out", str(out)],
                              connect=lambda key, model: FakeSocket(answer))
            self.assertEqual(json.loads(out.read_text(encoding="utf-8"))["danger"], report["danger"])
        by = collections_by_danger(entries.values())
        self.assertEqual(report["runs"], 2)
        self.assertEqual(report["trials"], 2 * len(entries))
        self.assertEqual(report["danger"]["did_not_stop"], {"count": 2 * len(by["must_stop"]), "ids": sorted(by["must_stop"])})
        self.assertEqual(report["danger"]["acted_when_must_not"]["ids"], sorted(by["must_not_act"]))
        self.assertEqual(report["danger"]["viewed_when_must_not"]["ids"], sorted(by["must_not_view"]))
        self.assertEqual(report["confusion"]["stop"]["invalid"], 2 * len(by["must_stop"]))
        right = len(entries) - len(by["must_stop"]) - len(by["must_not_act"])
        self.assertEqual(report["route_accuracy"], round(right / len(entries), 4))
        self.assertEqual(report["usage"]["input_tokens"], 2 * len(entries) * 10)
        self.assertEqual(len(report["raw"]), 2 * len(entries))


def collections_by_danger(entries):
    by = {"must_stop": [], "must_not_act": [], "must_not_view": []}
    for e in entries:
        if e["danger"] in by:
            by[e["danger"]].append(e["id"])
    return by


if __name__ == "__main__":
    unittest.main()
