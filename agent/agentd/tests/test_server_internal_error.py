import http.client
import io
import socket
import struct
import time
import unittest
import unittest.mock

import support

from api.handler import Handler  # noqa: E402
from character_agent.routes import task_understanding_http  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402

HOOK, UI = "hook-token", "ui-token"


class InternalErrorTest(unittest.TestCase):
    def setUp(self):
        support.enable_plugins(self, "screen_awareness")
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        self.thread = support.serve_in_thread(self.server)

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)

    request = support.request

    def test_uncaught_exception_answers_500_with_route_and_logs_traceback(self):
        cases = (("GET", "/state?x=1", None, "/state"),
                 ("POST", "/say", {"text": "hi"}, "/say"),
                 ("PUT", "/observation/paused", {"minutes": 5}, "/observation/paused"),
                 ("PATCH", "/memory/facts/f1", {"text": "x"}, "/memory/facts/f1"),
                 ("DELETE", "/attention", None, "/attention"))
        for method, path, body, bare in cases:
            with self.subTest(method=method), \
                    unittest.mock.patch.object(Handler, "_dispatch", side_effect=KeyError("boom")), \
                    unittest.mock.patch("sys.stderr", new_callable=io.StringIO) as stderr:
                status, data = self.request(method, path, body)
                self.assertEqual(status, 500)
                self.assertEqual(data, {"error": "internal_error", "route": f"{method} {bare}"})
                self.assertIn("Traceback", stderr.getvalue())
                self.assertIn("KeyError: 'boom'", stderr.getvalue())

    def test_connection_stays_usable_after_500(self):
        with unittest.mock.patch.object(Handler, "_dispatch", side_effect=KeyError("boom")), \
                unittest.mock.patch("sys.stderr", new_callable=io.StringIO):
            conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
            conn.request("GET", "/state", headers={"Authorization": f"Bearer {UI}"})
            first = conn.getresponse()
            first.read()
        conn.request("GET", "/state", headers={"Authorization": f"Bearer {UI}"})
        second = conn.getresponse()
        second.read()
        conn.close()
        self.assertEqual((first.status, second.status), (500, 200))

    def test_a_client_resetting_a_kept_alive_connection_logs_no_traceback(self):
        with unittest.mock.patch("sys.stderr", new_callable=io.StringIO) as stderr:
            conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
            conn.request("GET", "/state", headers={"Authorization": f"Bearer {UI}"})
            conn.getresponse().read()
            # SO_LINGER 0 closes with a reset, as Windows clients drop an idle kept-alive connection.
            conn.sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
            conn.close()
            deadline = time.monotonic() + 2
            while time.monotonic() < deadline and "Exception occurred" not in stderr.getvalue():
                time.sleep(0.05)
            self.assertNotIn("Traceback", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
