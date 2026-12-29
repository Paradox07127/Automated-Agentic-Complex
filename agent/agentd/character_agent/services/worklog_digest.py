"""The entries of sessions.coding_log cut into segments, and what the model is given of one."""
import datetime
import json
import re

IDLE = 15 * 60
LONG = 90 * 60
SMALL_SPAN, SMALL_ENTRIES = 3 * 60, 10
WORKER_SPAN = 15 * 60
WORKTREE = re.compile(r"/\.claude/worktrees/.*$")
AGENT_WORKTREE = re.compile(r"/\.claude/worktrees/agent-[0-9a-f]+(?:/|$)")
LIMIT = 24000  # most characters of a digest as JSON
PREVIOUS_TEXT = 200
TOOLS_KEPT = 20
CMD_CHARS = 3000  # of the plain commands together; checks, failures and edits have lines of their own
LOOK = re.compile(r"\s*(?:cat|sed -n|r?grep|rg|git (?:grep|show|log|diff|status|blame)|ls|head|tail|nl|find|wc|pwd|echo|sleep|wait-for)\b"
                  r"(?!.*(?:[^&\d]>| -delete\b))")  # a command that only reads
JOINED = re.compile(r"&&|;|\n")
DROP_ORDER = ("cmd", "edit", "fail", "check", "agent", "orchestrator", "user")
PROMPT_TAGS = ("user", "orchestrator")


def _dump(value):
    return json.dumps(value, ensure_ascii=False)


def _day(at):
    return datetime.date.fromtimestamp(at)


def _posix(cwd):
    return cwd.replace("\\", "/")


def _repo(cwd):
    return WORKTREE.sub("", _posix(cwd).rstrip("/"))


def project(cwd):
    """The repository name of cwd, or None."""
    return (_repo(cwd).rsplit("/", 1)[-1] or None) if cwd else None


def _small(entries):
    return (entries[-1]["at"] - entries[0]["at"] < SMALL_SPAN and len(entries) < SMALL_ENTRIES
            and not any(e["role"] == "prompt_submit" for e in entries))


def _pieces(rows, now, offstage):
    pieces, piece = [], []
    for entry in rows:
        if piece:
            first, last = piece[0], piece[-1]
            cut = ("end" if last["role"] == "session_end" else "idle" if entry["at"] - last["at"] >= IDLE
                   else "midnight" if _day(entry["at"]) != _day(first["at"])
                   else "length" if entry["at"] - first["at"] >= LONG and not offstage(entry["at"]) else None)
            if cut:
                pieces.append({"entries": piece, "closed": True, "cut": cut})
                piece = []
        piece.append(entry)
    cut = "end" if piece[-1]["role"] == "session_end" else "idle" if now - piece[-1]["at"] >= IDLE else None
    pieces.append({"entries": piece, "closed": cut is not None, "cut": cut})
    kept, carried = [], []
    for index, piece in enumerate(pieces):
        entries = carried + piece["entries"]
        carried = []
        if piece["closed"] and _small(entries):
            if piece["cut"] != "midnight" and index + 1 < len(pieces):
                carried = entries
            continue
        kept.append({**piece, "entries": entries})
    return kept


def _away(start, end, runs):
    afk = sum(max(0, min(b, end) - max(a, start)) for a, b, status in runs if status == "afk")
    return end > start and afk * 2 > end - start


def _segment(kind, agent, key, cwd, entries, closed, cut, runs, sessions=1):
    start, end = entries[0]["at"], entries[-1]["at"]
    prompts = sum(e["role"] == "prompt_submit" for e in entries)
    return {"kind": kind, "agent": agent, "session_key": key, "project": project(cwd), "cwd": cwd, "start": start,
            "end": end, "closed": closed, "cut": cut, "sessions": sessions, "entries": entries, "yours": prompts,
            "agent_events": len(entries) - prompts, "away": _away(start, end, runs),
            "sources": [e["id"] for e in entries]}


def segments(entries, attention_runs, now, offstage=lambda at: False):
    """offstage(at) must give the same answer for a time on every call, or stored segments are cut anew."""
    sessions = {}
    for entry in sorted(entries, key=lambda e: (e["at"], e["id"])):
        sessions.setdefault((entry["agent"], entry["session"]), []).append(entry)
    result, batches, going = [], {}, set()  # going: the batches a session at work may still join
    for (agent, key), rows in sessions.items():
        pieces = _pieces(rows, now, offstage)
        cwd = next((e["cwd"] for e in reversed(rows) if e["cwd"]), None)
        finished = rows[-1]["role"] == "session_end" or now - rows[-1]["at"] >= IDLE
        if rows[-1]["at"] - rows[0]["at"] < WORKER_SPAN and sum(e["role"] == "prompt_submit" for e in rows) == 1:
            hour = datetime.datetime.fromtimestamp(rows[0]["at"]).replace(minute=0, second=0, microsecond=0)
            batch = _repo(cwd) if cwd else "", hour
            if finished:
                batches.setdefault(batch, []).append((agent, cwd, rows))
                continue
            going.add(batch)
        result += [_segment("agent_session", agent, key, cwd, p["entries"], p["closed"], p["cut"], attention_runs)
                   for p in pieces]
    for (repo, hour), members in batches.items():
        rows = sorted((e for _, _, entries in members for e in entries), key=lambda e: (e["at"], e["id"]))
        agents = {agent for agent, *_ in members}
        closed = now >= (hour + datetime.timedelta(hours=1)).timestamp() and (repo, hour) not in going
        if closed and len(members) == 1:
            # As its own session: going on later, it keeps this segment and is not told twice.
            [(agent, cwd, entries)] = members
            result += [_segment("agent_session", agent, entries[0]["session"], cwd, p["entries"], p["closed"], p["cut"], attention_runs)
                       for p in _pieces(entries, now, offstage)]
            continue
        result.append(_segment("worker_batch", agents.pop() if len(agents) == 1 else None,
                               f"{repo}@{hour:%Y-%m-%dT%H}", members[0][1], rows, closed, "end" if closed else None,
                               attention_runs, sessions=len(members)))
    return sorted(result, key=lambda s: (s["start"], s["session_key"]))


def _kept(lines):
    """Without the earlier edits of a file edited again."""
    kept, edited = [], set()
    for line in reversed(lines):
        if line["tag"] == "edit":
            if line["text"] in edited:
                continue
            edited.add(line["text"])
        kept.append(line)
    return kept[::-1]


def _commands(lines):
    """lines with at most CMD_CHARS of plain commands: those that only read go first, then the oldest."""
    commands = [line for line in lines if line["tag"] == "cmd"]
    size, dropped = sum(len(line["text"]) for line in commands), set()
    for line in sorted(commands, key=lambda line: not all(LOOK.match(part) for part in JOINED.split(line["text"]) if part.strip())):
        if size <= CMD_CHARS:
            break
        size -= len(line["text"])
        dropped.add(id(line))
    return [line for line in lines if id(line) not in dropped]


def _fit(made, limit):
    lines = made["lines"]
    first = next((line for line in lines if line["tag"] in PROMPT_TAGS), None)
    order = [line for tag in DROP_ORDER for line in lines if line["tag"] == tag and line is not first]
    order += [first] if first is not None else []
    size, dropped = len(_dump(made)), set()
    for line in order:
        if size <= limit:
            break
        size -= len(_dump(line)) + 2  # the ", " after it
        dropped.add(id(line))
    return {**made, "lines": [line for line in lines if id(line) not in dropped]}


def _in_worktree(cwd):
    return bool(cwd) and bool(AGENT_WORKTREE.search(_posix(cwd)))


def digest(segment, previous, limit=LIMIT):
    lines, tools, subagents = [], {}, 0
    for entry in segment["entries"]:
        if entry["tool"]:
            tools[entry["tool"]] = tools.get(entry["tool"], 0) + 1
        subagents += entry["role"] == "subagent_stop"
        if entry["tag"] is not None:
            tag = "orchestrator" if entry["tag"] == "user" and _in_worktree(entry["cwd"]) else entry["tag"]
            lines.append({"tag": tag, "text": entry["text"]})
    if previous is not None:
        previous = {"title": previous["title"][:PREVIOUS_TEXT], "status": previous["status"],
                    "next_steps": [text[:PREVIOUS_TEXT] for text in previous["next_steps"]]}
    iso = lambda at: datetime.datetime.fromtimestamp(at).isoformat(timespec="minutes")  # noqa: E731
    return _fit({"kind": segment["kind"], "agent": segment["agent"], "project": segment["project"],
                 "start": iso(segment["start"]), "end": iso(segment["end"]), "away": segment["away"],
                 "sessions": segment["sessions"], "subagents": subagents,
                 "tools": dict(sorted(tools.items(), key=lambda kv: -kv[1])[:TOOLS_KEPT]),
                 "lines": _commands(_kept(lines)), "previous": previous}, limit)
