"""The current character's game gestures a [motion:...] text can name; the rest are generated. phrases.json maps each
group to its English phrase; a group's members are the package's actions.json rows whose gestures name it."""
import json
from pathlib import Path
import re

import c1

SECTIONS = ("talk", "react", "touch", "idle")
MIN_LENGTH, MAX_LENGTH = c1.MOTION_LENGTH  # s
_SUBJECT = re.compile(r"(?:an?|the) (?:person|man|woman|girl|character)\b", re.IGNORECASE)
GROUPS = json.loads((Path(__file__).with_name("phrases.json")).read_text(encoding="utf-8"))
# Acts tried on the motion service. en: how she writes it; ask: the wording the service does it from (absent: en); also:
# other ways to write it; listed false: it comes out weak or not at all, so her prompt does not offer it.
ACTS = json.loads((Path(__file__).with_name("acts.json")).read_text(encoding="utf-8"))


def sentence(text):
    """text, an act as she writes it, as the sentence the motion models were trained on: "A person waves her hand."."""
    text = text.strip().rstrip(".! ")
    if text.casefold().startswith("she "):
        text = text[4:]
    return f"{text if _SUBJECT.match(text) else 'A person ' + text[:1].lower() + text[1:]}."


def playable(package_root):
    """[(actions.json row, length_s)] of the rows a gesture or avatar_motion may play, in row order; [] when the package
    has no animation files. package_root: a Traversable."""
    animation = package_root / "animation"
    try:
        actions = json.loads((animation / "actions.json").read_text(encoding="utf-8"))["actions"]
        clips = json.loads((animation / "clip-catalog.json").read_text(encoding="utf-8"))["clips"]
    except FileNotFoundError:
        return []
    lengths = {clip["name"]: clip["length"] for clip in clips}
    found = []
    for action in actions:
        names = action.get("clips") or []
        if action.get("section") not in SECTIONS or action.get("command") or action.get("unavailable_reason") \
                or not names or any(name not in lengths for name in names):
            continue
        length = action.get("duration") or sum(lengths[name] for name in names)
        if MIN_LENGTH <= length <= MAX_LENGTH:
            found.append((action, round(length, 3)))
    return found


def _members(group, found):
    """(length_s, action id) of the playable rows found whose gestures name group."""
    return [(length, action["id"]) for action, length in found if group["group"] in (action.get("gestures") or [])]


def named(prompt, seconds, found):
    """(action_id, group, length_s) of the group whose phrase the prompt is, case, spacing, end punctuation and a
    leading "she "/"her " aside, its member closest to seconds; None when the prompt is none of phrases(found)."""
    key = re.sub("^(she|her) ", "", " ".join(prompt.casefold().split()).strip(" .!"))
    for group in GROUPS:
        members = _members(group, found) if group["en"].casefold() == key else ()
        if members:
            length, action_id = min(members, key=lambda member: abs(member[0] - seconds))
            return action_id, group["group"], length
    return None


def phrases(found):
    """The English phrases of the groups with a member in the playable rows found, in table order."""
    return [group["en"] for group in GROUPS if _members(group, found)]
