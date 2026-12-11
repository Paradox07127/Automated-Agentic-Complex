"""「让她看看」: the error context the user chooses to share, masked, and her one call that explains it."""
import ipaddress
from pathlib import Path
import re

from infra.errors_generated import ACTIONS, ERRORS
from models import capabilities

IDS = ("error", "records", "app", "status", "manual")
TEXT_MAX = 2000  # characters per item text, after masking
RECORDS_MAX = 20
REPLY_MAX = 400
ACTIONS_MAX = 3
ADDRESS = "[已遮蔽:地址]"
_HOME = re.compile(r"(?<![A-Za-z0-9_.~-])/(?:Users|home)/[^/\\\s\"'<>:]+|(?i:\b[A-Z]:[\\/]+Users[\\/]+)[^/\\\s\"'<>:]+")
_IPV4 = re.compile(r"(?<![0-9.])(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\.){3}"
                   r"(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])(?!\.?[0-9])")
# A candidate must stand alone: `Foo::bar` and `12:30:45` are no addresses.
_IPV6 = re.compile(r"(?<![\w:.])(?=[0-9A-Fa-f:]*[0-9A-Fa-f])[0-9A-Fa-f:]*:[0-9A-Fa-f:]*(?![\w:])")
INSTRUCTIONS = (
    "<look>\nThe app reported an error, and the user chose to show it to you together with the context in "
    "evidence.shared; evidence.code is the error code. Explain in your own voice, in at most 3 short sentences, what most "
    "likely went wrong and what to try. You have not done anything about it and must never claim you have. Recommend "
    "0 to 3 fixes, only by id from evidence.actions, and only fixes that fit this error. "
    'Return {"text": "what you say", "actions": ["fix id", ...]}.\n</look>')


def _address(match):
    try:
        ipaddress.IPv6Address(match.group())
    except ValueError:
        return match.group()
    return ADDRESS


def redact_look(egress, text):
    """text with egress.observed's masks, the home directory as `~` and IP addresses masked."""
    text = egress.observed(text)
    home = str(Path.home())
    if len(home) > 1:
        text = text.replace(home, "~")
    text = _HOME.sub("~", text)
    text = _IPV4.sub(ADDRESS, text)
    return _IPV6.sub(_address, text)


def entry(code):
    """The error table's row for code; a row ending in `_` stands for every code that starts with it."""
    return ERRORS.get(code) or next((row for key, row in ERRORS.items() if key.endswith("_") and code.startswith(key)), None)


def _text(value):
    return value is None or isinstance(value, str)


def _valid_preview(body):
    if not isinstance(body, dict) or set(body) != {"code", "detail", "records", "app"}:
        return False
    app, records = body["app"], body["records"]
    return (isinstance(body["code"], str) and body["code"] and _text(body["detail"])
            and isinstance(records, list) and len(records) <= RECORDS_MAX
            and all(isinstance(r, dict) and set(r) == {"t", "component", "code", "message", "detail"}
                    and all(isinstance(r[k], str) for k in ("t", "component", "code"))
                    and _text(r["message"]) and _text(r["detail"]) for r in records)
            and isinstance(app, dict) and set(app) == {"version", "os", "processes"}
            and isinstance(app["version"], str) and isinstance(app["os"], str) and isinstance(app["processes"], dict)
            and all(isinstance(v, str) for v in app["processes"].values()))


def preview(server, body):
    """(status, reply) of POST /say/look/preview; no model call."""
    if not _valid_preview(body):
        return 400, {"error": "invalid_request"}
    code, row = body["code"], entry(body["code"])
    app = body["app"]
    snapshot = capabilities.collect(server)
    texts = {
        "error": [code, row and row["user_reason"], body["detail"]],
        "records": [" ".join(part for part in (r["t"], r["component"], r["code"], r["message"], r["detail"]) if part)
                    for r in body["records"]],
        "app": [f"version {app['version']}", f"os {app['os']}", *(f"{name}: {state}" for name, state in app["processes"].items())],
        "status": [f"{name}: {item['state']}" + (f" ({item['reason']})" if item["reason"] else "")
                   for name, item in snapshot["items"].items()]
                  + [f"plug-ins on: {', '.join(name for name, on in snapshot['plugins'].items() if on) or 'none'}"],
        "manual": row and [row["user_reason"], row["user_next"], f"actions: {', '.join(row['actions']) or 'none'}"],
    }
    items = []
    for ident in IDS:
        text = "\n".join(line for line in texts[ident] or () if line)
        if text:
            items.append({"id": ident, "text": redact_look(server.egress, text)[:TEXT_MAX]})
    return 200, {"items": items}


def check(value):
    """validate_output of a look run."""
    text, actions = value.get("text"), value.get("actions")
    if not isinstance(text, str) or not text.strip() or len(text) > REPLY_MAX:
        raise ValueError("invalid_look_text")
    if not isinstance(actions, list) or len(actions) > ACTIONS_MAX \
            or not all(isinstance(action, str) and action in ACTIONS for action in actions) or len(set(actions)) != len(actions):
        raise ValueError("invalid_look_actions")


def ask(semantic, egress, body):
    """(status, reply) of POST /say/look: one 'look' run over what the user kept, masked again here."""
    items = body.get("items") if isinstance(body, dict) else None
    if not isinstance(body, dict) or set(body) != {"code", "items"} or not isinstance(body["code"], str) \
            or not body["code"] or not isinstance(items, list) \
            or not all(isinstance(i, dict) and set(i) == {"id", "text"} and i["id"] in IDS and isinstance(i["text"], str)
                       for i in items) or len({i["id"] for i in items}) != len(items):
        return 400, {"error": "invalid_request"}
    evidence = {"code": redact_look(egress, body["code"])[:TEXT_MAX],
                "shared": [{"id": i["id"], "text": redact_look(egress, i["text"])[:TEXT_MAX]} for i in items],
                "actions": [{"id": ident, "label": action["label"]} for ident, action in ACTIONS.items()]}
    try:
        value = semantic.run("look", INSTRUCTIONS, evidence, validate_output=check)["value"]
    except ValueError as error:
        return 400, {"error": str(error)}
    return 200, {"text": value["text"], "actions": value["actions"]}
