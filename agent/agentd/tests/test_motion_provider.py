"""Exercise the HTTP contract with an independent provider, without a model or GPU."""
import io
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import sys
import threading
import unittest
from unittest import mock
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra.service_http import ServiceError
from motion.provider import HttpMotionProvider, SOMA_NAMES, WIRE_FORMAT
import support


class ProviderTest(unittest.TestCase):
    def setUp(self):
        self.state = {
            "health": {"ok": True, "model": "independent adapter", "format": WIRE_FORMAT},
            "skeleton": {"names": list(SOMA_NAMES), "parents": list(range(-1, 29)),
                         "neutral_joints": [[0, 0, 0]] * 30, "root_idx": 0, "foot_indices": [24, 25, 28, 29]},
        }
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w") as f:
            for name in ("fps", "posed_joints", "global_rot_mats", "foot_contacts", "smooth_root_pos"):
                f.writestr(f"{name}.npy", "fixture")
        self.state["generate"] = archive.getvalue()
        requests = self.requests = []
        state = self.state

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args): pass

            def reply(self):
                if self.headers.get("Authorization") != "Bearer local-fixture":
                    self.send_error(401)
                    return
                value = state.get(self.path.rsplit("/", 1)[-1])
                if value is None:
                    self.send_error(404)
                    return
                n = int(self.headers.get("Content-Length", 0))
                if n:
                    requests.append(json.loads(self.rfile.read(n)))
                data = value if isinstance(value, bytes) else json.dumps(value).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            do_GET = do_POST = reply

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join, 2)
        self.addCleanup(server.shutdown)
        self.url = f"http://127.0.0.1:{server.server_port}"
        self.token = "local-fixture"
        self.client = HttpMotionProvider()

    def test_third_party_provider(self):
        self.assertEqual(self.client.health(self.url, self.token)["model"], "independent adapter")
        with self.assertRaisesRegex(ServiceError, "http_401"):  # the preceding request's headers do not carry over
            self.client.health(self.url, None)
        self.assertEqual(self.client.skeleton(self.url, self.token), self.state["skeleton"])
        geometry = {"root": [{"t": 0, "x": 0, "z": 0}]}
        result = self.client.generate(self.url, self.token, [("A person holds a rail", 2)], timeout=2, seed=0,
                                      constraints=geometry)
        self.assertEqual(result, self.state["generate"])
        self.client.generate(self.url, self.token, [("A person sits down", 2)], timeout=2)
        self.assertEqual(self.requests, [{"prompt": "A person holds a rail", "seconds": 2, "seed": 0, "constraints": geometry},
                                         {"prompt": "A person sits down", "seconds": 2}])

    def test_cross_origin_redirect_has_no_token(self):
        from urllib.response import addinfourl
        sent = []
        urls = ['http://first.example/v1/skeleton', 'http://first.example/next', 'http://other.example/']
        def transport(handler, request):
            sent.append((request.full_url, request.get_header('Authorization')))
            index = len(sent)
            status = 302 if index < len(urls) else 200
            headers = {'location': urls[index]} if status == 302 else {}
            response = addinfourl(io.BytesIO(b'{}'), headers, request.full_url, status)
            response.msg = 'redirect' if status == 302 else 'OK'
            return response
        with mock.patch('urllib.request.HTTPHandler.http_open', transport):
            HttpMotionProvider._call('http://first.example', '/v1/skeleton', 'sentinel', 1.0)
        self.assertEqual(sent, list(zip(urls, ['Bearer sentinel', 'Bearer sentinel', None])))

    def test_a_service_on_this_machine_is_never_reached_through_a_proxy_of_the_environment(self):
        proxied = support.environment_proxy(self)
        self.client.generate(self.url, self.token, [("A person waves", 2)], timeout=1.0)
        self.assertEqual((self.requests, proxied()), ([{"prompt": "A person waves", "seconds": 2}], False))
