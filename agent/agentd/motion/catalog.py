"""The current character's game gestures a [motion:...] text can name: a text that is one of their phrases plays the
original clip, the rest are generated. phrases.json maps each group to its English phrase; a group's members are the
package's actions.json rows whose gestures name it."""
import json
from pathlib import Path
import re

import c1

SECTIONS = ("talk", "react", "touch", "idle")
MIN_LENGTH, MAX_LENGTH = c1.MOTION_LENGTH  # s: C1 bounds play.length to [0.2, 10.0]
DEFAULT_SECONDS = 3.0
_LEADING_PRONOUNS = ("she ", "her ")
_SUBJECT = re.compile(r"(?:an?|the) (?:person|man|woman|girl|character)\b", re.IGNORECASE)
_DURATION = re.compile(r"^\d+(?:\.\d+)?$")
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


def load(package_root):
    """{action_id: {length_s, clips, gestures}} of the package's gestures, in actions.json row order; {} when the package
    has no animation files. package_root: the package's root, a Traversable."""
    return gestures(playable(package_root))


def gestures(found):
    """load's dict of playable's rows found."""
    return {action["id"]: {"length_s": length, "clips": action["clips"], "gestures": action.get("gestures") or []}
            for action, length in found}


def playable(package_root):
    """[(actions.json row, length_s)] of the rows a gesture or avatar_motion may play, in row order; [] when the package
    has no animation files."""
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


def members(group, catalog):
    """The catalog's action ids whose gestures name group, in catalog order."""
    return [aid for aid, row in catalog.items() if group["group"] in row["gestures"]]


def named(prompt, seconds, catalog):
    """(action_id, group, length_s) of the group whose phrase the prompt is, case, spacing, end punctuation, leading
    "she "/"her " and an optional |<seconds> suffix aside, its member closest to seconds (DEFAULT_SECONDS when omitted);
    None when the prompt is none of phrases(catalog)."""
    if "|" in prompt:
        base, _, tail = prompt.rpartition("|")
        trimmed = tail.strip()
        if _DURATION.fullmatch(trimmed):
            parsed = float(trimmed)
            if MIN_LENGTH <= parsed <= MAX_LENGTH:
                prompt = base
                if seconds is None:
                    seconds = parsed
    target = DEFAULT_SECONDS if seconds is None else seconds
    key = " ".join(prompt.casefold().split()).strip(" .!")
    for prefix in _LEADING_PRONOUNS:
        if key.startswith(prefix):
            key = key[len(prefix):]
            break
    for group in GROUPS:
        ids = members(group, catalog)
        if ids and group["en"].casefold() == key:
            action_id = min(ids, key=lambda aid: abs(catalog[aid]["length_s"] - target))
            return action_id, group["group"], catalog[action_id]["length_s"]
    return None


def phrases(catalog):
    """The English phrases of the groups with a member in catalog, in table order."""
    return [group["en"] for group in GROUPS if members(group, catalog)]
