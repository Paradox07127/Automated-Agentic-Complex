import json
import logging
import threading

LOG = logging.getLogger(__name__)


class RpcError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code, self.message = code, message


class Later:
    def __init__(self, answer):
        self.answer = answer


def schema(properties=None, required=()):
    return {"type": "object", "properties": properties or {}, "required": list(required), "additionalProperties": False}


def _negotiated_version(params):
    # Not at module level: mcp_types imports pydantic, which slows agentd's start.
    from mcp_types.version import HANDSHAKE_PROTOCOL_VERSIONS, LATEST_HANDSHAKE_VERSION
    requested = params.get("protocolVersion")
    return requested if requested in HANDSHAKE_PROTOCOL_VERSIONS else LATEST_HANDSHAKE_VERSION


def initialized(name, params):
    """The answer to an initialize request with these params."""
    return {"protocolVersion": _negotiated_version(params), "capabilities": {"tools": {}},
            "serverInfo": {"name": name, "version": "1"}}


def serve_stdio(source, output, name, tools, call, max_request, on_initialize=lambda params: None):
    """call(name, arguments) of tools/call returns the result or a Later, and answers an unknown tool itself."""
    lock = threading.Lock()

    def handle(method, params):
        if method == "initialize":
            on_initialize(params)
            return initialized(name, params)
        if method == "ping":
            return {}
        if method == "tools/list":
            return {"tools": tools}
        if method == "tools/call":
            return call(params.get("name"), params.get("arguments", {}))
        raise RpcError(-32601, "Method not found")

    def write(request_id, error, result):
        response = {"jsonrpc": "2.0", "id": request_id, **({"error": error} if error else {"result": result})}
        with lock:
            output.write(json.dumps(response, ensure_ascii=False) + "\n")
            output.flush()

    def answer(request_id, method, run):
        error, result = None, None
        try:
            result = run()
        except RpcError as exc:
            error = {"code": exc.code, "message": exc.message}
        except Exception:
            LOG.exception("mcp request %s failed", method)
            error = {"code": -32603, "message": "Internal error"}
        if isinstance(result, Later):
            threading.Thread(target=answer, args=(request_id, method, result.answer), daemon=True).start()
        else:
            write(request_id, error, result)

    while True:
        line = source.readline(max_request + 1)
        if not line or len(line) > max_request or not line.endswith(b"\n"):
            return  # refuse an oversized or truncated frame rather than accepting its tail as another request
        request_id = None
        try:
            message = json.loads(line)
            if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
                raise ValueError("invalid request")
            request_id = message.get("id")
            method = message.get("method")
            params = message.get("params") or {}
            if request_id is None:
                continue
            if not isinstance(params, dict):
                raise ValueError("params is not an object")
        except ValueError:
            write(request_id, {"code": -32600, "message": "Invalid request"}, None)
        else:
            answer(request_id, method, lambda: handle(method, params))
