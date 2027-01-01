from datetime import date
from functools import wraps
import logging
import time
import uuid

from api.views import _query_date
from character_agent.services.product_guide import apply_config_changes
from character.gate import NO_QUIET
from infra import plugins, proxies
from infra.fault import slip
from infra.secrets import ModelError
from personal.brief_day import DAYS_BACK, brief_day, brief_range


def _backends_read(agent, saved):
    from character_agent.harness.registry import HARNESSES
    config = agent.settings.snapshot()
    engines = [config, config["background"] or config]
    return {saved["provider"]} | {engine["provider"] for engine in engines} | {
        "deepseek" if h.provider == "acp" else h.provider for h in (HARNESSES[engine["backend"]] for engine in engines)}


# The runtime settings 恢复全部默认设置 puts back, by their row on the settings page
PLAIN = {"k_ask": "interactive_tools", "approvalMode": "approval_mode"}


def _model_route(action):
    """An action on the model settings: answers 200 with what it returns."""
    @wraps(action)
    def answer(h, body):
        from character_agent.harness.transport import failure_detail
        import httpx
        try:
            return h.json(200, action(h, h.server.models, body))
        except (ModelError, ValueError) as error:
            detail = getattr(error, "detail", None)
            return h.json(400, {"error": str(error), **({"detail": detail} if detail else {})})
        except Exception as error:
            logging.getLogger(__name__).info("model settings request failed: %s", type(error).__name__, extra=slip(error))
            detail = failure_detail(f"{type(error).__name__}: {str(error).splitlines()[0] if str(error) else ''}")
            return h.json(502, {"error": "provider_unreachable" if isinstance(error, httpx.HTTPError) else "provider_request_failed",
                                "detail": detail})
    return answer


class SettingsMixin:
    @_model_route
    def _model_settings_post(self, models, body):
        before, live = models.snapshot(), self.server.live_key

        def live_key():
            try: return live and live.read()
            except ModelError: return None  # damaged: it stops no save, which may bring a new one

        def claude_key(saved):
            return tuple(saved["backends"]["anthropic"].get(field) for field in ("api_key", "base_url"))

        on_claude = body["provider"] == "anthropic" and plugins.on("screen_live") and (self.server.live_serving() or (None,))[0] == "claude_key"
        key = live_key()
        result = models.save(body)
        if body["provider"] == "compatible" and "model" in body and models.read_abilities():
            result = models.public()
        agent = self.server.character_agent
        after = models.snapshot()
        if live_key() != key or on_claude and claude_key(before) != claude_key(after):
            self.server.live.stop("key_changed")
        read = _backends_read(agent, before) | {after["provider"]}
        if before["provider"] != after["provider"] or any(
                before["backends"][name] != after["backends"][name] for name in read & after["backends"].keys()):
            agent.renew()
        agent.engine.mended()
        return result

    @_model_route
    def _model_catalog(self, models, body):
        from character_agent.harness.registry import pi_catalog
        engine = self.server.character_agent.engine
        return pi_catalog(engine, None) if body.get("providers") is True else \
            models.catalog(lambda provider: pi_catalog(engine, provider), refresh=body.get("refresh") is True)

    @_model_route
    def _chatgpt_start(self, models, body):
        return models.auth.start(body.get("profile_id"))

    @_model_route
    def _chatgpt_cancel(self, models, body):
        models.auth.cancel()
        return models.auth.state()

    @_model_route
    def _chatgpt_select(self, models, body):
        models.auth.select(body.get("profile_id"))
        return models.auth.state()

    @_model_route
    def _chatgpt_logout(self, models, body):
        return models.auth.logout(body.get("profile_id"))

    @_model_route
    def _model_test(self, models, body):
        from character_agent.engine import CHATGPT_PLAN
        from character_agent.harness.transport import HarnessError, failure_detail
        from character_agent.services.semantic import failure_code
        agent = self.server.character_agent
        prompt = '<ping>\nThis is a connection test. Reply with only {"ok":true}.\n</ping>'
        started = time.monotonic()
        config = agent.engine.config(wait=True)
        error = agent.engine.route_error(config)
        if error:
            raise ValueError(error)
        kernel = config["backend"]
        connection = agent.engine._pi_connection(config) if kernel == "pi" else {}
        provider = "chatgpt" if connection.get("auth_source") == CHATGPT_PLAN else connection.get("provider")
        if provider == "compatible" and models.read_abilities():
            agent.renew()
        # A chat offers tools, so the test offers one too: a model or API without tool calls fails here, not in chat.
        tool = {"name": "connection_check", "description": "Returns {\"ok\": true}. Reads, writes and fetches nothing. No arguments.",
                "input_schema": {"type": "object", "properties": {}, "additionalProperties": False}}
        session = agent.engine._session_factory([tool], config, actor_id="test-" + uuid.uuid4().hex, native_tools=False,
                                                retry=False)
        result = {}
        try:
            for event in session.stream(prompt, system_prompt="只返回一个 JSON 对象。", timeout=120,
                                        tool_handler=lambda name, args, **_: {"ok": True}):
                if event.get("type") == "result":
                    result = event
                elif event.get("type") == "error":
                    raise ModelError(failure_code(event, event.get("code", "provider_request_failed")),
                                     (event.get("failure") or {}).get("detail") or failure_detail(event.get("message")))
        except HarnessError as failure:
            raise ModelError(failure_code({"failure": failure.failure}, failure.code),
                             (failure.failure or {}).get("detail") or failure_detail(str(failure))) from None
        finally:
            session.close()
        model = result.get("model") or agent.engine._model(config)
        elapsed_ms = round((time.monotonic() - started) * 1000)
        if result:
            agent.engine.meter("model_test", {**config, "provider": provider}, model, "completed" if result.get("success") else "failed",
                               result.get("usage"), result.get("cost_usd"), elapsed_ms)
        if not result.get("success"):
            raise ModelError(failure_code(result, result.get("error") or "semantic_incomplete"),
                             (result.get("failure") or {}).get("detail"))
        window = agent.engine._served_window(config) if provider == "compatible" else None
        agent.engine.mended()
        return {"ok": True, "kernel": kernel, "provider": provider, "model": model, "elapsed_ms": elapsed_ms,
                "tokens": result.get("usage"), "cost_usd": result.get("cost_usd"), "served_context_window": window}

    def _capabilities_put(self):
        body = self.body()
        character, caps = body["character_id"], body["capabilities"]
        with self.server._switch_lock:  # a switch clears the capabilities under it
            if character != self.server.character:
                return self.json(409, {"error": "character_changed"})
            self.server.characters.show(character, body["body_id"])
            self.server.spatial.set_capabilities(character, caps)
            if body["body_state"] is not None:
                with self.server._write_lock:
                    self.server.spatial.body_report(body["body_state"])
        return self.json(200, {"character_id": character, "capabilities": caps})

    def _running_get(self):
        """What a restart would cut off; not a download, which the next agentd goes on with."""
        server, agent, sessions = self.server, self.server.character_agent, self.server.sessions
        running = {
            "reply": server.busy() or bool(server._live_lines),
            "live": server.live.active(),
            "task": agent.jobs is not None and bool(agent.jobs.store.list(states=("running",), limit=1, coding=False)),
            "coding": sessions is not None and any(session.busy for session in list(sessions.sessions.values())),
            "dailies": any(game.current() for game in server.dailies.values()),
        }
        self.json(200, {"running": [name for name, on in running.items() if on]})

    def _proxies_put(self):
        proxies.replace(self.body())
        self._no_content()

    def _settings_changed_post(self, body):
        try:
            self.server.apply_saved_settings(body["ui_language"])
        except (OSError, ValueError):
            return self.json(409, {"error": "settings_unreadable"})
        self.json(200, {"ok": True})

    def _shell_receipt(self, body):
        self.json(200, {"applied": self.server.shell.receipt(body)})

    def _settings_undo_post(self, body):
        """Puts back, once, what the reply `turn_id` changed (the undo_settings action below it)."""
        runs, turn_id = self.server.runs, body["turn_id"]
        actions = runs.guide_actions_for_runs([turn_id]).get(turn_id, [])
        undo = next((action for action in actions if action["kind"] == "undo_settings"), None)
        if undo is None:
            return self.json(404, {"error": "not_found"})
        if not undo.get("done"):
            result = apply_config_changes(self.server, undo["changes"])
            if "error" in result:
                return self.json(409, {"error": result["error"]["code"]})
            undo["done"] = True
            runs.keep_guide_actions(turn_id, actions)
        self._no_content()

    def _proactive_settings_get(self):
        on, ranges = self.server.gate.quiet_settings
        self.json(200, {"quiet_enabled": on, "quiet_ranges": ranges})

    def _proactive_settings_put(self):
        body = self.body()
        if not body:
            return self.json(400, {"error": "invalid_payload"})
        on, ranges = self.server.gate.quiet_settings
        self.server.set_quiet_hours(body.get("quiet_enabled", on), body.get("quiet_ranges", ranges))
        self._proactive_settings_get()

    def _plain_settings(self):
        """The character agent's settings 恢复全部默认设置 puts back that differ from their default."""
        from character_agent.services.settings import DEFAULTS
        saved = self.server.character_agent.settings.snapshot()
        return {row: (key, DEFAULTS[key]) for row, key in PLAIN.items() if saved[key] != DEFAULTS[key]}

    def _settings_reset_get(self):
        from character_agent.services.worklog import changed_settings
        self.json(200, {"rows": [*self.server.gate.changed_settings(), *self._plain_settings(),
                                 *changed_settings(self.server.memory)]})

    def _settings_reset_post(self, body):
        from character_agent.services.worklog import reset_settings
        self.server.set_quiet_hours(*NO_QUIET)
        self.server.gate.reset_settings()
        changed = self._plain_settings()
        if changed:
            self.server.character_agent.configure(dict(changed.values()))
        reset_settings(self.server.memory)
        self._settings_reset_get()

    def _proactive_stats_get(self):
        try:
            days = int(self.query.get("days", ["7"])[0])
        except ValueError:
            return self.json(400, {"error": "invalid_days"})
        if days < 1:
            return self.json(400, {"error": "invalid_days"})
        log = self.server.proactive_log
        self.json(200, log.stats(min(days, 30), self.server.clock()) if log is not None else {})

    def _brief_day_get(self):
        day = _query_date(self.arg("date", ""))
        if day is None:
            return self.json(400, {"error": "invalid_date"})
        now = self.server.clock()
        if not 0 <= (date.fromtimestamp(now) - day).days <= DAYS_BACK:
            return self.json(400, {"error": "date_out_of_range"})
        if self.server.trace is not None:
            self.server.trace.flush()
        return self.json(200, brief_day(self.server, day, now))

    def _brief_range_get(self):
        first, last = (_query_date(self.arg(key, "")) for key in ("from", "to"))
        if first is None or last is None:
            return self.json(400, {"error": "invalid_date"})
        if last < first:
            return self.json(400, {"error": "invalid_range"})
        now = self.server.clock()
        today = date.fromtimestamp(now)
        if last > today or (today - first).days > DAYS_BACK:
            return self.json(400, {"error": "date_out_of_range"})
        return self.json(200, brief_range(self.server, first, last, now))
