"""The desktop stack routes over daemon.stack_view, and the agentd records and settings the view reads."""
from urllib.parse import parse_qs, unquote, urlparse

from api.sessions import commitment_seen
from character_agent.routes.http import _deliveries, snapshot_part
from character_agent.services.deliveries import DeliveryError
from daemon.stack_view import COMMITMENT_STATES, Unavailable
from infra import plugins
from observation.privacy import saved_settings, setting
from route_registry import STACK_COLLAPSE_PATH

# The announcement kinds' config.json keys.
NOTIFY_KEYS = {"done": "notify_done", "waiting": "notify_approval", "error": "notify_error", "brief": "notify_brief",
               "reminder": "notify_reminder"}


def route(h, method, path):
    view = h.server.stack_view
    if method == "GET":
        h.json(200, view.view(watched=parse_qs(urlparse(h.path).query).get("watched") == ["1"]))
        return True
    ident = unquote(path.split("/")[3])
    done = view.collapse(ident) if STACK_COLLAPSE_PATH.fullmatch(path) else view.presented(ident, h.body()["posted"])
    if done:
        h.json(200, {"ok": True})
    else:
        h.json(404, {"error": "unknown_card"})
    return True


def notify(server):
    """config.json's notify_* (a sound only shows while quiet) and system_notifications, their defaults when it is
    unreadable, and whether she is hidden."""
    keys = (*NOTIFY_KEYS.values(), "system_notifications")
    try:
        saved = saved_settings(server.privacy_config, keys)
    except (OSError, ValueError, TypeError):
        saved = {key: setting({}, key) for key in keys}
    quiet = server.quiet_until is not None
    modes = {kind: "card" if quiet and saved[key] == "sound" else saved[key] for kind, key in NOTIFY_KEYS.items()}
    return {"modes": modes, "system": saved["system_notifications"], "hidden": not server.avatar["visible"]}


class ServerSources:
    """StackView's sources over the server's own stores: None for one agentd runs without, or whose plug-in is off."""

    def __init__(self, server):
        self.server = server

    def approvals(self):
        if not any(map(plugins.on, ("personal_agent", "coding_sessions", "external_access"))):
            return None
        return self.server.broker.pending()

    def coding(self):
        if not plugins.on("personal_agent") or self.server.tasks is None:
            return None
        return self.server.tasks.list()

    def questions(self):
        if not any(map(plugins.on, ("light_ai", "harness_bridge"))):
            return None
        status, body = snapshot_part(self.server, "interactions")
        if status != 200:
            raise Unavailable(body.get("error"))
        return body["requests"]

    def tasks(self):
        """Every page of the canonical tasks."""
        if not plugins.on("personal_agent"):
            return None
        controller = self.server.character_agent
        if controller is None or self.server.resetting or self.server.closing:
            raise Unavailable("character_runtime_unavailable")
        rows, cursor = [], None
        try:
            while True:
                page = _deliveries(controller).tasks_page(cursor=cursor, limit=50)
                rows.extend(page["tasks"])
                cursor = page["next_cursor"]
                if cursor is None:
                    return rows
        except (DeliveryError, OSError) as error:
            raise Unavailable(str(error)) from error

    def commitments(self):
        if self.server.commitments is None:
            return None
        rows = self.server.commitments.list(COMMITMENT_STATES)
        # 不提示 draws no card, also while the due tick is still delivering one.
        silent = notify(self.server)["modes"]["reminder"] == "silent"
        return [c for c in rows if c["state"] != "triggered"] if silent else rows

    def present(self, row, delivery):
        controller = self.server.character_agent
        if controller is None:
            return None
        try:
            return _deliveries(controller).receipt(delivery["delivery_id"], "presented",
                                                   expected_revision=delivery["revision"], generation=delivery["generation"])
        except DeliveryError:
            return None

    def seen(self, commitment_id, revision):
        commitment_seen(self.server, commitment_id, revision)
