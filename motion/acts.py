"""What an English prompt tells about its act."""
import re

ENDINGS = r"(?:[gnp]?(?:ed|ing)|e?s|d)?"
# A verb with its endings only (spin, not spine; runs, not runs a hand through).
MOVES = re.compile(rf"\b(?:(?:walk|jog|sprint|stroll|march|tiptoe|crawl|sneak|stagger|stumble|wander|approach){ENDINGS}"
                   rf"|step{ENDINGS}(?! on\b)|skip{ENDINGS}(?! (?:(?:a|the) )?rope)"
                   r"|stumbling|run(?:s|ning)?(?! late\b| (?:(?:a|an|the|both|his|her|their|its|my|your|our) )?(?:hands?|fingers?)\b))\b"
                   r"|\b(?:goes|comes|going|coming|pac(?:es|ing))\b",
                   re.IGNORECASE)
# Verbs that also name an act on the spot: a way must follow, and no body part or thing in between (moves their hand to the right).
WAYS = re.compile(rf"\b(?:(?:mov|strid|slid|danc)(?:es?|ed|ing)|strode|slid|(?:rush|dash|leap|hop){ENDINGS}|(?:head|back)(?:s|ed|ing))"
                  r"(?: (?:\w+ly|straight|sideways|a|few|little|bit|one|two|three|several|steps?))*"
                  r" (?:to(?! (?:the )?(?:music|beat|rhythm)\b)|towards?|forwards?|ahead|over|across|away|left|right|back(?:wards?)?)\b"
                  r"(?! and (?:forth|left|right)\b)", re.IGNORECASE)
TURNS = re.compile(rf"\b(?:(?:spin|twirl){ENDINGS}|turn(?:s|ing)? (?:around|to|and|left|right|back))\b", re.IGNORECASE)
IN_PLACE = re.compile(r"\b(?:in place|on the spot)\b", re.IGNORECASE)
CLAUSE = re.compile(r"[,;.]|\b(?:and(?! (?:forth|left|right)\b)|then|while)\b", re.IGNORECASE)


def travels(text):
    """Whether the act goes somewhere: a walk or run that is not done in place, in any clause."""
    return any((MOVES.search(part) or WAYS.search(part)) and not IN_PLACE.search(part) for part in CLAUSE.split(text))


def goes(text):
    """Whether the act goes somewhere or turns her around."""
    return travels(text) or bool(TURNS.search(text))
