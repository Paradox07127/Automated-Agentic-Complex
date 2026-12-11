"""Tests for tool_gateway/net_guard.py against local http.server instances."""
import http.server
import ipaddress
import socket
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

AGENTD = Path(__file__).resolve().parents[1]
if str(AGENTD) not in sys.path:
    sys.path.insert(0, str(AGENTD))

from tool_gateway import net_guard  # noqa: E402
from tool_gateway.net_guard import NetGuardError  # noqa: E402

PUBLIC_HOST = "public.test"
OTHER_HOST = "other.test"  # a second public name for the same server
REAL_GETADDRINFO = socket.getaddrinfo


class _V6Server(http.server.ThreadingHTTPServer):
    address_family = socket.AF_INET6


class _Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, status, body=b"", headers=(), length=True):
        self.send_response(status)
        for key, value in headers:
            self.send_header(key, value)
        if length:
            self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        srv = self.server
        srv.hits.append(self.path)
        if self.path == "/page":
            self._send(200, b"<html>hello</html>", [("Content-Type", "text/html; charset=utf-8")])
        elif self.path == "/secret":
            self._send(200, b"<html>secret</html>", [("Content-Type", "text/html")])
        elif self.path == "/to-other":
            self._send(302, headers=[("Location", f"http://{OTHER_HOST}:{srv.server_address[1]}/page")])
        elif self.path == "/to-same":
            self._send(302, headers=[("Location", f"http://{PUBLIC_HOST.upper()}:{srv.server_address[1]}/page")])
        elif self.path == "/to-loopback":
            self._send(302, headers=[("Location", f"http://127.0.0.1:{srv.secret_port}/secret")])
        elif self.path.startswith("/hop/"):
            left = int(self.path.rsplit("/", 1)[1])
            if left:
                self._send(302, headers=[("Location", f"/hop/{left - 1}")])
            else:
                self._send(200, b"end", [("Content-Type", "text/plain")])
        elif self.path == "/big":
            self._send(200, b"x" * 4096, [("Content-Type", "text/plain")])
        elif self.path == "/big-unsized":
            self._send(200, b"y" * 4096, [("Content-Type", "text/plain")], length=False)
        elif self.path == "/held-body":
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", "4")
            self.end_headers()
            self.wfile.flush()
            srv.release.wait(5)
            self.wfile.write(b"body")
        else:
            self._send(404)


def _serve(server_cls, address):
    server = server_cls(address, _Handler)
    server.hits, server.release, server.secret_port = [], threading.Event(), 0
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def _public_to_v6_loopback(host, port, *args, **kwargs):
    if host in (PUBLIC_HOST, OTHER_HOST):
        return [(socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("::1", int(port), 0, 0))]
    return REAL_GETADDRINFO(host, port, *args, **kwargs)


class _LocalServers(unittest.TestCase):
    """The public server listens on ::1 and is reached as public.test; only ::1 counts as allowed, 127.0.0.1 stays blocked."""

    def setUp(self):
        self.public = _serve(_V6Server, ("::1", 0))
        self.secret = _serve(http.server.ThreadingHTTPServer, ("127.0.0.1", 0))
        self.public.secret_port = self.secret.server_address[1]
        self.base = f"http://{PUBLIC_HOST}:{self.public.server_address[1]}"
        ports = {80, 443, self.public.server_address[1], self.secret.server_address[1]}
        for p in (
            patch.object(net_guard, "ALLOWED_PORTS", ports),
            patch.object(net_guard, "blocked_ip", lambda ip: str(ip) != "::1"),
            patch("socket.getaddrinfo", _public_to_v6_loopback),
        ):
            p.start()
            self.addCleanup(p.stop)

    def tearDown(self):
        for server in (self.public, self.secret):
            server.release.set()
            server.shutdown()
            server.server_close()

    def _code(self, url, **kwargs):
        with self.assertRaises(NetGuardError) as ctx:
            net_guard.fetch(url, max_bytes=kwargs.pop("max_bytes", 1 << 20), **kwargs)
        return ctx.exception.code


class NetGuardFetchTests(_LocalServers):
    def test_allowed_page_returns_final_url_status_type_and_body(self):
        result = net_guard.fetch(self.base + "/page", max_bytes=1024)
        self.assertEqual(result, (self.base + "/page", 200, "text/html", b"<html>hello</html>"))

    def test_redirect_to_loopback_is_refused_before_connecting(self):
        self.assertEqual(self._code(self.base + "/to-loopback"), "url_blocked")
        self.assertEqual(self.public.hits, ["/to-loopback"])
        self.assertEqual(self.secret.hits, [])

    def test_redirect_checks_the_connected_peer_before_sending_the_next_get(self):
        connect = socket.create_connection

        def connect_to_peer(address, *args, **kwargs):
            sock = connect(address, *args, **kwargs)
            if address[0] == OTHER_HOST:
                sock = Mock(wraps=sock)
                sock.getpeername.return_value = ("127.0.0.1", address[1])
            return sock

        with patch("socket.create_connection", connect_to_peer):
            self.assertEqual(self._code(self.base + "/to-other"), "url_blocked")
        self.assertEqual(self.public.hits, ["/to-other"])

    def test_host_resolving_to_private_address_is_refused(self):
        with patch("socket.getaddrinfo", return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.0.0.5", 80))]):
            self.assertEqual(self._code("http://intranet.example.com/"), "url_blocked")

    def test_peer_not_allowed_after_connect_is_dropped_before_the_body(self):
        # Change the verdict after the GET so only the response-time check can refuse it.
        with patch.object(net_guard, "blocked_ip", lambda ip: str(ip) != "::1" or bool(self.public.hits)):
            started = time.monotonic()
            self.assertEqual(self._code(self.base + "/held-body"), "url_blocked")
        self.assertLess(time.monotonic() - started, 3)
        self.assertFalse(self.public.release.is_set())
        self.assertEqual(self.public.hits, ["/held-body"])

    def test_five_redirects_are_followed_and_a_sixth_is_refused(self):
        self.assertEqual(net_guard.fetch(self.base + "/hop/5", max_bytes=64).body, b"end")
        self.assertEqual(self._code(self.base + "/hop/6"), "too_many_redirects")
        self.assertEqual(len(self.public.hits), 6 + 6)

    def test_body_over_the_limit_is_refused(self):
        self.assertEqual(self._code(self.base + "/big", max_bytes=1000), "response_too_large")
        self.assertEqual(self._code(self.base + "/big-unsized", max_bytes=1000), "response_too_large")
        self.assertEqual(len(net_guard.fetch(self.base + "/big-unsized", max_bytes=4096).body), 4096)


class SameHostRedirectTests(_LocalServers):
    def test_same_host_only_stops_at_a_redirect_to_another_host_and_names_it(self):
        with self.assertRaises(NetGuardError) as ctx:
            net_guard.fetch(self.base + "/to-other", max_bytes=1024, same_host_only=True)
        self.assertEqual(ctx.exception.code, "redirected")
        self.assertEqual(ctx.exception.location, f"http://{OTHER_HOST}:{self.public.server_address[1]}/page")
        self.assertEqual(self.public.hits, ["/to-other"])

    def test_same_host_only_still_follows_a_redirect_on_the_same_host(self):
        result = net_guard.fetch(self.base + "/to-same", max_bytes=1024, same_host_only=True)
        self.assertEqual(result.body, b"<html>hello</html>")
        self.assertEqual(net_guard.fetch(self.base + "/hop/2", max_bytes=64, same_host_only=True).body, b"end")

    def test_by_default_a_redirect_to_another_host_is_followed(self):
        result = net_guard.fetch(self.base + "/to-other", max_bytes=1024)
        self.assertEqual(result.url, f"http://{OTHER_HOST}:{self.public.server_address[1]}/page")
        self.assertEqual(self.public.hits, ["/to-other", "/page"])


class NetGuardUrlTests(unittest.TestCase):
    def test_blocked_tcp_peer_is_refused_before_any_write(self):
        sock = Mock(spec=socket.socket)
        sock.getpeername.return_value = ("127.0.0.1", 80)
        sock.send.side_effect = AssertionError("attempted write to blocked peer")
        public = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 80))]
        with patch("socket.getaddrinfo", return_value=public), patch("socket.create_connection", return_value=sock):
            with self.assertRaises(NetGuardError) as ctx:
                net_guard.fetch(f"http://{PUBLIC_HOST}/page", max_bytes=1000)
        self.assertEqual(ctx.exception.code, "url_blocked")
        sock.send.assert_not_called()
        sock.close.assert_called_once_with()

    def test_url_shape(self):
        cases = {
            "ftp://example.com/a": "invalid_url",
            "file:///etc/passwd": "invalid_url",
            "http://user:pw@example.com/": "invalid_url",
            "http://user@example.com/": "invalid_url",
            "http://example.com:99999/": "invalid_url",
            "": "invalid_url",
            "http://localhost/": "url_blocked",
            "http://LOCALHOST./": "url_blocked",
            "http://app.localhost/": "url_blocked",
            "http://intranet/": "url_blocked",
            "http://example.com:8080/": "url_blocked",
            "https://example.com:22/": "url_blocked",
        }
        for url, code in cases.items():
            with self.subTest(url=url):
                with self.assertRaises(NetGuardError) as ctx:
                    net_guard.check_url(url)
                self.assertEqual(ctx.exception.code, code)

    def test_blocked_addresses(self):
        for addr in ("127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "0.0.0.0", "224.0.0.1",
                     "240.0.0.1", "100.64.1.1", "64:ff9b::a00:1", "2002:a00:1::1", "::", "::1", "fe80::1", "fc00::1", "ff02::1", "::ffff:8.8.8.8", "::ffff:127.0.0.1"):
            with self.subTest(addr=addr):
                self.assertTrue(net_guard.blocked_ip(ipaddress.ip_address(addr)))
                host = f"[{addr}]" if ":" in addr else addr
                with self.assertRaises(NetGuardError) as ctx:
                    net_guard.check_url(f"http://{host}/")
                self.assertEqual(ctx.exception.code, "url_blocked")
        for addr in ("93.184.216.34", "2606:4700::1111"):
            with self.subTest(addr=addr):
                self.assertFalse(net_guard.blocked_ip(ipaddress.ip_address(addr)))

    def test_public_host_with_default_ports_passes(self):
        with patch("socket.getaddrinfo", return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]):
            self.assertEqual(net_guard.check_url(" https://example.com/a?b=1 "), "https://example.com/a?b=1")
            self.assertEqual(net_guard.check_url("http://example.com:80/"), "http://example.com:80/")


if __name__ == "__main__":
    unittest.main()
