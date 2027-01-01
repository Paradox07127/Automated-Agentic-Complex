"""infra.mcp_stdio: a malformed request is the client's error, a failing tool is the server's."""
import io
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra.mcp_stdio import RpcError, serve_stdio  # noqa: E402


def replies(lines, call):
    output = io.StringIO()
    serve_stdio(io.BytesIO(b"".join(line + b"\n" for line in lines)), output, "fixture", [], call, 4096)
    return [json.loads(line) for line in output.getvalue().splitlines()]


def request(params, request_id=1):
    return json.dumps({"jsonrpc": "2.0", "id": request_id, "method": "tools/call", "params": params}).encode()


class ServeStdioTest(unittest.TestCase):
    def test_a_result_that_cannot_be_written_fails_its_own_call_alone(self):
        with self.assertLogs("infra.mcp_stdio", "ERROR"):
            answers = replies([request({"name": "bytes"}, 1), request({"name": "text"}, 2)],
                              lambda name, arguments: {"bytes": b"x", "text": "ok"}[name])
        self.assertEqual([reply.get("error", reply.get("result")) for reply in answers],
                         [{"code": -32603, "message": "Internal error"}, "ok"])

    def test_a_call_without_arguments_gives_the_tool_none(self):
        answers = replies([request({"name": "x"}, 1), request({"name": "x", "arguments": None}, 2)], lambda name, arguments: {"got": arguments})
        self.assertEqual([reply["result"] for reply in answers], [{"got": {}}] * 2)

    def test_a_malformed_request_is_the_clients_error_and_a_failing_tool_the_servers(self):
        def call(name, arguments):
            if name == "rpc":
                raise RpcError(-32602, "bad arguments")
            raise ValueError("tool bug")

        no_version = json.dumps({"id": 3, "method": "tools/call"}).encode()
        oversized = request({"name": "x" * 5000}, 6)  # ends the loop: the line after it is never read as a request
        with self.assertLogs("infra.mcp_stdio", "ERROR") as logs:
            answers = replies([b"{bad", request([1], 2), request([], 8), no_version, request({"name": "rpc"}, 4),
                               request({"name": "x"}, 5), oversized, request({"name": "x"}, 7)], call)
        invalid = {"code": -32600, "message": "Invalid request"}
        self.assertEqual(answers, [{"jsonrpc": "2.0", "id": None, "error": invalid},
                                   {"jsonrpc": "2.0", "id": 2, "error": invalid},
                                   {"jsonrpc": "2.0", "id": 8, "error": invalid},
                                   {"jsonrpc": "2.0", "id": None, "error": invalid},
                                   {"jsonrpc": "2.0", "id": 4, "error": {"code": -32602, "message": "bad arguments"}},
                                   {"jsonrpc": "2.0", "id": 5, "error": {"code": -32603, "message": "Internal error"}}])
        self.assertIn("tool bug", logs.output[0])
