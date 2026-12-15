"""POST /say/look/preview and /say/look: the error context the user shares, masked, and her one explaining call."""
import json
from pathlib import Path
import unittest
from unittest.mock import patch

import support
import test_character_agent_semantic as fixture
from api.handler import Handler  # noqa: F401
from brain.egress import EgressPolicy
from daemon.agentd_server import AgentdServer
from infra import plugins
from test_c6_fixtures import FIXTURES, mismatches
from test_plugin_routes import request

KEY = "sk-ant-synthetic0123456789abcdef"
RECORD = {"t": "2026-01-02T03:04:05Z", "component": "agentd", "code": "network",
          "message": "connect to 192.168.10.20 failed", "detail": "log at C:\\Users\\tester\\AppData\\x.log via fe80::1"}
APP = {"version": "1.2.3", "os": "macOS 15", "processes": {"agentd": "running", "renderer": "stopped"}}


def preview_body(code, detail=None, records=(), app=APP):
    return {"code": code, "detail": detail, "records": list(records), "app": app}


class FakeSemantic:
    def __init__(self):
        self.calls = []
        self.value = {"text": "The model sign-in ran out; sign in again.", "actions": ["open_kernel"]}
        self.error = None

    def run(self, purpose, instructions, evidence, *, validate_output=None, **_):
        self.calls.append({"purpose": purpose, "instructions": instructions, "evidence": evidence,
                           "validate_output": validate_output})
        if self.error is not None:
            raise self.error
        validate_output(self.value)
        return {"value": self.value}


class FakeAgent:
    def __init__(self):
        self.semantic = FakeSemantic()

    def capability(self):
        return {"state": "configured", "reason": None}

    def close(self):
        pass


class LookRouteTest(unittest.TestCase):
    def setUp(self):
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            server = AgentdServer(("127.0.0.1", 48810), "hook", support.UI)
        server.server_port = 48810
        server.egress = EgressPolicy()
        self.server = server
        self.addCleanup(server.server_close)

    def preview(self, body):
        status, reply = request(self.server, "POST", "/say/look/preview", body)
        self.assertEqual(status, 200, reply)
        return {item["id"]: item["text"] for item in reply["items"]}

    def look(self, body):
        agent = self.server.character_agent = FakeAgent()
        return request(self.server, "POST", "/say/look", body), agent.semantic

    def test_preview_masks_a_key_a_home_path_and_addresses_and_keeps_the_code(self):
        home = str(Path.home())
        detail = f"api_key={KEY} in {home}/work/app.py and /Users/someone/x.txt from 10.0.0.7"
        items = self.preview(preview_body("load_failed", detail, [RECORD]))
        text = json.dumps(items, ensure_ascii=False)
        for gone in (KEY, home, "/Users/someone", "10.0.0.7", "192.168.10.20", "tester", "fe80::1"):
            self.assertNotIn(gone, text)
        self.assertIn("load_failed", items["error"])
        self.assertIn("[已遮蔽:密钥]", items["error"])
        self.assertIn("~/work/app.py", items["error"])
        self.assertIn("~/x.txt", items["error"])
        self.assertIn("[已遮蔽:地址]", items["error"])
        self.assertIn("agentd network", items["records"])
        self.assertIn("[已遮蔽:地址]", items["records"])
        self.assertIn("~\\AppData", items["records"])

    def test_preview_has_the_manual_only_for_a_code_in_the_table(self):
        items = self.preview(preview_body("load_failed", "x", [RECORD]))
        self.assertEqual(list(items), ["error", "records", "app", "status", "manual"])
        self.assertIn("reveal_logs", items["manual"])
        self.assertIn("agentd: running", items["app"])
        self.assertIn("generation: ", items["status"])
        items = self.preview(preview_body("synthetic_unknown_code"))
        self.assertEqual(list(items), ["error", "app", "status"])

    def test_preview_rejects_too_many_records(self):
        status, reply = request(self.server, "POST", "/say/look/preview", preview_body("x", records=[RECORD] * 21))
        self.assertEqual((status, reply), (400, {"error": "invalid_request"}))

    def test_look_masks_client_text_again_before_the_model_call(self):
        (status, reply), semantic = self.look({"code": "auth_expired", "items": [
            {"id": "error", "text": f"auth_expired token: {KEY} at /home/someone/run from 172.16.0.1"}]})
        self.assertEqual((status, reply), (200, semantic.value))
        call = semantic.calls[0]
        self.assertEqual(call["purpose"], "look")
        sent = json.dumps(call["evidence"], ensure_ascii=False)
        for gone in (KEY, "/home/someone", "172.16.0.1"):
            self.assertNotIn(gone, sent)
        self.assertIn("[已遮蔽:密钥]", sent)
        self.assertEqual([item["id"] for item in call["evidence"]["shared"]], ["error"])

    def test_the_key_mask_follows_the_masking_switch_and_counts(self):
        self.preview(preview_body("load_failed", f"api_key={KEY}"))
        self.assertEqual(self.server.egress.redactions["key"], 1)
        self.server.egress.set_redact(False)
        items = self.preview(preview_body("load_failed", f"api_key={KEY} from 10.0.0.7"))
        self.assertIn(KEY, items["error"])
        self.assertNotIn("10.0.0.7", items["error"])
        (_, _), semantic = self.look({"code": "x", "items": [{"id": "error", "text": f"token {KEY}"}]})
        self.assertIn(KEY, json.dumps(semantic.calls[0]["evidence"]))

    def test_look_refuses_an_unknown_item_id(self):
        (status, reply), semantic = self.look({"code": "x", "items": [{"id": "settings", "text": "y"}]})
        self.assertEqual((status, reply), (400, {"error": "invalid_request"}))
        self.assertEqual(semantic.calls, [])

    def test_look_output_check_refuses_unknown_and_too_many_actions(self):
        _, semantic = self.look({"code": "x", "items": []})
        check = semantic.calls[0]["validate_output"]
        for actions in (["format_disk"], ["reveal_logs", "open_kernel", "retest_model", "open_tasks"],
                        ["reveal_logs", "reveal_logs"]):
            with self.subTest(actions=actions), self.assertRaises(ValueError):
                check({"text": "Try this.", "actions": actions})
        for text in ("", "x" * 401):
            with self.subTest(text=len(text)), self.assertRaises(ValueError):
                check({"text": text, "actions": []})
        check({"text": "Try this.", "actions": ["reveal_logs", "open_kernel", "retest_model"]})

    def test_look_answers_a_semantic_failure_code(self):
        agent = self.server.character_agent = FakeAgent()
        agent.semantic.error = ValueError("auth_expired")
        self.assertEqual(request(self.server, "POST", "/say/look", {"code": "x", "items": []}),
                         (400, {"error": "auth_expired"}))

    def test_both_routes_are_off_with_light_ai(self):
        self.server.character_agent = FakeAgent()
        with patch.dict(plugins.resolved, light_ai=False):
            for path, body in (("/say/look/preview", preview_body("x")), ("/say/look", {"code": "x", "items": []})):
                with self.subTest(path=path):
                    self.assertEqual(request(self.server, "POST", path, body),
                                     (409, {"error": "plugin_off", "plugin": "light_ai"}))
        self.assertEqual(self.server.character_agent.semantic.calls, [])

    def test_fixtures_match_the_routes(self):
        self.server.character_agent = FakeAgent()
        for path, sent, answer in (("/say/look/preview", "look-preview-request.json", "look-preview.json"),
                                   ("/say/look", "look-request.json", "look.json")):
            with self.subTest(path=path):
                body = json.loads((FIXTURES / sent).read_text(encoding="utf-8"))
                status, reply = request(self.server, "POST", path, body)
                self.assertEqual(status, 200, reply)
                expected = json.loads((FIXTURES / answer).read_text(encoding="utf-8"))
                self.assertEqual(mismatches(expected, reply, (), ()), [])


class LookPersonaTest(unittest.TestCase):
    setUp = fixture.SemanticTests.setUp
    tearDown = fixture.SemanticTests.tearDown
    factory = fixture.SemanticTests.factory

    def test_look_speaks_with_her_persona_and_no_tools(self):
        card = self.server.characters.load_card("aster")
        self.c.semantic.run("look", "<look>Return JSON.</look>", {})
        self.assertIn(f"<identity>\n{card['identity']}\n</identity>", self.sessions[-1].calls[0]["system_prompt"])
        self.assertEqual(self.definitions[-1], [])


if __name__ == "__main__":
    unittest.main()
