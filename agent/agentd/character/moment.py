"""Whether she may speak, ring, look and gesture now: every caller asks here, and nothing here keeps state or waits."""
from typing import NamedTuple

TIMED, RESULT, OWN = "P0", "P1", "P2"  # a reminder at its minute; an end the user waits for; what she wants to say
SOON_OVER = ("user_speaking", "card_table")  # refusals a reminder or a result waits out to be said after them


class Moment(NamedTuple):
    why: tuple  # why the line is not said, the quietest reason first; empty: it is
    waits: bool  # a result that is not said is told once the user is back or done; False: it is only written now
    touched: bool  # her answer to a touch is said aloud
    ring: bool  # a card may sound
    chime: bool  # a reminder or a result is not said, so its card sounds instead
    look: bool  # she may turn to the screen on her own
    still: str | None  # why she makes no gesture another program asks for


def moment(level, user, dnd=False, focus=False, dancing=False, at_table=False, held=False):
    """user: UserNow.snapshot(). dancing: a dance of the user's or a live follow has her body. at_table: she sits at the card table. held: a program controls her body. A line the user asks for is not asked about here: it is always said."""
    own, doing, stage, flags = level == OWN, user["doing"], user["stage"], user["flags"]
    call, full = doing in ("meeting", "sharing"), flags["fullscreen"]
    # a film or a game in an excluded app only shows as the stage it gives
    shown = full and (doing in ("watching", "gaming") or stage == "quiet")
    # a set minute does not wait for the user to touch the keyboard again; a result does
    gone = user["overrides"]["hidden"] or user["presence"] in ("locked", "asleep")
    why = [name for name, holds in (
        ("dnd", dnd),
        ("dancing", dancing),
        ("card_table", at_table),
        ("meeting", call),
        ("offstage", stage == "offstage" and (gone or level != TIMED)),
        ("quiet", own and stage == "quiet"),
        ("focus", own and focus),
        ("user_speaking", flags["user_speaking"]),
        ("fullscreen", shown or full and own)) if holds]
    return Moment(tuple(why), waits=at_table or bool(why) and not (dnd or call or user["overrides"]["hidden"]),
                  touched=not (dnd or call or dancing), ring=not dnd, chime=not dnd and (call or shown or dancing),
                  look=not (dnd or call or full or dancing or at_table or held) and stage == "normal",
                  still=next((name for name in why if name != "dnd"), None))
