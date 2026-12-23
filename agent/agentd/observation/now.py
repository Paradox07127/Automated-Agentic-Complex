"""The user's "now", set by rules from each batch of stored timeline records."""
import re

RECENT = 10  # actions kept
TEXT = 200  # characters of a typed value or a selection an action shows
ACTIONS = ("click", "context_menu", "shortcut", "submit", "text_input", "selection")
CLICKS = ("click", "context_menu")
WINDOW = ("app", "bundle_id", "window", "window_id", "url_host", "artifact", "since")
# start_id, window_src: the records that began the current window and last set it; actions: [{id, ts, kind, app, keys,
# field}], oldest first, field being a text input's target label, None for the other kinds
EMPTY = {**dict.fromkeys(WINDOW), "start_id": None, "window_src": None, "actions": [], "updated_at": None}


def artifact(title, app, url_host):
    if title and app:
        title = re.sub(rf"\s+[-—–|·]\s+{re.escape(app)}$", "", title)
    return " · ".join(p for p in (url_host, title) if p) or None


def target_label(t, kind):
    """A click on text is labelled by the text."""
    if t is None:
        return ""
    role = re.sub(r"(?<=[a-z])(?=[A-Z])", " ", (t.get("role") or "").removeprefix("AX")).lower()
    label = t.get("title") or t.get("description") or (t.get("value") if kind in CLICKS else None) or t.get("identifier")
    return f'{role} "{label[:120]}"' if label else role


def _field(a):
    return a["app"], a["kind"], a["field"]


def advance(state, records, at, latest):
    """records: stored rows with their ids; at: clock time; latest: the newest ts stored before them, or None."""
    state = {**state, "actions": list(state["actions"])}
    for r in sorted(records, key=lambda r: (r["ts"], r["id"])):
        if latest is None or r["ts"] >= latest:
            if state["start_id"] is None or ((r["app"], r["bundle_id"], r["window_id"])
                                             != (state["app"], state["bundle_id"], state["window_id"])):
                state.update(since=r["ts"], start_id=r["id"])
            state.update(app=r["app"], bundle_id=r["bundle_id"], window=r["window_title"], window_id=r["window_id"],
                         url_host=r["url_host"], artifact=artifact(r["window_title"], r["app"], r["url_host"]),
                         window_src=r["id"])
        if r["kind"] not in ACTIONS:
            continue
        action = {"id": r["id"], "ts": r["ts"], "kind": r["kind"], "app": r["app"], "keys": r["keys"],
                  "field": target_label(r["target"], r["kind"]) if r["kind"] == "text_input" else None}
        state["actions"].append(action)
    actions = []
    for action in sorted(state["actions"], key=lambda a: (a["ts"], a["id"])):
        if action["kind"] == "text_input" and actions and _field(actions[-1]) == _field(action):
            actions[-1] = action
        else:
            actions.append(action)
    state["actions"] = actions[-RECENT:]
    state["updated_at"] = at
    return state


def shown(state, live):
    """live: {record id: record} of those that still exist and are not hidden; what came from another drops out."""
    actions = [{"id": a["id"], "ts": a["ts"], "kind": a["kind"], "app": a["app"], "keys": a["keys"],
                "target": target_label(live[a["id"]]["target"], a["kind"]) or None, "text": _text(live[a["id"]])}
               for a in state["actions"] if a["id"] in live]
    out = {**state, "actions": actions}
    if state["window_src"] not in live:
        out.update(dict.fromkeys(WINDOW), start_id=None, window_src=None)
    out["basis"] = [i for i in (out["window_src"], *(a["id"] for a in actions)) if i is not None]
    return out


def _text(r):
    if r["kind"] == "text_input":
        value = (r["target"] or {}).get("value") or r["text"]
    elif r["kind"] == "selection":
        value = r["text"]
    else:
        return None
    return value[:TEXT] if value else None
