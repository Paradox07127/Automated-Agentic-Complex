"""What she and the user did together of late, besides talking: her side of it, for a reply to the user. It is kept in memory alone."""
from dataclasses import dataclass
import threading
import time

LASTS = 60 * 60.0  # seconds one is told
KEPT = 6  # of the latest, for each character
MERGES = 10 * 60.0  # seconds after the last of a kind in which one more counts with it
DID = {"pat": "the user patted your head", "pinch": "the user pinched your cheek", "drag": "the user picked you up and moved you",
       "splash": "the user sprayed you with water in play",
       "tug": "the user pulled at something you wear", "dressed": "the user put back on something you wear that had come off",
       "gift": "the user gave you a gift"}
# without the first half of the second sentence she takes it as something the user's message did to her, and marks it [felt:]
TOLD = "What you and the user did together in the last hour, besides talking: {}. It has had its effect on you already, and you remember it as " \
       "anyone would: it comes up when the user refers to it or asks what is up with you, and otherwise goes without saying."
LANDLORD_SEATS = ("the user", "you", "the third player")


@dataclass
class _Did:
    kind: str  # one of DID, "dance" or "game"
    what: str
    at: float  # of the last time
    count: int = 1
    whole: bool = False  # the last dance went to its end; one that did not may have been stopped, hidden away or on repeat


def _twenty_one(game):
    sides, winner, names = game["sides"], game["winner"], {"user": "the user", "character": "you"}
    others = len(sides) - len(names)
    said = "you and the user played twenty-one" + (f" with {others} more at the table" if others else "")
    if game["phase"] != "game_over":
        return f"{said} and left it unfinished in round {game['round']}, health left: the user {sides['user']['hp']}, you {sides['character']['hp']}"
    if winner is None:
        return f"{said}: nobody won, the last ones left all fell in round {game['round']}"
    places = [f"{names[side]} {game['places'][side]}" for side in ("character", "user") if side != winner] if others else []
    return f"{said}: {names.get(winner, 'another player')} won in round {game['round']} with {sides[winner]['hp']} of {game['max_hp']} health left" + \
        (", places: " + ", ".join(places) if places else "")


def _dou_dizhu(game):
    said, landlord = "you and the user played Dou Dizhu with a third player", game["landlord"]
    if game["phase"] != "game_over":
        return said + " and left it unfinished"
    return f"{said}: {LANDLORD_SEATS[landlord]} {'were' if landlord == 1 else 'was'} the landlord and " \
        f"{'won' if game['winner'] == landlord else 'lost'}, cards left: " + \
        ", ".join(f"{name} {count}" for name, count in zip(LANDLORD_SEATS, game["counts"]))


def played(game):
    """What is told of a game that ended or was left, from its snapshot."""
    return _dou_dizhu(game) if game.get("mode") == "landlord" else _twenty_one(game)


class Together:
    def __init__(self, on_stage, clock=time.time):
        """on_stage() -> the character who is shown, None while none is: then nothing is taken."""
        self._on_stage, self._clock = on_stage, clock
        self._did = {}  # character -> [_Did], the latest last
        self._dance = (None, None)  # the action id and _Did of the last dance that began
        self._lock = threading.Lock()

    def did(self, kind, about=None):
        """Takes a touch or a gift; any other kind is none of these. about: what a gift with a name is, None for one without."""
        if kind in DID:
            with self._lock:
                self._take(self._on_stage(), kind, DID[kind] + (f" ({about})" if about else ""))

    def dance_began(self, action, title):
        with self._lock:
            did = self._take(self._on_stage(), "dance", f'the user had you dance to "{title}"')
            if did is not None:
                did.whole = False
            self._dance = action, did

    def dance_completed(self, action):
        """Whoever is on stage by now: it goes to her who danced."""
        with self._lock:
            began, did = self._dance
            if did is not None and began == action:
                did.at, did.whole = self._clock(), True

    def game(self, character, game):
        """game: the snapshot of one of character's that ended or is left; hiding her leaves it, so she may be off the stage by now."""
        with self._lock:
            self._take(character, "game", played(game))

    def told(self):
        """(the words for a reply to the user, the kinds in them); "" while there is nothing."""
        with self._lock:
            now = self._clock()
            lately = [did for did in self._did.get(self._on_stage(), ()) if now - did.at < LASTS]
        if not lately:
            return "", frozenset()
        return TOLD.format("; ".join(self._words(did, now) for did in lately)), frozenset(did.kind for did in lately)

    def reset(self, character=None):
        """Forgets it, for character or, without one, for each."""
        with self._lock:
            for cid in [character] if character is not None else list(self._did):
                self._did.pop(cid, None)

    def _take(self, cid, kind, what):
        """The _Did it counts in, None for no character. Under the lock."""
        now = self._clock()
        if cid is None:
            return None
        mine = self._did.setdefault(cid, [])
        did = next((did for did in mine if (did.kind, did.what) == (kind, what) and now - did.at <= MERGES), None)
        if did is None or kind == "game":
            did = _Did(kind, what, now)
        else:
            mine.remove(did)
            did.at, did.count = now, did.count + 1
        mine.append(did)
        del mine[:-KEPT]
        return did

    @staticmethod
    def _words(did, now):
        minutes = int((now - did.at) / 60)
        ago = f"{minutes} min ago" if minutes > 0 else "just now"
        times = f" {did.count} times" if did.count > 1 else ""
        whole = "" if not did.whole else ", the last time to the end" if did.count > 1 else " to the end"
        return f"{ago} {did.what}{times}{whole}"
