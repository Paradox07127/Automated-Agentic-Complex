"""The product guide: what a website bundle may hold, redaction, guide buttons, and config changes behind an approval card."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from brain.codex_sync import CodexSync, validate_bundle  # noqa: E402
from brain.egress import EgressPolicy  # noqa: E402
from brain.product_guide import read_capabilities, read_diagnostics  # noqa: E402
from daemon.error_record import FILE as ERROR_FILE  # noqa: E402
from infra import plugins  # noqa: E402
import test_c6_fixtures as c6  # noqa: E402  (as a module, so its tests are not collected again here)
import test_character_agent_integration as integration  # noqa: E402
from test_character_agent_runtime import chat  # noqa: E402


class CodexSyncTests(unittest.TestCase):
    def test_a_bundle_with_a_script_or_an_unknown_target_is_refused(self):
        notice = {"id": "n1", "title": "Bad", "body": "ok", "date": "2026-12-20"}
        self.assertEqual(len(validate_bundle({"version": "1", "notices": [notice]})["notices"]), 1)
        for bad in ({"body": "<script>alert(1)</script>"}, {"url": "javascript:alert(1)"}, {"target": {"page": "settings", "evil": "x"}}):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                validate_bundle({"version": "1", "notices": [{**notice, **bad}]})


@unittest.skipUnless(shutil.which("node"), "the docs site's scripts run on node")
class DocsBundleTests(unittest.TestCase):
    def test_every_notice_file_reaches_a_bundle_the_app_accepts(self):
        root = Path(__file__).resolve().parents[3]
        with tempfile.TemporaryDirectory() as tmp:
            subprocess.run(["node", str(root / "docs-site/scripts/emit-bundle.mjs"), tmp], check=True, capture_output=True)
            bundle = validate_bundle(json.loads((Path(tmp) / "codex-bundle.json").read_text(encoding="utf-8")))
        self.assertEqual(len(bundle["notices"]), len(list((root / "docs" / "notices").glob("*.md"))))


class ProductGuideIntegrationTests(integration.IntegrationFixture):
    def test_capabilities_and_diagnostics_redaction_end_to_end(self):
        # Write a synthetic error log containing secrets, home path, IPv4, IPv6.
        logs_dir = self.root / "logs"
        logs_dir.mkdir(parents=True, exist_ok=True)
        err_file = logs_dir / ERROR_FILE
        err_file.write_text(
            json.dumps({
                "t": "2026-12-20T10:00:00Z",
                "component": "agentd",
                "code": "provider_error",
                "message": "failed auth sk-ant-api03-SUPERSECRETKEY1234567890 at /Users/alice/secret/file.txt",
                "detail": "peer 192.168.1.42 and 2001:db8::1 failed with api_key=sk-1234567890abcdefghijklmno",
                "api_key": "MUST_BE_STRIPPED",
                "count": 1,
            }) + "\n",
            encoding="utf-8",
        )
        self.server.state_dir = self.root
        # Even if egress redaction is turned off globally, app_diagnostics_read MUST still redact!
        self.server.egress = EgressPolicy(redact=False)

        self.assertNotIn("api_key", read_capabilities(self.server)["runtime"])
        diag = read_diagnostics(self.server, self.server.egress, scope="all")
        serialized = json.dumps(diag, ensure_ascii=False)
        self.assertNotIn("SUPERSECRETKEY", serialized)
        self.assertNotIn("sk-1234567890abcdefghijklmno", serialized)
        self.assertNotIn("MUST_BE_STRIPPED", serialized)
        self.assertNotIn("/Users/alice", serialized)
        self.assertNotIn("192.168.1.42", serialized)
        self.assertNotIn("2001:db8::1", serialized)
        self.assertEqual(len(diag["errors"]), 1)

    def test_guide_actions_exposed_on_sse_line_history_and_conversation_turns(self):
        def script(session, prompt, options):
            options["tool_handler"]("app_guide_action", {
                "actions": [
                    {"kind": "open_page", "label": "去配 AI 引擎", "target": {"page": "settings", "group": "kernel", "item": "kcur"}},
                    {"kind": "start_tour", "label": "跟着配置", "tour_id": "teach-model"},
                ]
            })
            options["tool_handler"]("app_guide_action", {
                "actions": [{"kind": "open_page", "label": "非法页", "target": {"page": "hacked"}}]
            })
            yield from chat(session, prompt, options)

        self.script = script
        _, events = self.line("怎么配模型？")
        final_event = events[-1]
        self.assertEqual([a["label"] for a in final_event["guide_actions"]], ["去配 AI 引擎", "跟着配置"])

        # Also exposed in GET /history and GET /conversations/:id/turns
        status, hist = self.request("GET", "/history")
        self.assertEqual(status, 200)
        self.assertEqual(hist["turns"][0]["guide_actions"], final_event["guide_actions"])
        self.assertEqual(list(c6.problems(c6.schema("history.json"), hist)), [])

        conv_id = hist["turns"][0]["conversation_id"]
        status, conv_turns = self.request("GET", f"/conversations/{conv_id}/turns")
        self.assertEqual(status, 200)
        self.assertEqual(conv_turns["turns"][-1]["guide_actions"], final_event["guide_actions"])
        self.assertEqual(list(c6.problems(c6.schema("conversations-turns.json"), conv_turns)), [])

    def test_config_propose_requires_approval_card_and_applies_on_allow(self):
        cfg_path = self.root / "config.json"
        cfg_path.write_text(json.dumps({"plugins": {"light_ai": True}, "mute": False}), encoding="utf-8")
        self.server.privacy_config = str(cfg_path)
        self.server.muted = False

        # 1) Denied proposal mutates nothing.
        results = {}

        def deny_script(session, prompt, options):
            results["forbidden"] = options["tool_handler"]("app_config_propose", {
                "changes": {"openai_api_key": "sk-secret"},
                "reason": "set key",
            })
            results["denied"] = options["tool_handler"]("app_config_propose", {
                "changes": {"mute": True},
                "reason": "mute voice",
            })
            yield from chat(session, prompt, options)

        self.script = deny_script

        def answer_card(decision):
            deadline = time.monotonic() + 5.0
            card = None
            while time.monotonic() < deadline:
                cards = [c for c in self.controller.interactions.list() if c["kind"] == "approval" and c["state"] == "pending"]
                if cards:
                    card = cards[0]
                    break
                time.sleep(0.01)
            assert card is not None, "approval card did not appear"
            self.controller.interactions.record_answer(card["request_id"], card["revision"], {"decision": [decision]})

        t = threading.Thread(target=answer_card, args=("deny",), daemon=True)
        t.start()
        self.line("先别改")
        t.join(timeout=5)
        self.assertEqual(results["forbidden"]["error"]["code"], "secret_or_forbidden_setting")
        self.assertEqual(results["denied"]["error"]["code"], "user_declined")
        self.assertFalse(self.server.muted)
        self.assertFalse(json.loads(cfg_path.read_text(encoding="utf-8"))["mute"])

        # 2) Allowed proposal applies live + config.json changes.
        with patch.dict(plugins.switches), patch.dict(plugins.resolved):
            plugins.resolve({"light_ai"}, {"screen_awareness", "daily_brief"})

            def allow_script(session, prompt, options):
                results["allowed"] = options["tool_handler"]("app_config_propose", {
                    "changes": {
                        "plugins.daily_brief": True,
                        "voice_provider": "openai_speech",
                        "companion_mode": False,
                        "mute": True,
                    },
                    "reason": "enable daily brief and mute",
                })
                yield from chat(session, prompt, options)

            self.script = allow_script
            t2 = threading.Thread(target=answer_card, args=("allow",), daemon=True)
            t2.start()
            self.line("帮我打开每日简报并静音")
            t2.join(timeout=5)

            applied = results["allowed"]
            self.assertTrue(applied["applied"])
            self.assertTrue(applied["restart_needed"])
            self.assertTrue(self.server.muted)
            self.assertFalse(self.server.gate.companion)
            saved_cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
            self.assertTrue(saved_cfg["plugins"]["daily_brief"])
            self.assertEqual(saved_cfg["voice_provider"], "openai_speech")
            self.assertTrue(saved_cfg["mute"])

    def test_codex_http_routes_updates_and_sync(self):
        self.server.state_dir = self.root
        bundle = {
            "version": "2026.12.20-r1",
            "updated_at": "2026-12-20T18:00:00Z",
            "notices": [{"id": "n-route", "title": "路由测试公告", "body": "已同步", "level": "info", "date": "2026-12-20"}],
        }

        def fake_fetch(url, max_bytes, timeout):
            if url.endswith("/manifest.json"):
                return json.dumps({"version": "2026.12.20-r1"}).encode("utf-8")
            return json.dumps(bundle, ensure_ascii=False).encode("utf-8")

        self.server.codex_sync = CodexSync(self.root, fetcher=fake_fetch)

        status, body = self.request("GET", "/codex/updates")
        self.assertEqual(status, 200)
        self.assertEqual(body["notices"], [])

        status, synced = self.request("POST", "/codex/sync", {"force": True})
        self.assertEqual(status, 200)
        self.assertTrue(synced["ok"])

        status, updated = self.request("GET", "/codex/updates")
        self.assertEqual(status, 200)
        self.assertEqual(len(updated["notices"]), 1)


if __name__ == "__main__":
    unittest.main()
