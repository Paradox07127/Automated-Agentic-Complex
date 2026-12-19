"""Shared stdio JSON-RPC 2.0 framing loop for MCP servers."""
import json
import logging

LOG = logging.getLogger(__name__)


class RpcError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code, self.message = code, message


def negotiated_version(params):
    """The MCP initialize answer: the client's version when supported, else the newest one this server speaks."""
    # Not at module level: mcp_types imports pydantic, which slows agentd's start.
    from mcp_types.version import HANDSHAKE_PROTOCOL_VERSIONS, LATEST_HANDSHAKE_VERSION
    requested = params.get("protocolVersion")
    return requested if requested in HANDSHAKE_PROTOCOL_VERSIONS else LATEST_HANDSHAKE_VERSION


def serve_stdio(source, output, handle, max_request):
    """Read newline-delimited JSON-RPC 2.0 requests from `source`, call `handle(method, params)`, write replies."""
    while True:
        line = source.readline(max_request + 1)
        if not line or len(line) > max_request or not line.endswith(b"\n"):
            return  # refuse an oversized or truncated frame rather than accepting its tail as another request
        request_id, error, result = None, None, None
        try:
            message = json.loads(line)
            if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
                raise ValueError("invalid request")
            request_id = message.get("id")
            method = message.get("method")
            params = message.get("params") or {}
            if request_id is None:
                continue  # notifications get no reply
            if not isinstance(params, dict):
                raise ValueError("params is not an object")
        except ValueError:
            error = {"code": -32600, "message": "Invalid request"}
        else:
            try:
                result = handle(method, params)
            except RpcError as exc:
                error = {"code": exc.code, "message": exc.message}
            except Exception:
                LOG.exception("mcp request %s failed", method)
                error = {"code": -32603, "message": "Internal error"}
        response = {"jsonrpc": "2.0", "id": request_id, **({"error": error} if error else {"result": result})}
        output.write(json.dumps(response, ensure_ascii=False) + "\n")
        output.flush()
