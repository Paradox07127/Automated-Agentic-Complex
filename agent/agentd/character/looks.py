from character.routes import mod_settings_of
from character_library import PackageError

WAIT_S = 10.0  # s agentd waits for a set_appearance reply
APPEARANCE_FIELDS = ("id", "name", "kind", "desc")

OUTFITS_LIST_TOOL = {"name": "avatar_outfits_list", "description":
    "List what your current character can wear with avatar_outfit: appearances [{id, name, kind, desc}], "
    "mod_settings {appearance id: {settings: [{id, name, values, default}]}} of the appearances that have mod "
    "switches, and current {appearance, values}: what you wore and its switch values after your last avatar_outfit, "
    "or null before one.",
    "input_schema": {"type": "object", "properties": {}, "additionalProperties": False}}

_ID = {"type": "string", "minLength": 1, "maxLength": 64}
OUTFIT_TOOL = {"name": "avatar_outfit", "description":
    "Change your own outfit when it fits the conversation: give at least one of appearance and mods, with ids and "
    "values from avatar_outfits_list. It is remembered as if the user had picked it. Returns what you now wear; with ok false "
    "do not describe the change as done.",
    "input_schema": {"type": "object", "properties": {
        "appearance": {**_ID, "description": "An appearance id to wear."},
        "mods": {"type": "object", "description": "Switch values of one appearance's mod settings; the switches left "
                 "out keep their value.",
                 "properties": {"appearance": _ID, "values": {"type": "object", "maxProperties": 64,
                                "additionalProperties": {"type": "integer", "minimum": 0, "maximum": 255}}},
                 "required": ["appearance", "values"], "additionalProperties": False},
        "reason": {"type": "string", "minLength": 1, "maxLength": 200,
                   "description": "Short note on why, for the log; not spoken."}},
        "required": ["reason"], "additionalProperties": False}}


def _id(value):
    return isinstance(value, str) and 1 <= len(value) <= 64


def _values(value):
    return isinstance(value, dict) and len(value) <= 64 and all(_id(k) and type(v) is int for k, v in value.items())


def _change(args):
    """The `looks` event's change for well-formed avatar_outfit args; None for others."""
    if not isinstance(args, dict) or not set(args) <= {"appearance", "mods", "reason"} or set(args) == {"reason"} \
            or not isinstance(args.get("reason"), str) or not 1 <= len(args["reason"]) <= 200:
        return None
    change = {}
    if "appearance" in args:
        if not _id(args["appearance"]):
            return None
        change["appearance"] = args["appearance"]
    if "mods" in args:
        mods = args["mods"]
        if not isinstance(mods, dict) or set(mods) != {"appearance", "values"} or not _id(mods["appearance"]) \
                or not _values(mods["values"]) or not mods["values"]:
            return None
        change["mod_settings"] = {"appearance": mods["appearance"], "values": mods["values"]}
    return change


def _refusal(change, listed):
    """The reason a well-formed change does not fit the character's list; None when it fits."""
    appearances = {a["id"] for a in listed["appearances"]}
    if "appearance" in change and change["appearance"] not in appearances:
        return "unknown_appearance"
    if "mod_settings" in change:
        mods = change["mod_settings"]
        if mods["appearance"] not in appearances:
            return "unknown_appearance"
        settings = {s["id"]: s for s in listed["mod_settings"].get(mods["appearance"], {}).get("settings", [])}
        if not set(mods["values"]) <= set(settings):
            return "unknown_mod_setting"
        if any(value not in {v["value"] for v in settings[switch]["values"]} for switch, value in mods["values"].items()):
            return "invalid_mod_value"
    return None


class Looks:
    def __init__(self, server):
        self.server, self._current = server, None

    def outfits(self):
        server = self.server
        try:
            package = server.characters.package(server.character)
            pack, table = mod_settings_of(package)
        except PackageError as error:
            return {"error": {"code": str(error)}}
        except ValueError:
            return {"error": {"code": "unknown_character"}}
        current = self._current
        return {"character": package.id,
                "appearances": [{k: a[k] for k in APPEARANCE_FIELDS if k in a} for a in (pack or {}).get("appearances", [])],
                "mod_settings": table["appearances"],
                "current": {"appearance": current["appearance"], "values": current["values"]}
                if current is not None and current["character"] == package.id else None}

    def change(self, args):
        change = _change(args)
        if change is None:
            return {"error": {"code": "invalid_arguments"}}
        listed = self.outfits()
        if "error" in listed:
            return listed
        reason = _refusal(change, listed)
        if reason is not None:
            return {"ok": False, "reason": reason}

        def took(receipt):
            if receipt["ok"]:
                self._current = {"character": listed["character"], **receipt["result"]}
        receipt = self.server.shell.ask("looks", {"character": listed["character"], **change}, WAIT_S, took)
        if receipt is None:
            return {"ok": False, "reason": "timeout"}
        return {"ok": receipt["ok"], **({"reason": receipt["reason"]} if "reason" in receipt else {}), **receipt["result"]}
