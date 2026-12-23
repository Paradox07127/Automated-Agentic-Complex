#!/usr/bin/env python3
"""Session-scoped MCP stdio facade for Companion native desktop control. Stdout is JSON-RPC only."""
import argparse
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra.mcp_stdio import serve_stdio
from tool_gateway.computer_use import (CALL_SECONDS, ComputerControlClient, ComputerControlConfig, ComputerUseError, MAX_REQUEST,
                                       TOOLS, mcp_result)


def serve(client, source=sys.stdin.buffer, output=sys.stdout):
    # Only these names and their schema's arguments: agentd's own methods and flags never come from the client.
    public = {t["name"]: t["inputSchema"]["properties"] for t in TOOLS}

    def call(name, arguments):
        try:
            if not isinstance(name, str) or name not in public or not isinstance(arguments, dict):
                raise ComputerUseError("invalid_arguments", "Unknown desktop tool or non-object arguments")
            if extra := sorted(set(arguments) - set(public[name])):
                raise ComputerUseError("invalid_arguments", "; ".join(f"{name} takes no {key}" for key in extra))
            return mcp_result(client.call(name, arguments))
        except ComputerUseError as e:
            return {"isError": True, "content": [{"type": "text", "text": json.dumps(
                {"error": {"code": e.code, "message": e.message}, "retryable": False}, ensure_ascii=False)}]}

    serve_stdio(source, output, "agentic-complex-desktop", TOOLS, call, MAX_REQUEST)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--socket", required=True)
    parser.add_argument("--session-id", required=True)
    parser.add_argument("--mode", choices=("read_only", "workspace_write"), default="read_only")
    args = parser.parse_args()
    client = ComputerControlClient(ComputerControlConfig(args.socket), args.session_id,
                                   allow_control=args.mode == "workspace_write", timeout=CALL_SECONDS)
    serve(client)


if __name__ == "__main__":
    main()
