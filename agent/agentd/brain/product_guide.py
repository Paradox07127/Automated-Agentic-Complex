"""Product guide tools: character self-knowledge, offline/online docs search & read, redacted diagnostics,
safe UI action cards, and confirmation-gated configuration proposals."""
import json
from pathlib import Path
import re

from brain.codex_sync import get_codex_sync
from brain.egress import EgressPolicy
from brain.language import SETTINGS as REPLY_LANGUAGES, localized
from brain.look import redact_look
from character_agent.services.interactions import REFUSED, approved
from character_agent.services.workspace import WorkspaceError, _validate_arguments
from daemon.error_record import FILE as ERROR_FILE
from infra import config_file, plugins
from infra.platform import OS_NAME
from infra.plugins_generated import PLUGINS
from models import capabilities, plugin_state
from personal.history import terms
from tool_gateway.registry import tool, tool_error

VALID_PLUGIN_IDS = frozenset(entry["id"] for entry in PLUGINS)
VALID_PAGES = frozenset(("home", "chat", "overview", "tasks", "memory", "character", "diag", "settings", "features", "inbox"))
VALID_CODEX_TABS = frozenset(("notice", "manual", "trouble"))
VALID_ACTION_KINDS = frozenset(("open_page", "start_tour", "open_codex", "ask_followup"))
VALID_VOICE_PROVIDERS = ("breeze_cpp", "breeze_api", "gsv_cpp", "gsv_api", "openai_speech", "gsv_remote")
SAFE_SCALAR_SETTINGS = frozenset(("voice_provider", "companion_mode", "quiet_enabled", "reply_language", "mute"))
MAX_ACTIONS_PER_TURN = 4
MAX_ERROR_RECORDS = 15

_SLUG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$")
_TARGET_VALUE_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
_TOUR_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_SCRIPT_RE = re.compile(r"<\s*script\b|javascript\s*:|<[a-z][^>]*\bon[a-z]+\s*=", re.I)
_SECRET_KEY_RE = re.compile(r"(key|token|secret|password|passwd|credential|auth|cookie|apikey)", re.I)
_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*$", re.M)

CONFIG_CARD_TITLE = {
    "zh-Hans": "修改应用设置：{}",
    "en": "Update app settings: {}",
    "ja": "アプリ設定を変更：{}",
}


def tool_definitions():
    """The 6 product_guide tool definitions in model format."""
    target_schema = {
        "type": "object",
        "additionalProperties": False,
        "required": ["page"],
        "properties": {
            "page": {"type": "string", "enum": sorted(VALID_PAGES)},
            "group": {"type": "string", "minLength": 1, "maxLength": 64},
            "pane": {"type": "string", "minLength": 1, "maxLength": 64},
            "item": {"type": "string", "minLength": 1, "maxLength": 64},
            "tab": {"type": "string", "minLength": 1, "maxLength": 64},
            "view": {"type": "string", "minLength": 1, "maxLength": 64},
            "focus": {"type": "string", "minLength": 1, "maxLength": 64},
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
                        "description": "Interactive tour id, e.g. teach-model, teach-voice, teach-import, teach-reading."},
            "doc_id": {"type": "string", "minLength": 1, "maxLength": 128,
                       "description": "Manual document id from app_docs_search; opens the article in the app."},
            "guide_id": {"type": "string", "minLength": 1, "maxLength": 128,
                         "description": "Deployment/tuning guide id (e.g. tts-deploy, motion-import, browser-extension); opens the guide on the website."},
            "tab": {"type": "string", "enum": ["notice", "manual", "trouble"],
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
            "Search the built-in and synced product manual, setup guides and troubleshooting docs (supports Chinese and English). "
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
            "['breeze_cpp','breeze_api','gsv_cpp','gsv_api','openai_speech','gsv_remote'], companion_mode, "
            "quiet_enabled, reply_language, or mute) and ask the user to confirm via an approval card before writing anything. "
            "Never use this for API keys, tokens, passwords or secrets: use app_guide_action(kind='open_page') instead.",
            {
                "changes": {"type": "object", "minProperties": 1, "maxProperties": 10},
                "reason": {"type": "string", "minLength": 1, "maxLength": 200},
            },
            ("changes", "reason"),
        ),
    ]


def _force_egress(egress):
    """Always use an active redacting EgressPolicy for diagnostics, even if user disabled live redaction."""
    if egress is not None and getattr(egress, "_redact", True):
        return egress
    return EgressPolicy(redact=True)


def sanitize_diagnostics(egress, value):
    """Recursively strip any secret-named dict keys and apply redact_look to every string."""
    policy = _force_egress(egress)

    def walk(node):
        if isinstance(node, str):
            return redact_look(policy, node)
        if isinstance(node, list):
            return [walk(item) for item in node]
        if isinstance(node, dict):
            cleaned = {}
            for key, item in node.items():
                if isinstance(key, str) and _SECRET_KEY_RE.search(key):
                    continue
                cleaned[key] = walk(item)
            return cleaned
        return node

    return walk(value)


def _plugin_reason(state_row):
    state = state_row["state"]
    if state == "usable":
        return None
    if state == "off":
        return "off"
    if state == "missing_prerequisite":
        return "missing_prerequisite:" + ",".join(state_row["requires_unmet"])
    if state == "missing_account":
        account = state_row.get("account") or {}
        return account.get("error") or "missing_account"
    if state == "missing_service":
        for name, svc in (state_row.get("services") or {}).items():
            if svc.get("state") in ("off", "unavailable", "degraded"):
                return f"{name}:{svc.get('reason') or svc.get('state')}"
        return "missing_service"
    return state


def read_capabilities(server):
    """Build structured self-knowledge snapshot for app_capabilities_read (never exposes keys/tokens)."""
    cap = capabilities.collect(server)
    plugin_rows = []
    for entry in PLUGINS:
        state_row = plugin_state.plugin(server, entry)
        plugin_rows.append({
            "id": entry["id"],
            "on": plugins.switched(entry["id"]),
            "state": state_row["state"],
            "reason": _plugin_reason(state_row),
            "requires": list(entry["requires"]),
            "permissions": list(entry["permissions"]),
            "cost": entry["cost"],
            "required_services": list(entry["required_services"]),
        })

    agent = getattr(server, "character_agent", None)
    if agent is not None:
        cfg = agent.settings.snapshot()
        agent_cap = agent.capability()
        runtime = {
            "kernel": cfg.get("backend"),
            "provider": cfg.get("provider") or None,
            "model": cfg.get("model") or None,
            "ready": agent_cap.get("state") == "configured",
            "error_code": agent_cap.get("reason") if agent_cap.get("state") != "configured" else None,
        }
    else:
        gen = cap["items"].get("generation", {})
        runtime = {
            "kernel": None,
            "provider": None,
            "model": None,
            "ready": gen.get("state") in ("ready", "configured"),
            "error_code": gen.get("reason") if gen.get("state") not in ("ready", "configured") else None,
        }

    voice_cap = cap["items"].get("voice", {"state": "unavailable", "reason": "unknown"})
    bindings = getattr(server, "bindings", None)
    voice_provider = getattr(bindings, "voice_provider", None) or getattr(server, "voice_kind", None)
    voice = {
        "provider": voice_provider,
        "state": voice_cap.get("state"),
        "ready": voice_cap.get("state") == "ready",
        "reason": voice_cap.get("reason"),
        "muted": bool(getattr(server, "muted", False)),
    }
    return {
        "plugins": plugin_rows,
        "runtime": runtime,
        "voice": voice,
        "os": OS_NAME,
    }


def _excerpt(body, query_lower, query_terms, width=180):
    compact = re.sub(r"\s+", " ", body).strip()
    if not compact:
        return ""
    lower = compact.lower()
    pos = lower.find(query_lower) if query_lower else -1
    if pos < 0:
        for token in query_terms:
            pos = lower.find(token)
            if pos >= 0:
                break
    if pos < 0:
        return compact[:width] + ("…" if len(compact) > width else "")
    start = max(0, pos - 40)
    end = min(len(compact), start + width)
    prefix = "…" if start > 0 else ""
    suffix = "…" if end < len(compact) else ""
    return prefix + compact[start:end] + suffix


def search_docs(codex_sync, query, category="all", limit=5):
    """Search unified docs corpus using CJK bigram + ASCII token scoring."""
    query = query.strip()
    if not query:
        return {"hits": [], "total": 0}
    query_lower = query.lower()
    query_terms = list(dict.fromkeys(terms(query)))
    docs = codex_sync.all_docs()
    scored = []
    for doc in docs:
        if category != "all" and doc.get("category") != category:
            continue
        title = doc.get("title") or ""
        body = doc.get("body") or ""
        title_lower = title.lower()
        body_lower = body.lower()
        meta_blob = " ".join(part for part in (
            doc.get("id") or "",
            doc.get("group") or "",
            doc.get("plugin") or "",
            " ".join(doc.get("keywords") or ()),
            " ".join(doc.get("related") or ()),
        ) if part).lower()

        title_terms = set(terms(title))
        meta_terms = set(terms(meta_blob))
        body_term_list = terms(body)
        body_terms = set(body_term_list)

        score = 0
        if query_lower in title_lower:
            score += 15
        if query_lower in meta_blob:
            score += 10
        if query_lower in body_lower:
            score += 5
        for token in query_terms:
            if token in title_terms or token in title_lower:
                score += 6
            if token in meta_terms or token in meta_blob:
                score += 4
            if token in body_terms:
                score += 1 + min(3, body_term_list.count(token)) // 2

        if score > 0:
            scored.append((score, doc.get("order", 999), doc["id"], doc))

    scored.sort(key=lambda row: (-row[0], row[1], row[2]))
    hits = []
    for _, _, _, doc in scored[:limit]:
        hits.append({
            "id": doc["id"],
            "title": doc["title"],
            "category": doc["category"],
            "group": doc.get("group"),
            "plugin": doc.get("plugin"),
            "target": doc.get("target"),
            "tour": doc.get("tour"),
            "excerpt": _excerpt(doc.get("body") or "", query_lower, query_terms),
        })
    return {"hits": hits, "total": len(scored)}


def _extract_section(body, section_query):
    needle = section_query.strip().lower()
    if not needle:
        return body
    matches = list(_HEADING_RE.finditer(body))
    for idx, match in enumerate(matches):
        level = len(match.group(1))
        heading = match.group(2).strip().lower()
        if needle in heading:
            start = match.start()
            end = len(body)
            for later in matches[idx + 1:]:
                if len(later.group(1)) <= level:
                    end = later.start()
                    break
            return body[start:end].strip()
    return body


def read_doc(codex_sync, doc_id, section=None, max_chars=3500):
    """Read one document (or section) by doc_id from the unified corpus."""
    docs = codex_sync.all_docs()
    by_id = {doc["id"]: doc for doc in docs}
    doc = by_id.get(doc_id) or by_id.get(f"guide:{doc_id}")
    if doc is None:
        return tool_error("doc_not_found")
    body = doc.get("body") or ""
    if section:
        body = _extract_section(body, section)
    truncated = len(body) > max_chars
    return {
        "id": doc["id"],
        "title": doc["title"],
        "category": doc["category"],
        "plugin": doc.get("plugin"),
        "target": doc.get("target"),
        "tour": doc.get("tour"),
        "related": list(doc.get("related") or []),
        "body": body[:max_chars],
        "truncated": truncated,
        "sections": [match.group(2).strip() for match in _HEADING_RE.finditer(body)] if truncated else [],
    }


def _error_log_paths(server):
    candidates = []
    explicit = getattr(server, "error_log_path", None)
    if explicit:
        candidates.append(Path(explicit))
    privacy_config = getattr(server, "privacy_config", None)
    if privacy_config:
        candidates.append(Path(privacy_config).parent / "logs" / ERROR_FILE)
    state_dir = getattr(server, "state_dir", None)
    if state_dir:
        candidates.append(Path(state_dir) / "logs" / ERROR_FILE)
    return candidates


def _read_recent_errors(server, limit=MAX_ERROR_RECORDS):
    for path in _error_log_paths(server):
        if not path.is_file():
            continue
        try:
            lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            continue
        records = []
        for raw in lines[-limit:]:
            raw = raw.strip()
            if not raw:
                continue
            try:
                parsed = json.loads(raw)
            except ValueError:
                continue
            if isinstance(parsed, dict):
                records.append({
                    k: parsed[k] for k in ("t", "component", "code", "message", "detail", "req", "count")
                    if k in parsed
                })
        return records
    return []


def read_diagnostics(server, egress, scope="summary"):
    """Read redacted diagnostics across runtime, errors, permissions and services."""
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
        result["errors"] = _read_recent_errors(server, limit=MAX_ERROR_RECORDS)

    if scope in ("summary", "permissions", "all"):
        consent = getattr(server, "consent", None)
        perms = consent.snapshot()[0] if consent is not None else {}
        obs = server.observation_state() if hasattr(server, "observation_state") else {}
        result["permissions"] = {
            "sharing": perms,
            "observation": obs,
        }

    if scope in ("summary", "services", "all"):
        result["services"] = {
            "voice": caps["voice"],
            "motion": plugin_state.service(server, "motion"),
            "mocap": plugin_state.service(server, "mocap"),
        }

    return sanitize_diagnostics(egress, result)


def validate_guide_actions(raw_actions):
    """Strictly validate a list of UI action cards; returns normalized list or raises ValueError."""
    if not isinstance(raw_actions, list) or not 1 <= len(raw_actions) <= MAX_ACTIONS_PER_TURN:
        raise ValueError("invalid_guide_action")
    cleaned = []
    for item in raw_actions:
        if not isinstance(item, dict):
            raise ValueError("invalid_guide_action")
        kind = item.get("kind")
        label = item.get("label")
        if kind not in VALID_ACTION_KINDS or not isinstance(label, str):
            raise ValueError("invalid_guide_action")
        label = label.strip()
        if not 1 <= len(label) <= 40 or _SCRIPT_RE.search(label):
            raise ValueError("invalid_guide_action")

        if kind == "open_page":
            if set(item) - {"kind", "label", "target"}:
                raise ValueError("invalid_guide_action")
            target = item.get("target")
            if not isinstance(target, dict) or target.get("page") not in VALID_PAGES:
                raise ValueError("invalid_guide_action")
            if not set(target) <= {"page", "group", "pane", "item", "tab", "view", "focus"}:
                raise ValueError("invalid_guide_action")
            norm_target = {"page": target["page"]}
            for key, val in target.items():
                if key == "page":
                    continue
                if not isinstance(val, str) or not _TARGET_VALUE_RE.fullmatch(val):
                    raise ValueError("invalid_guide_action")
                norm_target[key] = val
            cleaned.append({"kind": kind, "label": label, "target": norm_target})
        elif kind == "start_tour":
            if set(item) - {"kind", "label", "tour_id"}:
                raise ValueError("invalid_guide_action")
            tour_id = item.get("tour_id")
            if not isinstance(tour_id, str) or not _TOUR_ID_RE.fullmatch(tour_id):
                raise ValueError("invalid_guide_action")
            cleaned.append({"kind": kind, "label": label, "tour_id": tour_id})
        elif kind == "open_codex":
            if set(item) - {"kind", "label", "doc_id", "guide_id", "tab"}:
                raise ValueError("invalid_guide_action")
            doc_id = item.get("doc_id")
            guide_id = item.get("guide_id")
            tab = item.get("tab")
            if doc_id is None and guide_id is None and tab is None:
                raise ValueError("invalid_guide_action")
            entry = {"kind": kind, "label": label}
            if doc_id is not None:
                if not isinstance(doc_id, str) or not _SLUG_RE.fullmatch(doc_id) or _SCRIPT_RE.search(doc_id):
                    raise ValueError("invalid_guide_action")
                entry["doc_id"] = doc_id
            if guide_id is not None:
                if not isinstance(guide_id, str) or not _SLUG_RE.fullmatch(guide_id) or _SCRIPT_RE.search(guide_id):
                    raise ValueError("invalid_guide_action")
                entry["guide_id"] = guide_id
            if tab is not None:
                if tab not in VALID_CODEX_TABS:
                    raise ValueError("invalid_guide_action")
                entry["tab"] = tab
            cleaned.append(entry)
        elif kind == "ask_followup":
            if set(item) - {"kind", "label", "prompt"}:
                raise ValueError("invalid_guide_action")
            prompt = item.get("prompt")
            if not isinstance(prompt, str) or not 1 <= len(prompt.strip()) <= 300 or _SCRIPT_RE.search(prompt):
                raise ValueError("invalid_guide_action")
            cleaned.append({"kind": kind, "label": label, "prompt": prompt.strip()})
    return cleaned


def _has_forbidden_key(obj):
    if isinstance(obj, dict):
        for key, value in obj.items():
            if isinstance(key, str) and _SECRET_KEY_RE.search(key):
                return True
            if _has_forbidden_key(value):
                return True
    elif isinstance(obj, list):
        return any(_has_forbidden_key(item) for item in obj)
    return False


def _expand_plugin_prereqs(changes):
    """When turning a plugin ON, automatically include any missing required prerequisites."""
    expanded = dict(changes)
    pending = [key.removeprefix("plugins.") for key, val in changes.items()
               if key.startswith("plugins.") and val is True]
    seen = set()
    while pending:
        pid = pending.pop(0)
        if pid in seen:
            continue
        seen.add(pid)
        for req in plugins.REQUIRES.get(pid, ()):
            parts = req.split("|")
            satisfied = any(
                expanded.get(f"plugins.{part}") is True
                or (f"plugins.{part}" not in expanded and plugins.switched(part))
                for part in parts
            )
            if not satisfied:
                chosen = parts[0]
                expanded[f"plugins.{chosen}"] = True
                pending.append(chosen)
    return expanded


def validate_config_changes(changes):
    """Validate changes against the explicit safe allowlist and hard security guard.
    Returns (expanded_changes, error_dict_or_None)."""
    if not isinstance(changes, dict) or not 1 <= len(changes) <= 10:
        return None, tool_error("invalid_config_value")
    if _has_forbidden_key(changes):
        return None, {
            "error": {
                "code": "secret_or_forbidden_setting",
                "retryable": False,
                "message": "Credentials, keys, tokens and secrets cannot be modified through chat. "
                           "Use app_guide_action with kind='open_page' to focus the credential input on the settings page instead.",
            }
        }
    for key, value in changes.items():
        if not isinstance(key, str):
            return None, tool_error("invalid_config_value")
        if key.startswith("plugins."):
            plugin_id = key.removeprefix("plugins.")
            if plugin_id not in VALID_PLUGIN_IDS:
                return None, {
                    "error": {
                        "code": "secret_or_forbidden_setting",
                        "retryable": False,
                        "message": f"Unknown or unsupported setting '{key}'. "
                                   "Use app_guide_action with kind='open_page' to guide the user instead.",
                    }
                }
            if type(value) is not bool:
                return None, tool_error("invalid_config_value")
        elif key in SAFE_SCALAR_SETTINGS:
            if key == "voice_provider":
                if value not in VALID_VOICE_PROVIDERS:
                    return None, tool_error("invalid_config_value")
            elif key == "reply_language":
                if value not in REPLY_LANGUAGES:
                    return None, tool_error("invalid_config_value")
            elif type(value) is not bool:
                return None, tool_error("invalid_config_value")
        else:
            return None, {
                "error": {
                    "code": "secret_or_forbidden_setting",
                    "retryable": False,
                    "message": f"Setting '{key}' cannot be modified via chat. "
                               "Use app_guide_action with kind='open_page' to open the relevant settings page instead.",
                }
            }
    return _expand_plugin_prereqs(changes), None


def _write_config_json(path, plugin_updates, scalar_updates):
    """Merge safe plugin and scalar keys into config.json; raises config_file.ConfigUnreadable when it cannot be read."""
    def merged(body):
        if plugin_updates:
            current_plugins = dict(body.get("plugins")) if isinstance(body.get("plugins"), dict) else {}
            current_plugins.update(plugin_updates)
            body["plugins"] = current_plugins
        body.update(scalar_updates)

    config_file.update(path, merged)


def apply_config_changes(controller, changes):
    """Apply validated safe changes after user approval; returns {applied, restart_needed, changes}."""
    server = controller.server
    restart_needed = False
    plugin_updates = {}
    file_scalars = {}

    for key, value in changes.items():
        if key.startswith("plugins."):
            plugin_id = key.removeprefix("plugins.")
            plugin_updates[plugin_id] = value
            restart_needed = True
        elif key == "voice_provider":
            file_scalars["voice_provider"] = value
            restart_needed = True
        elif key == "companion_mode":
            server.gate.set_companion(value)
        elif key == "quiet_enabled":
            _, ranges = server.gate.quiet_settings
            server.gate.set_quiet(value, ranges)
        elif key == "reply_language":
            controller.configure({"reply_language": value})
        elif key == "mute":
            server.muted = value
            if getattr(server, "voice", None) is not None:
                server.voice.set_muted(value)
            file_scalars["mute"] = value

    if (plugin_updates or file_scalars) and getattr(server, "privacy_config", None):
        _write_config_json(server.privacy_config, plugin_updates, file_scalars)

    changed_keys = list(changes.keys())
    feed = getattr(server, "feed", None)
    if feed is not None and changed_keys:
        feed.publish("settings_changed", {"keys": changed_keys, "restart_needed": restart_needed})

    return {
        "applied": True,
        "restart_needed": restart_needed,
        "changes": dict(changes),
    }


class ProductGuideTurn:
    """Per-turn product guide tool handler attached to a foreground or read-only character run."""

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
        schemas = {d["name"]: d["input_schema"] for d in self.tool_definitions()}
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
            if set(args) != {"changes", "reason"} or not isinstance(args.get("reason"), str) or not 1 <= len(args["reason"].strip()) <= 200:
                return tool_error("invalid_config_value")
            expanded, err = validate_config_changes(args["changes"])
            if err is not None:
                return err
            reason = args["reason"].strip()
            language = self.controller.semantic.reply()
            summary = ", ".join(f"{k}={v}" for k, v in expanded.items())
            title = localized(CONFIG_CARD_TITLE, language).format(summary[:120])
            outcome = approved(
                self.controller.interactions,
                self.run_id,
                title,
                {"changes": expanded, "reason": reason},
                valid=self.current,
                character_id=self.character_id,
                scope_id=self.scope_id,
                language=language,
            )
            if outcome != "allowed":
                return tool_error(REFUSED[outcome])
            return apply_config_changes(self.controller, expanded)

        try:
            _validate_arguments(args, schemas[name])
        except WorkspaceError:
            return tool_error("invalid_arguments")

        if name == "app_capabilities_read":
            return read_capabilities(self.server)

        if name == "app_docs_search":
            codex = get_codex_sync(self.server)
            return search_docs(
                codex,
                args["query"],
                category=args.get("category", "all"),
                limit=args.get("limit", 5),
            )

        if name == "app_docs_read":
            codex = get_codex_sync(self.server)
            return read_doc(
                codex,
                args["doc_id"],
                section=args.get("section"),
                max_chars=args.get("max_chars", 3500),
            )

        if name == "app_diagnostics_read":
            egress = getattr(self.server, "egress", None)
            return read_diagnostics(self.server, egress, scope=args.get("scope", "summary"))

        return tool_error("unknown_product_guide_tool")
