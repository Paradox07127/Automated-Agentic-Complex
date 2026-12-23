import http.client
import io
import json
from pathlib import Path
import re
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from support import access, assert_private, enable_plugins, link_dir
from route_registry import REGISTRY  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
import daemon.main as agentd_main  # noqa: E402
from support import serve_in_thread  # noqa: E402
# Loaded here, not by the first /agent/ request: under gate load that import alone outlasts the 2 s reply timeouts.
import character_agent.routes.http  # noqa: E402,F401

TOKENS = {"hook_token": "hook-token", "ui_token": "ui-token", "events_token": "events-token"}
ROUTES = tuple((r.method, r.path, r.tokens) for r in REGISTRY)


def route_path(path):
    if isinstance(path, str):
        return path

    def sample(parts):
        value = ""
        for kind, arg in parts:
            if kind is re._constants.LITERAL:
                value += chr(arg)
            elif kind is re._constants.NOT_LITERAL:
                value += "a" if arg != ord("a") else "b"
            elif kind is re._constants.IN:
                first, item = arg[0]
                value += chr(item[0] if first is re._constants.RANGE else item) \
                    if first in (re._constants.RANGE, re._constants.LITERAL) else "1"
            elif kind is re._constants.SUBPATTERN:
                value += sample(arg[3])
            elif kind is re._constants.BRANCH:
                value += sample(arg[1][0])
            elif kind is re._constants.MAX_REPEAT:
                value += sample(arg[2]) * arg[0]
            elif kind is not re._constants.AT:
                raise AssertionError(kind)
        return value

    value = sample(re._parser.parse(path.pattern, path.flags))
    assert path.fullmatch(value), value
    return value


# Client read bound: catches a server that waits for a body it must not read (it would hang until
# request_idle_timeout, 15 s). A short bound also fails when a loaded machine delays the server thread.
HANG_S = 30


class HttpGuardTest(unittest.TestCase):
    def setUp(self):
        enable_plugins(self)
        self.server = AgentdServer(("127.0.0.1", 0), **TOKENS)
        self.addCleanup(self.server.server_close)
        self.port = self.server.server_port
        self.thread = serve_in_thread(self.server)
        self.addCleanup(self.thread.join, 2)
        self.addCleanup(self.server.shutdown)

    def request(self, method, path, token=None, headers=()):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=HANG_S)
        self.addCleanup(conn.close)
        conn.putrequest(method, path, skip_host=True)
        if token is not None:
            conn.putheader("Authorization", f"Bearer {token}")
        for key, value in {"Host": f"127.0.0.1:{self.port}", **dict(headers)}.items():
            if value is not None:
                conn.putheader(key, value)
        conn.endheaders()
        response = conn.getresponse()
        return response.status, json.loads(response.read())

    def test_every_table_entry_requires_its_listed_tokens(self):
        for method, path, allowed in ROUTES:
            path = route_path(path)
            if path == "/health":
                self.assertEqual((method, allowed), ("GET", ()))
                continue
            self.assertTrue(allowed, (method, path))
            for token in (None, *(value for name, value in TOKENS.items() if name not in allowed)):
                with self.subTest(method=method, path=path, token=token):
                    self.assertEqual(self.request(method, path, token), (401, {"error": "unauthorized"}))

    def test_host_must_be_loopback_and_use_the_server_port(self):
        for host in (f"evil.example:{self.port}", f"127.0.0.1:{self.port + 1}", None):
            with self.subTest(host=host):
                self.assertEqual(self.request("GET", "/health", headers={"Host": host}),
                                 (400, {"error": "invalid_host"}))
        for host in ("127.0.0.1", "localhost", "[::1]"):
            for value in (host, f"{host}:{self.port}"):
                with self.subTest(host=value):
                    self.assertEqual(self.request("GET", "/health", headers={"Host": value})[0], 200)

    def test_cross_site_headers_are_refused_even_with_a_token(self):
        for headers in ({"Origin": "https://evil.example"}, {"Origin": "null"},
                        {"Origin": ""}, {"Sec-Fetch-Site": "cross-site"},
                        {"Sec-Fetch-Site": "same-origin"}, {"Sec-Fetch-Site": ""}):
            for token in (None, TOKENS["ui_token"]):
                with self.subTest(headers=headers, token=token):
                    self.assertEqual(self.request("GET", "/state", token, headers),
                                     (403, {"error": "cross_site"}))
        self.assertEqual(self.request("GET", "/state", TOKENS["ui_token"], {"Sec-Fetch-Site": "none"})[0], 200)


class StartupModesTest(unittest.TestCase):
    def start(self, state):
        """agentd's main up to its first token read."""
        args = SimpleNamespace(state_dir=str(state), interaction_preset="balanced", plugin_on=[], plugin_off=[])
        with mock.patch.object(agentd_main.os, "umask"), \
                mock.patch.object(agentd_main.sys, "stderr", io.TextIOWrapper(io.BytesIO(), encoding="utf-8")), \
                mock.patch.object(agentd_main, "parse_args", return_value=args), \
                mock.patch.object(agentd_main, "write_secret"), \
                mock.patch.object(agentd_main, "read_token", side_effect=InterruptedError):
            with self.assertRaises(InterruptedError):
                agentd_main.main()

    def test_startup_tightens_existing_modes_without_following_a_directory_link(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[3]) as root:
            root = Path(root)
            state = root / "state"
            state.mkdir(mode=0o755)
            subdir = state / "nested"
            subdir.mkdir(mode=0o755)
            state.chmod(0o755)
            subdir.chmod(0o755)
            inside, outside = subdir / "data.jsonl", root / "outside"
            inside.write_text("fixture", encoding="utf-8")
            outside.write_text("fixture", encoding="utf-8")
            inside.chmod(0o644)
            outside.chmod(0o644)
            dir_link = state / "directory-link"
            link_dir(dir_link, root)
            before = access(root), access(outside), dir_link.lstat().st_mode
            self.start(state)
            for path in (inside, subdir, state):
                assert_private(self, path)
            self.assertEqual((access(root), access(outside), dir_link.lstat().st_mode), before)


if __name__ == "__main__":
    unittest.main()
