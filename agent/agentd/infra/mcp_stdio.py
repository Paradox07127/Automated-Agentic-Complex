import json
import logging
import threading

LOG = logging.getLogger(__name__)


class RpcError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code, self.message = code, message


class Later:
    """What handle returns to answer a request from a thread of its own, while further requests are read."""
    def __init__(self, answer):
        self.answer = answer


def schema(properties=None, required=()):
    return {"type": "object", "properties": properties or {}, "required": list(required), "additionalProperties": False}


def negotiated_version(params):
    # Not at module level: mcp_types imports pydantic, which slows agentd's start.
    from mcp_types.version import HANDSHAKE_PROTOCOL_VERSIONS, LATEST_HANDSHAKE_VERSION
    requested = params.get("protocolVersion")
    return requested if requested in HANDSHAKE_PROTOCOL_VERSIONS else LATEST_HANDSHAKE_VERSION


def serve_stdio(source, output, handle, max_request):
    lock = threading.Lock()

    def write(request_id, error, result):
        response = {"jsonrpc": "2.0", "id": request_id, **({"error": error} if error else {"result": result})}
        with lock:
            output.write(json.dumps(response, ensure_ascii=False) + "\n")
            output.flush()

    def answer(request_id, method, call):
        error, result = None, None
        try:
            result = call()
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
                continue  # notifications get no reply
            if not isinstance(params, dict):
                raise ValueError("params is not an object")
        except ValueError:
            write(request_id, {"code": -32600, "message": "Invalid request"}, None)
        else:
            answer(request_id, method, lambda: handle(method, params))
