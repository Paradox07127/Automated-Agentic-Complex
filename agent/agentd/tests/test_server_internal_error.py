import http.client
import io
import unittest
import unittest.mock

import support

from api.handler import Handler  # noqa: E402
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


if __name__ == "__main__":
    unittest.main()
