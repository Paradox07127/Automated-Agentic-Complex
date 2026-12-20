"""Tool registry: metadata for every tool a model can be offered. Schemas stay in their family modules; offer() shows the
model only the registered definitions its mode allows."""
from dataclasses import dataclass

from tool_gateway.computer_use import ACT_TOOLS, GUIDE_TOOLS, TOOLS as DESKTOP_TOOLS, desktop_task_tool

MODES = ("actions", "embodied_only", "read_only", "background")


def tool_error(code):
    """The result of a tool call that failed: {"error": {"code", "retryable"}}."""
    return {"error": {"code": code, "retryable": False}}


def tool(name, description, properties=None, required=()):
    """A tool definition whose input is an object of exactly properties."""
    return {"name": name, "description": description, "input_schema": {"type": "object", "properties": properties or {},
            "required": list(required), "additionalProperties": False}}


def paged(records, args):
    """(the records args' offset and limit select, default 0 and 10; the offset after them, None at the end)."""
    offset = args.get("offset", 0)
    page = records[offset:offset + args.get("limit", 10)]
    return page, offset + len(page) if offset + len(page) < len(records) else None


@dataclass(frozen=True)
class ToolSpec:
    name: str
    family: str        # knowledge|workspace|task|memory|orchestration|interaction|desktop|embodied|web
    effect: str        # read|write|external_write|desktop_input|embodied
    grant: str         # none|run_actions|scope|card|native_panel
    callers: frozenset  # character|character_side|character_background|own_session
    modes: frozenset   # subset of MODES
    receipt: bool = False  # True: the handler runs inside EffectLedger.effect()


def _family(family, modes, callers, tools):
    return {name: ToolSpec(name, family, effect, grant, frozenset(callers), frozenset(modes), receipt)
            for name, effect, grant, receipt in tools}


_FOREGROUND = ("character",)
_WORK = ("character", "character_background")
BUILTIN = {
    **_family("knowledge", MODES, ("character", "character_side", "character_background"), [
        (name, "read", "none", False) for name in (
            "personal_profile", "knowledge_search", "knowledge_read", "task_context", "behavior_context",
            "observation_status", "observation_search", "observation_read", "observation_changes",
            "observation_image", "observation_refresh")]),
    **_family("desktop", ("actions",), ("character", "own_session"), [
        ("desktop_status", "read", "none", False), ("desktop_observe", "read", "native_panel", False),
        ("desktop_act", "desktop_input", "native_panel", True), ("desktop_verify", "read", "native_panel", False),
        ("desktop_cancel", "write", "none", False)]),
    **_family("desktop", ("actions",), _FOREGROUND, [
        ("desktop_task", "desktop_input", "native_panel", True)]),
    # agentd's own, on the guide: they read and frame, never act.
    **_family("desktop", ("actions", "read_only"), _FOREGROUND, [
        ("desktop_show", "read", "none", False), ("desktop_wait_user", "read", "native_panel", False)]),
    **_family("embodied", ("actions", "embodied_only"), _FOREGROUND, [
        ("avatar_face", "embodied", "none", False), ("avatar_facing_status", "read", "none", False),
        ("avatar_motions_list", "read", "none", False), ("avatar_motion", "embodied", "none", False),
        ("avatar_outfits_list", "read", "none", False)]),
    # Companion saves what she wears as the user's own choice: only the user's own turn may change it.
    **_family("embodied", ("actions",), _FOREGROUND, [("avatar_outfit", "write", "none", False)]),
    **_family("workspace", ("actions", "background"), _WORK, [
        ("artifact_write", "write", "scope", False), ("artifact_read", "read", "scope", False), ("artifact_verify", "read", "scope", False),
        ("document_read", "read", "scope", False)]),
    **_family("task", ("actions", "background"), _WORK, [
        ("task_plan", "write", "run_actions", False), ("artifact_read_previous", "read", "scope", False)]),
    **_family("memory", ("actions",), _FOREGROUND, [("memory_propose", "write", "run_actions", False)]),
    **_family("orchestration", ("actions",), _FOREGROUND, [
        ("desktop_live", "write", "native_panel", False),
        ("schedule_propose", "write", "run_actions", False), ("schedules_list", "read", "none", False),
        ("schedule_update", "write", "card", False), ("settings_read", "read", "none", False), ("settings_update", "write", "run_actions", False),
        ("dispatch_session", "external_write", "card", False), ("dispatch_status", "read", "none", False),
        ("reminders_list", "read", "none", False), ("reminder_create", "write", "run_actions", False),
        ("reminder_update", "write", "run_actions", False), ("goals_list", "read", "none", False),
        ("goal_create", "write", "run_actions", False), ("goal_update", "write", "run_actions", False),
        ("background_start", "write", "run_actions", False), ("background_status", "read", "none", False),
        ("background_cancel", "write", "run_actions", False), ("task_continue", "write", "run_actions", False),
        ("focus_start", "write", "run_actions", False), ("focus_stop", "write", "run_actions", False)]),
    **_family("orchestration", ("actions", "read_only"), _FOREGROUND, [("focus_status", "read", "none", False)]),
    **_family("interaction", ("actions", "background"), _WORK, [("ask_user", "read", "none", False)]),
    # web_fetch asks once per host in a run (policy.web).
    **_family("web", ("actions", "read_only", "background"), _WORK, [
        ("web_search", "read", "none", False), ("web_fetch", "read", "card", False)]),
}


@dataclass(frozen=True)
class Offer:
    definitions: list  # the ones this mode allows: what the model sees
    families: dict  # of every registered name offered, so a call to a refused one gets refusal()
    mode: str
    refused: frozenset  # offered names this mode does not allow

    def family(self, name):
        """None: the name was not offered to this run."""
        return self.families.get(name)

    def refusal(self, name):
        """The tool error for an offered name outside this run's mode; None when the mode allows it."""
        if name not in self.refused: return None
        return {"error": {"code": "tool_not_allowed_in_mode", "mode": self.mode,
                          "message": f"{name} is not available in this run's {self.mode} mode."}}


class ToolRegistry:
    def offer(self, mode, definitions):
        """Keeps the order of definitions, which feeds the session key."""
        kept = [d for d in definitions if d["name"] in BUILTIN]
        refused = frozenset(d["name"] for d in kept if mode not in BUILTIN[d["name"]].modes)
        return Offer([d for d in kept if d["name"] not in refused], {d["name"]: BUILTIN[d["name"]].family for d in kept},
                     mode, refused)

    def native_definitions(self, *, desktop, act=False, desktop_task=()):
        """The desktop and embodied families in model format; desktop only while a Companion bridge exists (screen
        reading or computer use on), desktop_act and desktop_verify only with act (computer use on), desktop_task with
        the modes it can run in now."""
        from observation.facing_decisions import FACING_TOOL, FACING_STATUS_TOOL
        from motion.performer import MOTION_TOOL, MOTIONS_LIST_TOOL
        from character.looks import OUTFIT_TOOL, OUTFITS_LIST_TOOL
        tools = [{"name": t["name"], "description": t["description"], "input_schema": t["inputSchema"]}
                 for t in DESKTOP_TOOLS + GUIDE_TOOLS if act or t["name"] not in ACT_TOOLS] if desktop else []
        return [*tools, *([desktop_task_tool(desktop_task)] if desktop and desktop_task else []), FACING_TOOL,
                FACING_STATUS_TOOL, MOTIONS_LIST_TOOL, MOTION_TOOL, OUTFITS_LIST_TOOL, OUTFIT_TOOL]

    def mcp_tools(self, caller):
        return [t for t in DESKTOP_TOOLS if caller in BUILTIN[t["name"]].callers]


REGISTRY = ToolRegistry()
