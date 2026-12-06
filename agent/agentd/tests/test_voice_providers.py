import json
from pathlib import Path
import socket
import sys
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from voice.providers.base import C2Line, ClauseRequest  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402


class GsvStreamTest(unittest.TestCase):
    def test_close_unblocks_a_waiting_next(self):
        server = socket.socket()
        server.bind(("127.0.0.1", 0))
        server.listen(1)
        self.addCleanup(server.close)
        held = threading.Event()
        self.addCleanup(held.set)

        def serve():  # answers with one line, then holds the stream open
            conn, _ = server.accept()
            with conn:
                conn.recv(65536)
                begin = json.dumps({"event": "speech.begin", "seq": 0}).encode()
                conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\n\r\n" + begin + b"\n")
                held.wait(10)
        threading.Thread(target=serve, daemon=True).start()
        relay = SpeechRelay(f"http://127.0.0.1:{server.getsockname()[1]}", epoch=1, character="voice_a",
                            language="zh")
        stream = relay.engine.synthesize_clause(ClauseRequest("你好", "voice_a", "zh", {"speech_id": "s1"}, None,
                                                              0, {}))
        self.assertEqual(next(stream), C2Line({"event": "speech.begin", "seq": 0}))
        ended = []
        reader = threading.Thread(target=lambda: ended.append(next(stream, "end")), daemon=True)
        reader.start()
        reader.join(0.2)
        self.assertTrue(reader.is_alive())  # blocked on the held stream
        self.assertTrue(stream.close())
        reader.join(2)
        self.assertEqual(ended, ["end"])

    def test_a_stream_closed_before_it_began_does_not_connect(self):
        server = socket.socket()
        server.bind(("127.0.0.1", 0))
        server.listen(1)
        server.settimeout(0.3)
        self.addCleanup(server.close)
        relay = SpeechRelay(f"http://127.0.0.1:{server.getsockname()[1]}", epoch=1, character="voice_a",
                            language="zh")
        stream = relay.engine.synthesize_clause(ClauseRequest("你好", "voice_a", "zh", {"speech_id": "s1"}, None,
                                                              0, {}))
        self.assertFalse(stream.close())
        self.assertEqual(list(stream), [])
        with self.assertRaises(TimeoutError):
            server.accept()


if __name__ == "__main__":
    unittest.main()
