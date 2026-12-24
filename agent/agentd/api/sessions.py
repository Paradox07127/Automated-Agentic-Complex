import os

from daemon.constants import MAX_MESSAGE

UNKNOWN_ORIGIN = {"kind": "unknown", "term_program": None, "pid": None, "entrypoint": None, "bundle_id": None}
NO_TIMED = {"error": "no_timed"}


def _answer(change):
    """change(): the entry it leaves."""
    try:
        return 200, {"entry": change()}
    except ValueError as err:
        error = getattr(err, "code", str(err))
        return {"unknown_timed": 404, "timed_changed": 409, "plugin_off": 409}.get(error, 400), {"error": error}


class SessionsMixin:
    def _sessions_list(self):
        manager = self.server.sessions
        if manager is None:
            return self.json(503, {"error": "no_sessions"})
        own = manager.native_ids()
        external, states = [], {}
        for s in self.server.registry.snapshot()["sessions"]:
            if s["source"] == "claude" and s["session_id"] in own:
                states[own[s["session_id"]].session_id] = s["effective_state"]
                continue
            if self.server._session_hidden(s):
                continue
            external.append({"session_id": s["display_session"], "own": False, "target": s["source"],
                             "cwd": s["cwd"], "title": None, "state": s["effective_state"], "last_line": None,
                             "started_at": None, "updated_at": s["since"], "observed_at": s["observed_at"],
                             "origin": s["origin"] or UNKNOWN_ORIGIN})
        mine = []
        for session in list(manager.sessions.values()):
            item = session.to_dict()
            if states.get(session.session_id) == "awaiting_approval":
                item["state"] = "awaiting_approval"
            mine.append(item)
        self.json(200, {"sessions": external + mine})

    def _session_command(self, body, command, session_id=None):
        """Answers with command(manager), once: an accepted one is only started, not done."""
        def run():
            manager = self.server.sessions
            if manager is None:
                return 503, {"error": "no_sessions"}
            if session_id is not None and session_id not in manager.sessions:
                return self._not_own_or_unknown(session_id)
            return command(manager)
        if self.server.closing:
            return self.json(503, {"error": "shutting_down"})
        self._idempotent(run, body)

    def _sessions_post(self, body):
        def create(manager):
            for field, ok in (("cwd", os.path.isdir(body["cwd"])), ("prompt", body["prompt"].strip())):
                if not ok:
                    return 400, {"error": "invalid_session", "field": field}
            session = manager.create(body["target"], body["cwd"], body["prompt"], mode=body.get("mode", "read_only"))
            if session.state == "error":
                return 502, {"error": "start_failed"}
            return 201, {"session_id": session.session_id, "state": "accepted"}
        self._session_command(body, create)

    def _session_message(self, session_id, body):
        def send(manager):
            text = body["text"]
            if not text.strip() or len(text) > MAX_MESSAGE:
                return 400, {"error": "invalid_text"}
            with self.server._announce_lock:  # before the turn starts, so its own end is not forgotten
                self.server._ended.pop(session_id, None)
            return self._accepted(manager.message(session_id, text))
        self._session_command(body, send, session_id)

    def _session_interrupt(self, session_id, body):
        self._session_command(body, lambda manager: self._accepted(manager.interrupt(session_id)), session_id)

    @staticmethod
    def _accepted(result):
        code, error = {"started": (202, None), "interrupted": (202, None), "busy": (409, "busy"),
                       "idle": (409, "idle"), "unknown": (404, "unknown_session"),
                       "failed": (502, "start_failed"), "closed": (503, "shutting_down"), "archived": (409, "archived"),
                       "plugin_off": (409, "plugin_off"), "scope_revoked": (409, "scope_revoked")}[result]
        return code, {"error": error} if error else {"state": "accepted"}

    def _not_own_or_unknown(self, session_id):
        known = any(s["display_session"] == session_id for s in self.server.registry.snapshot()["sessions"])
        return (409, {"error": "not_own"}) if known else (404, {"error": "unknown_session"})

    def _session_lines(self, session_id):
        manager = self.server.sessions
        if manager is None:
            return self.json(503, {"error": "no_sessions"})
        try:
            after = int(self.arg("after", 0))
        except ValueError:
            return self.json(400, {"error": "invalid_cursor"})
        found = manager.lines(session_id, after)
        if found is None:
            status, _ = self._not_own_or_unknown(session_id)
            if status == 404:
                return self.json(404, {"error": "unknown_session"})
            return self.json(200, {"lines": [], "next": max(after, 0)})
        lines, cursor = found
        self.json(200, {"lines": lines, "next": cursor})

    def _timed(self, change):
        """Answers with the entry change(store) leaves."""
        store = self.server.timed
        return self.json(*(503, NO_TIMED) if store is None else _answer(lambda: change(store)))

    def _timed_read(self, states):
        """states: () for all."""
        store = self.server.timed
        if store is None:
            return 503, NO_TIMED
        return 200, {"timed": store.list(states)}

    def _timed_get(self):
        return self.json(*self._timed_read(list(filter(None, self.query.get("state", ())))))

    def _timed_post(self, body):
        self._idempotent(lambda: self._timed_create(body), body)

    def _chosen_scope(self):
        settings = getattr(self.server.character_agent, "settings", None)
        return settings and settings.snapshot().get("scope_id")

    def _timed_create(self, body):
        server = self.server
        if server.timed is None:
            return 503, NO_TIMED
        if body.get("does") == "work":
            body = {"conversation_id": server.history.conversations.active, "scope_id": self._chosen_scope(), **body}
        status, answer = _answer(lambda: server.add_timed(**body))
        return 201 if status == 200 else status, answer

    def _timed_put(self, ident):
        return self._timed(lambda _: self.server.change_timed(ident, self.body(), self._chosen_scope()))

    def _timed_complete(self, ident, body):
        return self._timed(lambda store: store.complete(ident))

    def _timed_snooze(self, ident, body):
        return self._timed(lambda store: store.snooze(ident, store.clock() + body["minutes"] * 60))

    def _timed_seen(self, ident, body):
        return self._timed(lambda store: store.seen(ident, body["revision"]))

    def _timed_delete(self, ident):
        if self.server.timed is None:
            return self.json(503, NO_TIMED)
        try:
            self.server.delete_timed(ident)
        except ValueError as err:
            return self.json(404, {"error": str(err)})
        return self.json(200, {'deleted': True})

    def _timed_run(self, ident, body):
        store = self.server.timed
        if store is None:
            return self.json(503, NO_TIMED)
        try:
            job = self.server.run_timed(store.get(ident), ahead=True)
        except ValueError as exc:
            error = getattr(exc, 'code', str(exc))
            return self.json(404 if error == 'unknown_timed' else 409, {'error': error})
        return self.json(202, {'job_id': job['job_id']})
