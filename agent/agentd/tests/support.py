"""Shared test support: puts agentd on sys.path, builds the package files of the development library
($AGENTD_DEV_CATALOG) from their sources and sends JSON requests to a test case's live server."""
import filecmp
import http.client
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character_library import SUFFIX, container  # noqa: E402
from traces.trace_format import validate_event  # noqa: E402

UI = "ui-token"
# A ProactiveLog that keeps nothing, for the thoughts, signals and proactive lines a test builds without a store.
NO_LOG = SimpleNamespace(recent=lambda kind, count: [], thoughts_from=lambda prefix: [],
                         said=lambda *_: None, ignore=lambda *_: None)
NO_SESSIONS = lambda: {"sessions": [], "outcomes": []}  # noqa: E731  a Registry.snapshot() with nothing in it
NO_SEMANTIC = SimpleNamespace(reply=lambda: None)  # a SemanticService whose reply language is the harness's
# The development library: sources/<id>/ is each package's tree, packages/ the files built from them.
DEV_LIBRARY = Path(__file__).resolve().parent / "fixtures" / "characters"


def pack(root, output=None):
    """The package file of the tree at root, written by container.write beside it unless output is given; returns its path."""
    root = Path(root)
    output = Path(output) if output is not None else root.with_name(root.name + SUFFIX)
    container.write(output, {path.relative_to(root).as_posix(): path for path in root.rglob("*") if path.is_file()})
    return output


def build_dev_library():
    """Write packages/<id>/<version>.acchar of each source tree the catalog names; a file with the same bytes
    stays, so test processes running at once leave the others' readers alone. The packages are committed: the
    Electron tests and artifact smoke read them without running this, so commit them again after a source edit."""
    for entry in json.loads((DEV_LIBRARY / "current.json").read_text(encoding="utf-8"))["characters"]:
        output = DEV_LIBRARY / entry["package"]
        output.parent.mkdir(parents=True, exist_ok=True)
        fd, temporary = tempfile.mkstemp(prefix=".build-", suffix=".tmp", dir=output.parent)
        os.close(fd)
        try:
            pack(DEV_LIBRARY / "sources" / entry["id"], temporary)
            if not output.exists() or not filecmp.cmp(temporary, output, shallow=False):
                os.replace(temporary, output)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)


build_dev_library()


def dev_character(character=None):
    """Mouth's persona= and lore= for character in the development library (None: its default character)."""
    from brain.characters import Repository
    repository = Repository()
    character = repository.default() if character is None else character
    return dict(persona=repository.card_file(character), lore=repository.lore_file(character))


def enable_plugins(case, *ids):
    from unittest.mock import patch
    from infra import plugins
    enabled = patch.dict(plugins.resolved, dict.fromkeys(ids or plugins.DEFAULTS, True))
    enabled.start()
    case.addCleanup(enabled.stop)


def saved_config(directory, **settings):
    """The agentd arguments of a config.json in directory that holds these settings (protocol/settings keys)."""
    path = Path(directory) / "config.json"
    path.write_text(json.dumps(settings), encoding="utf-8")
    return ["--privacy-config", str(path)]


def serve_in_thread(server):
    """Starts server.serve_forever on a daemon thread and returns the thread; the short poll lets shutdown() return at once."""
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    return thread


HANG = 60.0  # s: a bound only a hang reaches; waits for work that ends on its own use it, not a guess of how long the work takes


def wait_for(predicate, timeout=5.0, step=0.02):
    """The last truthy predicate() within timeout seconds (checked once more at the deadline), else False."""
    deadline = time.monotonic() + timeout
    while True:
        value = predicate()
        if value:
            return value
        if time.monotonic() >= deadline:
            return False
        time.sleep(step)


def until(case, predicate, timeout=5.0, message="condition not met"):
    """wait_for that fails the test case when the predicate never holds; the truthy value."""
    value = wait_for(predicate, timeout)
    if not value:
        case.fail(message)
    return value


def deny_blacklist(path):
    """path, holding the default blacklist.json in deny mode unless a file is there, for fixtures that observe
    ordinary windows."""
    from observation.blacklist import DEFAULTS
    if not path.exists():
        path.write_text(json.dumps({**DEFAULTS, "mode": "deny"}), encoding="utf-8")
    return path


def add_episode(episodes, start, end, title, description="", projects=(), requires=(), apps=(), hosts=(), titles=(),
                run_id=None):
    """An episode row as the memory pipeline commits one (version 3); its id. projects: {"subject", ...} each, a thread
    of the row with requires."""
    from personal.episodes import _body
    threads = [{**p, "requires": sorted(requires), "scope_ids": [], "topic": p["subject"], "session": p["subject"],
                "status": "unknown", "progress": p.get("outcome") or p.get("goal") or "", "blocked": False}
               for p in projects]
    dump = lambda value: json.dumps(list(value), ensure_ascii=False)  # noqa: E731
    row = {"start": start, "end": end, "title": title, "description": description, "threads": dump(threads),
           "open_questions": dump(q for p in projects for q in p.get("unresolved", [])), "apps": dump(apps),
           "hosts": dump(hosts), "created_at": episodes.clock(), "titles": dump(titles),
           "typed": int("typed_text" in requires), "presence": "unknown", "user_actions": "[]", "agent_actions": "[]",
           "version": 3, "run_id": run_id, "edited": 0}
    with episodes.lock:
        ident = episodes.db.execute(f"INSERT INTO episodes ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})",
                                    tuple(row.values())).lastrowid
        episodes.db.execute("INSERT INTO episodes_fts (rowid, body) VALUES (?, ?)",
                            (ident, _body(title, description, threads, [])))
        episodes.db.commit()
    return ident


def request(self, method, path, body=None, token=UI, timeout=5):
    """A TestCase method: needs self.server, an AgentdServer serving on 127.0.0.1."""
    conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=timeout)
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    raw = None if body is None else json.dumps(body).encode()
    conn.request(method, path, body=raw, headers=headers)
    response = conn.getresponse()
    data = json.loads(response.read() or b"null")
    conn.close()
    return response.status, data


def validate_stream(events):
    """Per-event errors plus the cross-event rules: unique event_id, seq rising per producer epoch,
    causation_id and parent_span_id pointing inside the stream."""
    errors, ids, spans, last_seq = [], set(), set(), {}
    good = []
    for i, e in enumerate(events):
        found = validate_event(e)
        errors += [f"line {i + 1}: {msg}" for msg in found]
        if not found:
            good.append((i, e))
            spans.add(e["span_id"])
    for i, e in good:
        if e["event_id"] in ids:
            errors.append(f"line {i + 1}: duplicate event_id {e['event_id']}")
        ids.add(e["event_id"])
        key = (e["producer"], e["producer_epoch"])
        if key in last_seq and e["seq"] <= last_seq[key]:
            errors.append(f"line {i + 1}: seq {e['seq']} of {key[0]}/{key[1]} is not above {last_seq[key]}")
        last_seq[key] = e["seq"]
        if e["causation_id"] is not None and e["causation_id"] not in ids:
            errors.append(f"line {i + 1}: causation_id {e['causation_id']} is not an earlier event")
        if e["parent_span_id"] is not None and e["parent_span_id"] not in spans:
            errors.append(f"line {i + 1}: parent_span_id {e['parent_span_id']} is no span in the stream")
    return errors
