import os

UNKNOWN_ORIGIN = {"kind": "unknown", "term_program": None, "pid": None, "entrypoint": None, "bundle_id": None}
NO_TIMED = {"error": "no_timed"}


def _answer(change, success=200):
    """change(): the entry it leaves."""
    try:
        return success, {"entry": change()}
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

    def _sessions_post(self, body):
        """An accepted session is only started, not done."""
        def create():
            manager = self.server.sessions
            if manager is None:
                return 503, {"error": "no_sessions"}
            if not os.path.isdir(body["cwd"]):
                return 400, {"error": "invalid_session", "field": "cwd"}
            session = manager.create(body["target"], body["cwd"], body["prompt"], mode=body.get("mode", "read_only"))
            if session.state == "error":
                return 502, {"error": "start_failed"}
            return 201, {"session_id": session.session_id, "state": "accepted"}
        if self.server.closing:
            return self.json(503, {"error": "shutting_down"})
        self._idempotent(create, body)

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
            if all(known["display_session"] != session_id for known in self.server.registry.snapshot()["sessions"]):
                return self.json(404, {"error": "unknown_session"})
            return self.json(200, {"lines": [], "next": max(after, 0)})
        lines, cursor = found
        self.json(200, {"lines": lines, "next": cursor})

    def _timed(self, change, success=200):
        """Answers with the entry change(store) leaves."""
        store = self.server.timed
        return self.json(*(503, NO_TIMED) if store is None else _answer(lambda: change(store), success))

    def _timed_read(self, states):
        """states: () for all."""
        store = self.server.timed
        if store is None:
            return 503, NO_TIMED
        return 200, {"timed": store.list(states)}

    def _timed_get(self):
        return self.json(*self._timed_read(list(filter(None, self.query.get("state", ())))))

    def _timed_post(self, body):
        self._idempotent(lambda stored=None: self._timed_create(body, stored), body)

    def _chosen_scope(self):
        return self.server.character_agent.settings.snapshot()["scope_id"]

    def _timed_create(self, body, stored):
        server = self.server
        if server.timed is None:
            return 503, NO_TIMED
        if body.get("does") == "work":
            body = {"conversation_id": server.history.conversations.active, "scope_id": self._chosen_scope(), **body}
        return _answer(lambda: server.add_timed(stored=stored, **body), 201)

    def _timed_put(self, ident):
        return self._timed(lambda _: self.server.change_timed(ident, self.body(), self._chosen_scope()))

    def _timed_complete(self, ident, body):
        return self._timed(lambda store: store.complete(ident, revision=body["revision"]))

    def _timed_snooze(self, ident, body):
        return self._timed(lambda store: store.snooze(ident, store.clock() + body["minutes"] * 60, revision=body["revision"]))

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
