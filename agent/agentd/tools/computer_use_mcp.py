#!/usr/bin/env python3
"""Session-scoped MCP stdio facade for Companion native desktop control. Stdout is JSON-RPC only."""
import argparse
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra.mcp_stdio import RpcError, negotiated_version, serve_stdio
from tool_gateway.computer_use import ComputerControlClient, ComputerControlConfig, ComputerUseError, MAX_REQUEST, mcp_result
from tool_gateway.registry import REGISTRY


def serve(client, source=sys.stdin.buffer, output=sys.stdout):
    def handle(method, params):
        if method == "initialize":
            return {"protocolVersion": negotiated_version(params),
                    "capabilities": {"tools": {}}, "serverInfo": {"name": "agentic-complex-desktop", "version": "1"}}
        if method == "ping":
            return {}
        if method == "tools/list":
            return {"tools": REGISTRY.mcp_tools("own_session")}
        if method == "tools/call":
            name, arguments = params.get("name"), params.get("arguments", {})
            try:
                return mcp_result(client.call(name, arguments))
            except ComputerUseError as e:
                return {"isError": True, "content": [{"type": "text", "text": json.dumps(
                    {"error": {"code": e.code, "message": e.message}, "retryable": False}, ensure_ascii=False)}]}
        raise RpcError(-32601, "Method not found")

    serve_stdio(source, output, handle, MAX_REQUEST)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--socket", required=True)
    parser.add_argument("--session-id", required=True)
    parser.add_argument("--mode", choices=("read_only", "workspace_write"), default="read_only")
    args = parser.parse_args()
    client = ComputerControlClient(ComputerControlConfig(args.socket), args.session_id,
                                   allow_control=args.mode == "workspace_write", timeout=195)
    serve(client)


if __name__ == "__main__":
    main()
