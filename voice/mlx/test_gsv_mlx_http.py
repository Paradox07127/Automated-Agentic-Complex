"""gsv_mlx_server's HTTP replies, with a stand-in for the engine."""
import http.client
import json
import os
import socket
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

import numpy as np

import gsv_mlx_server


class FakeEngine:
    voice = "a"
    stream = None  # the test's synth_stream(p, timing)

    def __init__(self, *args):
        pass

    def ensure_loaded(self):
        pass

    def synth_stream(self, p, timing):
        return FakeEngine.stream(p, timing)


def one_segment(p, timing):
    yield np.zeros(480, np.float32)


class HttpTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.ref = os.path.join(folder.name, "ref.wav")
        open(self.ref, "wb").close()
        FakeEngine.stream = staticmethod(one_segment)
        started, self.servers = threading.Event(), []

        class Server(gsv_mlx_server.Server):
            def serve_forever(server):
                self.servers.append(server)
                started.set()
                super().serve_forever(0.05)

        argv = ["gsv_mlx_server.py", "--models", folder.name, "--port", "0", "--token", "t", "--allow-path", folder.name]
        for patch in (mock.patch.object(gsv_mlx_server, "Engine", FakeEngine), mock.patch.object(sys, "argv", argv),
                      mock.patch.object(gsv_mlx_server, "Server", Server), mock.patch("builtins.print")):
            patch.start()
            self.addCleanup(patch.stop)
        thread = threading.Thread(target=gsv_mlx_server.main)
        thread.start()
        self.assertTrue(started.wait(10))
        self.addCleanup(thread.join, 10)
        self.addCleanup(self.servers[0].server_close)
        self.addCleanup(self.servers[0].shutdown)
        self.conn = http.client.HTTPConnection("127.0.0.1", self.servers[0].server_port, timeout=10)
        self.addCleanup(self.conn.close)

    def post(self, body, token="t"):
        self.conn.request("POST", "/tts", body, {"Authorization": f"Bearer {token}"})
        return self.conn.getresponse()

    def tts(self, **values):
        return self.post(json.dumps({"text": "今天很好。", "ref_audio_path": self.ref, "stream": True, **values}))

    def test_a_refused_request_leaves_the_connection_usable(self):
        refused = self.post(json.dumps({"text": "hello"}), token="wrong")
        self.assertEqual((refused.status, len(refused.read()) > 0), (401, True))
        with self.tts() as reply:
            self.assertEqual(reply.status, 200)
            self.assertEqual(len(reply.read()), 44 + 960)

    def test_a_body_over_the_limit_leaves_the_connection_usable(self):
        with self.post(b" " * (gsv_mlx_server.MAX_BODY + 70000)) as refused:
            self.assertEqual((refused.status, json.loads(refused.read())["error"]), (413, "too_large"))
        with self.tts() as reply:
            self.assertEqual((reply.status, len(reply.read())), (200, 44 + 960))

    def test_a_chunked_body_is_not_taken_for_the_next_request(self):
        with socket.create_connection(("127.0.0.1", self.servers[0].server_port), 10) as client:
            client.sendall(b"POST /tts HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n"
                           b"GET /x HTTP/1.1\r\nConnection: close\r\n\r\n")
            with client.makefile("rb") as replies:
                self.assertEqual([line for line in replies if b"HTTP/1.1" in line], [b"HTTP/1.1 411 Length Required\r\n"])

    def test_a_body_or_setting_it_cannot_use_is_a_bad_request(self):
        good = {"text": "今天很好。", "ref_audio_path": self.ref}
        for body in ("{", "[1]", *(json.dumps({**good, **bad}) for bad in (
                {"max_steps": 200000}, {"top_k": 2000}, {"top_k": [1]}, {"speed_factor": 0},
                {"fragment_interval": float("nan")}, {"max_steps": float("inf")}))):
            with self.subTest(body=body), self.post(body) as reply:
                self.assertEqual(reply.status, 400)
                self.assertEqual(json.loads(reply.read())["error"], "bad_request")

    def test_speech_that_fails_midway_reads_as_cut_short(self):
        def fails(p, timing):
            yield np.zeros(480, np.float32)
            raise OSError("the sidecar is gone")

        FakeEngine.stream = staticmethod(fails)
        with mock.patch.object(gsv_mlx_server.Server, "handle_error") as crashed, self.tts() as reply:
            self.assertEqual(reply.status, 200)
            with self.assertRaises(http.client.IncompleteRead):
                reply.read()
            crashed.assert_not_called()

    def test_a_client_that_reads_slowly_gets_all_the_speech(self):
        def long(p, timing):
            yield np.zeros(1000000, np.float32)

        FakeEngine.stream = staticmethod(long)
        for stream in (True, False):
            with self.subTest(stream=stream), \
                    mock.patch.object(self.servers[0].RequestHandlerClass, "timeout", 0.5), \
                    self.tts(stream=stream) as reply:
                size = 0
                while got := len(reply.read(50000)):
                    size += got
                    time.sleep(0.04)
                self.assertEqual(size, 44 + 2000000)
            self.conn.close()

    def test_a_client_that_stops_reading_frees_the_engine(self):
        freed = threading.Event()

        def endless(p, timing):
            try:
                while True:
                    yield np.zeros(480000, np.float32)
            finally:
                freed.set()

        FakeEngine.stream = staticmethod(endless)
        handler = self.servers[0].RequestHandlerClass
        with mock.patch.object(handler, "timeout", handler.timeout and 0.3), \
                socket.create_connection(("127.0.0.1", self.servers[0].server_port)) as stalled:
            body = json.dumps({"text": "今天很好。", "ref_audio_path": self.ref, "stream": True}).encode()
            stalled.sendall(b"POST /tts HTTP/1.1\r\nAuthorization: Bearer t\r\nContent-Length: %d\r\n\r\n" % len(body) + body)
            self.assertTrue(freed.wait(5))


if __name__ == "__main__":
    unittest.main()
