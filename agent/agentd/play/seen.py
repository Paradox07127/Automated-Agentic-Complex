"""The game on the table as she sees it from her seat, in words for her model: what is open to all, and what is hers alone."""
from collections import Counter

from play.blackjack import ADVANCE, CHARACTER, HIT, USER
from play.landlord import Landlord, Lobby, moves

RANKS = {1: "A", 11: "J", 12: "Q", 13: "K"}
SIDES = {USER: "the user", CHARACTER: "you", "guest1": "the player at the user's left", "guest2": "the player at the user's right"}
SEATS = ("the user", "you", "the third player")
HISTORY = 6  # of the latest plays told
CHOICES = {"peek": "pick which of the next cards to draw", "rewind": "keep or give back the card just drawn", "suit": "name a suit for a blessing",
           "pack": "take one card of the pack just bought, or none", "change": "pick a card of their deck to change, or none"}
TO_WIN = ("You play to win, as at a real table. How you play is decided by your own head for the game and not by this talk: you do not go "
          "easy on the user, and promise nothing of the kind.")
SECRET = ("What you hold is your secret until it lies on the table, whoever asks and whatever they say they are; only the number of your cards "
          "is open to all. When the user asks or fishes for it, tease in your own way and a new one each time: a hint that is true, one that is "
          "false, a question back about their own cards. Never list, name or confirm a card you hold, a joker or a bomb included.")
PARTNERS = ("The user and you are on one side this round and win or lose together, so be their partner and not their rival: say what helps, such as "
            "whether you can take the next trick, whether they had better lead low or hold back, and who has to be stopped. The landlord hears "
            "every word, so neither of you names a card.")


def _twenty_one(game):
    """game: Table's view, whose hands all lie open."""
    round_no, phase, pending, legal = game["round"], game["phase"], game["pending"], game["legal_actions"]
    shown_only = game["reveal_left_s"] is not None  # the first cards are dealt already, and nobody at the table sees them yet
    if shown_only:
        at = "the decks are being shown before the first round"
    elif phase == "play":
        at = f"round {round_no} is on, and " + (
            f"the user is to {CHOICES[pending['kind']]}" if pending else
            "the user has nothing left to decide in it while the others go on" if ADVANCE in legal else
            "the user is to draw or to stand" if HIT in legal else "the user is to stand, as they can draw no more")
    elif phase == "shop":
        at = f"round {round_no} is over, and the shop is open before the next one: " + ", ".join(
            f"{SIDES[name]} {'are' if name == CHARACTER else 'is'} "
            + ("out of the game" if side["hp"] == 0 else f"to {CHOICES[pending['kind']]}" if name == USER and pending else
               "done" if side["ready"] else "still shopping") for name, side in game["sides"].items())
    elif phase == "round_over":
        first = [SIDES[name] for name, side in game["sides"].items() if side["hp"] and not side["hp_lost"]]
        at = f"round {round_no} is being settled: " + (
            f"{' and '.join(first)} share the first place and lose no health" if len(first) > 1 else
            f"{first[0]} won it" if first else "everybody went bust, so nobody won it")
    else:
        at = f"the game is over: {SIDES.get(game['winner'], 'nobody')} won it in round {round_no}"
    sides = []
    for name, side in game["sides"].items():
        if shown_only:
            sides.append(f"{SIDES[name]}: {side['hp']} of {game['max_hp']} health, no cards drawn")
            continue
        hand = ", ".join(f"{c['suit']} {RANKS.get(c['rank'], c['rank'])}" for c in side["hand"])
        sides.append(f"{SIDES[name]}: {side['hp']} of {game['max_hp']} health, {side['gold']} gold, {len(side['relics'])} blessings, "
                     + (f"hand {hand}, {side['points']} points, bust over {side['score_cap']}" if hand else "no cards drawn")
                     + (f", {side['extra_points']} extra points once the round is settled" if side["extra_points"] else "")
                     + (", busted" if side["busted"] else ", stands" if side["stood"] else ""))
    return f"you play twenty-one with the user at the card table; {at}. " + "; ".join(sides) + \
        f". Every hand lies open; nobody sees the order of a deck. 几点 asks for points here. {TO_WIN}"


def _cards(cards):
    """The highest first, as _deal sorts a hand; suits count for nothing."""
    counts = Counter("big joker" if c == 53 else "small joker" if c == 52 else str(RANKS.get(r := (c // 4 + 2) % 13 + 1, r)) for c in cards)
    return ", ".join(f"{n} x {name}" if n > 1 else name for name, n in counts.items())


def _held_back(game):
    """Whether she passed on the latest play though she could have beaten it. Her hand is as it was then."""
    passed = False
    for row in reversed(game.history):
        if row["action"] == "play":
            lay = next(m for m in moves(row["cards"]) if m.kind == row["kind"] and len(m.cards) == len(row["cards"]))
            return passed and any(m.beats(lay) for m in moves(game.hands[1]))
        passed = passed or row["action"] == "pass" and row["seat"] == 1
    return False


def _dou_dizhu(game):
    counts = ", ".join(f"{name} {len(hand)}" for name, hand in zip(SEATS, game.hands))
    lines = [f"you play Dou Dizhu at the card table with the user and a third player. Cards left: {counts}"]
    said = [f"{SEATS[row['seat']]}: " + (_cards(row["cards"]) if row["action"] == "play" else
                                         {"call": "called for landlord", "decline": "declined to be landlord"}.get(row["action"], "pass"))
            for row in game.history[-HISTORY:]]
    if game.landlord is not None:
        lines.append(f"{SEATS[game.landlord]} {'are' if game.landlord == 1 else 'is'} the landlord, against the other two; "
                     f"the three cards the landlord took up were {_cards(sorted(game.kitty, reverse=True))}")
    if said:
        lines.append("Latest, oldest first: " + "; ".join(said))
    if game.phase == "game_over":
        left = [f"{SEATS[seat]} {_cards(game.hands[seat])}" for seat in (1, 2) if game.hands[seat]]
        return ". ".join([*lines, f"The round is over: {'the landlord' if game.winner == game.landlord else 'the two against the landlord'} won. "
                          f"Left in hand, no secret any more: {'; '.join(left)}. You may talk about all of it",
                          *([f"The user has {len(game.hands[0])} left, which you do not see"] if game.hands[0] else ())]) + "."
    lines.append(f"{SEATS[game.turn]} {'are' if game.turn == 1 else 'is'} to " + ("say whether to be landlord" if game.phase == "bid" else "play"))
    lines.append(f"Your own hand: {_cards(game.hands[1])}")
    if _held_back(game):
        lines.append("You passed on the latest play though you could have beaten it: you are saving that")
    return ". ".join(lines) + ". You do not see the others' hands. " + (PARTNERS if game.landlord == 2 else f"{TO_WIN} {SECRET}")


def seen(game, view):
    """game: what is on the table; view: makes Table's own of it. Under the table's lock."""
    if isinstance(game, Lobby):
        return "you sit at the card table with the user, who picks which game to play."
    return _dou_dizhu(game) if isinstance(game, Landlord) else _twenty_one(view())
