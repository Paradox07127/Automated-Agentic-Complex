from contextlib import nullcontext, redirect_stderr
import http.server
import io
import json
import os
from pathlib import Path
import socket
import struct
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "agentd"))
sys.path.insert(0, str(ROOT / "browser"))

from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
import native_host  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from support import deny_blacklist, enable_plugins, link_dir, link_file, needs_modes, serve_in_thread  # noqa: E402

HOOK, UI = "hook-token", "ui-token"
ORIGIN = "chrome-extension://oahafcajijleoficnkbfaedkmnkhnief/"


def attention_context(attention):
    """The context rows of an AttentionStore, oldest first."""
    with attention.lock:
        rows = attention.db.execute("SELECT ts, kind, url_host, title, text FROM context ORDER BY ts").fetchall()
    return [dict(zip(("ts", "kind", "url_host", "title", "text"), row)) for row in rows]


def frame(obj):
    raw = json.dumps(obj).encode()
    return struct.pack("=I", len(raw)) + raw


def unframe(data):
    out = []
    while data:
        (size,), data = struct.unpack("=I", data[:4]), data[4:]
        out.append(json.loads(data[:size]))
        data = data[size:]
    return out


class StandaloneNativeHostTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.state = Path(self.tmp.name)
        self.rules = {"mode": "deny", "domains": ["ICBC.com.cn", "straße.de"], "title_patterns": ["private", "工资"]}
        self.config = {"type": "config", "enabled": False, "text_enabled": False, **self.rules, "allow_domains": []}
        self.messages = [{"type": kind, "url_host": "github.com", "title": "PR", "text": "secret"}
                         for kind in ("heartbeat", "page", "selection", "metrics", "selection_cleared")]
        self.requests = []

        def urlopen(request, timeout):
            self.requests.append(request)
            return io.BytesIO(b'{"enabled": true, "text_enabled": true}')

        patch = mock.patch.object(native_host.OPENER, "open", side_effect=urlopen)
        patch.start()
        self.addCleanup(patch.stop)

    def test_live_results_keep_only_public_origins_and_visible_titles(self):
        self.write_state(self.state)
        message = {"type": "live", "url_host": "search.example", "title": "Results", "links": [
            {"url": "https://www.icbc.com.cn/", "title": "A"},
            {"url": "https://a.example/", "title": "private"},
            {"url": "https://a.example/path?detail=1", "title": "B", "other": "drop"},
            {"url": "http://b.example/", "title": "C"}, {"url": "https://[", "title": "D"}]}
        clean = native_host.scrub(message, native_host.Blacklist(self.state / "blacklist.json"))
        self.assertEqual(clean["links"], [{"url": "https://a.example/", "title": "B"}])

    def write_state(self, state):
        (state / "blacklist.json").write_text(json.dumps(self.rules), encoding="utf-8")
        (state / "hook.token").write_text(HOOK + "\n", encoding="utf-8")
        (state / "hook.token").chmod(0o600)
        (state / "ui-runtime.json").write_text(json.dumps({"base_url": "http://127.0.0.1:48820"}), encoding="utf-8")

    def test_runs_without_agentd_code_or_process(self):
        script = self.state / "native_host.py"
        script.write_text(Path(native_host.__file__).read_text(encoding="utf-8"), encoding="utf-8")
        (self.state / "extension-origin").write_bytes(Path(native_host.__file__).with_name("extension-origin").read_bytes())
        result = subprocess.run([sys.executable, "-I", str(script), "--state-dir", str(self.state), ORIGIN],
                                input=b"", capture_output=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        self.assertEqual(unframe(result.stdout), [{"type": "config", "enabled": False, "text_enabled": False,
                                                  "domains": [], "title_patterns": [], "mode": "allow",
                                                  "allow_domains": []}])
        self.assertEqual(result.stderr.decode().splitlines(), ["agentd is not running"])
        self.assertFalse((self.state / "blacklist.json").exists())

    def test_only_registered_chrome_origin_serves(self):
        for chrome_args, allowed in (([], False), (["chrome-extension://other/"], False),
                                     ([ORIGIN, "--parent-window=0"], True)):
            with self.subTest(chrome_args=chrome_args), mock.patch.object(native_host, "serve") as serve, \
                    mock.patch.object(sys, "argv", ["native_host", "--state-dir", str(self.state), *chrome_args]):
                if allowed:
                    native_host.main()
                    serve.assert_called_once()
                else:
                    with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                        native_host.main()
                    serve.assert_not_called()

    def test_windows_token_file_allows_host_initialization(self):
        self.write_state(self.state)
        (self.state / "hook.token").chmod(0o666)
        stdout = io.BytesIO()
        windows_os = os if os.name == "nt" else SimpleNamespace(
            name="nt", O_RDONLY=os.O_RDONLY, open=os.open, fstat=os.fstat, close=os.close, fdopen=os.fdopen,
            lstat=lambda p: SimpleNamespace(**{k: getattr(os.lstat(p), k) for k in ("st_mode", "st_ino", "st_dev")},
                                            st_file_attributes=0))
        with mock.patch.object(native_host, "os", windows_os):
            native_host.serve(self.state, io.BytesIO(), stdout)
        self.assertTrue(unframe(stdout.getvalue())[0]["enabled"])
        self.assertEqual(self.requests[0].get_header("Authorization"), "Bearer " + HOOK)

    def test_shutdown_stops_authenticated_posts_and_policy_refresh(self):
        with subprocess.Popen([sys.executable, "-I", "-c", "pass"]) as process:
            process.wait()
        for missing in (False, True):
            with self.subTest(missing=missing):
                self.write_state(self.state)
                record = self.state / "ui-runtime.json"
                live = {"base_url": "http://127.0.0.1:48810", "pid": os.getpid()}
                record.write_text(json.dumps(live), encoding="utf-8")
                self.requests.clear()
                stdout = io.BytesIO()

                def messages():
                    self.assertTrue(unframe(stdout.getvalue())[0]["enabled"])
                    self.assertEqual(self.requests[0].get_header("Authorization"), "Bearer " + HOOK)
                    if missing:
                        record.unlink()
                    else:
                        record.write_text(json.dumps({**live, "pid": process.pid}), encoding="utf-8")
                    yield self.messages[0]
                    yield {"type": "policy"}
                    yield self.messages[0]
                    yield None

                with mock.patch.object(native_host, "read_message", side_effect=messages()):
                    native_host.serve(self.state, io.BytesIO(), stdout)
                self.assertEqual([r.selector for r in self.requests], ["/context/browser/policy"])
                self.assertFalse(unframe(stdout.getvalue())[-1]["enabled"])

    def test_discovery_address_other_than_loopback_port_gets_no_request(self):
        self.write_state(self.state)
        for base in ("http://example.com:80", "https://127.0.0.1:48820", "http://u@127.0.0.1:48820",
                     "http://127.0.0.1:48820/", "http://127.0.0.1:48820/x", "http://127.0.0.1:48820?q",
                     "http://127.0.0.1:48820#f", "http://127.0.0.1", "http://127.0.0.1:0", "http://127.0.0.1:65536",
                     "http://localhost:48820", "http://127.0.0.1:48820\n"):
            with self.subTest(base=base):
                (self.state / "ui-runtime.json").write_text(json.dumps({"base_url": base}), encoding="utf-8")
                self.requests.clear()
                stdout = io.BytesIO()
                with redirect_stderr(io.StringIO()):
                    native_host.serve(self.state, io.BytesIO(b"".join(frame(m) for m in self.messages)), stdout)
                self.assertEqual(self.requests, [])
                self.assertFalse(unframe(stdout.getvalue())[0]["enabled"])

    def refuses(self, *problems):
        """A hook.token with each problem leaves the host disabled, with no request sent."""
        for problem in problems:
            with self.subTest(problem=problem):
                state = self.state / problem
                state.mkdir()
                self.write_state(state)
                path = state / "hook.token"
                if problem == "mode":
                    path.chmod(0o640)
                elif problem == "hardlink":
                    os.link(path, state / "other.token")
                elif problem == "junction":
                    path.unlink()
                    link_dir(path, state)
                elif problem in ("symlink", "fifo", "directory"):
                    path.rename(state / "other.token")
                    if problem == "symlink":
                        link_file(self, path, state / "other.token")
                    elif problem == "fifo":
                        os.mkfifo(path)
                    else:
                        path.mkdir()
                stdout, stderr = io.BytesIO(), io.StringIO()
                other_user = mock.patch("os.getuid", return_value=os.getuid() + 1) if problem == "owner" else nullcontext()
                if problem == "swapped":
                    (state / "other.token").write_text(HOOK + "\n", encoding="utf-8")
                    real_open = os.open

                    def swap_then_open(name, *args):
                        os.replace(state / "other.token", name)
                        return real_open(name, *args)
                    other_user = mock.patch.object(native_host.os, "open", side_effect=swap_then_open)
                with redirect_stderr(stderr), other_user:
                    native_host.serve(state, io.BytesIO(b"".join(frame(m) for m in self.messages)), stdout)
                self.assertEqual(unframe(stdout.getvalue()), [self.config])
                self.assertEqual(stderr.getvalue().splitlines(), ["agentd is not running"])
                self.assertEqual(self.requests, [])

    def test_a_hardlinked_token_or_a_directory_in_its_place_disables_the_host(self):
        self.refuses("hardlink", "directory")

    def test_a_symlinked_token_disables_the_host(self):
        self.refuses("symlink")

    def test_a_junction_to_the_token_directory_disables_the_host(self):
        self.refuses("junction")

    @unittest.skipUnless(os.name == "nt", "POSIX opens the token with O_NOFOLLOW instead of checking it first")
    def test_a_token_replaced_between_its_check_and_its_open_disables_the_host(self):
        self.refuses("swapped")

    @needs_modes
    def test_a_readable_foreign_or_fifo_token_disables_the_host(self):
        self.refuses("mode", "owner", "fifo")

    def test_unavailable_blacklist_drops_every_message_and_recovers(self):
        # A directory cannot be read as a file anywhere; mode 0 stops its owner from reading only on POSIX.
        unreadable = ("directory",) if os.name == "nt" else ("directory", "unreadable")
        for problem in ("missing", *unreadable, "invalid_json", "not_object", "bad_pattern"):
            with self.subTest(problem=problem):
                state = self.state / problem
                state.mkdir()
                self.write_state(state)
                path = state / "blacklist.json"
                if problem == "missing":
                    path.unlink()
                elif problem == "directory":
                    path.unlink()
                    path.mkdir()
                elif problem == "unreadable":
                    path.chmod(0)
                elif problem == "bad_pattern":
                    path.write_text(json.dumps({**self.rules, "title_patterns": ["("]}), encoding="utf-8")
                else:
                    path.write_text("{" if problem == "invalid_json" else "[]", encoding="utf-8")
                self.requests.clear()
                stdout = io.BytesIO()

                def messages():
                    yield from self.messages
                    self.assertEqual([r for r in self.requests if r.get_method() == "POST"], [])
                    if problem == "missing":
                        self.assertFalse(path.exists())
                    if path.is_dir():
                        path.rmdir()
                    elif path.exists():
                        path.chmod(0o600)
                    path.write_text(json.dumps(self.rules), encoding="utf-8")
                    yield {"type": "policy"}
                    yield self.messages[0]
                    yield None

                incoming = messages()
                with mock.patch.object(native_host, "read_message", side_effect=lambda _: next(incoming)):
                    native_host.serve(state, io.BytesIO(), stdout)
                configs = unframe(stdout.getvalue())
                self.assertEqual((configs[0]["domains"], configs[0]["title_patterns"]), ([], []))
                self.assertEqual((configs[1]["domains"], configs[1]["title_patterns"]),
                                 (self.rules["domains"], self.rules["title_patterns"]))
                self.assertEqual([json.loads(r.data) for r in self.requests if r.get_method() == "POST"],
                                 [self.messages[0]])


class NativeHostTest(unittest.TestCase):
    def setUp(self):
        enable_plugins(self, "screen_awareness")
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.state = Path(self.tmp.name)
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        # The messages below are stamped 1792300000; selections reach the mouth only while recent.
        self.server.attention = AttentionStore(self.state / "attention.sqlite",
                                               Blacklist(deny_blacklist(self.state / "blacklist.json")),
                                               clock=lambda: 1792300002.0)
        self.addCleanup(self.server.attention.close)
        serve_in_thread(self.server)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        (self.state / "hook.token").write_text(HOOK + "\n", encoding="utf-8")
        (self.state / "hook.token").chmod(0o600)
        (self.state / "ui-runtime.json").write_text(json.dumps(
            {"base_url": f"http://127.0.0.1:{self.server.server_port}", "ui_token": UI}), encoding="utf-8")

    def test_only_an_enabled_live_session_can_navigate_the_matched_document(self):
        from infra import plugins
        with mock.patch.dict(plugins.resolved, computer_use=True, screen_live=True), \
                mock.patch.object(self.server.live, "active", return_value=True), \
                mock.patch.object(self.server.live, "browser_step", return_value={"ticket": "one", "action": "back"}) as step:
            msg = dict(type="live", title="Title", browser_session="b", tab_id=1, document_id="doc",
                       revision=2, url_host="example.org")
            config, reply = self.run_host([msg])
            self.assertTrue(config["live"])
            self.assertEqual((reply["type"], reply["action"], reply["ticket"]), ("navigate", "back", "one"))
            step.assert_called_once_with(("b", 1, "doc", 2, "example.org"), None, None,
                                         title="Title", loaded=False, root=False, links=None)
            self.server.attention.blacklist.add("domains", "example.org")
            self.assertEqual(len(self.run_host([msg])), 1)
            self.assertEqual(step.call_count, 1)

    def run_host(self, messages):
        stdin, stdout = io.BytesIO(b"".join(frame(m) for m in messages)), io.BytesIO()
        native_host.serve(self.state, stdin, stdout)
        return unframe(stdout.getvalue())

    def test_forwards_heartbeat_page_and_selection(self):
        self.server.share_page_text = True
        self.run_host([
            {"type": "heartbeat", "ts": 1792300000.0, "url_host": "github.com", "title": "PR", "audible": False,
             "visible": True, "tab_id": 1, "window_focused": True},
            {"type": "selection", "ts": 1792300001.0, "url_host": "github.com", "title": "PR", "text": "一句"}])
        self.assertEqual(self.server.attention.events("browser")[0]["data"]["url_host"], "github.com")
        self.assertEqual(self.server.attention.latest_selection()["text"], "一句")

    def test_blacklisted_host_text_never_leaves_the_host(self):
        self.run_host([
            {"type": "heartbeat", "ts": 1792300000.0, "url_host": "mybank.icbc.com.cn", "title": "账户",
             "audible": False, "visible": True, "tab_id": 1, "window_focused": True},
            {"type": "page", "ts": 1792300001.0, "url_host": "mybank.icbc.com.cn", "title": "账户", "text": "余额"}])
        self.assertEqual(self.server.attention.events("browser")[0]["data"]["url_host"], "<hidden>")
        self.assertEqual(attention_context(self.server.attention), [])

    def test_domain_lists_of_the_wrong_type_drop_every_message(self):
        page = {"type": "page", "ts": 1.0, "url_host": "bank.com", "title": "x", "text": "y"}
        path = self.state / "blacklist.json"
        rules = {"mode": "deny", "domains": [], "title_patterns": [], "allow": {"domains": []}}
        path.write_text(json.dumps(rules), encoding="utf-8")
        self.assertEqual(native_host.scrub(page, native_host.Blacklist(path)), page)
        # A string would otherwise be read as single characters, so "bank.com" would exclude nothing.
        for field in ("domains", "title_patterns", "allow.domains"):
            for value in (None, [1], "bank.com", {"bank.com": True}):
                with self.subTest(field=field, value=value):
                    rules = {"mode": "deny", "domains": [], "title_patterns": [], "allow": {"domains": []}}
                    if field == "allow.domains":
                        rules["allow"]["domains"] = value
                    else:
                        rules[field] = value
                    path.write_text(json.dumps(rules), encoding="utf-8")
                    self.assertIsNone(native_host.scrub(page, native_host.Blacklist(path)))

    def test_allow_mode_forwards_only_tabs_on_the_allow_list(self):
        self.server.share_page_text = True
        self.server.attention.blacklist.set_mode("allow")
        self.server.attention.blacklist.add("domains", "github.com", allow=True)
        tab = {"audible": False, "visible": True, "tab_id": 1, "window_focused": True}
        self.run_host([
            {"type": "heartbeat", "ts": 1792300000.0, "url_host": "news.example.com", "title": "新闻", **tab},
            {"type": "page", "ts": 1792300000.5, "url_host": "news.example.com", "title": "新闻", "text": "正文"},
            {"type": "selection", "ts": 1792300001.0, "url_host": "gist.github.com", "title": "PR", "text": "一句"}])
        self.assertEqual(self.server.attention.events("browser")[0]["data"]["url_host"], "<hidden>")
        self.assertEqual([c["url_host"] for c in attention_context(self.server.attention)], ["gist.github.com"])
        blacklist = native_host.Blacklist(self.state / "blacklist.json")
        self.assertIsNone(native_host.scrub({"type": "page", "url_host": "example.com", "title": "x", "text": "y"},
                                            blacklist))
        self.assertIsNone(native_host.scrub({"type": "metrics", "url_host": None, "title": None}, blacklist))

    def test_requests_bypass_proxies(self):
        self.server.share_page_text = True
        with socket.socket() as dead:
            dead.bind(("127.0.0.1", 0))
            proxy = f"http://127.0.0.1:{dead.getsockname()[1]}"
        environ = {k: v for k, v in os.environ.items() if k.lower() not in ("no_proxy", "http_proxy", "https_proxy")}
        with mock.patch.dict(os.environ, {**environ, "HTTP_PROXY": proxy, "http_proxy": proxy}, clear=True), \
                mock.patch.object(urllib.request, "_opener", None):
            [config] = self.run_host([
                {"type": "heartbeat", "ts": 1792300000.0, "url_host": "github.com", "title": "PR", "audible": False,
                 "visible": True, "tab_id": 1, "window_focused": True},
                {"type": "selection", "ts": 1792300001.0, "url_host": "github.com", "title": "PR", "text": "一句"}])
        self.assertTrue(config["enabled"])
        self.assertEqual(self.server.attention.latest_selection()["text"], "一句")

    def test_redirects_are_not_followed(self):
        seen = []

        class Redirect(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                seen.append((self.path, self.headers.get("Authorization")))
                if self.path == "/context/browser/policy":
                    self.send_response(302)
                    self.send_header("Location", "/elsewhere")
                    self.end_headers()
                    return
                body = b'{"enabled": true, "text_enabled": true}'
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Redirect)
        serve_in_thread(server)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        (self.state / "ui-runtime.json").write_text(json.dumps({"base_url": f"http://127.0.0.1:{server.server_port}"}),
                                                    encoding="utf-8")
        [config] = self.run_host([])
        self.assertFalse(config["enabled"])
        self.assertEqual(seen, [("/context/browser/policy", "Bearer " + HOOK)])

    def test_host_reads_no_ui_token(self):
        self.assertNotIn("ui_token", Path(native_host.__file__).read_text(encoding="utf-8"))

    def test_default_policy_does_not_collect_text(self):
        [config] = self.run_host([{"type": "page", "ts": 1792300000.0, "url_host": "github.com", "text": "secret"}])
        self.assertTrue(config["enabled"])
        self.assertFalse(config["text_enabled"])
        self.assertEqual(attention_context(self.server.attention), [])

    def test_policy_refresh_respects_pause_and_title_blacklist(self):
        self.server.paused_until = self.server.clock() + 60
        configs = self.run_host([{"type": "policy"}])
        self.assertEqual(len(configs), 2)
        self.assertTrue(all(not c["enabled"] for c in configs))
        blacklist = self.server.attention.blacklist
        blacklist.add("title_patterns", "private")
        self.assertIsNone(native_host.scrub({"type": "metrics", "url_host": "github.com", "title": "private"},
                                            native_host.Blacklist(self.state / "blacklist.json")))


if __name__ == "__main__":
    unittest.main()
