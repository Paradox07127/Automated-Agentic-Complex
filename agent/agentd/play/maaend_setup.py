"""What the tasks of a MaaEnd configuration do and how they are set, by the words of the installed MaaEnd itself: its interface
files name and explain every task, option and choice, so that none of it is written here and an update of MaaEnd needs nothing.

What the user typed in is not read out: an account, a friend's name, a path. Only a number is, which its default shows."""
import copy
from html import unescape
import json
import re

from play.dailies import Refused, plain

PRETASK = "__MXU_PRETASK__"
QUOTED = r'("(?:\\.|[^"\\])*")'
COMMENT, COMMA = re.compile(QUOTED + r"|//[^\n]*|/\*.*?\*/", re.S), re.compile(QUOTED + r"|,(?=\s*[}\]])", re.S)
TAG = re.compile(r"</?[a-z][^>]*>")
NUMBER = re.compile(r"-?\d+(\.\d+)?")
SHOWN = 100  # choices of one option the model is told
SWITCH = {"on": ("Yes", "yes", "Y", "y"), "off": ("No", "no", "N", "n")}


def jsonc(path):
    text = path.read_text(encoding="utf-8-sig")
    try:
        return json.loads(text)
    except ValueError:
        bare = lambda found: found[1] or ""  # noqa: E731
        return json.loads(COMMA.sub(bare, COMMENT.sub(bare, text)))


def _rows(part, key):
    """The interface allows one pretask without a list around it."""
    found = part.get(key) or []
    return [found] if isinstance(found, dict) else found


class Setup:
    """The tasks of one saved configuration (instance), which change() changes in place."""

    def __init__(self, home, language, instance):
        """home: the folder of interface.json; language: MaaEnd's name of it."""
        about = jsonc(home / "interface.json")
        words = about["languages"].get(language)  # a MaaEnd without them is told by its own names
        self.words = jsonc(home / words) if words else {}
        self.tasks, self.options = {}, {}
        for part in (about, *(jsonc(home / path) for path in about.get("import", ()))):
            self.tasks.update({task["name"]: task for task in _rows(part, "task")})
            self.tasks.update({PRETASK + task["name"]: task for task in _rows(part, "pretask")})
            self.options.update(part.get("option") or {})
        self.instance, self.controller, self.resource = instance, instance.get("controllerName"), instance.get("resourceName")

    def _words(self, item, key="label"):
        text = item.get(key) or ""
        return unescape(TAG.sub(" ", self.words.get(text[1:], "") if text.startswith("$") else text)).strip()

    def _named(self, item, fallback):
        about = self._words(item, "description")
        return {"name": plain(self._words(item) or fallback), **({"about": about} if about else {})}

    def _fits(self, item):
        """Whether it works with the way this configuration controls the game."""
        return all(not item.get(key) or mine is None or mine in item[key]
                   for key, mine in (("controller", self.controller), ("resource", self.resource)))

    def _saved(self):
        """The tasks by the key that names each here: the same task can be in a configuration more than once."""
        found, seen = {}, {}
        for task in self.instance["tasks"]:
            name = task["taskName"]
            seen[name] = seen.get(name, 0) + 1
            if self._fits(self.tasks.get(name, {})):
                found[name if seen[name] == 1 else f"{name}#{seen[name]}"] = task
        return found

    def _name(self, task):
        return plain(task.get("customName") or self._words(self.tasks.get(task["taskName"], {})) or task["taskName"])

    def _find(self, key):
        task = self._saved().get(key)
        if task is None:
            raise Refused("no_task", tasks=self.listed())
        return task

    def listed(self):
        return [{"task": key, "name": self._name(task), "on": task["enabled"]} for key, task in self._saved().items()]

    def described(self, key):
        task = self._find(key)
        about = self.tasks.get(task["taskName"], {})
        return {"task": key, **self._named(about, task["taskName"]), "name": self._name(task), "on": task["enabled"],
                "options": [self._shown(option, field, under, task) for option, field, under in self._open(task)]}

    # An option counts only while the choice it stands under is made.
    def _open(self, task):
        """(option, the field of it or None, the option it stands under or None) for each that counts now, in MaaEnd's order."""
        values, seen = task.setdefault("optionValues", {}), set()

        def walk(keys, under):
            for key in keys:
                option = self.options.get(key)
                if option is None or key in seen or not self._fits(option):
                    continue
                seen.add(key)
                fields = option.get("inputs") or option.get("hotkeys")
                yield from ((key, field, under) for field in fields or (None,))
                if fields is None:
                    chosen = self._chosen(key, values)
                    yield from walk([below for case in option["cases"] if case["name"] in chosen for below in case.get("option", ())], key)
        return list(walk(self.tasks.get(task["taskName"], {}).get("option", ()), None))

    def _default(self, key):
        """As MaaEnd fills in an option it has no value of."""
        option, kind = self.options[key], self.options[key].get("type", "select")
        if kind in ("input", "hotkey"):
            return {"type": kind, "values": {field["name"]: field.get("default") or "" for field in option.get("inputs") or option["hotkeys"]}}
        default = option.get("default_case")
        if kind == "checkbox":
            return {"type": kind, "caseNames": list(default or ())}
        default = default or option["cases"][0]["name"]
        return {"type": kind, "value": default in SWITCH["on"]} if kind == "switch" else {"type": "select", "caseName": default}

    def _value(self, key, values):
        saved = values.get(key)
        return saved if saved and saved["type"] == self.options[key].get("type", "select") else self._default(key)

    def _chosen(self, key, values):
        """The names of the choices made in an option that has choices."""
        value = self._value(key, values)
        if value["type"] == "switch":
            return SWITCH["on" if value["value"] else "off"]
        return value["caseNames"] if value["type"] == "checkbox" else [value["caseName"]]

    @staticmethod
    def _address(key, field, option):
        return key if field is None or len(option.get("inputs") or option["hotkeys"]) == 1 else f"{key}/{field['name']}"

    def _read(self, key, field, task):
        """Its value as the tool gives and takes it, or None for one that is the user's own to fill in."""
        value = self._value(key, task["optionValues"])
        if field is not None:
            held = value["values"].get(field["name"], "")
            number = not field.get("password") and NUMBER.fullmatch(field.get("default") or "") and NUMBER.fullmatch(held or "0")
            return [held] if number else None
        return ["on" if value["value"] else "off"] if value["type"] == "switch" else list(self._chosen(key, task["optionValues"]))

    def _shown(self, key, field, under, task):
        option = self.options[key]
        row = {"option": self._address(key, field, option), **self._named(option, key), **({"under": under} if under else {})}
        if field is not None and (label := self._words(field)):
            row["field"] = plain(label)
        values = self._read(key, field, task)
        if values is None:
            return {**row, "filled_in_by_user": True}
        row["values"] = values
        if field is None and option.get("type") != "switch":
            row["choices"] = [{"value": case["name"], **self._named(case, case["name"])} for case in option["cases"][:SHOWN]]
            if (more := len(option["cases"]) - SHOWN) > 0:
                row["more_choices"] = more
            if option.get("type") == "checkbox":
                row["at_least"], row["at_most"] = self._count(option)
        return row

    @staticmethod
    def _count(option):
        """How many choices of a checkbox are made at once."""
        return option.get("min_count") or 0, option.get("max_count") or len(option["cases"])

    def change(self, key, on=None, options=()):
        """[what it was and is now, for each thing changed]"""
        saved, changed = self._find(key), []
        task = copy.deepcopy(saved)  # a refusal tells what is saved
        if on is not None:
            changed.append({"task": key, "name": self._name(task), "before": task["enabled"], "now": on})
            task["enabled"] = on
            if self.controller:
                task["enabledByController"] = {**(task.get("enabledByController") or {}), self.controller: on}
        for wanted in options:
            found = next(((option, field) for option, field, _ in self._open(task)
                          if self._address(option, field, self.options[option]) == wanted["option"]), None)
            if found is None:
                raise Refused("no_option", option=wanted["option"], now=self.described(key))
            before = self._read(*found, task)
            if before is None:
                raise Refused("own_value", option=wanted["option"])
            task["optionValues"][found[0]] = self._made(*found, wanted, task)
            changed.append({"option": wanted["option"], "name": self._named(self.options[found[0]], found[0])["name"], "before": before,
                            "now": self._read(*found, task)})
        for option, _, _ in self._open(task):  # one that counts only now has a value of its own, as if chosen in MaaEnd
            task["optionValues"].setdefault(option, self._default(option))
        saved.update(task)
        return changed

    def _made(self, key, field, wanted, task):
        option, values = self.options[key], wanted["values"]
        kind, count = option.get("type", "select"), {}
        if field is not None:
            allowed, fits = field.get("verify"), len(values) == 1 and NUMBER.fullmatch(values[0]) \
                and (not field.get("verify") or re.search(field["verify"], values[0]))
        else:
            allowed = ["on", "off"] if kind == "switch" else [case["name"] for case in option["cases"]]
            least, most = self._count(option) if kind == "checkbox" else (1, 1)
            fits = set(values) <= set(allowed) and least <= len(set(values)) == len(values) <= most
            count = {"at_least": least, "at_most": most}
            if len(allowed) > SHOWN:  # those the words of the user may mean
                cases = [{"value": case["name"], "name": plain(self._words(case) or case["name"])} for case in option["cases"]]
                allowed = [case for case in cases if any(part.casefold() in text.casefold() for part in values for text in case.values())][:SHOWN]
        if not fits:
            raise Refused("bad_value", option=wanted["option"], allowed=allowed, **count)
        if field is not None:
            value = self._value(key, task["optionValues"])
            return {**value, "values": {**value["values"], field["name"]: values[0]}}
        if kind == "switch":
            return {"type": kind, "value": values[0] == "on"}
        return {"type": kind, "caseNames": values} if kind == "checkbox" else {"type": "select", "caseName": values[0]}
