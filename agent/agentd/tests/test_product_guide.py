"""The product guide: redaction, guide buttons, and config changes behind an approval card."""
import json
from pathlib import Path
import sys
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from brain.egress import EgressPolicy  # noqa: E402
from brain.product_guide import apply_config_changes, read_capabilities, read_diagnostics  # noqa: E402
from brain.release_mail import ReleaseMail  # noqa: E402
from daemon.error_record import FILE as ERROR_FILE  # noqa: E402
from infra import plugins  # noqa: E402
import support  # noqa: E402
import test_c6_fixtures as c6  # noqa: E402  (as a module, so its tests are not collected again here)
import test_character_agent_integration as integration  # noqa: E402
from test_character_agent_runtime import chat  # noqa: E402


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
                "detail": "log at C:\\Users\\tester\\x.log, peer 192.168.1.42 and 2001:db8::1 failed with api_key=sk-1234567890abcdefghijklmno",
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
        self.assertNotIn("tester", serialized)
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

        # Also exposed in GET /conversations/:id/turns
        conv_id = self.server.history.conversations.active
        status, conv_turns = self.request("GET", f"/conversations/{conv_id}/turns")
        self.assertEqual(status, 200)
        self.assertEqual(conv_turns["turns"][-1]["guide_actions"], final_event["guide_actions"])
        self.assertEqual(list(c6.problems(c6.schema("conversations-turns.json"), conv_turns)), [])

    def test_config_propose_requires_approval_card_and_applies_on_allow(self):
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

        shown = []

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
            shown.append((card["data"]["preview"]["title"], card["data"]["preview"]["raw_input"]))
            self.controller.interactions.record_answer(card["request_id"], card["revision"], {"decision": [decision]})

        t = threading.Thread(target=answer_card, args=("deny",), daemon=True)
        t.start()
        self.line("先别改")
        t.join(timeout=5)
        self.assertEqual(results["forbidden"]["error"]["code"], "secret_or_forbidden_setting")
        self.assertEqual(results["denied"]["error"]["code"], "user_declined")
        self.assertFalse(self.server.muted)

        self.assertEqual(shown, [("修改应用设置：关闭 角色语音输出", {"changes": "关闭 角色语音输出", "reason": "mute voice"})])

        # 2) Allowed proposal: the shell saves it, then it applies; without a shell nothing does.
        with patch.dict(plugins.switches), patch.dict(plugins.resolved):
            plugins.resolve({"light_ai"}, {"screen_awareness", "daily_brief"})

            asked = []

            def shell():
                event = support.until(self, lambda: next((i["data"] for i in self.server.feed.since(0) if i["event"] == "settings_save"), None))
                asked.append(event["values"])
                config = self.root / "config.json"
                config.write_text(json.dumps({"mute": True, "proactive_speech": False}), encoding="utf-8")
                self.server.privacy_config = str(config)
                # as the shell's save does before it answers, while her turn waits
                self.assertEqual(self.request("POST", "/settings/changed", {"ui_language": "zh-Hans"})[0], 200)
                self.assertEqual(self.request("POST", "/settings/saved", {"request_id": event["request_id"]}), (204, None))

            def allow_script(session, prompt, options):
                with patch("daemon.switches.SAVE_WAIT_S", 0.01):  # no shell is there
                    results["unsaved"] = apply_config_changes(self.controller, {"mute": True, "quiet_enabled": True})
                self.assertEqual((self.server.muted, self.server.gate.quiet_settings[0]), (False, False))
                threading.Thread(target=shell, daemon=True).start()
                results["allowed"] = options["tool_handler"]("app_config_propose", {
                    "changes": {
                        "plugins.daily_brief": True,
                        "voice_provider": "openai_speech",
                        "proactive_speech": False,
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

            self.assertEqual(results["unsaved"], {"error": {"code": "setting_not_saved", "retryable": False, "reason": "timeout"}})
            self.assertEqual(shown[1][1]["changes"], "开启 每日简报、语音接口：OpenAI 兼容接口、关闭 主动交互、关闭 角色语音输出")
            applied = results["allowed"]
            self.assertTrue(applied["applied"])
            self.assertIn("note", applied)
            self.assertEqual(asked, [{"plugins.daily_brief": True, "voice_provider": "openai_speech",
                                      "proactive_speech": False, "mute": True}])
            self.assertTrue(self.server.muted)
            self.assertFalse(self.server.gate.enabled)
            self.assertEqual([i for i in self.server.feed.since(0) if i["event"] == "settings_save"], [])

    def test_a_synced_notice_is_read_back_over_http(self):
        bundle = {"version": "1", "notices": [{"id": "n-route", "title": "路由测试公告", "body": "已同步", "date": "2026-12-20"}]}
        self.server.release_mail = ReleaseMail(self.root, fetcher=lambda *_: json.dumps(bundle).encode("utf-8"))
        status, synced = self.request("POST", "/release-mail/sync", {"source": "notices", "force": True})
        self.assertEqual((status, synced["ok"]), (200, True))
        self.assertEqual(self.request("GET", "/release-mail")[1]["notices"], bundle["notices"])


if __name__ == "__main__":
    unittest.main()
