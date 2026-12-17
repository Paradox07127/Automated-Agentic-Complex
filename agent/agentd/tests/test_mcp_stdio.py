"""infra.mcp_stdio: a malformed request is the client's error, a failing handler is the server's."""
import io
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra.mcp_stdio import serve_stdio  # noqa: E402


def replies(lines, handle):
    output = io.StringIO()
    serve_stdio(io.BytesIO(b"".join(line + b"\n" for line in lines)), output, handle, 4096)
    return [json.loads(line) for line in output.getvalue().splitlines()]


def request(params, request_id=1):
    return json.dumps({"jsonrpc": "2.0", "id": request_id, "method": "tools/call", "params": params}).encode()


class ServeStdioTest(unittest.TestCase):
    def test_malformed_requests_are_invalid_requests(self):
        answers = replies([b"{not json", b"[]", request([1, 2])], lambda method, params: params.get("name"))
        self.assertEqual([answer["error"]["code"] for answer in answers], [-32600, -32600, -32600])

    def test_a_failing_handler_is_logged_and_answered_as_an_internal_error(self):
        def handle(method, params):
            raise ValueError("handler bug")

        with self.assertLogs("infra.mcp_stdio", "ERROR") as logs:
            answers = replies([request({"name": "x"}, 7)], handle)
        self.assertEqual(answers, [{"jsonrpc": "2.0", "id": 7, "error": {"code": -32603, "message": "Internal error"}}])
        self.assertIn("handler bug", logs.output[0])


if __name__ == "__main__":
    unittest.main()
