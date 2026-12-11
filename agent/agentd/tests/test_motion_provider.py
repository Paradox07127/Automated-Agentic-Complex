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
from motion.provider import HttpMotionProvider, ServiceError, SOMA_NAMES, WIRE_FORMAT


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
        self.assertEqual(self.client.skeleton(self.url, self.token), self.state["skeleton"])
        geometry = {"root": [{"t": 0, "x": 0, "z": 0}]}
        result = self.client.generate(self.url, self.token, "A person holds a rail", 2, seed=0, constraints=geometry)
        self.assertEqual(result, self.state["generate"])
        self.client.generate(self.url, self.token, "A person sits down", 2)
        self.assertEqual(self.requests, [{"prompt": "A person holds a rail", "seconds": 2, "seed": 0, "constraints": geometry},
                                         {"prompt": "A person sits down", "seconds": 2}])

    def test_invalid_output_and_auth_are_diagnosed(self):
        with self.assertRaisesRegex(ServiceError, "http_401"):
            self.client.health(self.url, "wrong-token")
        self.state["health"]["format"] = "unsupported"
        with self.assertRaisesRegex(ServiceError, "unsupported_motion_format"):
            self.client.health(self.url, self.token)
        self.state["health"]["format"] = WIRE_FORMAT
        self.state["skeleton"]["parents"][4] = 4
        with self.assertRaisesRegex(ServiceError, "invalid_motion_skeleton"):
            self.client.skeleton(self.url, self.token)
        self.state["generate"] = b"not a ZIP file"
        with self.assertRaisesRegex(ServiceError, "invalid_motion_format"):
            self.client.generate(self.url, self.token, "a person sits", 2)

    def test_a_health_without_the_format_is_refused_before_the_skeleton_is_used(self):
        self.state["health"].pop("format")
        with self.assertRaisesRegex(ServiceError, "unsupported_motion_format"):
            self.client.health(self.url, self.token)
        with self.assertRaisesRegex(ServiceError, "unsupported_motion_format"):
            self.client.skeleton(self.url, self.token)

    def test_generate_requests_beyond_the_declared_capabilities_are_refused_locally(self):
        self.state["health"]["capabilities"] = {"effectors": ["RightHand", "Hips"], "max_seconds": 3, "fps": 30}
        self.client.skeleton(self.url, self.token)
        with self.assertRaisesRegex(ServiceError, "exceeds_max_seconds"):
            self.client.generate(self.url, self.token, "A person walks", 4)
        foot = {"effectors": [{"joint": "LeftFoot", "t": 1, "pos": [0, 0, 0]}]}
        with self.assertRaisesRegex(ServiceError, "unsupported_effector"):
            self.client.generate(self.url, self.token, "A person kicks", 2, constraints=foot)
        self.assertEqual(self.requests, [])
        hand = {"effectors": [{"joint": "RightHand", "t": 1, "pos": [0, 1, 0]}]}
        self.client.generate(self.url, self.token, "A person waves", 3, constraints=hand)
        self.assertEqual(len(self.requests), 1)

    def test_warm_posts_and_an_older_service_without_it_is_no_error(self):
        self.state["warm"] = {"loading": True}
        self.assertIsNone(self.client.warm(self.url, self.token, 1.0))
        with self.assertRaisesRegex(ServiceError, "http_401"):
            self.client.warm(self.url, "wrong-token", 1.0)
        del self.state["warm"]
        self.assertIsNone(self.client.warm(self.url, self.token, 1.0))
        self.assertEqual(self.requests, [])

    def test_malformed_capabilities_are_refused(self):
        for capabilities in ([], {"max_seconds": "long"}, {"effectors": "RightHand"}, {"fps": 24}):
            self.state["health"]["capabilities"] = capabilities
            with self.subTest(capabilities=capabilities), self.assertRaisesRegex(ServiceError, "invalid_motion_capabilities"):
                self.client.health(self.url, self.token)

    def test_provider_enforces_keyframes_and_styles_capabilities(self):
        health = {"ok": True, "format": "endfield-soma30-npz/v1",
                  "capabilities": {"effectors": [], "max_seconds": 10.0, "fps": 30, "keyframes": False, "styles": ["anime"]}}
        with mock.patch.object(HttpMotionProvider, "_call", return_value=json.dumps(health).encode()):
            self.client._health(self.url, "tok")
        self.assertEqual(self.client.capabilities(self.url)["styles"], ["anime"])
        with self.assertRaises(ServiceError) as err:
            self.client.generate(self.url, "tok", "waves", 2.0, constraints={"keyframes": [{"t": 0.0, "joints": [[0, 0, 0]] * 30, "rotations": [[[1, 0, 0], [0, 1, 0], [0, 0, 1]]] * 30}]})
        self.assertEqual(err.exception.reason, "unsupported_keyframes")
        with self.assertRaises(ServiceError) as err:
            self.client.generate(self.url, "tok", "waves", 2.0, style="realistic")
        self.assertEqual(err.exception.reason, "unsupported_style")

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

    def test_no_token_sends_no_authorization_header(self):
        sent = []
        with mock.patch("urllib.request.OpenerDirector.open", lambda opener, request, timeout: sent.append(dict(request.header_items())) or io.BytesIO(b"{}")):
            HttpMotionProvider._call("http://127.0.0.1:48830", "/v1/skeleton", None, 1.0)
            HttpMotionProvider._call("http://127.0.0.1:48831", "/v1/skeleton", "t", 1.0)
        self.assertNotIn("Authorization", sent[0])
        self.assertEqual(sent[1]["Authorization"], "Bearer t")
