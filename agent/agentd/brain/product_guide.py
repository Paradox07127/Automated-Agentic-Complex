from collections import Counter
from functools import cache
import ipaddress
import json
from pathlib import Path
import re

from brain.egress import EgressPolicy
from brain.language import SETTINGS as REPLY_LANGUAGES, localized
from character_agent.services.interactions import REFUSED, approved
from character_agent.services.workspace import WorkspaceError, _validate_arguments
from daemon.error_record import FILE as ERROR_FILE
from infra import plugins
from infra.platform import OS_NAME
from infra.plugins_generated import PLUGINS
from infra.setting_names_generated import NAMES
from models import capabilities, plugin_state
from observation.privacy import SPECS
from personal.history import terms
from tool_gateway.registry import tool, tool_error

ADDRESS = "[已遮蔽:地址]"
_HOME = re.compile(r"(?<![A-Za-z0-9_.~-])/(?:Users|home)/[^/\\\s\"'<>:]+|(?i:\b[A-Z]:[\\/]+Users[\\/]+)[^/\\\s\"'<>:]+")
_IPV4 = re.compile(r"(?<![0-9.])(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\.){3}"
                   r"(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])(?!\.?[0-9])")
_IPV6 = re.compile(r"(?<![\w:.])(?=[0-9A-Fa-f:]*[0-9A-Fa-f])[0-9A-Fa-f:]*:[0-9A-Fa-f:]*(?![\w:])")
VALID_PAGES = ("character", "chat", "diag", "features", "home", "inbox", "memory", "overview", "settings", "tasks")
TARGET_KEYS = ("group", "pane", "item", "tab", "view", "focus")
VALID_CODEX_TABS = ("notice", "manual", "trouble")
SWITCH_SETTINGS = ("proactive_speech", "quiet_enabled", "mute")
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

CONFIG_CARD_TITLE = {
    "zh-Hans": "修改应用设置：{}",
    "en": "Update app settings: {}",
    "ja": "アプリ設定を変更：{}",
}
CHOICE_LINE = {"zh-Hans": "{}：{}", "en": "{}: {}", "ja": "{}：{}"}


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
                      "description": "Short button text shown to the user (max 40 chars)."},
            "target": target_schema,
            "tour_id": {"type": "string", "minLength": 1, "maxLength": 64,
                        "description": "Interactive tour id, e.g. teach-model, teach-voice, teach-import, teach-kernel."},
            "doc_id": {"type": "string", "minLength": 1, "maxLength": 128,
                       "description": "Manual document id from app_docs_search; opens the article in the app."},
            "guide_id": {"type": "string", "minLength": 1, "maxLength": 128,
                         "description": "Deployment/tuning guide id (e.g. motion-import, browser-extension); opens the guide on the website."},
            "tab": {"type": "string", "enum": list(VALID_CODEX_TABS),
                    "description": "Tab of the announcement window: notice (news), manual, or trouble (recent errors and common problems)."},
            "prompt": {"type": "string", "minLength": 1, "maxLength": 300,
                       "description": "Suggested follow-up user message for ask_followup."},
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
            "Attach 1 to 4 clickable UI action cards below your reply so the user can jump to a settings/features page "
            "(open_page), launch a guided tour (start_tour), open a manual article, a guide or the announcement window (open_codex), or send a follow-up (ask_followup).",
            {
                "actions": {"type": "array", "minItems": 1, "maxItems": MAX_ACTIONS_PER_TURN, "items": action_schema},
            },
            ("actions",),
        ),
        tool(
            "app_config_propose",
            "Propose a safe configuration change (only plugins.<id>, voice_provider in "
            "['breeze_cpp','breeze_api','gsv_cpp','gsv_api','openai_speech'], proactive_speech (whether you may "
            "speak on your own at all; reminders still come), quiet_enabled (whether do not disturb turns on by itself in the hours the user set), reply_language, or mute) and ask the user to confirm via an approval card before writing anything. "
            "Never use this for API keys, tokens, passwords or secrets: use app_guide_action(kind='open_page') instead.",
            {
                "changes": {"type": "object", "minProperties": 1, "maxProperties": 10},
                "reason": {"type": "string", "minLength": 1, "maxLength": 200},
            },
            ("changes", "reason"),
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
    staged = here.parents[1] / "docs"
    root = staged if (staged / "manual" / "index.json").is_file() else here.parents[3] / "docs"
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


def _has_forbidden_key(obj):
    if isinstance(obj, dict):
        return any(_SECRET_KEY_RE.search(key) or _has_forbidden_key(value) for key, value in obj.items())
    return isinstance(obj, list) and any(map(_has_forbidden_key, obj))


def _expand_plugin_prereqs(changes):
    expanded = dict(changes)
    pending = [key.removeprefix("plugins.") for key, value in changes.items() if key.startswith("plugins.") and value]
    for plugin_id in pending:
        for item in plugins.unmet(plugins.REQUIRES.get(plugin_id, ()),
                                  lambda part: expanded.get(f"plugins.{part}", plugins.switched(part))):
            first = item.split("|")[0]
            expanded[f"plugins.{first}"] = True
            pending.append(first)
    return expanded


def _forbidden(message):
    return {"error": {"code": "secret_or_forbidden_setting", "retryable": False, "message": message}}


def validate_config_changes(changes):
    """(the changes with their prerequisites, None), or (None, the error): only the listed settings, never a secret."""
    if not isinstance(changes, dict) or not 1 <= len(changes) <= 10:
        return None, tool_error("invalid_config_value")
    if _has_forbidden_key(changes):
        return None, _forbidden("Credentials, keys, tokens and secrets cannot be modified through chat. "
                                "Use app_guide_action with kind='open_page' to focus the credential input on the "
                                "settings page instead.")
    for key, value in changes.items():
        if key.startswith("plugins."):
            if key.removeprefix("plugins.") not in {entry["id"] for entry in PLUGINS}:
                return None, _forbidden(f"Unknown or unsupported setting '{key}'. "
                                        "Use app_guide_action with kind='open_page' to guide the user instead.")
            valid = type(value) is bool
        elif key in SWITCH_SETTINGS:
            valid = type(value) is bool
        elif key in ("voice_provider", "reply_language"):
            valid = value in (SPECS["voice_provider"]["options"] if key == "voice_provider" else REPLY_LANGUAGES)
        else:
            return None, _forbidden(f"Setting '{key}' cannot be modified via chat. "
                                    "Use app_guide_action with kind='open_page' to open the relevant settings page "
                                    "instead.")
        if not valid:
            return None, tool_error("invalid_config_value")
    return _expand_plugin_prereqs(changes), None


def _changes_text(changes, language):
    """What each change does, in the words of the pages that hold the settings."""
    names = localized(NAMES, language)

    def line(key, value):
        name = names["rows"][key]
        if key in names["options"]:
            return localized(CHOICE_LINE, language).format(name, names["options"][key][value])
        # The row of mute is her voice, which mute turns off.
        return names["on" if value != (key == "mute") else "off"].replace("{{name}}", name)

    return names["separator"].join(line(key, value) for key, value in changes.items())


def apply_config_changes(controller, changes, run_id=None):
    server = controller.server
    saved = {key: value for key, value in changes.items() if key not in ("quiet_enabled", "reply_language")}
    if saved and (reason := server.save_settings(saved, run_id)) is not None:
        return tool_error("setting_not_saved", reason=reason)
    if "quiet_enabled" in changes:
        server.set_quiet_hours(changes["quiet_enabled"], server.gate.quiet_settings[1])
    if "reply_language" in changes:
        controller.configure({"reply_language": changes["reply_language"]})
    if changes.get("mute", server.muted) != server.muted:
        server.set_mute(changes["mute"])
    if "proactive_speech" in changes:
        server.gate.set_interaction(changes["proactive_speech"], server.interaction)
    if len(saved) < len(changes):
        server.feed.publish("settings_changed", {"keys": [key for key in changes if key not in saved]})
    restarts = any(key == "voice_provider" or key.startswith("plugins.") and key != "plugins.dance" for key in saved)
    return {"applied": True, "changes": changes, **({"note": "It takes effect when the app restarts its background "
                                                     "service by itself after this reply."} if restarts else {})}


class ProductGuideTurn:
    def __init__(self, controller, run_id, character_id, scope_id=None):
        self.controller = controller
        self.server = controller.server
        self.run_id = run_id
        self.character_id = character_id
        self.scope_id = scope_id
        self.current = lambda: True
        self.guide_actions = []

    def open(self, current):
        self.current = current

    def tool_definitions(self):
        return tool_definitions()

    def call(self, name, args, tool_call_id=None):
        if not self.current():
            return tool_error("run_cancelled")
        schemas = {d["name"]: d["input_schema"] for d in tool_definitions()}
        if name not in schemas:
            return tool_error("unknown_product_guide_tool")
        if not isinstance(args, dict):
            return tool_error("invalid_arguments")

        if name == "app_guide_action":
            if set(args) != {"actions"}:
                return tool_error("invalid_guide_action")
            try:
                validated = validate_guide_actions(args["actions"])
            except ValueError:
                return tool_error("invalid_guide_action")
            for action in validated:
                if action not in self.guide_actions and len(self.guide_actions) < MAX_ACTIONS_PER_TURN:
                    self.guide_actions.append(action)
            return {
                "ok": True,
                "actions": validated,
                "total_on_turn": len(self.guide_actions),
                "note": "These clickable action cards will be rendered below your message in the UI.",
            }

        if name == "app_config_propose":
            if set(args) != {"changes", "reason"} or not isinstance(args["reason"], str) \
                    or not 1 <= len(args["reason"].strip()) <= 200:
                return tool_error("invalid_config_value")
            expanded, err = validate_config_changes(args["changes"])
            if err is not None:
                return err
            language = self.controller.semantic.reply()
            summary = _changes_text(expanded, language)
            outcome = approved(self.controller.interactions, self.run_id,
                               localized(CONFIG_CARD_TITLE, language).format(summary[:120]),
                               {"changes": summary, "reason": args["reason"].strip()}, valid=self.current,
                               character_id=self.character_id, scope_id=self.scope_id, language=language)
            if outcome != "allowed":
                return tool_error(REFUSED[outcome])
            return apply_config_changes(self.controller, expanded, self.run_id)

        try:
            _validate_arguments(args, schemas[name])
        except WorkspaceError:
            return tool_error("invalid_arguments")

        if name == "app_capabilities_read":
            return read_capabilities(self.server)
        if name == "app_docs_search":
            return search_docs(**args)
        if name == "app_docs_read":
            return read_doc(**args)
        return read_diagnostics(self.server, getattr(self.server, "egress", None), **args)
