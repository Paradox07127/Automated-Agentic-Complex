"""Tests for product guide tools, offline/online codex sync, HTTP routes, redaction, and safe config proposals."""
from http.client import IncompleteRead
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
from urllib.error import URLError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from brain.codex_sync import (  # noqa: E402
    BUNDLE_MAX_BYTES,
    COOLDOWN_S,
    MANIFEST_MAX_BYTES,
    CodexSync,
    FetchTooLargeError,
    default_docs_url,
    load_builtin_corpus,
    validate_bundle,
)
from brain.egress import EgressPolicy  # noqa: E402
from brain.persona import PRODUCT_GUIDE_RULE, render_persona  # noqa: E402
from brain.product_guide import (  # noqa: E402
    read_capabilities,
    read_diagnostics,
    read_doc,
    search_docs,
    validate_config_changes,
    validate_guide_actions,
)
from character_agent.integration import CharacterAgentController  # noqa: E402
from daemon.error_record import FILE as ERROR_FILE  # noqa: E402
from infra import plugins  # noqa: E402
from tool_gateway.registry import BUILTIN  # noqa: E402
import test_c6_fixtures as c6  # noqa: E402  (as a module, so its tests are not collected again here)
import test_character_agent_integration as integration  # noqa: E402
from test_character_agent_runtime import chat  # noqa: E402
from support import dev_character  # noqa: E402

PRODUCT_GUIDE_TOOLS = (
    "app_capabilities_read",
    "app_docs_search",
    "app_docs_read",
    "app_diagnostics_read",
    "app_guide_action",
    "app_config_propose",
)


class CodexSyncTests(unittest.TestCase):
    def test_default_docs_url_resolves_from_ids_json(self):
        url = default_docs_url()
        self.assertEqual(url, "https://paradox07127.github.io/Automated-Agentic-Complex")
        with tempfile.TemporaryDirectory() as tmp:
            ids = Path(tmp) / "protocol" / "ids.json"
            ids.parent.mkdir(parents=True)
            ids.write_text(json.dumps({"urls": {"docs_site": "https://docs.example.com/"}}), encoding="utf-8")
            self.assertEqual(default_docs_url(tmp), "https://docs.example.com")

    def test_offline_builtin_corpus_and_status(self):
        with tempfile.TemporaryDirectory() as tmp:
            sync = CodexSync(tmp)
            status = sync.status()
            self.assertEqual(status["source"], "builtin")
            self.assertIsNone(status["cached_version"])
            self.assertIsNone(status["checked_at"])
            self.assertEqual(status["notices"], [])
            self.assertFalse(status["has_update"])

            ids = {d["id"] for d in sync.all_docs()}
            self.assertIn("ai-chat", ids)
            self.assertIn("breeze-voice", ids)
            self.assertIn("troubleshooting", ids)

    def test_a_manual_pages_english_file_is_a_document_of_its_own(self):
        with tempfile.TemporaryDirectory() as tmp:
            manual = Path(tmp) / "manual" / "talk"
            manual.mkdir(parents=True)
            (manual.parent / "index.json").write_text('{"groups": [{"id": "talk", "label": "对话"}]}', encoding="utf-8")
            (manual / "chat.md").write_text("---\nid: chat\ntitle: 对话\n---\n\n中文正文。", encoding="utf-8")
            (manual / "chat.en.md").write_text("---\nid: chat\ntitle: Chat\n---\n\nEnglish body.", encoding="utf-8")
            (manual / "voice.en.md").write_text("English only.", encoding="utf-8")
            sync = CodexSync(tmp + "/state", docs_dir=tmp)
            self.assertEqual(sorted((d["id"], d["title"]) for d in sync.all_docs()), [("chat", "对话"), ("chat.en", "Chat"), ("voice.en", "voice.en")])
            self.assertEqual(read_doc(sync, "chat")["title"], "对话")
            self.assertEqual(read_doc(sync, "chat.en")["title"], "Chat")

    def test_online_sync_cooldown_and_offline_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            now = [1_750_000_000.0]
            bundle = {
                "version": "2026.12.20",
                "updated_at": "2100-01-01T00:00:00Z",
                "notices": [{"id": "n1", "title": "新版本指南", "body": "支持实时图鉴同步。", "level": "tip", "date": "2026-12-20"}],
                "entries": [{"id": "ai-chat", "title": "AI 对话（已更新）", "group": "talk", "body": "较新应用的说明。"}],
            }
            calls = []

            def fetcher(url, max_bytes, timeout):
                calls.append((url, max_bytes, timeout))
                if url.endswith("/manifest.json"):
                    return json.dumps({"version": "2026.12.20"}).encode("utf-8")
                if url.endswith("/codex-bundle.json"):
                    return json.dumps(bundle, ensure_ascii=False).encode("utf-8")
                raise URLError("unexpected_url")

            sync = CodexSync(tmp, docs_url="https://docs.example.test", clock=lambda: now[0], fetcher=fetcher)
            res = sync.sync()
            self.assertTrue(res["ok"])
            self.assertTrue(res["updated"])
            self.assertEqual(res["source"], "cache")
            self.assertEqual(res["cached_version"], "2026.12.20")
            self.assertEqual(len(res["notices"]), 1)
            self.assertTrue((Path(tmp) / "codex-cache.json").is_file())

            # The website's texts are of the newest app; this build keeps reading its own.
            self.assertEqual([d["title"] for d in sync.all_docs() if d["id"] == "ai-chat"], ["AI 对话"])

            # Within 6-hour cooldown, sync(force=False) skips network without error.
            before_calls = len(calls)
            skipped = sync.sync(force=False)
            self.assertTrue(skipped["ok"])
            self.assertTrue(skipped["skipped"])
            self.assertEqual(skipped["reason"], "cooldown")
            self.assertEqual(len(calls), before_calls)

            # force=True bypasses cooldown and sees matching version (no re-download of bundle).
            forced = sync.sync(force=True)
            self.assertTrue(forced["ok"])
            self.assertFalse(forced["updated"])
            self.assertEqual(len(calls), before_calls + 1)

            # After cooldown passes, offline error returns cleanly and preserves existing cache!
            now[0] += COOLDOWN_S + 10
            sync._fetcher = lambda url, max_bytes, timeout: (_ for _ in ()).throw(URLError("offline"))
            offline = sync.sync()
            self.assertFalse(offline["ok"])
            self.assertTrue(offline["offline"])
            self.assertEqual(offline["cached_version"], "2026.12.20")
            self.assertEqual(offline["source"], "cache")

    def test_a_response_cut_off_mid_read_is_an_offline_answer(self):
        for cut_at in ("/manifest.json", "/codex-bundle.json"):
            def fetcher(url, max_bytes, timeout):
                if url.endswith(cut_at):
                    raise IncompleteRead(b"{", 100)
                return b'{"version": "2"}'

            with self.subTest(cut_at=cut_at), tempfile.TemporaryDirectory() as tmp:
                res = CodexSync(tmp, docs_url="https://docs.example.test", fetcher=fetcher).sync(force=True)
                self.assertEqual((res["ok"], res["offline"], res["reason"]), (False, True, "IncompleteRead"))

    def test_a_bundle_that_failed_to_download_is_fetched_again_without_waiting_out_the_cooldown(self):
        bundle = {"version": "2", "notices": []}
        answers = [TimeoutError("slow"), json.dumps(bundle).encode("utf-8")]

        def fetcher(url, max_bytes, timeout):
            if url.endswith("/manifest.json"):
                return b'{"version": "2"}'
            answer = answers.pop(0)
            if isinstance(answer, Exception):
                raise answer
            return answer

        with tempfile.TemporaryDirectory() as tmp:
            sync = CodexSync(tmp, docs_url="https://docs.example.test", clock=lambda: 1_750_000_000.0, fetcher=fetcher)
            failed = sync.sync()
            self.assertEqual((failed["ok"], failed["offline"], failed["checked_at"]), (False, True, None))
            again = sync.sync()
            self.assertEqual((again["ok"], again["updated"], again["skipped"], again["cached_version"]), (True, True, False, "2"))
            self.assertTrue(sync.sync()["skipped"])

    def test_a_newer_websites_unknown_keys_are_left_out(self):
        notice = {"id": "n1", "title": "News", "body": "News.", "date": "2026-12-20", "min_version": "0.3.0"}
        bundle = validate_bundle({"version": "1", "later": [], "notices": [{**notice, "later": True}]})
        self.assertEqual(bundle, {"version": "1", "notices": [notice]})

    def test_a_notice_without_a_calendar_date_is_refused(self):
        notice = {"id": "n1", "title": "News", "body": "News."}
        for dated in ({}, {"date": None}, {"date": ""}, {"date": "soon"}, {"date": "20261220"}):
            with self.subTest(dated=dated), self.assertRaisesRegex(ValueError, "invalid_notice_date"):
                validate_bundle({"version": "1", "notices": [{**notice, **dated}]})

    def test_a_notice_level_or_tag_that_is_not_text_is_refused(self):
        notice = {"id": "n1", "title": "News", "body": "News.", "date": "2026-12-20"}
        for key, value in (("level", []), ("level", {}), ("tag", ["GUIDE"]), ("tag", {})):
            with self.subTest(key=key, value=value), self.assertRaisesRegex(ValueError, f"invalid_notice_{key}"):
                validate_bundle({"version": "1", "notices": [{**notice, key: value}]})
        self.assertEqual(validate_bundle({"version": "1", "notices": [{**notice, "level": "tip", "tag": "GUIDE"}]})["notices"],
                         [{**notice, "level": "tip", "tag": "GUIDE"}])

    def test_schema_and_size_validation_rejects_bad_or_scripted_bundles(self):
        with self.assertRaises(ValueError):
            validate_bundle({
                "version": "1",
                "notices": [{"id": "n1", "title": "Bad", "body": "<script>alert(1)</script>", "date": "2026-12-20"}],
            })
        with self.assertRaises(ValueError):
            validate_bundle({
                "version": "1",
                "notices": [{"id": "n1", "title": "Bad", "body": "click", "date": "2026-12-20", "url": "javascript:alert(1)"}],
            })
        with self.assertRaises(ValueError):
            validate_bundle({
                "version": "1",
                "notices": [{"id": "bad", "title": "T", "body": "ok", "date": "2026-12-20", "target": {"page": "settings", "evil": "x"}}],
            })

        with tempfile.TemporaryDirectory() as tmp:
            # Oversized manifest rejected cleanly
            def too_big_manifest(url, max_bytes, timeout):
                self.assertEqual(max_bytes, MANIFEST_MAX_BYTES)
                raise FetchTooLargeError("response_too_large")

            sync = CodexSync(tmp, fetcher=too_big_manifest)
            res = sync.sync(force=True)
            self.assertFalse(res["ok"])
            self.assertFalse(res["offline"])
            self.assertEqual(res["reason"], "manifest_too_large")

            # Oversized bundle rejected cleanly
            def too_big_bundle(url, max_bytes, timeout):
                if url.endswith("/manifest.json"):
                    return b'{"version": "2"}'
                self.assertEqual(max_bytes, BUNDLE_MAX_BYTES)
                raise FetchTooLargeError("response_too_large")

            sync2 = CodexSync(tmp, fetcher=too_big_bundle)
            res2 = sync2.sync(force=True)
            self.assertFalse(res2["ok"])
            self.assertEqual(res2["reason"], "bundle_too_large")
            self.assertFalse((Path(tmp) / "codex-cache.json").exists())


@unittest.skipUnless(shutil.which("node"), "the docs site's scripts run on node")
class DocsBundleTests(unittest.TestCase):
    def test_every_notice_file_reaches_a_bundle_the_app_accepts(self):
        root = Path(__file__).resolve().parents[3]
        with tempfile.TemporaryDirectory() as tmp:
            subprocess.run(["node", str(root / "docs-site/scripts/emit-bundle.mjs"), tmp], check=True, capture_output=True)
            bundle = validate_bundle(json.loads((Path(tmp) / "codex-bundle.json").read_text(encoding="utf-8")))
        self.assertEqual(len(bundle["notices"]), len(list((root / "docs" / "notices").glob("*.md"))))

    def test_a_notice_keeps_the_versions_its_head_names(self):
        root = Path(__file__).resolve().parents[3]
        with tempfile.TemporaryDirectory() as tmp:
            site = Path(tmp)
            for rel in ("docs-site/src/docs.mjs", "protocol/ids.json", "docs/manual/README.md"):
                (site / rel).parent.mkdir(parents=True, exist_ok=True)
                shutil.copy(root / rel, site / rel)
            (site / "docs/notices").mkdir()
            (site / "docs/notices/2026-12-21-later.md").write_text(
                "---\nid: later\ntag: SYSTEM\ndate: 2026-12-21\ntitle: 新\ntitleEn: New\nmin_version: 0.3.0\nmax_version: 0.4.0\n---\n\n"
                "正文。\n\n<!-- en -->\n\nText.\n", encoding="utf-8")
            (site / "read.mjs").write_text(
                "import { readNotices } from './docs-site/src/docs.mjs';\nconsole.log(JSON.stringify(readNotices()));\n", encoding="utf-8")
            run = subprocess.run(["node", str(site / "read.mjs")], capture_output=True, encoding="utf-8")
        self.assertEqual(run.returncode, 0, run.stderr)
        [notice] = json.loads(run.stdout)
        self.assertEqual((notice["min_version"], notice["max_version"]), ("0.3.0", "0.4.0"))


class ProductGuideDocsAndValidationTests(unittest.TestCase):
    def test_real_docs_search_and_read_zh_and_en(self):
        with tempfile.TemporaryDirectory() as tmp:
            codex = CodexSync(tmp)
            zh = search_docs(codex, "Breeze 语音", category="manual", limit=5)
            self.assertGreater(zh["total"], 0)
            self.assertTrue(any(h["id"] == "breeze-voice" for h in zh["hits"]))

            trouble = search_docs(codex, "模型连不上", category="manual", limit=5)
            self.assertTrue(any(h["id"] == "model-offline" for h in trouble["hits"]))

            en = search_docs(codex, "browser extension", category="guides", limit=5)
            self.assertGreater(en["total"], 0)
            self.assertTrue(any("browser-extension" in h["id"] for h in en["hits"]))

            doc = read_doc(codex, "ai-chat")
            self.assertEqual(doc["id"], "ai-chat")
            self.assertEqual(doc["plugin"], "light_ai")
            self.assertEqual(doc["tour"], "teach-model")
            self.assertEqual(doc["target"], {"page": "settings", "group": "kernel"})
            # A long article is cut, so the reply names the sections she can read one at a time.
            self.assertTrue(doc["truncated"])
            self.assertIn("常见问题", doc["sections"])
            faq = read_doc(codex, "ai-chat", section="常见问题")
            self.assertFalse(faq["truncated"])
            self.assertTrue(faq["body"].startswith("## 常见问题"))

            # Truncation + section extraction on troubleshooting.md
            full_t = read_doc(codex, "troubleshooting", max_chars=600)
            self.assertTrue(full_t["truncated"])
            self.assertLessEqual(len(full_t["body"]), 600)

            missing = read_doc(codex, "does-not-exist")
            self.assertEqual(missing["error"]["code"], "doc_not_found")

    def test_guide_action_validation(self):
        valid = validate_guide_actions([
            {"kind": "open_page", "label": "打开 AI 引擎设置", "target": {"page": "settings", "group": "kernel", "item": "kcur"}},
            {"kind": "start_tour", "label": "开始引导", "tour_id": "teach-model"},
            {"kind": "open_codex", "label": "查看语音手册", "doc_id": "breeze-voice", "tab": "manual"},
            {"kind": "ask_followup", "label": "怎么开语音？", "prompt": "帮我看看语音为什么没声音"},
        ])
        self.assertEqual(len(valid), 4)

        bad_cases = [
            [],
            [{"kind": "run_shell", "label": "Bad"}],
            [{"kind": "open_page", "label": "Bad page", "target": {"page": "evil"}}],
            [{"kind": "open_page", "label": "Too long " + "x" * 40, "target": {"page": "settings"}}],
            [{"kind": "open_page", "label": "<script>x</script>", "target": {"page": "settings"}}],
            [{"kind": "start_tour", "label": "Missing id"}],
            [{"kind": "open_codex", "label": "Bad tab", "tab": "hacked"}],
            [{"kind": "open_codex", "label": "Empty codex"}],
            [{"kind": "ask_followup", "label": "No prompt"}],
            [{"kind": "open_page", "label": "Extra field", "target": {"page": "settings"}, "prompt": "no"}],
        ]
        for case in bad_cases:
            with self.subTest(case=case):
                with self.assertRaises(ValueError):
                    validate_guide_actions(case)

    def test_config_propose_security_guard_and_prereq_expansion(self):
        forbidden = [
            {"api_key": "sk-test-123"},
            {"openai_api_key": "sk-test-123"},
            {"tts_token": "tok"},
            {"secret_key": "s"},
            {"password": "pw"},
            {"auth_header": "Bearer x"},
            {"cookie": "abc"},
            {"unknown_setting": True},
            {"plugins.nonexistent_plugin": True},
        ]
        for bad in forbidden:
            with self.subTest(bad=bad):
                expanded, err = validate_config_changes(bad)
                self.assertIsNone(expanded)
                self.assertEqual(err["error"]["code"], "secret_or_forbidden_setting")

        # Turning on external_access auto-adds its unmet prerequisite light_ai
        with patch.dict(plugins.switches), patch.dict(plugins.resolved):
            plugins.resolve(set(), {"light_ai", "harness_bridge", "external_access"})
            expanded, err = validate_config_changes({"plugins.external_access": True})
            self.assertIsNone(err)
            self.assertEqual(expanded, {"plugins.external_access": True, "plugins.light_ai": True})

    def test_persona_includes_product_guide_rule(self):
        card = json.loads(dev_character()["persona"].read_text(encoding="utf-8"))
        rendered = render_persona(card)
        self.assertIn(PRODUCT_GUIDE_RULE, rendered)
        self.assertIn("app_capabilities_read", rendered)
        self.assertIn("app_guide_action", rendered)
        self.assertIn("app_config_propose", rendered)


class ProductGuideIntegrationTests(integration.IntegrationFixture):
    def test_all_6_tools_registered_and_offered_with_personal_agent_off(self):
        for name in PRODUCT_GUIDE_TOOLS:
            self.assertIn(name, BUILTIN)
            self.assertEqual(BUILTIN[name].family, "product_guide")

        with patch.dict(plugins.switches), patch.dict(plugins.resolved):
            plugins.resolve({"light_ai", "voice"}, {"personal_agent", "harness_bridge"})
            self.assertFalse(plugins.on("personal_agent"))
            self.assertTrue(plugins.on("light_ai"))

            # Rebuild controller with personal_agent OFF (workspace=None, jobs=None).
            self.controller.close()
            self.controller = self.server.character_agent = CharacterAgentController(
                self.server, self.root, session_factory=self.factory
            )
            self.controller.configure({"backend": "pi", "runtime_source": "bundled"})
            self.assertIsNone(self.controller.workspace)
            self.assertIsNone(self.controller.jobs)

            self.line("你有哪些功能？")
            offered_actions = [d["name"] for d in self.definitions[-1]]
            for name in PRODUCT_GUIDE_TOOLS:
                self.assertIn(name, offered_actions)

            # Side (read_only) turn gets the 5 read-only tools and NOT app_config_propose.
            trace = {"remember": True, "reset": None, "history": None}
            self.controller.prepare("side-pg", "hello", threading.Event(), self.server.turn_generation, "text", trace, side=True)
            offered_ro = [d["name"] for d in self.definitions[-1]]
            for name in PRODUCT_GUIDE_TOOLS[:-1]:
                self.assertIn(name, offered_ro)
            self.assertNotIn("app_config_propose", offered_ro)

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

        cap = read_capabilities(self.server)
        self.assertIn("plugins", cap)
        self.assertIn("runtime", cap)
        self.assertIn("voice", cap)
        self.assertIn("os", cap)
        self.assertNotIn("api_key", cap["runtime"])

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
        tool_results = {}

        def script(session, prompt, options):
            tool_results["ok"] = options["tool_handler"]("app_guide_action", {
                "actions": [
                    {"kind": "open_page", "label": "去配 AI 引擎", "target": {"page": "settings", "group": "kernel", "item": "kcur"}},
                    {"kind": "start_tour", "label": "跟着配置", "tour_id": "teach-model"},
                ]
            })
            tool_results["bad"] = options["tool_handler"]("app_guide_action", {
                "actions": [{"kind": "open_page", "label": "非法页", "target": {"page": "hacked"}}]
            })
            yield from chat(session, prompt, options)

        self.script = script
        _, events = self.line("怎么配模型？")
        self.assertTrue(tool_results["ok"]["ok"])
        self.assertEqual(tool_results["bad"]["error"]["code"], "invalid_guide_action")

        final_event = events[-1]
        self.assertTrue(final_event["final"])
        self.assertEqual(len(final_event["guide_actions"]), 2)
        self.assertEqual(final_event["guide_actions"][0]["kind"], "open_page")
        self.assertEqual(final_event["guide_actions"][1]["tour_id"], "teach-model")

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

        # A subsequent turn with NO guide_actions omits the key cleanly (preserves C6 fixture shape).
        self.script = chat
        _, plain_events = self.line("普通聊天")
        self.assertNotIn("guide_actions", plain_events[-1])
        status, hist2 = self.request("GET", "/history")
        self.assertEqual(status, 200)
        self.assertNotIn("guide_actions", hist2["turns"][0])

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
            published = []
            orig_publish = self.server.feed.publish

            def capture_publish(event, data, *args, **kwargs):
                published.append((event, data))
                return orig_publish(event, data, *args, **kwargs)

            self.server.feed.publish = capture_publish
            try:
                t2 = threading.Thread(target=answer_card, args=("allow",), daemon=True)
                t2.start()
                self.line("帮我打开每日简报并静音")
                t2.join(timeout=5)
            finally:
                self.server.feed.publish = orig_publish

            applied = results["allowed"]
            self.assertTrue(applied["applied"])
            self.assertTrue(applied["restart_needed"])
            self.assertTrue(applied["changes"]["plugins.daily_brief"])
            self.assertTrue(self.server.muted)
            self.assertFalse(self.server.gate.companion)
            saved_cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
            self.assertTrue(saved_cfg["plugins"]["daily_brief"])
            self.assertEqual(saved_cfg["voice_provider"], "openai_speech")
            self.assertTrue(saved_cfg["mute"])
            settings_events = [data for ev, data in published if ev == "settings_changed"]
            self.assertEqual(len(settings_events), 1)
            self.assertTrue(settings_events[0]["restart_needed"])
            self.assertCountEqual(
                settings_events[0]["keys"],
                ["plugins.daily_brief", "voice_provider", "companion_mode", "mute"],
            )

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
        self.assertEqual(body["source"], "builtin")
        self.assertEqual(body["notices"], [])

        status, synced = self.request("POST", "/codex/sync", {"force": True})
        self.assertEqual(status, 200)
        self.assertTrue(synced["ok"])
        self.assertTrue(synced["updated"])
        self.assertEqual(synced["cached_version"], "2026.12.20-r1")

        status, updated = self.request("GET", "/codex/updates")
        self.assertEqual(status, 200)
        self.assertEqual(updated["source"], "cache")
        self.assertEqual(len(updated["notices"]), 1)

    def test_stage_docs_packages_offline_docs(self):
        tools_release = Path(__file__).resolve().parents[3] / "tools" / "release"
        with patch.object(sys, "path", [str(tools_release), *sys.path]):
            import build_components  # noqa: E402

        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "docs"
            build_components.stage_docs(target)
            self.assertTrue((target / "manual" / "index.json").is_file())
            self.assertTrue((target / "manual" / "talk" / "ai-chat.md").is_file())
            self.assertTrue((target / "guides" / "browser-extension.md").is_file())
            self.assertTrue((target / "troubleshooting.md").is_file())
            corpus = load_builtin_corpus(target)
            self.assertGreater(len(corpus["entries"]), 10)
            self.assertGreater(len(corpus["guides"]), 3)


if __name__ == "__main__":
    unittest.main()
