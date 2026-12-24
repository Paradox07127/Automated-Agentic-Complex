from functools import wraps

from character.binding import effective
from motion import performer


def _served(action):
    """An action on her motions: 503 without them."""
    @wraps(action)
    def answer(h, *args, **body):
        motion = h.server.motion
        return h.json(503, {"error": "no_motion"}) if motion is None else action(h, motion, *args, **body)
    return answer


def _found(h, found):
    h.json(*(404, {"error": "unknown_motion"}) if found is None else (200, found))


@_served
def settings(h, motion):
    h.json(200, {**motion.settings.public(), "ranges": motion.ranges(ask=True)})


@_served
def change_settings(h, motion):
    status, reply = motion.settings.update(h.body(), motion.ranges())
    if status == 200:
        motion.prewarm(effective(h.server)["motion"]["driver"])
        reply = {**reply, "ranges": motion.ranges()}
    h.json(status, reply)


@_served
def test_service(h, motion, body):
    h.json(200, motion.test_service(body.get("token")))


@_served
def generate(h, motion, body):
    if not performer.check(body):
        h.json(400, {"error": "invalid_motion_request"})
    elif effective(h.server)["motion"]["driver"] != "generated":
        motion.refuse(body, "game_backend")
        h.json(409, {"error": "motion_backend_game"})
    elif motion.service_url is None:
        motion.refuse(body, "no_service")
        h.json(409, {"error": "no_service"})
    else:
        motion.request(body)
        h.json(202, {"request_id": body["request_id"]})


@_served
def try_motion(h, motion, body):
    if not performer.check_try(body):
        return h.json(400, {"error": "invalid_motion_try"})
    try:
        found = motion.try_motion(body["prompt"].strip(), body.get("seconds", performer.TRY_SECONDS))
    except performer.ServiceError as error:
        return h.json(409 if error.reason == "no_service" else 502, {"error": error.reason})
    h.json(200, {"motion": found})


@_served
def meta(h, motion, motion_id):
    found = motion.clip(motion_id)
    _found(h, None) if found is None else h.send_bytes(found[0], "application/json")


@_served
def keys(h, motion, motion_id):
    found = motion.clip(motion_id)
    _found(h, None) if found is None else h.send_bytes(found[1], "application/octet-stream")


@_served
def tracks(h, motion, motion_id):
    found = motion.clip(motion_id)
    if found is None or found[2] is None:
        return h.json(404, {"error": "unknown_tracks"})
    h.send_bytes(found[2], "application/json")


@_served
def files(h, motion, motion_id):
    _found(h, motion.files(motion_id))


@_served
def library(h, motion):
    h.json(200, {"motions": motion.library(), "recent_limit": performer.LIBRARY_LOOSE})


@_served
def change_kept(h, motion, motion_id):
    row, problem = motion.change(motion_id, h.body())
    if row is None:
        return h.json(404 if problem == "unknown_motion" else 409, {"error": problem})
    h.json(200, row)


@_served
def forget_kept(h, motion, motion_id):
    h._no_content() if motion.forget(motion_id) else _found(h, None)


@_served
def play_kept(h, motion, motion_id, body):
    _found(h, motion.play_kept(motion_id, h.server.turn_generation))


@_served
def add_to_table(h, motion, motion_id, body):
    added = motion.add_to_table(motion_id, h.server.characters.catalog.parent)
    if added is None or added["ok"]:
        return _found(h, added)
    h.json(409, {"error": added["reason"], "detail": added["detail"]})
