"""The entries of sessions.coding_log cut into segments, and what the model is given of one."""
import datetime
import json
import re

IDLE = 15 * 60
LONG = 90 * 60
SMALL_SPAN, SMALL_ENTRIES = 3 * 60, 10
WORKER_SPAN = 15 * 60
WORKTREE = re.compile(r"/\.claude/worktrees/.*$")
LIMIT = 24000  # most characters of a digest as JSON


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
            if index + 1 < len(pieces) and _day(pieces[index + 1]["entries"][0]["at"]) == _day(entries[0]["at"]):
                carried = entries
            continue
        kept.append({**piece, "entries": entries})
    return kept


def _away(start, end, runs):
    afk = sum(max(0, min(b, end) - max(a, start)) for a, b, status in runs if status == "afk")
    return end > start and afk * 2 > end - start


def _segment(kind, agent, key, cwd, entries, closed, cut, runs, sessions=1):
    start, end = entries[0]["at"], entries[-1]["at"]
    return {"kind": kind, "agent": agent, "session_key": key, "project": project(cwd), "cwd": cwd, "start": start,
            "end": end, "closed": closed, "cut": cut, "sessions": sessions, "entries": entries,
            "away": _away(start, end, runs), "sources": [e["id"] for e in entries]}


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


def share(lengths, most):
    """The length to which texts of these lengths are cut to be at most most together: the short ones stay whole."""
    for n, length in enumerate(sorted(lengths)):
        each = most // (len(lengths) - n)
        if length > each:
            return each
        most -= length
    return max(lengths, default=0)


def digest(segment, limit=LIMIT):
    """The last answer of each session in the segment, with its last test run; None when none answered."""
    answers = {}
    for entry in segment["entries"]:
        told = answers.setdefault(entry["session"], {"text": ""})
        if entry["tag"] == "check":
            told["last_check"] = entry["text"]
        elif entry["tag"] == "agent" and entry["role"] == "stop":
            told["text"] = entry["text"]
    answers = [told for told in answers.values() if told["text"]]
    if not answers:
        return None
    iso = lambda at: datetime.datetime.fromtimestamp(at).isoformat(timespec="minutes")  # noqa: E731
    made = {"kind": segment["kind"], "agent": segment["agent"], "project": segment["project"],
            "start": iso(segment["start"]), "end": iso(segment["end"]),
            "answers": [{**told, "text": ""} for told in answers]}
    most = share([len(told["text"]) for told in answers], limit - len(_dump(made)))
    return {**made, "answers": [{**told, "text": told["text"][:most]} for told in answers]}


def unanswered(segment):
    """Whether the user's last words in it have no answer yet."""
    said = [entry["role"] for entry in segment["entries"] if entry["role"] in ("prompt_submit", "stop")]
    return bool(said) and said[-1] == "prompt_submit"
