import json
from pathlib import Path
import re

import c1

DEBUT = "character.debut"  # her first meeting with the user
SECTIONS = ("talk", "react", "touch", "idle")
MIN_LENGTH, MAX_LENGTH = c1.MOTION_LENGTH  # s
_SUBJECT = re.compile(r"(?:an?|the) (?:person|man|woman|girl|character)\b", re.IGNORECASE)
_KANA_OR_HAN = re.compile("[\u3040-\u30ff\u3400-\u9fff]")
GROUPS = json.loads((Path(__file__).with_name("phrases.json")).read_text(encoding="utf-8"))
ACTS = json.loads((Path(__file__).with_name("acts.json")).read_text(encoding="utf-8"))


def sentence(text):
    """What a motion model is asked for: Chinese and Japanese as written, an English act as a sentence about a person."""
    text = text.strip()
    if _KANA_OR_HAN.search(text):
        return text
    text = text.rstrip(".! ")
    if text.casefold().startswith("she "):
        text = text[4:]
    if not _SUBJECT.match(text):
        text = "A person " + text[:1].lower() + text[1:]
    return text if text.endswith("?") else text + "."


def prompt_key(prompt):
    text = " ".join(re.sub(r"[^\w\s]", " ", prompt.lower()).split())
    return re.sub(r"^(a person|she|her) ", "", text)


def playable(package_root):
    """[(row, seconds)] of the actions she may name; raises when one of the two lists is there and does not read."""
    animation = package_root / "animation"
    try:
        actions = json.loads((animation / "actions.json").read_text(encoding="utf-8"))["actions"]
        clips = json.loads((animation / "clip-catalog.json").read_text(encoding="utf-8"))["clips"]
    except FileNotFoundError:
        return []
    lengths = {clip["name"]: clip["length"] for clip in clips}
    found = []
    for action in actions:
        # The plain seat is a posture command. Its enter, loop and exit belong to the seat executor.
        if action.get("unavailable_reason") or "id" not in action:
            continue
        if action.get("command") == "seat" and action.get("pose") == "sit" and action.get("duration"):
            found.append(({**action, "gestures": ["sit"]}, action["duration"]))
            continue
        names = action.get("clips") or []
        if action.get("section") not in SECTIONS or action.get("command") \
                or not names or any(name not in lengths for name in names):
            continue
        length = action.get("duration") or sum(lengths[name] for name in names)
        if MIN_LENGTH <= length <= MAX_LENGTH or DEBUT in (action.get("events") or ()):
            found.append((action, round(length, 3)))
    return found


def action(package_root, action_id):
    """(row, seconds) of the action of that id, None without it. Its clips need no row in clip-catalog.json, which lists
    those she may name."""
    read = lambda path: json.loads((package_root / path).read_text(encoding="utf-8"))  # noqa: E731
    row = next((row for row in read("animation/actions.json")["actions"] if row["id"] == action_id), None)
    if row is None:
        return None
    lengths = {clip["name"]: clip["length"] for clip in read("actor/manifest.json")["clips"]}
    return row, round(sum(lengths[name] for name in row["clips"]), 3)


def _members(group, found):
    return [(length, action["id"]) for action, length in found if group["group"] in (action.get("gestures") or [])]


def named(prompt, seconds, found):
    """(action id, group, length) of the motion of found that prompt names by its id, by a phrase or by its own name, or None."""
    key = prompt_key(prompt)
    own = [row for row in found if row[0]["id"] == prompt]
    for group in () if own else GROUPS:
        members = _members(group, found) if prompt_key(group["en"]) == key else ()
        if members:
            length, action_id = min(members, key=lambda member: abs(member[0] - seconds))
            return action_id, group["group"], length
    called = [(length, action["id"], action.get("command")) for action, length in
              own or [row for row in found if row[0].get("name") and prompt_key(row[0]["name"]) == key]]
    if called:
        length, action_id, command = min(called, key=lambda member: abs(member[0] - seconds))
        return action_id, "sit" if command == "seat" else "named", length
    return None


def phrased(action):
    return any(group["group"] in (action.get("gestures") or []) for group in GROUPS)


def phrases(found):
    return [group["en"] for group in GROUPS if _members(group, found)]
