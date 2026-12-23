"""Which way she helps with a window the turn holds as controls (explain, guide or act), judged on her first step only.

Usage, from agent/agentd/tests:
  python3 -I guide_mode_eval.py --dry --cards DIR --characters ID
  python3 -I guide_mode_eval.py --model haiku --cards DIR --characters ID [--out results.json]
DIR holds <id>/persona.json; without --cards the character library is read.
fixtures/guide_mode_eval/cases.json: synthetic windows ({name: the control text as daemon.turns passes it}) and user
lines ({"id", "class": explain | guide | act, "window", "user"; for an ambiguous line "accept", the classes it allows}).

--dry calls no model: it checks the fixtures and builds every prompt. Otherwise each case costs one isolated `claude -p`
call (so 24 per run): the main session's system prompt and turn prompt built with agentd's own functions, and the native
tools of a turn with screen reading and computer use on, served by this script (--serve) as an MCP server whose tools
run nothing; --max-turns 1 ends the call at her first tool call. Her choice: no tool and a [point:#n] marker is explain;
desktop_task's mode (act when not named), desktop_show or desktop_wait_user is guide; desktop_act is act; anything
else is other. Not part of the unit suites: it calls a model. The out file keeps case, choice and tool only."""
import argparse
import collections
import concurrent.futures
import datetime
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent), str(HERE)]

from brain.characters import Repository  # noqa: E402
from brain.language import SUPPORTED, SYSTEM_RULE  # noqa: E402
from brain.persona import localized, render_persona  # noqa: E402
from character_agent.runtime import _turn_prompt  # noqa: E402
from character_agent.services.personal import PERSONAL_INSTRUCTIONS  # noqa: E402
from character_agent.turn_context import SURFACE_NAMES, controls_material, foreground_instructions, ways_directive  # noqa: E402
from infra.localtime import local_time  # noqa: E402
from tool_gateway.computer_use import TASK_MODES  # noqa: E402
from tool_gateway.registry import native_definitions  # noqa: E402

CASES = HERE / "fixtures" / "guide_mode_eval" / "cases.json"
CLASSES = ("explain", "guide", "act")
LANGUAGE = "zh-Hans"
TIME = "2026-12-15T15:20"
SERVER = "agentic_complex"  # the claude kernel's own MCP server name, so the tools read as in a real turn
TOOLS = native_definitions(desktop=True, act=True, desktop_task=TASK_MODES)
OFFERED = {t["name"] for t in TOOLS}


def load(path=CASES):
    cases = json.loads(Path(path).read_text(encoding="utf-8"))
    problems = [f"case {i} twice" for i, n in collections.Counter(c["id"] for c in cases["cases"]).items() if n > 1]
    for case in cases["cases"]:
        accept = case.get("accept", [case["class"]])
        if case["class"] not in CLASSES or case["window"] not in cases["windows"] or not case.get("user") \
                or case["class"] not in accept or not set(accept) <= set(CLASSES):
            problems.append(f"case {case['id']}")
    if problems:
        raise ValueError("; ".join(problems))
    return cases


def build(card, controls, user):
    """(system prompt, turn prompt) of a typed main-session turn whose look read the window as controls."""
    system = render_persona(card, embodied=True) + "\n\n" + PERSONAL_INSTRUCTIONS + "\n" + foreground_instructions(OFFERED, False) + \
        "\n" + SYSTEM_RULE
    before_input = "<reply_style>\n" + card["post_history_instructions"] + "\n</reply_style>\n<reply_language>" + \
        SUPPORTED[LANGUAGE] + "</reply_language>"
    context = "Local time: " + local_time(datetime.datetime.fromisoformat(TIME).astimezone()) + "\nSent from: " + \
        SURFACE_NAMES["quick_input"] + controls_material(card, controls)
    return system, _turn_prompt(user, before_input, context, ways_directive(OFFERED))


def choice(events):
    """(explain | guide | act | other | none, the first tool's name) of one call's stream-json events."""
    text = []
    for event in events:
        for block in (event.get("message") or {}).get("content") or () if event.get("type") == "assistant" else ():
            if block.get("type") == "text":
                text.append(block.get("text", ""))
            elif block.get("type") == "tool_use":
                name = block.get("name", "").removeprefix(f"mcp__{SERVER}__")
                mode = (block.get("input") or {}).get("mode", "act") if name == "desktop_task" else None
                kind = mode if mode else "guide" if name in ("desktop_show", "desktop_wait_user") else \
                    "act" if name == "desktop_act" else "other"
                return kind, name
    return ("explain" if "[point:#" in "".join(text) else "none"), None


class Claude:
    """Isolated `claude -p` calls in an empty directory with this script's MCP server, counted with their cost."""

    def __init__(self, model):
        self.model, self.workdir = model, tempfile.mkdtemp(prefix="guide-mode-eval-")
        tools = Path(self.workdir) / "tools.json"
        tools.write_text(json.dumps([{"name": t["name"], "description": t["description"], "inputSchema": t["input_schema"]}
                                     for t in TOOLS], ensure_ascii=False), encoding="utf-8")
        self.mcp = json.dumps({"mcpServers": {SERVER: {"type": "stdio", "command": sys.executable,
                                                       "args": ["-I", str(Path(__file__).resolve()), "--serve", str(tools)]}}})
        self.lock = threading.Lock()
        self.calls, self.failures, self.cost = 0, 0, 0.0

    def call(self, system, prompt):
        """The call's stream-json events; None when it gave none."""
        cmd = ["claude", "-p", "--model", self.model, "--system-prompt", system, "--tools", "", "--setting-sources", "",
               "--strict-mcp-config", "--mcp-config", self.mcp, "--allowedTools", "mcp__" + SERVER, "--max-turns", "1",
               "--no-session-persistence", "--output-format", "stream-json", "--verbose", prompt]
        try:
            done = subprocess.run(cmd, cwd=self.workdir, stdin=subprocess.DEVNULL, capture_output=True, text=True,
                                  encoding="utf-8", timeout=240)
            events = [json.loads(line) for line in done.stdout.splitlines() if line.startswith("{")]
        except (subprocess.TimeoutExpired, json.JSONDecodeError):
            events = []
        result = next((e for e in events if e.get("type") == "result"), {})
        with self.lock:
            self.calls += 1
            self.cost += float(result.get("total_cost_usd") or 0.0)
            if not any(e.get("type") == "assistant" for e in events):
                self.failures += 1
                return None
        return events


def run(cid, cards=None, model=None, cases_path=CASES, parallel=4):
    cases = load(cases_path)
    card = json.loads((Path(cards) / cid / "persona.json").read_text(encoding="utf-8")) if cards else Repository().load_card(cid)
    card = localized(card, LANGUAGE)
    prompts = {c["id"]: build(card, cases["windows"][c["window"]], c["user"]) for c in cases["cases"]}
    if model is None:
        return {"model": None, "character": cid, "cases": len(prompts), "results": []}
    claude = Claude(model)
    with concurrent.futures.ThreadPoolExecutor(max_workers=parallel) as pool:
        jobs = {c["id"]: pool.submit(claude.call, *prompts[c["id"]]) for c in cases["cases"]}
    results = []
    for case in cases["cases"]:
        events = jobs[case["id"]].result()
        kind, tool = choice(events) if events is not None else ("failed", None)
        results.append({"case": case["id"], "class": case["class"], "choice": kind, "tool": tool,
                        "pass": kind in case.get("accept", [case["class"]])})
    return {"model": model, "character": cid, "cases": len(results), "results": results, "calls": claude.calls,
            "failed_calls": claude.failures, "cost_usd": round(claude.cost, 4)}


def summary(report):
    rows = report["results"]
    by = {k: [r for r in rows if r["class"] == k] for k in CLASSES}
    return "GUIDE-MODE-EVAL: " + f"{sum(r['pass'] for r in rows)}/{len(rows)}" + "".join(
        f", {k} {sum(r['pass'] for r in by[k])}/{len(by[k])}" for k in CLASSES) + \
        f", calls {report['calls']} (failed {report['failed_calls']}), cost ${report['cost_usd']}"


def serve(path):
    """A stdio MCP server of the tools at path; every call fails without running anything."""
    tools = json.loads(Path(path).read_text(encoding="utf-8"))
    for raw in sys.stdin:
        message = json.loads(raw)
        if "id" not in message:
            continue
        method, reply = message.get("method"), {"jsonrpc": "2.0", "id": message["id"]}
        if method == "initialize":
            reply["result"] = {"protocolVersion": message["params"]["protocolVersion"], "capabilities": {"tools": {}},
                               "serverInfo": {"name": SERVER, "version": "0"}}
        elif method == "tools/list":
            reply["result"] = {"tools": tools}
        elif method == "tools/call":
            reply["result"] = {"content": [{"type": "text", "text": "not run: evaluation"}], "isError": True}
        elif method == "ping":
            reply["result"] = {}
        else:
            reply["error"] = {"code": -32601, "message": "method not found"}
        sys.stdout.write(json.dumps(reply) + "\n")
        sys.stdout.flush()


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--dry", action="store_true", help="no model calls: fixture format and prompts")
    parser.add_argument("--model", default="haiku")
    parser.add_argument("--characters", nargs=1, required=False, help="the character id")
    parser.add_argument("--cards", help="a directory of <id>/persona.json; default the character library")
    parser.add_argument("--cases", default=str(CASES))
    parser.add_argument("--out", help="where the per-case results go, as JSON")
    parser.add_argument("--serve", help=argparse.SUPPRESS)
    args = parser.parse_args(argv[1:])
    if args.serve:
        return serve(args.serve)
    if not args.characters:
        parser.error("name the character with --characters")
    report = run(args.characters[0], args.cards, None if args.dry else args.model, args.cases)
    if args.out:
        Path(args.out).write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    if args.dry:
        print(f"GUIDE-MODE-EVAL: dry, {report['cases']} cases built")
        return
    for row in report["results"]:
        if not row["pass"]:
            print(f"wrong: {row['case']} ({row['class']}) chose {row['choice']}" + (f" via {row['tool']}" if row["tool"] else ""))
    print(summary(report))


if __name__ == "__main__":
    main(sys.argv)
