"""GET and PUT /characters/<id>/binding."""
from brain.persona import localized
from route_registry import CHARACTER_BINDING_PATH

# The card fields the user edits on the character page; the rest of a card is not theirs to change.
EDITABLE = ("user_title", "identity", "personality", "relationship", "tone_rules", "catchphrases")


def _overrides(body):
    """What the PUT body's request schema cannot say: it names motion or persona, and no text override is empty."""
    persona = body.get("persona")
    return bool(body) and all(value != "" for value in (persona["overrides"] if persona else {}).values())


def route(h, method, path):
    match = CHARACTER_BINDING_PATH.fullmatch(path)
    if match is None:
        return False
    cid, bindings = match[1], h.server.bindings
    body = h.body() if method == "PUT" else None
    if method == "PUT" and not _overrides(body):
        h.json(400, {"error": "invalid_payload"})
        return True
    try:
        bindings.effective(cid)
    except ValueError:
        h.json(404, {"error": "unknown_character"})
        return True
    if method == "PUT":
        bindings.set(cid, **body)
    reply = bindings.effective(cid)
    card = localized(h.server.characters.load_card(cid), h.server.reply_language_now())
    reply["persona"]["defaults"] = {key: card[key] for key in EDITABLE if key in card}
    h.json(200, reply)
    return True
