"""Local speech should start streaming before the next segment and trim only the final tail."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sys
import threading
import time
import unittest

import numpy as np

TESTS = Path(__file__).resolve().parent
sys.path.insert(0, str(TESTS.parent))

from test_gsv_cpp_engine import Case, Ready, clause, wav_header  # noqa: E402
from voice import postprocess  # noqa: E402
from voice.providers import gsv_cpp  # noqa: E402
from voice.providers.gsv_cpp import GsvCppEngine  # noqa: E402

SR = 48000
GAP = bytes(int(.3 * SR) * 2)  # gsv_server's fragment_interval default (gsv_server.cpp:243)


def voiced(n, voiced_samples, seed=7):
    """220 Hz voice, a steady 8 kHz line and light noise for voiced_samples, then silence, as int16."""
    t = np.arange(n) / SR
    on = np.arange(n) < voiced_samples
    noise = np.random.default_rng(seed).standard_normal(n)
    y = (.3 * np.sin(2 * np.pi * 220 * t) + .05 * np.sin(2 * np.pi * 8000 * t) + .01 * noise) * on
    return np.round(y * 32767).astype(np.int16)


def level(pcm, hz):
    y = pcm.astype("float64")
    return np.abs(np.fft.rfft(y * np.hanning(len(y))))[round(hz * len(y) / SR)]


class Server:
    """A gsv_server double streaming parts as HTTP chunks after the WAV header, one chunk per part; a threading.Event
    part is waited on instead of sent. sent records when each chunk went out."""

    def __init__(self, test, parts):
        self.sent, owner = [], self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def do_GET(self):
                body = json.dumps({"errors": 0}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                self.send_response(200)
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                try:
                    for part in [wav_header(), *parts, b""]:
                        if isinstance(part, threading.Event):
                            part.wait(10)
                            continue
                        self.wfile.write(b"%x\r\n%s\r\n" % (len(part), part))
                        self.wfile.flush()
                        owner.sent.append(time.monotonic())
                except OSError:
                    pass
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.httpd.handle_error = lambda request, address: None
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        test.addCleanup(self.httpd.server_close)
        test.addCleanup(self.httpd.shutdown)


class StreamTest(Case):
    def stream(self, parts):
        server = Server(self, parts)
        stream = GsvCppEngine(self.base, Ready(server.url), self.repository, "v5turbo").synthesize_clause(clause())
        self.addCleanup(stream.close)
        return server, stream

    def test_a_tonal_line_in_every_segment_is_suppressed_and_only_the_last_segment_loses_its_tail(self):
        first, last = voiced(48000, 48000), voiced(72000, 30000, seed=3)
        server, stream = self.stream([first.tobytes(), GAP, last.tobytes()])
        pcm = np.frombuffer(b"".join(chunk.pcm for chunk in stream), "<i2")
        out_first, gap, out_last = pcm[:len(first)], pcm[len(first):len(first) + len(GAP) // 2], pcm[len(first) + len(GAP) // 2:]
        self.assertTrue(np.array_equal(out_first, postprocess.segment(first, SR, False)))
        self.assertLess(level(out_first, 8000), level(first, 8000) / 2, "the 8 kHz line is lowered")
        self.assertFalse(gap.any(), "the gap passes as silence")
        self.assertTrue(np.array_equal(out_last, postprocess.segment(last, SR, True)))
        self.assertLess(len(out_last), 30000 + int(SR * .17), "the silent tail is cut")
        self.assertGreaterEqual(len(out_last), 30000)
        self.assertEqual(out_last[-1], 0, "and faded out")
        self.assertLess(level(out_last[:30000], 8000), level(last[:30000], 8000) / 2)

    def test_the_first_segment_s_audio_does_not_wait_for_the_next_segment(self):
        first, second = voiced(48000, 48000), voiced(48000, 40000, seed=2)
        synthesized = threading.Event()
        server, stream = self.stream([first.tobytes(), GAP, synthesized, second.tobytes()])
        chunk = next(stream)
        arrived = time.monotonic()
        self.assertFalse(synthesized.is_set())
        self.assertEqual(chunk.pcm, postprocess.segment(first, SR, False).tobytes()[:gsv_cpp.CHUNK])
        self.assertLess(arrived - server.sent[2], .2, "within the post-processing of one segment after its gap")
        synthesized.set()
        pcm = np.frombuffer(chunk.pcm + b"".join(c.pcm for c in stream), "<i2")
        expected = postprocess.segment(second, SR, True)
        self.assertTrue(np.array_equal(pcm[-len(expected):], expected), "the second, last segment")


if __name__ == "__main__":
    unittest.main()
