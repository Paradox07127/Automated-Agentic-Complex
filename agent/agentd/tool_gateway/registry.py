from dataclasses import dataclass

from infra.mcp_stdio import schema
from infra.schema import problems
from tool_gateway.computer_use import GUIDE_TOOLS, TOOLS as DESKTOP_TOOLS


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
    modes: tuple
    start: tuple  # the modes whose runs hold it from the start; in the other modes of STARTS the model loads it when needed


# A mode that is not named here has few tools, and its runs hold them all.
STARTS = {
    "actions": ("knowledge_search", "knowledge_read", "lore_read", "coding_sessions", "web_search", "web_fetch", "memory_propose", "timed",
                "app_docs_search", "app_config_change", "avatar_move", "ask_user", "work_start", "work_manage", "artifact_write"),
    "background": ("knowledge_search", "knowledge_read", "web_search", "web_fetch", "document_read", "artifact_write",
                   "artifact_read", "ask_user"),
}


def _family(family, modes, names):
    return {name: ToolSpec(family, modes, tuple(mode for mode in modes if name in STARTS.get(mode, (name,)))) for name in names}


BUILTIN = {
    # Her own lines (embodied_only) carry no knowledge tool: the turn's material is all they draw on.
    **_family("knowledge", ("actions", "read_only", "side", "background"), (
        "knowledge_search", "knowledge_read", "observation_changes", "observation_image", "lore_read")),
    **_family("knowledge", ("actions", "read_only", "side"), ("coding_sessions",)),
    **_family("desktop", ("actions",), (
        "desktop_status", "desktop_observe", "desktop_act")),
    **_family("desktop", ("actions", "read_only", "side"), ("desktop_show", "desktop_wait_user")),
    **_family("embodied", ("actions", "embodied_only"), (
        "avatar_face", "avatar_move", "avatar_outfits_list")),
    # Companion saves what she wears as the user's own choice: only the user's own turn may change it.
    **_family("embodied", ("actions",), ("avatar_outfit",)),
    **_family("workspace", ("actions", "background"), (
        "artifact_write", "artifact_read", "document_read")),
    **_family("task", ("actions", "background"), ("artifact_read_previous",)),
    # side: the reply to what the user says while she works; it may set down what needs no file and no screen.
    **_family("memory", ("actions", "side"), ("memory_propose",)),
    **_family("orchestration", ("actions", "side"), (
        "timed", "focus_start", "focus_extend", "focus_skip_break", "focus_stop", "focus_status",
        "game_dailies", "card_table")),
    **_family("orchestration", ("actions",), (
        "desktop_live", "work_start", "work_manage", "game_dailies_setup")),
    **_family("interaction", ("actions", "background"), ("ask_user",)),
    **_family("web", ("actions", "read_only", "side", "background"), ("web_search", "web_fetch")),
    **_family("product_guide", ("actions", "read_only", "side"), (
        "app_capabilities_read", "app_docs_search", "app_docs_read", "app_diagnostics_read", "app_guide_action")),
    **_family("product_guide", ("actions",), ("app_config_change",)),
}


class ToolSource:
    """Tools of one run. open(current): current() is False once the run may no longer act."""
    spawned = guide_actions = ()

    def open(self, current):
        self.current = current


def check(definition, args):
    """The error for arguments outside the tool's schema, else None. The one place they are checked against it."""
    found = next(problems(definition["input_schema"], args), None)
    return None if found is None else tool_error("invalid_arguments", message=f"{found[0] or '$'}: {found[1]}")


class Offer:
    """The tools of a run's sources that its mode allows. Keeps the order of the sources, which feeds the session key."""

    def __init__(self, mode, sources):
        self.mode, self.sources = mode, sources
        self.definitions, self.tools = [], {}
        for source in sources:
            for definition in source.tool_definitions():
                if definition["name"] in BUILTIN:
                    self.tools[definition["name"]] = source, definition
                    spec = BUILTIN[definition["name"]]
                    if mode in spec.modes:
                        self.definitions.append(definition if mode in spec.start else {**definition, "deferred": True})

    def admit(self, name, args):
        """(the source to call, the arguments, None), or the error as the third."""
        if name not in self.tools:
            return None, args, {"error": {"code": "tool_not_available"}}
        spec = BUILTIN[name]
        if self.mode not in spec.modes:
            return None, args, {"error": {"code": "tool_not_allowed_in_mode", "mode": self.mode,
                                          "message": f"{name} is not available in this run's {self.mode} mode."}}
        source, definition = self.tools[name]
        if isinstance(args, dict):  # a model may send null for an argument it leaves out
            args = {key: value for key, value in args.items() if value is not None}
        # computer_use.validate checks a desktop call on every path that leads to one.
        return source, args, None if spec.family == "desktop" else check(definition, args)


ASKED = (" Before an act with a consequence a card asks the user, unless they told you to do that very act: so act, do not ask them in "
         "words, and after a no leave it. When the user wants to be asked before each step, ask them in words before each one and wait for "
         "their answer.")


def native_definitions(*, desktop, act=False):
    from observation.facing_decisions import FACING_TOOL
    from motion.performer import MOVE_TOOL
    from character.looks import OUTFIT_TOOL, OUTFITS_LIST_TOOL
    tools = [{"name": t["name"], "description": t["description"] + (ASKED if t["name"] == "desktop_act" else ""), "input_schema": t["inputSchema"]}
             for t in DESKTOP_TOOLS + GUIDE_TOOLS if act or t["name"] != "desktop_act"] if desktop else []
    return [*tools, FACING_TOOL, MOVE_TOOL, OUTFITS_LIST_TOOL, OUTFIT_TOOL]
