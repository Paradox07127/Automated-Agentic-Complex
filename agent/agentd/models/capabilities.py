from infra import plugins
from infra.localtime import wall


def item(state, reason=None):
    return {"state": state, "reason": reason}


def _chatgpt(auth):
    profile = next((p for p in auth["profiles"] if p["id"] == auth["active"]), None)
    if profile is None or not profile["connected"]:
        return "sign_in_required"
    return None if profile["sharing"] else "plan_usage_not_enabled"


def generation(models):
    public = models.public()
    if public["error"]:
        return item("degraded", public["error"])
    provider = public["provider"]
    if provider == "chatgpt":
        missing = _chatgpt(public["chatgpt"])
        return item("unavailable", missing) if missing else item("configured")
    if provider == "compatible" and models.llm_url is None:
        return item("unavailable", "llm_service_off")
    if provider != "compatible" and not public["backends"][provider]["has_key"]:
        return item("unavailable", "missing_api_key")
    return item("configured")


def voice(server):
    state = server.voice.state()
    reason = state.reason
    if server.speech is None:
        return item("unavailable", reason or "no_tts")
    if reason is not None and reason.startswith(("base_absent", "base_downloading", "base_failed:", "probe:base_not_ready")):
        return item("unavailable", reason)
    if server.muted:
        return item("configured", "muted")
    if reason is not None and reason.startswith(("engine_failed:", "probe:engine_failed")):
        return item("degraded", reason)
    failed, last = server._speech_failed, server._tts_last
    # _speech_failed stays set; only a failure that is still the latest speech outcome counts.
    if failed and failed["reason"] and last and last["at"] == failed["at"]:
        return item("degraded", failed["reason"])
    if state.state == "unreachable":
        return item("degraded", reason)
    return item("ready")


def collect(server, list_devices=False):
    """voice_slow: None while unknown or without a local engine; list_devices lets it list the devices once."""
    models = server.models
    items = {
        "generation": item("unknown", "not_running") if models is None else generation(models),
        "mouth": item("unavailable", "no_llm") if server.mouth is None else item("ready"),
        "voice": voice(server),
    }
    personal = server.character_agent
    if personal is not None:
        items["personal_agent"] = personal.engine.capability()
        items["generation"] = dict(items["personal_agent"])
    for kind, on in server.consent.snapshot()[0].items():
        items["share_" + kind] = item("configured") if on else item("unavailable", "off")
    speed = server.voice_speed
    voice_slow = None if speed is None else speed.slow(list_now=list_devices)
    at = wall()
    return {"items": items, "plugins": plugins.switches.copy(), "voice_slow": voice_slow, "at": at}
