from character.routes import looks_settings_of
from character_library import PackageError

WAIT_S = 10.0  # s agentd waits for a set_appearance reply

OUTFITS_LIST_TOOL = {"name": "avatar_outfits_list", "description":
    "List what your current character can wear with avatar_outfit: appearances [{id, name, kind, desc}], "
    "mod_settings {appearance id: {settings: [{id, name, values, default}]}} of the appearances that have mod "
    "switches, and current {appearance, values}: what you wear now and its switch values, or null when unknown.",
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
                 "required": ["appearance", "values"], "additionalProperties": False}},
        "additionalProperties": False}}


def package_appearances(pack):
    return [{k: a[k] for k in ("id", "name", "kind", "desc") if k in a} for a in pack.get("appearances", [])]


def _switches(mods, listed):
    """{switch id: its values} of the appearance whose mods a change sets."""
    return {s["id"]: [v["value"] for v in s["values"]]
            for s in listed["mod_settings"].get(mods["appearance"], {}).get("settings", [])}


def _refusal(change, listed):
    """The reason a change does not fit the character's list; None when it fits."""
    appearances = {a["id"] for a in listed["appearances"]}
    if "appearance" in change and change["appearance"] not in appearances:
        return "unknown_appearance"
    if "mod_settings" in change:
        mods = change["mod_settings"]
        if mods["appearance"] not in appearances:
            return "unknown_appearance"
        switches = _switches(mods, listed)
        if not mods["values"].keys() <= switches.keys():
            return "unknown_mod_setting"
        if any(value not in switches[switch] for switch, value in mods["values"].items()):
            return "invalid_mod_value"
    return None


class Looks:
    def __init__(self, server):
        self.server = server

    def outfits(self):
        listed = self._listed()
        if "error" in listed:
            return listed
        receipt = self.server.shell.ask("looks", {"character": listed["character"]}, WAIT_S)
        if receipt is None or not receipt["ok"]:
            return {**listed, "current": None}
        shown = receipt["result"]
        switches = _switches(shown, listed)  # the shell remembers a switch that this package no longer has
        return {**listed, "current": {**shown, "values": {k: v for k, v in shown["values"].items() if v in switches.get(k, ())}}}

    def _listed(self):
        server = self.server
        try:
            package = server.characters.package(server.character)
            pack, table = looks_settings_of(server, package)
        except PackageError as error:
            return {"error": {"code": str(error)}}
        except ValueError:
            return {"error": {"code": "unknown_character"}}
        return {"character": package.id,
                "appearances": package_appearances(pack or {})
                + [{"id": worn.id, "name": worn.name, "kind": "imported"} for worn in server.characters.worn(package.id)],
                # What the mouse can take off her is for the user to say.
                "mod_settings": {look: {"settings": [s for s in entry["settings"] if s.get("category") != "pull"]} for look, entry in table["appearances"].items() if entry["settings"]}}

    def change(self, args):
        change = {key: args[name] for name, key in (("appearance", "appearance"), ("mods", "mod_settings")) if name in args}
        if not change:
            return {"error": {"code": "invalid_arguments"}}
        listed = self._listed()
        if "error" in listed:
            return listed
        reason = _refusal(change, listed)
        if reason is not None:
            return {"ok": False, "reason": reason}
        if "mod_settings" in change:
            change["mod_settings"] = {**change["mod_settings"], "switches": _switches(change["mod_settings"], listed)}
        receipt = self.server.shell.ask("looks", {"character": listed["character"], **change}, WAIT_S)
        if receipt is None:
            return {"ok": False, "reason": "timeout"}
        return {"ok": receipt["ok"], **({"reason": receipt["reason"]} if "reason" in receipt else {}), **receipt["result"]}
