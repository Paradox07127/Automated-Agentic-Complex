"""Tests for tool_gateway/net_guard.py against local http.server instances."""
import http.server
import ipaddress
import os
import socket
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

AGENTD = Path(__file__).resolve().parents[1]
if str(AGENTD) not in sys.path:
    sys.path.insert(0, str(AGENTD))

import support  # noqa: E402
from infra import proxies  # noqa: E402
from tool_gateway import net_guard, web  # noqa: E402
from tool_gateway.net_guard import NetGuardError  # noqa: E402

PUBLIC_HOST = "public.test"
OTHER_HOST = "other.test"  # a second public name for the same server
REAL_GETADDRINFO = socket.getaddrinfo


class _V6Server(http.server.ThreadingHTTPServer):
    address_family = socket.AF_INET6


class _Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, status, body=b"", headers=()):
        self.send_response(status)
        for key, value in headers:
            self.send_header(key, value)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_CONNECT(self):
        self.server.hits.append(self.path)
        self._send(502)

    def do_GET(self):
        srv = self.server
        srv.hits.append(self.path)
        srv.agents.append(self.headers["User-Agent"])
        if self.path == "/page":
            self._send(200, b"<html>hello</html>", [("Content-Type", "text/html; charset=utf-8")])
        elif self.path == "/secret":
            self._send(200, b"<html>secret</html>", [("Content-Type", "text/html")])
        elif self.path == "/paper.pdf":
            self._send(200, b"%PDF-" + b"x" * 100, [("Content-Type", "application/pdf")])
        elif self.path == "/to-other":
            self._send(302, headers=[("Location", f"http://{OTHER_HOST}:{srv.server_address[1]}/page")])
        elif self.path.startswith("/to-other-page/"):
            self._send(302, headers=[("Location", f"http://{OTHER_HOST}:{srv.server_address[1]}/p/" + self.path.rpartition("/")[2])])
        elif self.path == "/to-nowhere":
            self._send(302, headers=[("Location", "http://[nowhere/")])
        elif self.path == "/to-loopback":
            self._send(302, headers=[("Location", f"http://127.0.0.1:{srv.secret_port}/secret")])
        else:
            self._send(404)


def _serve(server_cls, address):
    server = server_cls(address, _Handler)
    server.hits, server.agents, server.secret_port = [], [], 0
    support.serve_in_thread(server)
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
            patch("urllib.request.getproxies", return_value={}),
        ):
            p.start()
            self.addCleanup(p.stop)

    def tearDown(self):
        for server in (self.public, self.secret):
            server.shutdown()
            server.server_close()

    def _code(self, url):
        with self.assertRaises(NetGuardError) as ctx:
            net_guard.fetch(url, max_bytes=1 << 20)
        return ctx.exception.code


class NetGuardFetchTests(_LocalServers):
    def test_redirect_to_loopback_is_refused_before_connecting(self):
        self.assertEqual(self._code(self.base + "/to-loopback"), "redirected")
        self.assertEqual(self.public.hits, ["/to-loopback"])
        self.assertEqual(self.secret.hits, [])

    def test_an_address_that_cannot_be_one_is_refused_by_its_reason(self):
        self.assertEqual(self._code(self.base + "/to-nowhere"), "invalid_url")
        self.assertEqual(self._code("http://" + "a" * 70 + ".example/"), "resolve_failed")

    def test_a_site_is_told_which_app_asks(self):
        with patch.dict("os.environ", {"AAC_APP_VERSION": "1.2.3"}):
            net_guard.fetch(self.base + "/page", max_bytes=1000)
        self.assertEqual(self.public.agents, ["AgenticComplex/1.2.3 (+https://paradox07127.github.io/Automated-Agentic-Complex)"])

    def test_a_pdf_has_a_size_limit_of_its_own(self):
        self.assertEqual(len(net_guard.fetch(self.base + "/paper.pdf", max_bytes=20, max_pdf_bytes=1000).body), 105)
        with self.assertRaises(NetGuardError) as ctx:
            net_guard.fetch(self.base + "/page", max_bytes=10, max_pdf_bytes=1000)
        self.assertEqual(ctx.exception.code, "response_too_large")

    def test_host_resolving_to_private_address_is_refused(self):
        with patch("socket.getaddrinfo", return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.0.0.5", 80))]):
            self.assertEqual(self._code("http://intranet.example.com/"), "url_blocked")


class ProxyTests(unittest.TestCase):
    def test_on_windows_a_new_value_under_a_lower_case_name_replaces_the_old_one(self):
        environ = os._Environ({"HTTPS_PROXY": "http://old:1", "HTTP_PROXY": "http://old:1"}, str.upper, str, str, str)  # as os makes it there
        with patch.object(os, "environ", environ), patch.object(os, "putenv"), patch.object(os, "unsetenv"):
            proxies.replace({"https_proxy": "http://new:2"})
            self.assertEqual(proxies.current(), {"HTTPS_PROXY": "http://new:2"})

    """A local proxy that answers for every name; nothing leaves the machine."""

    def setUp(self):
        self.proxy = _serve(http.server.ThreadingHTTPServer, ("127.0.0.1", 0))
        address = f"http://127.0.0.1:{self.proxy.server_address[1]}"
        for p in (patch.dict("os.environ", {"HTTP_PROXY": address, "HTTPS_PROXY": address, "NO_PROXY": "127.0.0.1",
                                            "http_proxy": address, "https_proxy": address, "no_proxy": "127.0.0.1"}),
                  patch.object(net_guard, "ALLOWED_PORTS", {80, 443, self.proxy.server_address[1]})):
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(self.proxy.server_close)
        self.addCleanup(self.proxy.shutdown)

    def resolving(self, address):
        def lookup(host, port, *args, **kwargs):
            if host != "page.test":
                return REAL_GETADDRINFO(host, port, *args, **kwargs)
            if address is None:
                raise socket.gaierror("no such name")
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (address, port))]
        return patch("socket.getaddrinfo", lookup)

    def test_a_page_and_a_search_go_through_the_proxy(self):
        for address in (None, "93.184.216.34", "198.18.0.5"):
            with self.subTest(address), self.resolving(address), self.assertRaises(NetGuardError) as ctx:
                net_guard.fetch("http://page.test/secret", max_bytes=1000)
                net_guard.fetch("https://page.test/", max_bytes=1000)
            self.assertEqual(ctx.exception.code, "fetch_failed")  # the proxy refuses the tunnel
            self.assertEqual(self.proxy.hits, ["http://page.test/secret", "page.test:443"])
            self.proxy.hits.clear()
        with self.assertRaises(web.WebError):
            web.search(web.SearchBackend("brave", None, "k"), "q")
        self.assertEqual(self.proxy.hits, ["api.search.brave.com:443"])

    def test_a_local_address_never_goes_to_the_proxy(self):
        with self.resolving("192.168.1.5"):
            for url in ("http://page.test/", "http://192.168.1.5/", "http://198.18.0.5/", "http://printer/", "http://localhost/"):
                with self.subTest(url), self.assertRaises(NetGuardError) as ctx:
                    net_guard.fetch(url, max_bytes=1000)
                self.assertEqual(ctx.exception.code, "url_blocked")
        self.assertEqual(self.proxy.hits, [])

    def test_a_fake_ip_answer_is_reached_when_no_proxy_is_set(self):
        class Tunnel(socket.socket):
            def getpeername(self):
                return ("198.18.0.5", 80)

        sock = Tunnel()
        sock.connect(self.proxy.server_address)
        with patch("urllib.request.getproxies", return_value={}), self.resolving("198.18.0.5"), \
                patch("socket.create_connection", return_value=sock):
            self.assertEqual(net_guard.fetch("http://page.test/page", max_bytes=1000).body, b"<html>hello</html>")


class NetGuardUrlTests(unittest.TestCase):
    def test_blocked_tcp_peer_is_refused_before_any_write(self):
        sock = Mock(spec=socket.socket)
        sock.getpeername.return_value = ("127.0.0.1", 80)
        sock.send.side_effect = AssertionError("attempted write to blocked peer")
        public = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 80))]
        with patch("socket.getaddrinfo", return_value=public), patch("socket.create_connection", return_value=sock), \
                patch("urllib.request.getproxies", return_value={}):
            with self.assertRaises(NetGuardError) as ctx:
                net_guard.fetch(f"http://{PUBLIC_HOST}/page", max_bytes=1000)
        self.assertEqual(ctx.exception.code, "url_blocked")
        sock.send.assert_not_called()
        sock.close.assert_called_once_with()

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
