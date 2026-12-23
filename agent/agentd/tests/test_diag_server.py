"""/diag/state gives the user's texts only when asked to."""
import json
from pathlib import Path
import sys
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from test_server import HOOK  # noqa: E402
from test_trace_server import TraceServerCase  # noqa: E402
from support import validate_stream  # noqa: E402

SELECTION = "一段很长的私密选中文字"
TITLE = "某个私密的页面标题"


class DiagStateTest(TraceServerCase):
    def tearDown(self):
        self.assertEqual(validate_stream(self.request("GET", "/trace/export?with_text=1")[1]["events"]), [])
        self.assertEqual(self.server.trace_errors, 0)
        super().tearDown()

    def state(self, query=""):
        status, body = self.request("GET", f"/diag/state{query}")
        self.assertEqual(status, 200)
        return body

    def test_texts_show_only_length_and_head_unless_asked(self):
        self.server.share_page_text = True  # Text diagnostics require permitted capture.
        self.use_attention()
        now = time.time()
        for message in ({"type": "selection", "ts": now, "url_host": "github.com", "title": TITLE, "text": SELECTION},
                        {"type": "heartbeat", "ts": now, "url_host": "github.com", "title": TITLE}):
            self.assertEqual(self.request("POST", "/context/browser", message, HOOK)[0], 200)
        plain = json.dumps(self.state(), ensure_ascii=False)
        self.assertNotIn(SELECTION, plain)
        self.assertNotIn(TITLE, plain)
        context = self.state()["context"]
        self.assertEqual(context["selection"]["text"], {"len": len(SELECTION), "head": SELECTION[:8]})
        full = self.state("?with_text=1")["context"]
        self.assertEqual(full["selection"]["text"]["text"], SELECTION)
        self.assertIn(TITLE, json.dumps(full, ensure_ascii=False))


if __name__ == "__main__":
    unittest.main()
