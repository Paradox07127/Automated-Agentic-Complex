#!/usr/bin/env python3
"""Session-scoped MCP stdio facade for Companion native desktop control. Stdout is JSON-RPC only."""
import argparse
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra.mcp_stdio import serve_stdio
from tool_gateway.computer_use import (CALL_SECONDS, CONSEQUENCE, ComputerControlClient, ComputerControlConfig, ComputerUseError, MAX_REQUEST,
                                       TOOLS as SHARED, mcp_result)

JUDGE = ("Judge yourself what an act does in that app that cannot be taken back, whatever does it: a button, a key, a shortcut, a menu item, "
         "a row or an icon. When it would send something out to others, pay or order, delete or give something up, or give a person, an app "
         "or a site access, and the user did not ask for that, stop before it and say in your result what is left for them to do. Do not "
         "count on a card to ask them. ")


def for_dispatched(tool):
    """A shared desktop tool as an agent gets it that judges its own acts: nothing reads the consequence it would state."""
    given = tool["inputSchema"]
    return {**tool, "description": tool["description"].replace(CONSEQUENCE, JUDGE), "inputSchema": {
        **given, "properties": {name: what for name, what in given["properties"].items() if name not in ("consequence", "requested")},
        "required": [name for name in given["required"] if name != "consequence"]}}


TOOLS = [for_dispatched(tool) for tool in SHARED]


def serve(client, source=sys.stdin.buffer, output=sys.stdout):
    # Only these names and their schema's arguments: agentd's own methods and flags never come from the client.
    public = {t["name"]: t["inputSchema"]["properties"] for t in TOOLS}

    def call(name, arguments):
        try:
            if not isinstance(name, str) or name not in public or not isinstance(arguments, dict):
                raise ComputerUseError("invalid_arguments", "Unknown desktop tool or non-object arguments")
            if extra := sorted(set(arguments) - set(public[name])):
                raise ComputerUseError("invalid_arguments", "; ".join(f"{name} takes no {key}" for key in extra))
            return mcp_result(client.call(name, arguments, internal=name == "desktop_act"))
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
