from collections import Counter
from functools import cache
import ipaddress
import json
import math
from pathlib import Path
import re

from brain.egress import EgressPolicy
from brain.language import SETTINGS as REPLY_LANGUAGES, localized
from character.proactive import MUTABLE
from daemon.error_record import FILE as ERROR_FILE
from infra import plugins
from infra.platform import OS_NAME
from infra.plugins_generated import PLUGINS
from models import capabilities, plugin_state
from observation.privacy import QUIET_MAX, SPECS, saved_plugins, saved_value
from personal.history import terms
from tool_gateway.registry import ToolSource, tool, tool_error

ADDRESS = "[已遮蔽:地址]"
_HOME = re.compile(r"(?<![A-Za-z0-9_.~-])/(?:Users|home)/[^/\\\s\"'<>:]+|(?i:\b[A-Z]:[\\/]+Users[\\/]+)[^/\\\s\"'<>:]+")
_IPV4 = re.compile(r"(?<![0-9.])(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\.){3}"
                   r"(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])(?!\.?[0-9])")
_IPV6 = re.compile(r"(?<![\w:.])(?=[0-9A-Fa-f:]*[0-9A-Fa-f])[0-9A-Fa-f:]*:[0-9A-Fa-f:]*(?![\w:])")
VALID_PAGES = ("character", "chat", "diag", "features", "home", "inbox", "memory", "overview", "settings", "tasks")
TARGET_KEYS = ("group", "pane", "item", "tab", "view", "focus")
VALID_CODEX_TABS = ("notice", "manual", "trouble")
SHELL_SETTINGS = ("proactive_speech", "voice_provider", "mute")  # in config.json, which only the shell writes
MAX_ACTIONS_PER_TURN = 4
MAX_ERROR_RECORDS = 15

_SLUG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$")
_TARGET_VALUE_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
_TOUR_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_SCRIPT_RE = re.compile(r"<\s*script\b|javascript\s*:|<[a-z][^>]*\bon[a-z]+\s*=", re.I)
_SECRET_KEY_RE = re.compile(r"(key|token|secret|password|passwd|credential|auth|cookie|apikey)", re.I)
_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*$", re.M)
_TITLE_RE = re.compile(r"^#\s+(.+?)\s*$", re.M)
_FRONTMATTER_RE = re.compile(r"\A---\s*\n(.*?)\n---\s*\n?", re.S)

UNDO = {"zh-Hans": "撤销", "en": "Undo", "ja": "元に戻す"}


def tool_definitions():
    target_schema = {
        "type": "object",
        "additionalProperties": False,
        "required": ["page"],
        "properties": {
            "page": {"type": "string", "enum": list(VALID_PAGES)},
            **{key: {"type": "string", "minLength": 1, "maxLength": 64} for key in TARGET_KEYS},
        },
    }
    action_schema = {
        "type": "object",
        "additionalProperties": False,
        "required": ["kind", "label"],
        "properties": {
            "kind": {"type": "string", "enum": ["open_page", "start_tour", "open_codex", "ask_followup"]},
            "label": {"type": "string", "minLength": 1, "maxLength": 40,
                      "description": "Button text."},
            "target": target_schema,
            "tour_id": {"type": "string", "minLength": 1, "maxLength": 64,
                        "description": "E.g. teach-model, teach-voice, teach-import, teach-kernel."},
            "doc_id": {"type": "string", "minLength": 1, "maxLength": 128,
                       "description": "A doc_id of app_docs_search."},
            "guide_id": {"type": "string", "minLength": 1, "maxLength": 128,
                         "description": "A guide on the website, e.g. motion-import, browser-extension."},
            "tab": {"type": "string", "enum": list(VALID_CODEX_TABS),
                    "description": "notice: news; trouble: recent errors and common problems."},
            "prompt": {"type": "string", "minLength": 1, "maxLength": 300,
                       "description": "ask_followup: the message."},
        },
    }
    return [
        tool(
            "app_capabilities_read",
            "Read the app's live feature plug-in switches, usability state, unmet prerequisites, required services, "
            "AI runtime readiness (without keys), voice readiness and OS. Use this before answering what you or the app can do "
            "or checking whether a feature is turned on.",
        ),
        tool(
            "app_docs_search",
            "Search the built-in product manual, setup guides and troubleshooting docs (supports Chinese and English). "
            "Returns matching doc IDs, titles, targets, tours and short excerpts.",
            {
                "query": {"type": "string", "minLength": 1, "maxLength": 200},
                "category": {"type": "string", "enum": ["all", "manual", "guides", "troubleshooting"]},
                "limit": {"type": "integer", "minimum": 1, "maximum": 8},
            },
            ("query",),
        ),
        tool(
            "app_docs_read",
            "Read a full document or specific markdown section from the product manual, guides or troubleshooting docs by doc_id. "
            "When truncated is true, read the part you need by one of the names in sections.",
            {
                "doc_id": {"type": "string", "minLength": 1, "maxLength": 128},
                "section": {"type": "string", "minLength": 1, "maxLength": 128},
                "max_chars": {"type": "integer", "minimum": 500, "maximum": 6000},
            },
            ("doc_id",),
        ),
        tool(
            "app_diagnostics_read",
            "Read redacted runtime diagnostics: recent error records, kernel/voice/service readiness, and sharing permissions. "
            "All secrets, home paths and IP addresses are stripped automatically.",
            {
                "scope": {"type": "string", "enum": ["summary", "errors", "permissions", "services", "all"]},
            },
        ),
        tool(
            "app_guide_action",
            "Attach 1 to 4 buttons below your reply: open_page (a page of the app), start_tour (a guided tour), "
            "open_codex (a manual article, a guide or the announcement window), ask_followup (send a message for the user).",
            {
                "actions": {"type": "array", "minItems": 1, "maxItems": MAX_ACTIONS_PER_TURN, "items": action_schema},
            },
            ("actions",),
        ),
        tool(
            "app_config_change",
            "Change app settings when the user asks; give only those to change. It applies at once, without a question: "
            "say in one sentence what you changed; an undo button appears under your reply. app_capabilities_read gives "
            "the current values and the plug-in ids. Keys, tokens, passwords and all other settings are not changed here: "
            "open their page with app_guide_action.",
            {
                "plugins": {"type": "object", "additionalProperties": {"type": "boolean"},
                            "propertyNames": {"enum": [entry["id"] for entry in PLUGINS]},
                            "description": "Feature plug-ins to turn on or off, by id; what one needs is turned on with it."},
                "proactive_speech": {"type": "boolean", "description": "Whether you may speak on your own at all; reminders still come."},
                "muted": {"type": "array", "maxItems": len(MUTABLE), "items": {"type": "string", "enum": list(MUTABLE)},
                          "description": "The whole list of line kinds you do not say on your own; break: a rest or a drink of water."},
                "quiet_minutes": {"type": "integer", "minimum": 0, "maximum": QUIET_MAX,
                                  "description": "Do not disturb for this many minutes from now: you neither speak on your own nor "
                                                 "watch the screen, and reminders come as silent cards; 0 ends it."},
                "quiet_enabled": {"type": "boolean", "description": "Whether do not disturb turns on by itself in quiet_ranges."},
                "quiet_ranges": {"type": "array", "maxItems": 8,
                                 "items": {"type": "array", "minItems": 2, "maxItems": 2,
                                           "items": {"type": "integer", "minimum": 0, "maximum": 1439}},
                                 "description": "The whole list of quiet hours as [start, end] local minutes of the day, "
                                                "e.g. [[1350, 435]] for 22:30 to 07:15."},
                "mute": {"type": "boolean", "description": "Whether your voice is off."},
                "voice_provider": {"type": "string", "enum": SPECS["voice_provider"]["options"]},
                "reply_language": {"type": "string", "enum": list(REPLY_LANGUAGES),
                                   "description": "auto follows the user's language; harness leaves it to the AI engine."},
            },
        ),
    ]


def _address(match):
    try:
        ipaddress.IPv6Address(match.group())
    except ValueError:
        return match.group()
    return ADDRESS


def redact_diagnostics(egress, text):
    """text without secrets, home paths and IP addresses."""
    text = egress.observed(text)
    home = str(Path.home())
    if len(home) > 1:
        text = text.replace(home, "~")
    text = _HOME.sub("~", text)
    text = _IPV4.sub(ADDRESS, text)
    return _IPV6.sub(_address, text)


def sanitize_diagnostics(egress, value):
    """value without its secret-named keys and with every string redacted, even while the user turned redaction off."""
    if egress is None or not egress.masks:
        egress = EgressPolicy()

    def walk(node):
        if isinstance(node, str):
            return redact_diagnostics(egress, node)
        if isinstance(node, list):
            return [walk(item) for item in node]
        if isinstance(node, dict):
            return {key: walk(item) for key, item in node.items() if not _SECRET_KEY_RE.search(key)}
        return node

    return walk(value)


def _plugin_reason(row):
    state = row["state"]
    if state == "usable":
        return None
    if state == "missing_prerequisite":
        return "missing_prerequisite:" + ",".join(row["unmet"])
    if state == "missing_account":
        return (row.get("account") or {}).get("error") or state
    if state == "missing_service":
        return next((f"{name}:{svc.get('reason') or svc['state']}" for name, svc in (row.get("services") or {}).items()
                     if svc.get("state") in ("off", "unavailable", "degraded")), state)
    return state


def read_capabilities(server):
    """The app's switches, model, voice and OS; never keys or tokens."""
    items = capabilities.collect(server)["items"]
    plugin_rows = []
    for entry in PLUGINS:
        row = plugin_state.plugin(server, entry)
        plugin_rows.append({
            "id": entry["id"],
            "on": row["on"],
            "state": row["state"],
            "reason": _plugin_reason(row),
            "requires": list(entry["requires"]),
            "permissions": list(entry["permissions"]),
            "cost": entry["cost"],
            "required_services": list(entry["required_services"]),
        })
    agent = getattr(server, "character_agent", None)
    config = {} if agent is None else agent.settings.snapshot()
    model = items["generation"] if agent is None else agent.engine.capability()
    ready = model["state"] == "configured" or agent is None and model["state"] == "ready"
    voice = items["voice"]
    bindings = getattr(server, "bindings", None)
    return {
        "plugins": plugin_rows,
        "runtime": {
            "kernel": config.get("backend"),
            "provider": config.get("provider") or None,
            "model": config.get("model") or None,
            "ready": ready,
            "error_code": None if ready else model.get("reason"),
        },
        "voice": {
            "provider": getattr(bindings, "voice_provider", None) or getattr(server, "voice_kind", None),
            "state": voice["state"],
            "ready": voice["state"] == "ready",
            "reason": voice.get("reason"),
            "muted": bool(getattr(server, "muted", False)),
        },
        "os": OS_NAME,
    }


def _excerpt(body, query_lower, query_terms, width=180):
    compact = re.sub(r"\s+", " ", body).strip()
    lower = compact.lower()
    pos = next((at for word in (query_lower, *query_terms) if (at := lower.find(word)) >= 0), 0)
    start = max(0, pos - 40)
    end = start + width
    return ("…" if start else "") + compact[start:end] + ("…" if end < len(compact) else "")


def _document(path, category, group, prefix=""):
    raw = path.read_text(encoding="utf-8")
    head, meta = _FRONTMATTER_RE.match(raw), {}
    for line in head.group(1).splitlines() if head else ():
        key, colon, value = (part.strip() for part in line.partition(":"))
        if colon and not key.startswith("#"):
            if key in ("related", "keywords"):
                value = [part.strip() for part in value.split(",") if part.strip()]
            meta[key] = json.loads(value) if key == "target" else int(value) if key == "order" else value
    body = raw[head.end():].strip() if head else raw.strip()
    heading = _TITLE_RE.search(body)
    return {"id": meta.get("id") or prefix + path.stem, "category": category, "group": meta.get("group") or group,
            "title": meta.get("title") or (heading.group(1) if heading else path.stem), "order": meta.get("order", 999),
            "plugin": meta.get("plugin"), "target": meta.get("target"), "tour": meta.get("tour"),
            "related": meta.get("related", []), "keywords": meta.get("keywords", []), "body": body}


@cache
def builtin_docs():
    here = Path(__file__).resolve()
    staged = here.parents[2] / "docs"
    root = staged if (staged / "manual" / "index.json").is_file() else here.parents[4] / "docs"
    docs = []
    for path in sorted((root / "manual").rglob("*.md")):
        if path.name.lower() != "readme.md":
            doc = _document(path, "manual", path.parent.name)
            if path.stem.endswith(".en") and not doc["id"].endswith(".en"):
                doc["id"] += ".en"
            docs.append(doc)
    docs += [_document(path, "guides", "guides", "guide:") for path in sorted((root / "guides").glob("*.md"))]
    for name, category in (("product", "guides"), ("troubleshooting", "troubleshooting")):
        docs += [_document(path, category, category) for path in sorted(root.glob(f"{name}*.md"), reverse=True)]
    return docs


def search_docs(query, category="all", limit=5):
    query_lower = query.strip().lower()
    if not query_lower:
        return {"hits": [], "total": 0}
    query_terms = list(dict.fromkeys(terms(query)))
    scored = []
    for doc in builtin_docs():
        if category not in ("all", doc["category"]):
            continue
        title, body = doc["title"].lower(), doc["body"].lower()
        meta = " ".join(part for part in (doc["id"], doc["group"], doc["plugin"], *doc["keywords"], *doc["related"])
                        if part).lower()
        body_terms = Counter(terms(doc["body"]))
        score = 15 * (query_lower in title) + 10 * (query_lower in meta) + 5 * (query_lower in body)
        for token in query_terms:
            score += 6 * (token in title) + 4 * (token in meta)
            if token in body_terms:
                score += 1 + min(3, body_terms[token]) // 2
        if score > 0:
            scored.append((-score, doc["order"], doc["id"], doc))
    scored.sort(key=lambda row: row[:3])
    hits = [{**{key: doc[key] for key in ("id", "title", "category", "group", "plugin", "target", "tour")},
             "excerpt": _excerpt(doc["body"], query_lower, query_terms)} for *_, doc in scored[:limit]]
    return {"hits": hits, "total": len(scored)}


def _extract_section(body, section):
    needle = section.strip().lower()
    headings = list(_HEADING_RE.finditer(body))
    found = next((i for i, match in enumerate(headings) if needle in match.group(2).lower()), None)
    if not needle or found is None:
        return body
    start = headings[found]
    end = next((later.start() for later in headings[found + 1:] if len(later.group(1)) <= len(start.group(1))),
               len(body))
    return body[start.start():end].strip()


def read_doc(doc_id, section=None, max_chars=3500):
    by_id = {doc["id"]: doc for doc in builtin_docs()}
    doc = by_id.get(doc_id) or by_id.get(f"guide:{doc_id}")
    if doc is None:
        return tool_error("doc_not_found")
    body = _extract_section(doc["body"], section) if section else doc["body"]
    truncated = len(body) > max_chars
    return {
        **{key: doc[key] for key in ("id", "title", "category", "plugin", "target", "tour", "related")},
        "body": body[:max_chars],
        "truncated": truncated,
        "sections": [match.group(2).strip() for match in _HEADING_RE.finditer(body)] if truncated else [],
    }


def _read_recent_errors(server):
    config, state_dir = getattr(server, "privacy_config", None), getattr(server, "state_dir", None)
    roots = (Path(config).parent if config else None, state_dir)
    path = next((path for root in roots if root and (path := Path(root) / "logs" / ERROR_FILE).is_file()), None)
    if path is None:
        return []
    records = []
    for raw in path.read_text(encoding="utf-8", errors="replace").splitlines()[-MAX_ERROR_RECORDS:]:
        try:
            parsed = json.loads(raw)
        except ValueError:
            continue
        if isinstance(parsed, dict):
            records.append({k: parsed[k] for k in ("t", "component", "code", "message", "detail", "req", "count")
                            if k in parsed})
    return records


def read_diagnostics(server, egress, scope="summary"):
    caps = read_capabilities(server)
    result = {"scope": scope, "os": OS_NAME}

    if scope in ("summary", "all"):
        result["runtime"] = {
            **caps["runtime"],
            "startup_stage": getattr(server, "startup_stage", "ready"),
            "degraded": list(getattr(server, "degraded", []) or ()),
        }
        result["unusable_plugins"] = [
            {"id": p["id"], "state": p["state"], "reason": p["reason"]}
            for p in caps["plugins"] if p["on"] and p["state"] != "usable"
        ]

    if scope in ("summary", "errors", "all"):
        result["errors"] = _read_recent_errors(server)

    if scope in ("summary", "permissions", "all"):
        consent = getattr(server, "consent", None)
        result["permissions"] = {
            "sharing": {} if consent is None else consent.snapshot()[0],
            "observation": server.observation_state(),
        }

    if scope in ("summary", "services", "all"):
        result["services"] = {
            "voice": caps["voice"],
            "motion": plugin_state.service(server, "motion"),
            "mocap": plugin_state.service(server, "mocap"),
        }

    return sanitize_diagnostics(egress, result)


def _action(item):
    """One UI action card as it is shown, or None for an invalid one."""
    if not isinstance(item, dict) or not _plain(item.get("label"), 40):
        return None
    kind = item.get("kind")
    given = {key: value for key, value in item.items() if key not in ("kind", "label")}
    if kind == "open_page":
        target = given.get("target")
        valid = set(given) == {"target"} and isinstance(target, dict) and target.get("page") in VALID_PAGES \
            and set(target) <= {"page", *TARGET_KEYS} \
            and all(isinstance(value, str) and _TARGET_VALUE_RE.fullmatch(value) for value in target.values())
    elif kind == "start_tour":
        valid = set(given) == {"tour_id"} and isinstance(given["tour_id"], str) \
            and _TOUR_ID_RE.fullmatch(given["tour_id"])
    elif kind == "open_codex":
        known = set(given) <= {"doc_id", "guide_id", "tab"}
        given = {key: value for key, value in given.items() if value is not None}
        valid = given and known and given.get("tab", "notice") in VALID_CODEX_TABS \
            and all(isinstance(given[key], str) and _SLUG_RE.fullmatch(given[key]) and not _SCRIPT_RE.search(given[key])
                    for key in ("doc_id", "guide_id") if key in given)
    else:
        valid = kind == "ask_followup" and set(given) == {"prompt"} and _plain(given["prompt"], 300)
        given = {"prompt": given["prompt"].strip()} if valid else given
    return {"kind": kind, "label": item["label"].strip(), **given} if valid else None


def _plain(text, most):
    return isinstance(text, str) and 1 <= len(text.strip()) <= most and not _SCRIPT_RE.search(text)


def validate_guide_actions(raw_actions):
    cards = [_action(item) for item in raw_actions] if isinstance(raw_actions, list) else []
    if not 1 <= len(cards) <= MAX_ACTIONS_PER_TURN or None in cards:
        raise ValueError("invalid_guide_action")
    return cards


def _saved_switches(server):
    """The plug-in switches in config.json, ahead of agentd's own until it restarts."""
    return {**plugins.DEFAULTS, **saved_plugins(server.privacy_config)}


def _with_prerequisites(server, switches):
    saved, expanded = _saved_switches(server), dict(switches)
    pending = [plugin_id for plugin_id, on in switches.items() if on]
    for plugin_id in pending:
        for item in plugins.unmet(plugins.REQUIRES.get(plugin_id, ()),
                                  lambda part: expanded.get(part, saved[part])):
            first = item.split("|")[0]
            expanded[first] = True
            pending.append(first)
    return expanded


def read_settings(controller):
    """What app_config_change can change besides the plug-ins, as it is now."""
    server = controller.server
    quiet_enabled, quiet_ranges = server.gate.quiet_settings
    observed = server.observation_state()
    return {"proactive_speech": server.gate.enabled, "muted": sorted(server.gate.muted),
            "quiet_enabled": quiet_enabled, "quiet_ranges": quiet_ranges,
            "quiet": observed["quiet"], "quiet_until": observed["quiet_until"],
            "reply_language": controller.settings.snapshot()["reply_language"], "mute": server.muted}


def _before(controller, changes):
    """The changes that put back what these change. quiet_until: a clock time, 0 for off, None for until it is ended."""
    now, server = read_settings(controller), controller.server
    before = {key: now[key] for key in changes if key not in ("plugins", "quiet_minutes", "voice_provider")}
    if "voice_provider" in changes:
        before["voice_provider"] = saved_value(server.privacy_config, "voice_provider")
    if "plugins" in changes:
        saved = _saved_switches(server)
        before["plugins"] = {plugin_id: saved[plugin_id] for plugin_id in changes["plugins"]}
    if "quiet_minutes" in changes:
        until = server.quiet_until if server.observation_paused() else 0
        before["quiet_until"] = None if until == math.inf else until
    return before


def apply_config_changes(server, changes, run_id=None):
    saved = {**{key: changes[key] for key in SHELL_SETTINGS if key in changes},
             **{f"plugins.{plugin_id}": on for plugin_id, on in changes.get("plugins", {}).items()}}
    if saved and (reason := server.save_settings(saved, run_id)) is not None:
        return tool_error("setting_not_saved", reason=reason)
    if "quiet_enabled" in changes or "quiet_ranges" in changes:
        on, ranges = server.gate.quiet_settings
        server.set_quiet_hours(changes.get("quiet_enabled", on), changes.get("quiet_ranges", ranges))
    if "muted" in changes:
        server.gate.set_muted(changes["muted"])
    if "quiet_minutes" in changes:
        minutes = changes["quiet_minutes"]
        server.set_quiet_until(server.clock() + minutes * 60 if minutes else None)
    if "quiet_until" in changes:
        until = math.inf if changes["quiet_until"] is None else changes["quiet_until"]
        server.set_quiet_until(until if until > server.clock() else None)
    if "reply_language" in changes:
        server.character_agent.configure({"reply_language": changes["reply_language"]})
    if changes.get("mute", server.muted) != server.muted:
        server.set_mute(changes["mute"])
    if "proactive_speech" in changes:
        server.gate.set_interaction(changes["proactive_speech"], server.interaction)
    if own := [key for key in changes if key not in ("plugins", *SHELL_SETTINGS)]:
        server.feed.publish("settings_changed", {"keys": own})
    switched, note = changes.get("plugins", {}).keys(), {}
    if "voice_provider" in changes or switched - set(plugins.LIVE):
        note = {"note": "It takes effect when the app restarts its background service by itself after this reply."}
    elif switched:
        note = {"note": "It takes effect right after this reply."}
    return {"applied": True, "changed": changes, **note}


class ProductGuideTurn(ToolSource):
    def __init__(self, controller, run_id):
        self.controller = controller
        self.server = controller.server
        self.run_id = run_id
        self.cards, self.undo = [], None

    @property
    def guide_actions(self):
        return [*self.cards, self.undo] if self.undo else self.cards

    def tool_definitions(self):
        return tool_definitions()

    def call(self, name, args, tool_call_id=None):
        if not self.current():
            return tool_error("run_cancelled")
        if name == "app_guide_action":
            try:
                validated = validate_guide_actions(args["actions"])
            except ValueError:
                return tool_error("invalid_guide_action")
            for action in validated:
                if action not in self.cards and len(self.cards) < MAX_ACTIONS_PER_TURN:
                    self.cards.append(action)
            return {
                "ok": True,
                "actions": validated,
                "total_on_turn": len(self.cards),
                "note": "These clickable action cards will be rendered below your message in the UI.",
            }

        if name == "app_config_change":
            return self._change(args)

        if name == "app_capabilities_read":
            return {**read_capabilities(self.server), "settings": read_settings(self.controller)}
        if name == "app_docs_search":
            return search_docs(**args)
        if name == "app_docs_read":
            return read_doc(**args)
        return read_diagnostics(self.server, getattr(self.server, "egress", None), **args)

    def _change(self, args):
        if not args:
            return tool_error("invalid_arguments")
        if any(start == end for start, end in args.get("quiet_ranges", ())):
            return tool_error("invalid_quiet_ranges")
        changes = {**args, "plugins": _with_prerequisites(self.server, args["plugins"])} if args.get("plugins") else args
        before = _before(self.controller, changes)
        result = apply_config_changes(self.server, changes, self.run_id)
        if "error" not in result:
            # One button puts back what the whole reply changed: of two changes to a setting the first one's value.
            known = self.undo["changes"] if self.undo else {}
            merged = {**before, **known}
            if "plugins" in merged:
                merged["plugins"] = {**before.get("plugins", {}), **known.get("plugins", {})}
            self.undo = {"kind": "undo_settings", "label": localized(UNDO, self.controller.semantic.reply()),
                         "changes": merged}
            self.controller.store.keep_guide_actions(self.run_id, [self.undo])
        return result
