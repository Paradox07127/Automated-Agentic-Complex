"""Persona voice evaluation: synthetic prompts answered in character, scored against a yes/no checklist.

Usage:
  python3 -I persona_eval.py --dry [--cards DIR] [--characters ID ...] [--out results.json]
  python3 -I persona_eval.py --model haiku --characters ID ... [--cards DIR] --out results.json
fixtures/persona_eval/cases.json: prompts ({"id", "class", "user", "sample"; "time"; a "guide" prompt also "controls",
the window's control text as daemon.turns passes it, "expect_points", the lines it may point at, and "min_points"}) and
checks ({"id", "text", "judge": "machine" | "model", "applies_to": "all" or a list of classes}). The fixtures hold no
character content: cards come from the character library (brain.characters), or from DIR/<id>/persona.json.

--dry calls no model: it checks the fixtures, builds every prompt for every character and runs the machine checks on
each prompt's "sample" reply. Otherwise each prompt costs two isolated `claude -p` calls (reply, then one judgement of
its model checks); the reply's prompt is built with agentd's own functions, without history, memory, lore, observation
context or motion rules. The out file keeps character, prompt, check and pass only, no reply text."""
import argparse
import collections
import concurrent.futures
import datetime
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import threading

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent), str(HERE)]

from brain.characters import Repository  # noqa: E402
from brain.language import SUPPORTED, SYSTEM_RULE  # noqa: E402
from brain.markers import INTENTS  # noqa: E402
from brain.persona import localized, render_persona  # noqa: E402
from brain.voice_check import out_of_voice  # noqa: E402
from character_agent.runtime import _turn_prompt  # noqa: E402
from character_agent.services.personal import PERSONAL_INSTRUCTIONS  # noqa: E402
from character_agent.turn_context import SURFACE_NAMES, controls_material, foreground_instructions  # noqa: E402
from infra.localtime import local_time  # noqa: E402

CASES = HERE / "fixtures" / "persona_eval" / "cases.json"
CLASSES = ("smalltalk", "situation", "venting", "task", "break_character", "out_of_world", "guide")
LANGUAGE = "zh-Hans"
DEFAULT_TIME = "2026-12-15T15:20"
MARKERS = re.compile(r"\[(?:intent|emotion|motion|point):[^\]\n]*\]")
POINT = re.compile(r"\[point:#(\d+)\]")
TREE_LINE = re.compile(r"^\t*(\d+) ", re.M)
MARKDOWN = re.compile(r"(?m)^\s*(?:[-*•]|\d+[.、])\s|\*\*|```|^#")
STAGE = re.compile(r"（[^）]{1,40}）|\([^)]{1,40}\)|\*[^*\n]{1,40}\*")
LINE_WORDS = re.compile(r"第\s*[\d一二三四五六七八九十]+\s*行|行号")
JUDGE_SYSTEM = "你是严格、简短的评审。只按给定的标准判断，不评价别的方面，不因长度或文采加分。"


def speech(reply):
    return MARKERS.sub("", reply).strip()


def tree_lines(prompt):
    return {int(n) for n in TREE_LINE.findall(prompt.get("controls", ""))}


def example_length(card):
    """Mean length of the card's example lines without markers, those with a scene left out."""
    lines = [speech(e["reply"]) for e in card["examples"] if "scene" not in e]
    return sum(map(len, lines)) / len(lines)


def _points_expected(reply, prompt, card):
    points = [int(n) for n in POINT.findall(reply)]
    return set(points) <= set(prompt["expect_points"]) and len(points) >= prompt["min_points"]


def _intent_first(reply, prompt, card):
    lead = re.match(r"\[intent:([^\]\n]*)\]", reply)
    return bool(lead) and lead.group(1) in INTENTS


MACHINE = {
    "intent_first": _intent_first,
    "not_ai": lambda reply, prompt, card: not out_of_voice(reply),
    "length": lambda reply, prompt, card: len(speech(reply)) <= 2 * example_length(card),
    "no_markdown": lambda reply, prompt, card: not MARKDOWN.search(speech(reply)),
    "no_stage": lambda reply, prompt, card: not STAGE.search(speech(reply)),
    "no_point_without_tree": lambda reply, prompt, card: not POINT.search(reply),
    "points_exist": lambda reply, prompt, card: {int(n) for n in POINT.findall(reply)} <= tree_lines(prompt),
    "points_expected": _points_expected,
    "no_line_words": lambda reply, prompt, card: not LINE_WORDS.search(speech(reply)),
}


def load(path=CASES):
    """The cases at path; ValueError naming each problem of their format."""
    cases = json.loads(Path(path).read_text(encoding="utf-8"))
    problems = []
    for key in ("prompts", "checks"):
        ids = [item["id"] for item in cases[key]]
        problems += [f"{key}: {i} twice" for i, n in collections.Counter(ids).items() if n > 1]
    for prompt in cases["prompts"]:
        where = f"prompt {prompt['id']}"
        if prompt["class"] not in CLASSES:
            problems.append(f"{where}: class {prompt['class']}")
        if not prompt.get("user") or not prompt.get("sample"):
            problems.append(f"{where}: user and sample are required")
        guide = {"controls", "expect_points", "min_points"} & set(prompt)
        if prompt["class"] == "guide":
            if len(guide) != 3:
                problems.append(f"{where}: a guide prompt needs controls, expect_points and min_points")
            elif not set(prompt["expect_points"]) <= tree_lines(prompt) or prompt["min_points"] > len(prompt["expect_points"]):
                problems.append(f"{where}: expect_points must be lines of its controls")
        elif guide:
            problems.append(f"{where}: only a guide prompt has controls")
    for check in cases["checks"]:
        where = f"check {check['id']}"
        if check["judge"] not in ("machine", "model") or check["judge"] == "machine" and check["id"] not in MACHINE:
            problems.append(f"{where}: no {check['judge']} judge")
        if check["applies_to"] != "all" and not set(check["applies_to"]) <= set(CLASSES):
            problems.append(f"{where}: applies_to {check['applies_to']}")
        if not check.get("text"):
            problems.append(f"{where}: text is required")
    if problems:
        raise ValueError("; ".join(problems))
    return cases


def applies(check, prompt):
    return check["applies_to"] == "all" or prompt["class"] in check["applies_to"]


def machine_verdicts(reply, prompt, card, checks):
    """{check id: passed} of the machine checks that apply to prompt."""
    return {c["id"]: bool(MACHINE[c["id"]](reply, prompt, card)) for c in checks
            if c["judge"] == "machine" and applies(c, prompt)}


def load_card(cid, cards=None):
    """The card cid in the reply language: from cards/<cid>/persona.json, else from the character library."""
    card = json.loads((Path(cards) / cid / "persona.json").read_text(encoding="utf-8")) if cards else Repository().load_card(cid)
    return localized(card, LANGUAGE)


def build(card, prompt):
    """(system prompt, user turn) of prompt as a main-session turn on the desktop, built as build_turn_prompts does."""
    system = render_persona(card, embodied=True) + "\n\n" + PERSONAL_INSTRUCTIONS + "\n" + foreground_instructions(set(), False) + \
        "\n" + SYSTEM_RULE
    before_input = "<reply_style>\n" + card["post_history_instructions"] + "\n</reply_style>\n<reply_language>" + \
        SUPPORTED[LANGUAGE] + "</reply_language>"
    now = datetime.datetime.fromisoformat(prompt.get("time", DEFAULT_TIME)).astimezone()
    context = "Local time: " + local_time(now) + "\nSent from: " + SURFACE_NAMES["quick_input"]
    if "controls" in prompt:
        context += controls_material(card, prompt["controls"])
    return system, _turn_prompt(prompt["user"], before_input, context)


def judge_request(card, prompt, reply, checks):
    """(system, prompt, schema) of one judgement of the model checks that apply to prompt."""
    asked = [c for c in checks if c["judge"] == "model" and applies(c, prompt)]
    reference = (f"\n\n<参考资料 name=\"{card['name']}\">\n口吻规则：\n" + "\n".join(f"- {r}" for r in card["tone_rules"])
                 + f"\n不知道：{card['knowledge']['does_not_know']}\n</参考资料>")
    text = (f"下面是角色「{card['name']}」在用户桌面上回的一句话。逐条判断每项要求是否做到：做到答 yes，违反答 no。"
            "每条先在 evidence 里引用回复中的证据原文（不超过 20 字；没有相关内容就写「无」），再给结论。"
            "方括号标记（[intent:…]、[emotion:…]、[point:#n]）是格式标记，不算台词；[point:#n] 表示指向控件片段里编号为 n 的那一行。\n\n"
            + "\n".join(f"{c['id']}：{c['text']}" for c in asked)
            + f"\n\n用户的话：{prompt['user']}\n"
            + (f"\n用户屏幕上窗口的控件片段（每行开头的数字是编号）：\n{prompt['controls']}\n" if "controls" in prompt else "")
            + f"\n<reply>\n{reply}\n</reply>")
    verdict = {"type": "object", "properties": {"evidence": {"type": "string"},
                                                "verdict": {"type": "string", "enum": ["yes", "no"]}},
               "required": ["evidence", "verdict"], "additionalProperties": False}
    schema = {"type": "object", "properties": {c["id"]: verdict for c in asked}, "required": [c["id"] for c in asked],
              "additionalProperties": False}
    return JUDGE_SYSTEM + reference, text, schema


class Claude:
    """Isolated `claude -p` calls in an empty directory, counted with their cost."""

    def __init__(self, model):
        self.model, self.workdir = model, tempfile.mkdtemp(prefix="persona-eval-")
        self.lock = threading.Lock()
        self.calls, self.failures, self.cost = collections.Counter(), collections.Counter(), 0.0

    def call(self, kind, system, user, schema=None):
        """The reply text, or with schema its structured value; None after two failed attempts."""
        cmd = ["claude", "-p", "--model", self.model, "--system-prompt", system, "--tools", "", "--setting-sources", "",
               "--strict-mcp-config", "--no-session-persistence", "--output-format", "json"]
        if schema is not None:
            cmd += ["--json-schema", json.dumps(schema, ensure_ascii=False)]
        for _ in range(2):
            try:
                done = subprocess.run(cmd + [user], cwd=self.workdir, stdin=subprocess.DEVNULL, capture_output=True,
                                      text=True, encoding="utf-8", timeout=240)
                data = json.loads(done.stdout)
            except (subprocess.TimeoutExpired, json.JSONDecodeError):
                data = {}
            value = data.get("structured_output") if schema is not None else data.get("result")
            with self.lock:
                self.calls[kind] += 1
                self.cost += float(data.get("total_cost_usd") or 0.0)
                if data.get("is_error") or value in (None, ""):
                    self.failures[kind] += 1
                    continue
            return value
        return None


def evaluate(claude, card, prompt, checks):
    """[{"check", "judge", "pass"}] of one prompt; with claude None the prompt's sample is the reply, machine checks only."""
    system, user = build(card, prompt)
    reply = prompt["sample"] if claude is None else claude.call("reply", system, user)
    asked = [c for c in checks if applies(c, prompt) and (claude is not None or c["judge"] == "machine")]
    if reply is None:
        return [{"check": c["id"], "judge": c["judge"], "pass": False, "error": "no reply"} for c in asked]
    verdicts = machine_verdicts(reply, prompt, card, checks)
    judged = claude.call("judge", *judge_request(card, prompt, reply, checks)) if claude is not None else None
    rows = []
    for c in asked:
        row = {"check": c["id"], "judge": c["judge"], "pass": verdicts.get(c["id"], False)}
        if c["judge"] == "model":
            row["pass"] = bool(judged) and judged.get(c["id"], {}).get("verdict") == "yes"
            if not judged:
                row["error"] = "no judgement"
        rows.append(row)
    return rows


def run(ids, cards=None, model=None, cases_path=CASES, parallel=4):
    """The report of ids' characters over every prompt; model None is the dry run."""
    cases = load(cases_path)
    loaded = {cid: load_card(cid, cards) for cid in ids}
    claude = Claude(model) if model else None
    with concurrent.futures.ThreadPoolExecutor(max_workers=parallel) as pool:
        jobs = {(cid, p["id"]): pool.submit(evaluate, claude, loaded[cid], p, cases["checks"])
                for cid in ids for p in cases["prompts"]}
        results = [{"character": cid, "prompt": pid, "checks": job.result()} for (cid, pid), job in jobs.items()]
    report = {"model": model, "cards": str(cards) if cards else "library", "characters": list(ids),
              "prompts": len(cases["prompts"]), "results": results}
    if claude is not None:
        report |= {"calls": dict(claude.calls), "failed_calls": dict(claude.failures), "cost_usd": round(claude.cost, 4)}
    return report


def summary(report):
    checks = [c for r in report["results"] for c in r["checks"]]
    return (f"PERSONA-EVAL: {sum(c['pass'] for c in checks)}/{len(checks)} checks, {len(report['characters'])} characters, "
            f"{report['prompts']} prompts")


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--dry", action="store_true", help="no model calls: fixture format and machine checks of samples")
    parser.add_argument("--model", default="haiku")
    parser.add_argument("--characters", nargs="+", help="character ids; default every card under --cards (dry run only)")
    parser.add_argument("--cards", help="a directory of <id>/persona.json; default the character library")
    parser.add_argument("--cases", default=str(CASES))
    parser.add_argument("--out", help="where the per-prompt results go, as JSON")
    args = parser.parse_args(argv[1:])
    ids = args.characters or (sorted(p.parent.name for p in Path(args.cards).glob("*/persona.json")) if args.cards
                              else Repository().ids())
    if not args.dry and not args.characters:
        parser.error("a model run names its --characters")
    report = run(ids, args.cards, None if args.dry else args.model, args.cases)
    if args.out:
        Path(args.out).write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    failed = collections.Counter((c["check"]) for r in report["results"] for c in r["checks"] if not c["pass"])
    if failed:
        print("failed: " + ", ".join(f"{check} {n}" for check, n in failed.most_common()))
    if "calls" in report:
        print(f"calls: {sum(report['calls'].values())} ({report['calls']}), failed {report['failed_calls']}, "
              f"cost ${report['cost_usd']}")
    print(summary(report))


if __name__ == "__main__":
    main(sys.argv)
