"""Score which tool a chat model picks for sentences about work, with the product's own tool texts.

  python3 -I work_route_eval/run.py --i-accept-cost [--model haiku] [--only N,N] [--out FILE]
  python3 -I work_route_eval/run.py --i-accept-cost [--model haiku] --against REF

The first form asks once for each line of cases.jsonl (about 0.01 USD in all with Haiku) and shows every pick. The second asks
twice for each line of heldout.jsonl, with the tool texts of git REF and with those of this checkout, and says whether the new
ones are better, worse or cannot be told apart. It shows no sentence: a sentence someone has tuned on no longer tests anything.

Every ask is one `claude -p` call, run in an empty folder without tools, settings or a stored session. A case gives the
sentence, the work listed in that turn, and what the pick must hold."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import io
import json
from math import comb
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[3]
AGENTD = "agent/agentd"
CATALOG = """import json, sys
sys.path.insert(0, sys.argv[1])
from character_agent.services.focus_tool import FocusTurn
from character_agent.services.timed_tool import TimedTurn
from character_agent.services.work import WorkTurn
from character_agent.services.workspace import WorkspaceService
print(json.dumps([*TimedTurn.catalog(), *FocusTurn.tool_definitions(), *WorkTurn.tool_definitions(),
                  *WorkspaceService.tool_definitions(None)]))"""

SYSTEM = ("You are a desktop companion in a chat with the user. Pick the one thing you do first for their message: call one tool, or "
          "answer in words without a tool (tool \"none\"). args holds the tool's arguments as its schema says. You only name the tool: the "
          "app calls it for you, and all of these work. Your tools:\n")
ANSWER = {"type": "object", "properties": {"tool": {"type": "string"}, "args": {"type": "object"}}, "required": ["tool", "args"],
          "additionalProperties": False}


def system_of(agentd):
    """The system prompt with the tool texts of the agentd in this folder."""
    done = subprocess.run([sys.executable, "-I", "-c", CATALOG, str(agentd)], check=True, stdout=subprocess.PIPE, encoding="utf-8")
    return SYSTEM + json.dumps(json.loads(done.stdout), ensure_ascii=False)


def system_at(ref):
    """The same, of a git revision."""
    packed = subprocess.run(["git", "archive", ref, AGENTD], cwd=REPO, check=True, stdout=subprocess.PIPE).stdout
    with tempfile.TemporaryDirectory() as folder:
        with tarfile.open(fileobj=io.BytesIO(packed)) as files:
            files.extractall(folder, filter="data")
        return system_of(Path(folder, AGENTD))


def ask(model, system, case):
    """(the pick, its cost in USD)"""
    work = "Your work now (work_manage reads one, passes the user's words into it or stops it):\n" + "\n".join(case["work"]) + "\n\n" \
        if case["work"] else ""
    with tempfile.TemporaryDirectory() as empty:
        done = subprocess.run(["claude", "-p", "--model", model, "--system-prompt", system, "--tools", "", "--setting-sources", "",
                               "--strict-mcp-config", "--no-session-persistence", "--output-format", "json", "--json-schema",
                               json.dumps(ANSWER), work + "The user: " + case["said"]],
                              cwd=empty, stdin=subprocess.DEVNULL, capture_output=True, encoding="utf-8")
    answer = json.loads(done.stdout)
    # A call that never reached the model (not signed in, over the limit) is no wrong pick.
    if answer.get("is_error") and answer.get("subtype") == "success":
        raise RuntimeError(answer.get("result"))
    return answer.get("structured_output"), answer.get("total_cost_usd") or 0


def holds(pick, case):
    """Whether one of the case's picks is this one: its tool and every argument the case names; null: the argument is absent."""
    return pick is not None and any(pick["tool"] == want["tool"] and all(
        pick["args"].get(key) == value for key, value in want.items() if key != "tool") for want in case["picks"])


def verdict(gained, lost):
    """What the sentences that only one version got right say of the new one, and p of the exact two-sided McNemar test."""
    differ = gained + lost
    p = min(1, 2 * sum(comb(differ, k) for k in range(max(gained, lost), differ + 1)) / 2 ** differ)
    return ("cannot tell" if p >= .05 else "better" if gained > lost else "worse"), p


def read(name):
    return [json.loads(line) for line in (HERE / name).read_text(encoding="utf-8").splitlines()]


def compare(model, ref, pool):
    cases, versions = read("heldout.jsonl"), (system_at(ref), system_of(REPO / AGENTD))
    asks = [(system, case) for case in cases for system in versions]
    answers = list(pool.map(lambda one: ask(model, *one), asks))
    good = [holds(pick, case) for (pick, _), (_, case) in zip(answers, asks)]
    old, new = good[::2], good[1::2]
    gained, lost = sum(n > o for o, n in zip(old, new)), sum(n < o for o, n in zip(old, new))
    said, p = verdict(gained, lost)
    print(f"{ref}: {sum(old)} of {len(cases)} right, this checkout: {sum(new)}. Only the new one right: {gained}, only the old one: {lost}")
    print(f"New texts: {said} (p {p:.3f}), {len(asks)} calls, {sum(cost for _, cost in answers):.4f} USD")
    room = len(cases) - sum(old)
    if said == verdict(room, 0)[0] == "cannot tell":
        print(f"{ref} misses only {room}: with this model these sentences can show harm, not a gain")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--model", default="haiku")
    parser.add_argument("--only", help="line numbers of cases.jsonl, from 1")
    parser.add_argument("--out")
    parser.add_argument("--against", metavar="REF", help="compare with the tool texts of this git revision, on heldout.jsonl")
    parser.add_argument("--i-accept-cost", action="store_true", required=True)
    args = parser.parse_args()
    if args.against and (args.only or args.out):
        parser.error("--against shows no single sentence, so it takes neither --only nor --out")
    with ThreadPoolExecutor(8) as pool:
        if args.against:
            return compare(args.model, args.against, pool)
        cases = read("cases.jsonl")
        chosen = [int(n) for n in args.only.split(",")] if args.only else range(1, len(cases) + 1)
        system, spent, right, rows = system_of(REPO / AGENTD), 0, 0, []
        for number, (pick, cost) in zip(chosen, pool.map(lambda number: ask(args.model, system, cases[number - 1]), chosen)):
            case = cases[number - 1]
            good = holds(pick, case)
            spent, right = spent + cost, right + good
            rows.append({"case": number, "said": case["said"], "right": good, "pick": pick})
            print("ok  " if good else "MISS", number, case["said"], json.dumps(pick, ensure_ascii=False)[:300], flush=True)
    print(f"{right} of {len(rows)} right, {len(rows)} calls, {spent:.4f} USD")
    if args.out:
        Path(args.out).write_text(json.dumps(rows, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
