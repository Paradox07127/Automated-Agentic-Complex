from datetime import date
import time
from types import SimpleNamespace
import uuid
from urllib.parse import parse_qs, urlparse

from api.views import _query_date
from brain.product_guide import apply_config_changes
from character.gate import NO_QUIET
from infra import proxies
from infra.secrets import ModelError
from personal.brief_day import DAYS_BACK, brief_day, brief_range


def _backends_read(agent, saved):
    from character_agent.harness.registry import HARNESSES
    config = agent.settings.snapshot()
    kernels = [config["backend"], *(entry["backend"] for entry in config["routes"].values() if entry)]
    return {saved["provider"], config["provider"]} | {
        "deepseek" if h.provider == "acp" else h.provider for h in filter(None, map(HARNESSES.get, kernels))}


# The runtime settings 恢复默认设置 puts back, by their row on the settings page
PLAIN = {"replyLang": "reply_language", "webAccess": "web_access", "k_ask": "interactive_tools",
         "piApproval": "pi_tool_approval", "archive": "history_retention"}


class SettingsMixin:
    def _models_post(self, body):
        from character_agent.harness.transport import failure_detail
        import httpx
        models = self.server.models
        if models is None:
            return self.json(503, {"error": "models_unavailable"})
        path = urlparse(self.path).path
        try:
            if path == "/model/settings":
                before = models.snapshot()
                result = models.save(body)
                agent = self.server.character_agent
                if agent is not None:
                    after = models.snapshot()
                    read = _backends_read(agent, before) | {after["provider"]}
                    if before["provider"] != after["provider"] or any(
                            before["backends"][name] != after["backends"][name] for name in read & after["backends"].keys()):
                        agent.renew()
                    agent.engine.mended()
            elif path == "/model/catalog":
                from character_agent.harness import registry
                engine = self.server.character_agent.engine
                result = registry.pi_catalog(engine, None) if body.get("providers") is True else \
                    models.catalog(lambda provider: registry.pi_catalog(engine, provider))
            elif path == "/model/test":
                result = self._model_test()
                self.server.character_agent.engine.mended()
            elif path == "/model/chatgpt/start":
                result = models.auth.start(body.get("profile_id"))
            elif path == "/model/chatgpt/cancel":
                models.auth.cancel()
                result = models.auth.state()
            elif path == "/model/chatgpt/select":
                models.auth.select(body.get("profile_id"))
                result = models.auth.state()
            else:
                result = models.auth.logout(body.get("profile_id"))
            return self.json(200, result)
        except (ModelError, ValueError) as error:
            detail = getattr(error, "detail", None)
            return self.json(400, {"error": str(error), **({"detail": detail} if detail else {})})
        except Exception as error:
            detail = failure_detail(f"{type(error).__name__}: {str(error).splitlines()[0] if str(error) else ''}")
            return self.json(502, {"error": "provider_unreachable" if isinstance(error, httpx.HTTPError) else "provider_request_failed",
                                    "detail": detail})

    def _model_test(self):
        from character_agent.harness.transport import HarnessError, failure_detail
        from character_agent.services.semantic import failure_code
        from character_agent.services.settings import RuntimeSettings
        from models.model_backends import served_window
        agent = self.server.character_agent
        prompt = '<ping>\nThis is a connection test. Reply with only {"ok":true}.\n</ping>'
        started = time.monotonic()
        config = RuntimeSettings.route({**agent.settings.snapshot(), "routes": {}}, "chat")
        error = agent.engine.route_error(config)
        if error:
            raise ValueError(error)
        kernel = config["backend"]
        connection = agent.engine._pi_connection(config) if kernel == "pi" else {}
        provider = connection.get("provider")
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
        meter = self.server.usage
        if meter and result:
            meter.record(model, "model_test", SimpleNamespace(**(result.get("usage") or {})),
                         status="completed" if result.get("success") else "failed",
                         provider=provider or {"codex": "openai", "claude": "anthropic"}.get(kernel, config["acp_agent"]),
                         channel=kernel + "_" + config["auth_source"], cost_usd=result.get("cost_usd"),
                         cost_source="sdk_estimate" if result.get("cost_usd") is not None else None)
        if not result.get("success"):
            raise ModelError(failure_code(result, result.get("error") or "semantic_incomplete"),
                             (result.get("failure") or {}).get("detail"))
        elapsed_ms = round((time.monotonic() - started) * 1000)
        window = served_window(connection["base_url"], model) if provider == "compatible" else None
        return {"ok": True, "kernel": kernel, "provider": provider, "model": model, "elapsed_ms": elapsed_ms,
                "tokens": result.get("usage"), "cost_usd": result.get("cost_usd"), "served_context_window": window}

    def _capabilities_put(self):
        body = self.body()
        character, caps = body["character_id"], body["capabilities"]
        with self.server._switch_lock:  # a commit clears the capabilities under it
            if character != self.server.character:
                return self.json(409, {"error": "character_changed"})
            self.server.spatial.set_capabilities(character, caps)
            if body["body_state"] is not None:
                with self.server._write_lock:
                    self.server.spatial.body_report(body["body_state"], traced=not self.server.resetting)
        return self.json(200, {"character_id": character, "capabilities": caps})

    def _switches_put(self):
        with self.server._switch_lock:
            switches = self.server.spatial.set_switches(self.body())
        self.json(200, switches)

    def _running_get(self):
        """What a restart would cut off. A voice model's download is left out: the next agentd goes on with it."""
        server, agent, sessions = self.server, self.server.character_agent, self.server.sessions
        running = {
            "reply": server.busy() or bool(server._live_lines),
            "live": server.live.active(),
            "task": agent is not None and agent.jobs is not None and bool(agent.jobs.store.list(states=("running",), limit=1)),
            "coding": sessions is not None and any(session.busy for session in list(sessions.sessions.values())),
            "download": any(job["state"] not in ("done", "failed") for job in server.component_store.jobs()),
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

    def _settings_saved_post(self, body):
        answer = self.server._settings_saves.pop(body["request_id"], None)
        if answer is not None:
            answer.set_result(body.get("error"))
        self._no_content()

    def _settings_undo_post(self, body):
        """Puts back what one reply of hers changed (the undo_settings action below it)."""
        result = apply_config_changes(self.server.character_agent, body["changes"])
        if "error" in result:
            return self.json(409, {"error": result["error"]["code"]})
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
        """The character agent's settings, and those 恢复默认设置 puts back that differ from their default."""
        from character_agent.services.settings import DEFAULTS, RuntimeSettings
        agent = self.server.character_agent
        settings = agent.settings if agent is not None else RuntimeSettings(self.server.state_dir)
        saved = settings.snapshot()
        return settings, {row: (key, DEFAULTS[key]) for row, key in PLAIN.items() if saved[key] != DEFAULTS[key]}

    def _settings_reset_get(self):
        from character_agent.services.worklog import changed_settings
        self.json(200, {"rows": [*self.server.gate.changed_settings(), *self._plain_settings()[1],
                                 *changed_settings(self.server.memory)]})

    def _settings_reset_post(self, body):
        from character_agent.services.worklog import reset_settings
        self.server.set_quiet_hours(*NO_QUIET)
        self.server.gate.reset_settings()
        settings, changed = self._plain_settings()
        if changed:
            agent = self.server.character_agent
            defaults = dict(changed.values())
            if agent is not None:
                agent.configure(defaults)
            else:
                settings.save({**settings.snapshot(), **defaults})
        reset_settings(self.server.memory)
        self._settings_reset_get()

    def _proactive_stats_get(self):
        query = parse_qs(urlparse(self.path).query, keep_blank_values=True)
        try:
            days = int(query.get("days", ["7"])[0])
        except ValueError:
            return self.json(400, {"error": "invalid_days"})
        if days < 1:
            return self.json(400, {"error": "invalid_days"})
        log = self.server.proactive_log
        self.json(200, log.stats(min(days, 30), self.server.clock()) if log is not None else {})

    def _brief_day_get(self):
        query = parse_qs(urlparse(self.path).query, keep_blank_values=True)
        day = _query_date(query.get("date", [""])[0])
        if day is None:
            return self.json(400, {"error": "invalid_date"})
        now = self.server.clock()
        if not 0 <= (date.fromtimestamp(now) - day).days <= DAYS_BACK:
            return self.json(400, {"error": "date_out_of_range"})
        if self.server.trace is not None:
            self.server.trace.flush()
        return self.json(200, brief_day(self.server, day, now))

    def _brief_range_get(self):
        query = parse_qs(urlparse(self.path).query, keep_blank_values=True)
        first, last = (_query_date(query.get(key, [""])[0]) for key in ("from", "to"))
        if first is None or last is None:
            return self.json(400, {"error": "invalid_date"})
        if last < first:
            return self.json(400, {"error": "invalid_range"})
        now = self.server.clock()
        today = date.fromtimestamp(now)
        if last > today or (today - first).days > DAYS_BACK:
            return self.json(400, {"error": "date_out_of_range"})
        return self.json(200, brief_range(self.server, first, last, now))

    def _reset(self, body):
        self.json(*self.server.reset())
