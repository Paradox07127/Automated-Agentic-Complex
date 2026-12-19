"""POST /model/*, PUT /behavior/capabilities and /behavior/switches, POST /settings/changed, /proactive/*, and POST /reset."""
from datetime import date
from urllib.parse import parse_qs, urlparse

import c1
from api.views import _query_date
from personal.brief_day import RANGE_DAYS, brief_day, brief_range
from brain.language import SUPPORTED

RESET_CONFIRM = "delete all local data"  # POST /reset's body must be {"confirm": RESET_CONFIRM}


def _backends_read(agent, saved):
    """The 「AI 账号」 backends the character agent's kernels read: the saved provider, the main config's provider and
    the provider of each routed kernel; an ACP kernel may run dsh on the DeepSeek key."""
    from character_agent.harness.registry import harness
    config = agent.settings.snapshot()
    kernels = [config["backend"], *(entry["backend"] for entry in config["routes"].values() if entry)]
    return {saved["provider"], config["provider"]} | {
        "deepseek" if h.provider == "acp" else h.provider for h in filter(None, map(harness, kernels))}


class SettingsMixin:
    def _models_post(self, path, body):
        from models.model_auth import ModelError
        from character_agent.harness.transport import failure_detail
        import httpx
        models = self.server.models
        if models is None:
            return self._json(503, {"error": "models_unavailable"})
        if not isinstance(body, dict):
            return self._json(400, {"error": "invalid_payload"})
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
                        agent.cancel("credentials_changed")
            elif path == "/model/catalog":
                from character_agent.harness import registry
                agent = self.server.character_agent
                result = models.catalog(lambda provider: registry.pi_catalog(agent, provider))
            elif path == "/model/test":
                result = self._model_test()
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
            return self._json(200, result)
        except (ModelError, ValueError) as error:
            detail = getattr(error, "detail", None)
            return self._json(400, {"error": str(error), **({"detail": detail} if detail else {})})
        except Exception as error:
            # Its class and first line, credentials removed: these requests carry no prompt.
            detail = failure_detail(f"{type(error).__name__}: {str(error).splitlines()[0] if str(error) else ''}")
            return self._json(502, {"error": "provider_unreachable" if isinstance(error, httpx.HTTPError) else "provider_request_failed",
                                    "detail": detail})

    def _model_test(self):
        """One call on the main kernel with its model and effort, the ones the settings page shows; it needs no character."""
        import time
        import uuid
        from types import SimpleNamespace
        from character_agent.harness.transport import HarnessError, failure_detail
        from character_agent.services.semantic import failure_code
        from models.model_auth import ModelError
        from character_agent.services.settings import RuntimeSettings
        agent = self.server.character_agent
        prompt = '<ping>\nThis is a connection test. Reply with only {"ok":true}.\n</ping>'
        started = time.monotonic()
        config = RuntimeSettings.route({**agent.settings.snapshot(), "routes": {}}, "chat")
        error = agent.route_error(config)
        if error:
            raise ValueError(error)
        kernel = config["backend"]
        provider = agent._pi_connection(config)["provider"] if kernel == "pi" else None
        session = agent._session_factory([], config, actor_id="test-" + uuid.uuid4().hex, native_tools=False)
        result = {}
        try:
            for event in session.stream(prompt, system_prompt="只返回一个 JSON 对象。", timeout=120):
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
        model = result.get("model") or agent._model(config)
        meter = self.server.usage or agent.semantic.usage
        if meter and result:
            meter.record(model, "review", SimpleNamespace(**(result.get("usage") or {})),
                         status="completed" if result.get("success") else "failed",
                         provider=provider or {"codex": "openai", "claude": "anthropic"}.get(kernel, config["acp_agent"]),
                         channel=kernel + "_" + config["auth_source"], cost_usd=result.get("cost_usd"),
                         cost_source="sdk_estimate" if result.get("cost_usd") is not None else None)
        if not result.get("success"):
            raise ModelError(failure_code(result, result.get("error") or "semantic_incomplete"),
                             (result.get("failure") or {}).get("detail"))
        return {"ok": True, "kernel": kernel, "provider": provider, "model": model,
                "elapsed_ms": round((time.monotonic() - started) * 1000),
                "tokens": result.get("usage"), "cost_usd": result.get("cost_usd")}

    def _capabilities_put(self):
        body = self.body_or_none()
        known = set(c1.TYPES) | {"sit@window", "attend_session@user", "auto_facing", "fullscreen_give_way"} \
            | {f"sit/{v}" for v in c1.VARIANTS} | {"perform/chain"}
        caps = body.get("capabilities") if isinstance(body, dict) else None
        character = body.get("character_id") if isinstance(body, dict) else None
        if not isinstance(character, str) or not character or not isinstance(caps, dict) or not set(caps) <= known \
                or any(v is not None and (not isinstance(v, str) or not v or len(v.encode()) > 512) for v in caps.values()):
            return self._json(400, {"error": "invalid_capabilities"})
        with self.server._switch_lock:  # a commit clears the capabilities under it
            if character != self.server.character:
                return self._json(409, {"error": "character_changed"})
            self.server.spatial.set_capabilities(character, caps)
        return self._json(200, {"character_id": character, "capabilities": caps})

    def _switches_put(self):
        """PUT /behavior/switches:the whole switch object each time; kept in memory only."""
        body = self.body_or_none()
        if c1.check_switches(body):
            return self._json(400, {"error": "invalid_switches"})
        with self.server._switch_lock:  # a switch prepares and installs her reactions for one framing
            switches = self.server.spatial.set_switches(body)
        self._json(200, switches)

    def _settings_changed_post(self, body):
        """POST /settings/changed {"ui_language"}: the shell saved config.json; what agentd takes from it is in effect
        when it answers 200. ui_language is the display language the shell resolved its saved value to."""
        if not isinstance(body, dict) or set(body) != {"ui_language"} or body["ui_language"] not in SUPPORTED:
            return self._json(400, {"error": "invalid_settings"})
        try:
            self.server.apply_saved_settings(body["ui_language"])
        except (OSError, ValueError):
            return self._json(409, {"error": "settings_unreadable"})
        self._json(200, {"ok": True})

    def _proactive_settings_get(self):
        on, ranges = self.server.gate.quiet_settings
        self._json(200, {"companion_mode": self.server.gate.companion, "quiet_enabled": on, "quiet_ranges": ranges})

    def _proactive_settings_put(self):
        """Any non-empty part of {companion_mode, quiet_enabled, quiet_ranges}; quiet_ranges is 0 to 8 [start, end]
        pairs of local minutes of the day 0-1439, start != end."""
        body = self.body_or_none()
        minute = lambda v: type(v) is int and 0 <= v <= 1439  # noqa: E731
        if not isinstance(body, dict) or not body or not set(body) <= {"companion_mode", "quiet_enabled", "quiet_ranges"} \
                or not all(isinstance(body[k], bool) for k in ("companion_mode", "quiet_enabled") if k in body) \
                or "quiet_ranges" in body and not (
                    isinstance(body["quiet_ranges"], list) and len(body["quiet_ranges"]) <= 8
                    and all(isinstance(r, list) and len(r) == 2 and minute(r[0]) and minute(r[1]) and r[0] != r[1]
                            for r in body["quiet_ranges"])):
            return self._json(400, {"error": "invalid_payload"})
        gate = self.server.gate
        if "companion_mode" in body:
            gate.set_companion(body["companion_mode"])
        if "quiet_enabled" in body or "quiet_ranges" in body:
            on, ranges = gate.quiet_settings
            gate.set_quiet(body.get("quiet_enabled", on), body.get("quiet_ranges", ranges))
        self._proactive_settings_get()

    def _proactive_stats_get(self):
        query = parse_qs(urlparse(self.path).query, keep_blank_values=True)
        try:
            days = int(query.get("days", ["7"])[0])
        except ValueError:
            return self._json(400, {"error": "invalid_days"})
        if days < 1:
            return self._json(400, {"error": "invalid_days"})
        log = self.server.proactive_log
        self._json(200, log.stats(min(days, 30), self.server.clock()) if log is not None else {})

    def _brief_day_get(self):
        query = parse_qs(urlparse(self.path).query, keep_blank_values=True)
        day = _query_date(query.get("date", [""])[0])
        if day is None:
            return self._json(400, {"error": "invalid_date"})
        now = self.server.clock()
        if not 0 <= (date.fromtimestamp(now) - day).days <= 90:
            return self._json(400, {"error": "date_out_of_range"})
        return self._json(200, brief_day(self.server, day, now))

    def _brief_range_get(self):
        """GET /brief/range?from=&to=: up to RANGE_DAYS local days, none after today or over 90 days ago."""
        query = parse_qs(urlparse(self.path).query, keep_blank_values=True)
        first, last = (_query_date(query.get(key, [""])[0]) for key in ("from", "to"))
        if first is None or last is None:
            return self._json(400, {"error": "invalid_date"})
        if last < first:
            return self._json(400, {"error": "invalid_range"})
        if (last - first).days >= RANGE_DAYS:
            return self._json(400, {"error": "range_too_long"})
        now = self.server.clock()
        today = date.fromtimestamp(now)
        if last > today or (today - first).days > 90:
            return self._json(400, {"error": "date_out_of_range"})
        return self._json(200, brief_range(self.server, first, last, now))

    def _reset(self):
        """POST /reset: only the exact confirmation the user typed starts it."""
        body = self.body_or_none()
        if body != {"confirm": RESET_CONFIRM}:
            return self._json(400, {"error": "confirmation_required"})
        self._json(*self.server.reset())
