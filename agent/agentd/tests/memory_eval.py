"""Replays a made-up memory store and user lines through the turn's own retrieval; no model, no network.

Usage: python3 -I memory_eval.py fixtures/memory_eval
cases.json: facts (key, text, kind, quiet), episodes (key, days_ago, title, description) and queries (text, the keys
expect lists must come back, the keys reject lists must not). A query's result is what one turn carries:
related_facts and the recalled episode.
"""
import datetime
import json
from pathlib import Path
import sys
import tempfile

sys.path[:0] = [str(Path(__file__).resolve().parents[1]), str(Path(__file__).resolve().parent)]

from character_agent.services.knowledge import KnowledgeService  # noqa: E402
from character_agent.turn_context import RECALLED_EPISODE_CHARS, RELATED_FACTS, RELATED_FACTS_CHARS  # noqa: E402
from infra.store import open_store  # noqa: E402
from personal.episodes import Episodes  # noqa: E402
from personal.memory import Memory  # noqa: E402
from support import add_episode  # noqa: E402

NOW = datetime.datetime(2026, 12, 15, 12, 0).timestamp()


def run(folder):
    """{"queries": [{"text", "missed", "wrong"}], "hits", "expected", "wrong"} for folder/cases.json."""
    cases = json.loads((Path(folder) / "cases.json").read_text(encoding="utf-8"))
    with tempfile.TemporaryDirectory() as tmp:
        db = open_store(Path(tmp) / "agentd.sqlite")
        try:
            return _replay(db, cases)
        finally:
            db.close()


def _replay(db, cases):
    memory, episodes = Memory(db, clock=lambda: NOW), Episodes(db, clock=lambda: NOW)
    keys = {}
    for fact in cases["facts"]:
        ident = memory.add(fact["text"], "asserted_by_user", kind=fact.get("kind", "fact"))
        if fact.get("quiet"):
            memory.set_mark(ident, "quiet", True)
        keys["memory", ident] = fact["key"]
    for episode in cases["episodes"]:
        start = NOW - episode["days_ago"] * 86400
        ident = add_episode(episodes, start, start + 1800, episode["title"], episode["description"])
        keys["episodes", str(ident)] = episode["key"]
    service = KnowledgeService(memory=memory, episodes=episodes, permitted=lambda source, row: True, clock=lambda: NOW)
    report = {"queries": [], "hits": 0, "expected": 0, "wrong": 0}
    for query in cases["queries"]:
        items = service.related_facts(query["text"], set(), limit=RELATED_FACTS, max_chars=RELATED_FACTS_CHARS)
        episode = service.recalled_episode(query["text"], max_chars=RECALLED_EPISODE_CHARS)
        got = {keys[item["source"], item["id"]] for item in items + ([episode] if episode else [])}
        missed, wrong = sorted(set(query["expect"]) - got), sorted(got & set(query["reject"]))
        report["queries"].append({"text": query["text"], "missed": missed, "wrong": wrong})
        report["hits"] += len(query["expect"]) - len(missed)
        report["expected"] += len(query["expect"])
        report["wrong"] += len(wrong)
    return report


def summary(report):
    return f"MEMORY-EVAL: {report['hits']}/{report['expected']} recalled, {report['wrong']} wrong, {len(report['queries'])} queries"


def main(argv):
    report = run(argv[1] if len(argv) > 1 else Path(__file__).parent / "fixtures" / "memory_eval")
    for query in report["queries"]:
        if query["missed"] or query["wrong"]:
            print(f"{query['text']}  missed={query['missed']}  wrong={query['wrong']}")
    print(summary(report))


if __name__ == "__main__":
    main(sys.argv)
