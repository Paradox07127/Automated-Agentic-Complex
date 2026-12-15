"""GET /scene, POST /scene/station, and the shell's POST /scene/active and /scene/receipts: her station in the room scene,
kept in server.stations."""
from character.stations import valid_receipt, valid_report


def route(h, method, path):
    stations = h.server.stations
    if method == "GET":
        h._json(200, stations.view())
        return True
    payload = h.body_or_none()
    if path == "/scene/active":
        if not stations.report(payload):
            h._json(400, {"error": "invalid_payload"})
        else:
            h._json(200, {"scene": payload["scene"]})
    elif path == "/scene/receipts":
        if not valid_receipt(payload):
            h._json(400, {"error": "invalid_receipt"})
        else:
            h._json(200, {"applied": stations.receipt(payload)})
    else:
        if not isinstance(payload, dict) or not set(payload) <= {"station", "camera"} \
                or not isinstance(payload.get("station"), str) \
                or not (payload.get("camera") is None or isinstance(payload["camera"], str)):
            h._json(400, {"error": "invalid_payload"})
            return True
        h._json(*stations.name(payload["station"], payload.get("camera")))
    return True
