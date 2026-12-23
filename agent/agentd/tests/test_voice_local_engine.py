"""A local engine's refusal: the log line it writes masks a credential in the server's body and keeps the rest."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from voice.providers.local_engine import refused  # noqa: E402


class RefusedTest(unittest.TestCase):
    def test_the_logged_reason_masks_a_credential_and_keeps_plain_words(self):
        for body, logged, hidden in ((b"invalid token sk-proj-abcdefghijklmnopqrstuvwxyz0123\nretry later",
                                      "invalid token [", "abcdefghijklmnopqrstuvwxyz0123"),
                                     (b"model not loaded:\n  voice_b2 (port 9880, 3 retries)",
                                      "model not loaded: voice_b2 (port 9880, 3 retries)", None),
                                     (b" " * 770 + b"retry later sk-proj-abcdefghijklmnopqrstuvwxyz0123",
                                      "retry later", "abcdefgh")):
            with self.subTest(body=body[:20]), self.assertLogs("voice.providers.local_engine") as logs:
                self.assertEqual(refused("gsv_server", "POST", "/tts?x=1", 500, body).code, "http_500")
            [line] = logs.output
            self.assertIn(f"gsv_server POST /tts: http_500 {logged}", line)
            if hidden is not None:
                self.assertNotIn(hidden, line)
                self.assertIn("retry later", line)


if __name__ == "__main__":
    unittest.main()
