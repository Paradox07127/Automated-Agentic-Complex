"""Score which tool a chat model picks for sentences about work, with the product's own tool texts.

  python3 -I work_route_eval/run.py --i-accept-cost [--model haiku] [--only N,N] [--out FILE]

One `claude -p` call for each line of cases.jsonl (about 0.01 USD in all with Haiku), run in an empty folder without
tools, settings or a stored session. A case gives the sentence, the work listed in that turn, and what the pick must hold."""
import argparse
import json
from pathlib import Path
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1]))

from character_agent.services.focus_tool import FocusTurn  # noqa: E402
from character_agent.services.timed_tool import TimedTurn  # noqa: E402
from character_agent.services.work import WorkTurn  # noqa: E402
from character_agent.services.workspace import WorkspaceService  # noqa: E402

SYSTEM = ("You are a desktop companion in a chat with the user. Pick the one thing you do first for their message: call one tool, or "
          "answer in words without a tool (tool \"none\"). args holds the tool's arguments as its schema says. You only name the tool: the "
          "app calls it for you, and all of these work. Your tools:\n")
ANSWER = {"type": "object", "properties": {"tool": {"type": "string"}, "args": {"type": "object"}}, "required": ["tool", "args"],
          "additionalProperties": False}


def ask(model, system, prompt):
    """(the pick, its cost in USD)"""
    with tempfile.TemporaryDirectory() as empty:
        done = subprocess.run(["claude", "-p", "--model", model, "--system-prompt", system, "--tools", "", "--setting-sources", "",
                               "--strict-mcp-config", "--no-session-persistence", "--output-format", "json", "--json-schema",
                               json.dumps(ANSWER), prompt], cwd=empty, stdin=subprocess.DEVNULL, capture_output=True, encoding="utf-8")
    answer = json.loads(done.stdout)
    return answer.get("structured_output"), answer.get("total_cost_usd") or 0


def holds(pick, case):
    """Whether one of the case's picks is this one: its tool and every argument the case names; null: the argument is absent."""
    return pick is not None and any(pick["tool"] == want["tool"] and all(
        pick["args"].get(key) == value for key, value in want.items() if key != "tool") for want in case["picks"])


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--model", default="haiku")
    parser.add_argument("--only", help="line numbers of cases.jsonl, from 1")
    parser.add_argument("--out")
    parser.add_argument("--i-accept-cost", action="store_true", required=True)
    args = parser.parse_args()
    cases = [json.loads(line) for line in (HERE / "cases.jsonl").read_text(encoding="utf-8").splitlines()]
    chosen = [int(n) for n in args.only.split(",")] if args.only else range(1, len(cases) + 1)
    tools = [*TimedTurn.catalog(), *FocusTurn.tool_definitions(), *WorkTurn.tool_definitions(), *WorkspaceService.tool_definitions(None)]
    system, spent, right, rows = SYSTEM + json.dumps(tools, ensure_ascii=False), 0, 0, []
    for number in chosen:
        case = cases[number - 1]
        work = "Your work now (work_manage reads one, passes the user's words into it or stops it):\n" + "\n".join(case["work"]) + "\n\n" \
            if case["work"] else ""
        pick, cost = ask(args.model, system, work + "The user: " + case["said"])
        good = holds(pick, case)
        spent, right = spent + cost, right + good
        rows.append({"case": number, "said": case["said"], "right": good, "pick": pick})
        print("ok  " if good else "MISS", number, case["said"], json.dumps(pick, ensure_ascii=False)[:300], flush=True)
    print(f"{right} of {len(rows)} right, {len(rows)} calls, {spent:.4f} USD")
    if args.out:
        Path(args.out).write_text(json.dumps(rows, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
