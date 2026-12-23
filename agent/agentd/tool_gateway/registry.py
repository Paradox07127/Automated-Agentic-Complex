"""Which of the built-in tools each run mode allows, and their families. Schemas stay in their family modules."""
from dataclasses import dataclass

from infra.mcp_stdio import schema
from tool_gateway.computer_use import ACT_TOOLS, GUIDE_TOOLS, TOOLS as DESKTOP_TOOLS, desktop_task_tool


def tool_error(code, **detail):
    return {"error": {"code": code, "retryable": False, **detail}}


def tool(name, description, properties=None, required=()):
    return {"name": name, "description": description, "input_schema": schema(properties, required)}


def paged(records, args):
    """(the records args' offset and limit select, default 0 and 10; the offset after them, None at the end)."""
    offset = args.get("offset", 0)
    page = records[offset:offset + args.get("limit", 10)]
    return page, offset + len(page) if offset + len(page) < len(records) else None


@dataclass(frozen=True)
class ToolSpec:
    family: str
    modes: tuple  # of actions, embodied_only, read_only, background


def _family(family, modes, names):
    return {name: ToolSpec(family, modes) for name in names}


EFFECT_TOOLS = ("desktop_act", "desktop_task")  # their handler runs inside EffectLedger.effect()
BUILTIN = {
    # Her own lines (embodied_only) carry no knowledge tool: the turn's material is all they draw on.
    **_family("knowledge", ("actions", "read_only", "background"), (
        "personal_profile", "knowledge_search", "knowledge_read", "task_context", "behavior_context",
        "observation_status", "observation_search", "observation_read", "observation_changes",
        "observation_image", "observation_refresh", "lore_read")),
    **_family("desktop", ("actions",), (
        "desktop_status", "desktop_observe", "desktop_act", "desktop_verify", "desktop_cancel", "desktop_task")),
    **_family("desktop", ("actions", "read_only"), ("desktop_show", "desktop_wait_user")),
    **_family("embodied", ("actions", "embodied_only"), (
        "avatar_face", "avatar_facing_status", "avatar_motions_list", "avatar_motion", "avatar_move",
        "avatar_outfits_list")),
    # Companion saves what she wears as the user's own choice: only the user's own turn may change it.
    **_family("embodied", ("actions",), ("avatar_outfit",)),
    **_family("workspace", ("actions", "background"), (
        "artifact_write", "artifact_read", "artifact_verify", "document_read")),
    **_family("task", ("actions", "background"), ("task_plan", "artifact_read_previous")),
    **_family("memory", ("actions",), ("memory_propose",)),
    **_family("orchestration", ("actions",), (
        "desktop_live", "schedule_propose", "schedules_list", "schedule_update", "settings_read", "settings_update",
        "dispatch_session", "dispatch_status", "reminders_list", "reminder_create", "reminder_update", "goals_list",
        "goal_create", "goal_update", "background_start", "background_status", "background_cancel", "task_continue",
        "focus_start", "focus_stop")),
    **_family("orchestration", ("actions", "read_only"), ("focus_status",)),
    **_family("interaction", ("actions", "background"), ("ask_user",)),
    **_family("web", ("actions", "read_only", "background"), ("web_search", "web_fetch")),
    **_family("product_guide", ("actions", "read_only"), (
        "app_capabilities_read", "app_docs_search", "app_docs_read", "app_diagnostics_read", "app_guide_action")),
    **_family("product_guide", ("actions",), ("app_config_propose",)),
}


@dataclass(frozen=True)
class Offer:
    definitions: list  # the ones this mode allows: what the model sees
    families: dict  # name -> family of every one offered, the refused too
    mode: str
    refused: frozenset  # offered names this mode does not allow

    def refusal(self, name):
        if name not in self.refused: return None
        return {"error": {"code": "tool_not_allowed_in_mode", "mode": self.mode,
                          "message": f"{name} is not available in this run's {self.mode} mode."}}


def offer(mode, definitions):
    """Keeps the order of definitions, which feeds the session key; a name that is not built in is dropped."""
    kept = [d for d in definitions if d["name"] in BUILTIN]
    refused = frozenset(d["name"] for d in kept if mode not in BUILTIN[d["name"]].modes)
    return Offer([d for d in kept if d["name"] not in refused], {d["name"]: BUILTIN[d["name"]].family for d in kept},
                 mode, refused)


def native_definitions(*, desktop, act=False, desktop_task=()):
    """act: with computer use on; desktop_task: the modes it can run in now."""
    from observation.facing_decisions import FACING_TOOL, FACING_STATUS_TOOL
    from motion.performer import MOTION_TOOL, MOTIONS_LIST_TOOL, MOVE_TOOL
    from character.looks import OUTFIT_TOOL, OUTFITS_LIST_TOOL
    tools = [{"name": t["name"], "description": t["description"], "input_schema": t["inputSchema"]}
             for t in DESKTOP_TOOLS + GUIDE_TOOLS if act or t["name"] not in ACT_TOOLS] if desktop else []
    return [*tools, *([desktop_task_tool(desktop_task)] if desktop and desktop_task else []), FACING_TOOL,
            FACING_STATUS_TOOL, MOTIONS_LIST_TOOL, MOTION_TOOL, MOVE_TOOL, OUTFITS_LIST_TOOL, OUTFIT_TOOL]
