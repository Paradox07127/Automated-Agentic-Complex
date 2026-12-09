"""GET/PUT /motion/settings, POST /motion/test, POST /motions/generate and /motions/try, GET /motions/<id>/meta|keys|tracks,
and her library: GET /motions/library, PUT/DELETE /motions/library/<id>, POST /motions/library/<id>/play and /table;
server.motion is the Performer."""
from character.binding import effective, motion_service_available
from motion import performer
from route_registry import MOTION_FILE_PATH, MOTION_LIBRARY_PATH, MOTION_LIBRARY_PLAY_PATH, MOTION_LIBRARY_TABLE_PATH, \
    MOTION_TRACKS_PATH


def _generate(h, motion):
    body = h.body_or_none()
    if performer.check(body):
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


def _try(h, motion):
    body = h.body_or_none()
    if performer.check_try(body):
        h.json(400, {"error": "invalid_motion_try"})
        return
    try:
        found = motion.try_motion(body["prompt"].strip(), body.get("seconds", performer.TRY_SECONDS))
    except performer.ServiceError as error:
        h.json(409 if error.reason == "no_service" else 502, {"error": error.reason})
        return
    h.json(200, {"motion": found})


def _test(h, motion):
    body = h.body_or_none()
    if not isinstance(body, dict) or set(body) - {"token"} or not isinstance(body.get("token", ""), str):
        h.json(400, {"error": "invalid_payload"})
        return
    h.json(200, motion.test_service(body.get("token")))


def _library_item(h, motion, method, motion_id):
    if method == "DELETE":
        if motion.forget(motion_id):
            h._no_content()
        else:
            h.json(404, {"error": "unknown_motion"})
        return
    body = h.body_or_none()
    if not isinstance(body, dict) or set(body) != {"kept"} or not isinstance(body["kept"], bool):
        h.json(400, {"error": "invalid_payload"})
        return
    row, problem = motion.keep(motion_id, body["kept"])
    if row is None:
        h.json(404 if problem == "unknown_motion" else 409, {"error": problem})
    else:
        h.json(200, {key: row[key] for key in performer.LIBRARY_FIELDS})


def route(h, method, path):
    motion = getattr(h.server, "motion", None)
    file = MOTION_FILE_PATH.fullmatch(path)
    tracks = MOTION_TRACKS_PATH.fullmatch(path)
    item = MOTION_LIBRARY_PATH.fullmatch(path)
    play = MOTION_LIBRARY_PLAY_PATH.fullmatch(path)
    table = MOTION_LIBRARY_TABLE_PATH.fullmatch(path)
    if path not in ("/motion/settings", "/motion/test", "/motions/generate", "/motions/try", "/motions/library") \
            and file is None and tracks is None and item is None and play is None and table is None:
        return False
    if motion is None:
        h.json(503, {"error": "no_motion"})
    elif path == "/motions/library":
        h.json(200, {"motions": motion.library(), "recent_limit": performer.LIBRARY_LOOSE})
    elif item is not None:
        _library_item(h, motion, method, item[1])
    elif play is not None:
        played = motion.play_kept(play[1], h.server.turn_generation)
        if played is None:
            h.json(404, {"error": "unknown_motion"})
        else:
            h.json(200, played)
    elif table is not None:
        added = motion.add_to_table(table[1], h.server.characters.catalog.parent)
        if added is None:
            h.json(404, {"error": "unknown_motion"})
        elif added["ok"]:
            h.json(200, added)
        else:
            h.json(409, {"error": added["reason"], "detail": added["detail"]})
    elif path == "/motion/test":
        _test(h, motion)
    elif path == "/motions/generate":
        _generate(h, motion)
    elif path == "/motions/try":
        _try(h, motion)
    elif tracks is not None:
        found = motion.clip(tracks[1])
        if found is None or found[2] is None:
            h.json(404, {"error": "unknown_tracks"})
        else:
            h.send_bytes(found[2], "application/json")
    elif file is not None:
        found = motion.clip(file[1])
        if found is None:
            h.json(404, {"error": "unknown_motion"})
        elif file[2] == "meta":
            h.send_bytes(found[0], "application/json")
        else:
            h.send_bytes(found[1], "application/octet-stream")
    elif method == "GET":
        h.json(200, motion.settings.public())
    else:
        body = h.body_or_none()
        was = motion.settings.backend
        status, reply = motion.settings.update(body)
        if status == 200 and motion.settings.backend != was and h.server.mouth is not None:
            # the motion marker rule is in or out of the prompt from the next turn
            h.server.mouth.refresh_system(effective(h.server), service_available=motion_service_available(h.server))
        if status == 200:
            motion.prewarm(effective(h.server)["motion"]["driver"])
        h.json(status, reply)
    return True
