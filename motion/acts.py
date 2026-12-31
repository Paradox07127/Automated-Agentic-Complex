"""What an English prompt tells about its act."""
import re

ENDINGS = r"(?:[gnp]?(?:ed|ing)|e?s|d)?"
# A verb with its endings only (spin, not spine; runs, not runs a hand through).
MOVES = re.compile(rf"\b(?:(?:walk|jog|sprint|stroll|march|tiptoe|crawl|sneak|stagger|stumble|wander|approach){ENDINGS}"
                   rf"|step{ENDINGS}(?! on\b)|skip{ENDINGS}(?! (?:(?:a|the) )?rope)"
                   r"|stumbling|run(?:s|ning)?(?! late\b| (?:(?:a|an|the|both|his|her|their|its|my|your|our) )?(?:hands?|fingers?)\b))\b"
                   r"|\b(?:goes|comes|going|coming|pac(?:es|ing))\b",
                   re.IGNORECASE)
OF_HERS = r"(?:her|his|their|its|my|your|our)"
# Verbs that also name an act on the spot: a way must follow, and no body part or thing in between (moves their hand to the right).
STEPS = r"(?: (?:\w+ly|straight|sideways|a|few|little|bit|one|two|three|several|steps?))*"
WAYS = re.compile(rf"\b(?:(?:(?:mov|strid|slid|danc)(?:es?|ed|ing)|strode|slid|(?:rush|dash|leap|hop){ENDINGS}|(?:head|back)(?:s|ed|ing)){STEPS}"
                  r" (?:to(?! (?:the )?(?:music|beat|rhythm)\b)|towards?|forwards?|ahead|over|across|away|left|right|back(?:wards?)?)"
                  rf"|jump{ENDINGS}{STEPS} (?:over(?! (?:(?:a|the) )?rope)|towards?|forwards?|ahead|across|away|back(?:wards?)?|to (?:the|one|{OF_HERS}) (?:left|right|side)))\b"
                  r"(?! and (?:forth|left|right)\b)", re.IGNORECASE)
# Of a turn of the whole body: one of a hand, a head or a thing names it after the verb (turns her head, turns up a palm), where how far
# or which way she turns may stand too (spins a full circle). HY-Motion undoes a turn that is missed here.
FAR = r"(?:full|whole|complete|half|quarter|little|bit|couple|few|and|hundred|\d+|times?|turns?|circles?|ways?|other|opposite)"
THING = rf"(?! (?:(?:an?|the|one|both)\b(?! {FAR}\b)|(?:it|them|something|each|up|down|off)\b|{OF_HERS} (?!(?:back|body|whole)\b)))"
TURNS = re.compile(rf"\b(?:(?:spin|twirl|whirl|pirouett|pirouette|rotat|rotate|pivot|swivel|cartwheel|somersault){ENDINGS}{THING}"
                   rf"|(?<!\bin )turn(?:s|ed|ing)?{THING}(?! on (?:an?|the) (?!(?:spot|heels?|balls?|toes?)\b))|(?:circl|swing|whip)(?:es?|s|p?ing)? around{THING}"
                   rf"|(?:faces|facing|to face) (?:away|backwards?|the (?:other|opposite) (?:way|direction|side))|shows? (?:the|{OF_HERS}) back(?! of)"
                   r"|about-face)\b", re.IGNORECASE)
IN_PLACE = re.compile(r"\b(?:in place|on the spot)\b", re.IGNORECASE)
CLAUSE = re.compile(r"[,;.]|\b(?:and(?! (?:forth|left|right)\b)|then|while)\b", re.IGNORECASE)


def travels(text):
    """Whether the act goes somewhere: a walk or run that is not done in place, in any clause."""
    return any((MOVES.search(part) or WAYS.search(part)) and not IN_PLACE.search(part) for part in CLAUSE.split(text))


def goes(text):
    """Whether the act goes somewhere or turns her around."""
    return travels(text) or bool(TURNS.search(text))
