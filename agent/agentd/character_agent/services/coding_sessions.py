"""The coding sessions the user runs in Claude Code and Codex themselves, for her to read. Her own are work_manage's."""
import functools

from character.thoughts import project
from daemon.named_sessions import session_state
from infra import plugins
from infra.localtime import local
from sessions import transcript, turn_result
from sessions.registry import APPS, own_app_wait
from sessions.titles import clean
from tool_gateway.registry import ToolSource, tool, tool_error

LISTED = 20
ROOM = 12000  # characters of steps in one answer
BRIEF_LIST = 2000  # characters per list, alongside the 5,000 for asked and said in a 12,000-character brief
DEFINITION = tool(
    "coding_sessions", "Read the sessions the user runs in Claude Code or Codex themselves. Without id: which there are, the last active first, "
    "with title, folder and state (stale: nothing new for a while; it may be stuck, or a long command runs). With id: the last turn and what was said "
    "and done in it, oldest step first; to read further back, give earlier as before. Read a session before you say what it does, why it "
    "stopped or why a test failed. The user answers in the original app. To the user, name a session by its title, "
    "not its id.",
    {"id": {"type": "string", "minLength": 1, "maxLength": 200, "description": "From the list or the turn's material."},
     "query": {"type": "string", "minLength": 1, "maxLength": 200, "description": "With id: only steps that hold these words, such as a test's "
               "name. Without id: only sessions whose title or folder does."},
     "before": {"type": "integer", "minimum": 0, "description": "The earlier of your last answer."}})


def coding_sessions(server):
    """{id: session} of those she may tell of, the last active first. since: None when nothing in it may be read yet."""
    if not server.external_session_activity_allowed():
        return {}
    manager = server.sessions
    own = {(s.target, s.native_id) for s in list(manager.sessions.values())} if manager is not None else set()
    kept, excluded = server.coding.sessions(server.character)
    live = {s["display_session"]: s for s in server.registry.snapshot()["sessions"]} if (signals := server._signals_open()) else {}
    names, titles = server.registry.titles(named=True), server.registry.titles()
    hidden, mask, logs = server._session_rules(), server.egress.observed, server.session_logs
    cards = {card["display_session"] for card in server.broker.pending()}
    found = {}
    for ident in kept | live:
        row, saved = live.get(ident), kept.get(ident, {})
        agent, session = ident.split(":", 1)
        if ident in excluded or (agent, session) in own or row and hidden(row):
            continue
        if saved and hidden({"source": agent, "session_id": session, "cwd": saved["cwd"], "title": saved["title"]}):
            continue
        closed = agent == "claude" and logs is not None and logs.knows_open
        state, since = session_state(row) if row else ("gone" if closed else "quiet", saved["at"])
        cwd = row and row["cwd"] or saved.get("cwd")
        title = names.get(ident) or logs is not None and signals and clean(mask(logs.title(agent, session) or "")) or saved.get("title") or titles.get(ident)
        found[ident] = {"agent": agent, "session": session, "cwd": cwd, "since": saved.get("since"), "live": row,
                        "at": max(saved.get("at", 0), row["observed_at"] if row else 0),
                        "title": title and mask(title), "folder": cwd and mask(project(cwd)), "state": state, "state_since": since,
                        "waiting_in": "desktop" if ident in cards else "app" if state in ("awaiting_approval", "awaiting_input") else None}
    return dict(sorted(found.items(), key=lambda item: -item[1]["at"]))


def work_source(server, ident):
    row = coding_sessions(server).get(ident)
    if row is None:
        raise ValueError("unknown_session")
    # While the live signals are held back, every session looks quiet.
    if row["state"] not in ("done", "error", "idle", "gone", "quiet") or not server._signals_open():
        raise ValueError("session_busy")
    return row


def _shared_log(server, row):
    spans = server.coding.spans(row["since"]) if row["since"] is not None else []
    path = transcript.find(row["agent"], row["session"]) if spans else None
    hidden = server._session_rules()
    excluded = functools.cache(lambda cwd: cwd is not None and hidden({"source": row["agent"], "session_id": row["session"], "cwd": cwd}))
    return path, spans, excluded


def turn_at(server, ident, until):
    row = coding_sessions(server).get(ident)
    if row is None:
        return None
    path, spans, excluded = _shared_log(server, row)
    if not path:
        return None
    try:
        return turn_result.last_turn(transcript.records(path, row["agent"], spans, excluded), row["cwd"], server.egress.observed, until=until)
    except OSError:
        return None  # the log went away, so she tells only what the stop said


def read_session(server, row, *, before=None, query=""):
    path, spans, excluded = _shared_log(server, row)
    if not path:
        return {"turn": None, "steps": [], "earlier": None, "unread": "no_log" if spans else "nothing_shared"}
    try:
        turn, steps, earlier = transcript.read(path, row["agent"], spans, cwd=row["cwd"], excluded=excluded, before=before, query=query, room=ROOM,
                                               mask=server.egress.observed)
    except OSError:  # its app put the log away meanwhile
        return {"turn": None, "steps": [], "earlier": None, "unread": "no_log"}
    return {"turn": turn, "steps": steps, "earlier": earlier, "unread": None if steps else "nothing_shared"}


def session_brief(server, ident):
    """(the words that start work from the session, whether they may still be told): what was shared may be taken back before they go."""
    row, floor = work_source(server, ident), server.coding.floor
    turn = read_session(server, row)["turn"]
    if turn is None:
        raise ValueError("source_unavailable")
    source = APPS[row["agent"]] + (f' — {row["title"]}' if row["title"] else "")
    # A tagged prompt stays out of the coding log when Claude Code sends it back through its hook.
    parts = [f"Continue from {source}. This summary of the last turn comes from the session log. It tells what happened and asks for nothing."]
    if turn["asked"]:
        parts.append("The user asked: " + turn["asked"])
    if turn["said"]:
        parts.append("The agent last said: " + turn["said"])
    checks = [f'[{check["result"]}] {check["command"]}' for check in turn["checks"]]
    for label, items in (("Changed files", turn["files"]), ("Tests", checks), ("Still to do", turn["left"])):
        if items:
            text = "\n".join(items)
            parts.append(label + ":\n" + (text if len(text) <= BRIEF_LIST else text[:BRIEF_LIST - 1] + "…"))
    shared = lambda: server.coding.floor == floor and coding_sessions(server).get(ident, {}).get("since") == row["since"]
    return "<session_summary>\n" + "\n".join(parts).replace("</", "<\\/") + \
        "\n</session_summary>\nThe folder is the source of truth. Before changing anything, inspect its current state " \
        "with git status and git diff.\n\nWhat the user wants now, over anything put off in that turn:\n", shared


class CodingSessionsTurn(ToolSource):
    def __init__(self, server, knowledge, on_read, hands_over):
        """hands_over(): whether this run has work_start."""
        self.server, self.knowledge, self.on_read, self.hands_over = server, knowledge, on_read, hands_over

    def tool_definitions(self):
        return [DEFINITION] if plugins.on("coding_sessions") and self.server.consent.snapshot()[0]["agent_sessions"] else []

    def call(self, name, args, tool_call_id=None):
        if not self.current():
            return tool_error("run_cancelled")
        if not self.server.external_session_activity_allowed():
            return tool_error("source_unavailable")
        self.knowledge.saw = True
        self.on_read()
        sessions, query = coding_sessions(self.server), args.get("query", "")
        if "id" not in args:
            rows = [self._public(ident, row) for ident, row in sessions.items()]
            rows = [row for row in rows if query.casefold() in f"{row['title'] or ''} {row['folder'] or ''}".casefold()]
            return {"sessions": rows[:LISTED], **({"not_listed": len(rows) - LISTED} if len(rows) > LISTED else {})}
        row = sessions.get(args["id"])
        if row is None:
            return tool_error("unknown_session")
        detail = read_session(self.server, row, before=args.get("before"), query=query)
        return {**self._public(args["id"], row), "turn": detail["turn"],
                **({"unread": detail["unread"]} if not detail["turn"] else
                   {"to_go_on": f'When the user asks to go on with this session, call work_start with from_session "{args["id"]}".'}
                   if self.hands_over() else {}),
                "steps": [{**step, "at": _time(step["at"])} for step in detail["steps"]],
                **({"earlier": detail["earlier"]} if detail["earlier"] is not None else {})}

    def _public(self, ident, row):
        wait = "waiting for the user's answer on a card on the desktop" if row["waiting_in"] == "desktop" else \
            row["waiting_in"] and own_app_wait(row["live"])
        return {"id": ident, "title": row["title"], "app": APPS[row["agent"]], "folder": row["folder"],
                "state": wait or row["state"], "last_active": _time(row["at"])}


def _time(at):
    return f"{local(at):%Y-%m-%d %H:%M}"
