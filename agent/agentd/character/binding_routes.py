from brain.persona import localized
from character.binding import bound
from route_registry import CHARACTER_BINDING_PATH

EDITABLE = ("user_title", "identity", "personality", "relationship", "tone_rules", "catchphrases")


def _overrides(body):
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
    package, language = h.server.characters.load_card(cid), h.server.reply_language_now()
    card = localized(package, language)
    reply["persona"]["defaults"] = {key: card[key] for key in EDITABLE if key in card}
    own = localized(bound(package, reply)[0], language).get("user_title", "")
    fact_id, title = h.server.memory and h.server.memory.name() or (None, own)
    reply["persona"]["user_title"] = {"text": title, "fact_id": fact_id}
    h.json(200, reply)
    return True
