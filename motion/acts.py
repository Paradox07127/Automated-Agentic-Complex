"""What an English prompt tells about its act."""
import re

ENDINGS = r"(?:[gnp]?(?:ed|ing)|e?s|d)?"
# A verb with its endings only (spin, not spine; runs, not runs a hand through).
MOVES = re.compile(rf"\b(?:(?:walk|jog|sprint|step|stroll|march|tiptoe|skip|crawl|sneak|stagger|stumble|wander|approach){ENDINGS}"
                   r"|stumbling|run(?:s|ning)?(?! (?:(?:a|an|the|both|his|her|their|its|my|your|our) )?(?:hands?|fingers?)\b))\b"
                   r"|\b(?:goes|comes|going|coming|pac(?:es|ing))\b",
                   re.IGNORECASE)
TURNS = re.compile(rf"\b(?:(?:spin|twirl){ENDINGS}|turn(?:s|ing)? (?:around|to|and|left|right|back))\b", re.IGNORECASE)
IN_PLACE = re.compile(r"\b(?:in place|on the spot)\b", re.IGNORECASE)
CLAUSE = re.compile(r"[,;.]|\b(?:and|then|while)\b", re.IGNORECASE)


def travels(text):
    """Whether the act goes somewhere: a walk or run that is not done in place, in any clause."""
    return any(MOVES.search(part) and not IN_PLACE.search(part) for part in CLAUSE.split(text))


def goes(text):
    """Whether the act goes somewhere or turns her around."""
    return travels(text) or bool(TURNS.search(text))
