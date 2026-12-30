"""The product guide: redaction, guide buttons, and settings she changes."""
import json
from pathlib import Path
import sys
import threading
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from brain.egress import EgressPolicy  # noqa: E402
from character_library import Package  # noqa: E402
from character_agent.services.product_guide import read_capabilities, read_diagnostics  # noqa: E402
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
        self.server.state_dir, self.server.mocap = self.root, SimpleNamespace(available=lambda: False, close=lambda: None)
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

    def test_she_reads_what_her_stickers_mean_and_the_one_she_sends_goes_with_her_words(self):
        heard = []
        def script(session, prompt, options):
            heard.append(options["system_prompt"])
            said = "[intent:greet]不客气。[sticker:wave]"
            yield {"type": "text_delta", "text": said}
            yield {"type": "result", "success": True, "text": said, "session_id": "sdk-test", "usage": {}}
        self.script = script
        with patch.object(Package, "stickers", lambda _, fan=True: [dict(name="wave", file="ui/stickers/wave.webp", means="a cheerful goodbye")]):
            _, events = self.line("谢谢，晚安")
        self.assertIn("wave (a cheerful goodbye)", heard[0])
        self.assertEqual(("".join(e.get("text_delta") or "" for e in events), events[-1]["sticker"]), ("不客气。", "wave"))
        _, page = self.request("GET", f"/conversations/{self.server.history.conversations.active}/turns")
        self.assertEqual((page["turns"][-1]["reply"], page["turns"][-1]["sticker"]), ("不客气。", "wave"))
        self.assertEqual(list(c6.problems(c6.schema("conversations-turns.json"), page)), [])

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

    def test_a_change_the_user_asks_for_applies_without_a_card_and_its_undo_puts_it_back(self):
        self.server.muted, self.server.gate.enabled = False, True
        config, asked, results = self.root / "config.json", [], {}
        # her last change is saved, and agentd did not restart for it yet
        config.write_text(json.dumps({"plugins": {"daily_brief": False}, "voice_provider": "breeze_cpp"}), encoding="utf-8")
        self.server.privacy_config = str(config)

        def shell():
            event = support.until(self, lambda: next((i["data"] for i in self.server.feed.since(0) if i["event"] == "settings_save"), None))
            asked.append(event["values"])
            config.write_text(json.dumps({key: event["values"][key] for key in ("mute", "proactive_speech")}), encoding="utf-8")
            # as the shell's save does before it answers, while her turn waits
            self.assertEqual(self.request("POST", "/settings/changed", {"ui_language": "zh-Hans"})[0], 200)
            self.assertEqual(self.request("POST", "/shell/receipts", {"request_id": event["request_id"], "ok": True}), (200, {"applied": True}))

        def script(session, prompt, options):
            change = lambda args: options["tool_handler"]("app_config_change", args)  # noqa: E731
            results["secret"] = change({"openai_api_key": "sk-secret"})
            with patch("daemon.switches.SAVE_WAIT_S", 0.01):  # no shell is there
                results["unsaved"] = change({"mute": True, "quiet_enabled": True})
            self.assertEqual((self.server.muted, self.server.gate.quiet_settings[0]), (False, False))
            threading.Thread(target=shell, daemon=True).start()
            results["applied"] = change({"plugins": {"daily_brief": True}, "voice_provider": "openai_speech",
                                         "proactive_speech": False, "mute": True})
            yield from chat(session, prompt, options)

        self.script = script
        with patch.dict(plugins.switches), patch.dict(plugins.resolved):
            plugins.resolve({"light_ai", "daily_brief"}, {"screen_awareness"})
            _, events = self.line("帮我打开每日简报并静音")
        self.assertEqual(results["secret"]["error"]["code"], "invalid_arguments")
        self.assertEqual(results["unsaved"], {"error": {"code": "setting_not_saved", "retryable": False, "reason": "timeout"}})
        self.assertTrue(results["applied"]["applied"])
        self.assertIn("note", results["applied"])
        self.assertEqual(self.controller.interactions.list(), [])
        on = {"plugins.daily_brief": True, "voice_provider": "openai_speech", "proactive_speech": False, "mute": True}
        self.assertEqual(asked, [on])
        self.assertEqual((self.server.muted, self.server.gate.enabled), (True, False))
        [undo] = events[-1]["guide_actions"]
        turns = self.request("GET", f"/conversations/{self.server.history.conversations.active}/turns")[1]
        self.assertEqual(turns["turns"][-1]["guide_actions"], [undo])
        self.assertEqual(list(c6.problems(c6.schema("conversations-turns.json"), turns)), [])
        press = lambda: self.request("POST", "/settings/undo", {"turn_id": turns["turns"][-1]["turn_id"]})  # noqa: E731
        with patch("daemon.switches.SAVE_WAIT_S", 0.01):
            self.assertEqual(press(), (409, {"error": "setting_not_saved"}))
        threading.Thread(target=shell, daemon=True).start()
        self.assertEqual(press(), (204, None))
        self.assertEqual(asked[1:], [{"plugins.daily_brief": False, "voice_provider": "breeze_cpp",
                                      "proactive_speech": True, "mute": False}])
        self.assertEqual((self.server.muted, self.server.gate.enabled), (False, True))
        turns = self.request("GET", f"/conversations/{self.server.history.conversations.active}/turns")[1]
        self.assertEqual(turns["turns"][-1]["guide_actions"], [{**undo, "done": True}])
        self.assertEqual(list(c6.problems(c6.schema("conversations-turns.json"), turns)), [])
        self.server.set_mute(True)  # the user's own later change
        self.assertEqual((press(), self.server.muted), ((204, None), True))
        self.assertEqual([i for i in self.server.feed.since(0) if i["event"] == "settings_save"], [])

    def test_a_change_keeps_its_undo_when_the_reply_fails_is_stopped_or_waits_for_an_answer(self):
        stopped = []

        def script(session, prompt, options):
            how = prompt.rsplit(" ", 1)[1]
            options["tool_handler"]("app_config_change", {"muted": ["comment"]})
            if how == "FAIL":
                yield {"type": "error", "code": "network"}
            elif how == "STOP":
                # Its answer waits for the end of this run.
                stop = threading.Thread(target=lambda: stopped.append(self.request("POST", "/turn/cancel", {"reason": "client_cancel"})[0]))
                stop.start()
                self.addCleanup(stop.join)
                support.until(self, lambda: session.interrupted, support.HANG)
                yield from chat(session, prompt, options)
            else:
                yield from session.use(options, "ask_user", {"questions": [{"id": "q", "question": "还要改别的吗？"}]})

        self.script = script
        for how in ("FAIL", "STOP", "ASK"):
            with self.subTest(how=how):
                self.server.gate.set_muted([])
                conn, response = self.open_feed()
                status, body = self.request("POST", "/say", {"text": f"别再评论了 {how}"})
                self.assertEqual(status, 202, body)
                final = self.lines_until_final(response)[-1]
                conn.close()
                support.until(self, lambda: not self.controller.busy() and not self.server._live_lines)
                self.assertEqual(self.server.gate.muted, {"comment"})
                self.assertEqual([(a["kind"], a["changes"]) for a in final.get("guide_actions", [])], [("undo_settings", {"muted": []})])
                turns = self.request("GET", f"/conversations/{self.server.history.conversations.active}/turns")[1]
                self.assertEqual(turns["turns"][-1].get("guide_actions"), final["guide_actions"])
        support.until(self, lambda: stopped)
        self.assertEqual(stopped, [202])

    def test_undo_works_with_every_plug_in_that_needs_the_agent_off(self):
        def script(session, prompt, options):
            options["tool_handler"]("app_config_change", {"muted": ["comment"], "reply_language": "ja"})
            yield from chat(session, prompt, options)

        self.script = script
        self.server.gate.set_muted([])
        asked = []
        self.server.save_settings = lambda values, run_id=None: asked.append(values)
        spoken = lambda: self.controller.settings.snapshot()["reply_language"]  # noqa: E731
        before = spoken()
        _, events = self.line("别再评论了，用日语")
        self.assertEqual((self.server.gate.muted, spoken()), ({"comment"}, "ja"))
        with patch.dict(plugins.resolved, dict.fromkeys(plugins.DEFAULTS, False)):
            self.assertEqual(self.request("POST", "/settings/undo", {"turn_id": events[-1]["line_id"]}), (204, None))
        self.assertEqual((self.server.gate.muted, spoken(), asked), (set(), before, [{"reply_language": "ja"}, {"reply_language": before}]))

    def test_a_synced_notice_is_read_back_over_http(self):
        bundle = {"version": "1", "notices": [{"id": "n-route", "title": "路由测试公告", "body": "已同步", "date": "2026-12-20"}]}
        self.server.release_mail = ReleaseMail(self.root, fetcher=lambda *_: json.dumps(bundle).encode("utf-8"))
        status, synced = self.request("POST", "/release-mail/sync", {"source": "notices", "force": True})
        self.assertEqual((status, synced["ok"]), (200, True))
        self.assertEqual(self.request("GET", "/release-mail")[1]["notices"], bundle["notices"])
