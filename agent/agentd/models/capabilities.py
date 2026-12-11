"""Capability snapshot: what agentd's existing state says each feature can do, probing nothing but the one device listing
an ask with list_devices runs (VoiceSpeed)."""
from infra import plugins
from infra.localtime import wall


def _item(state, reason=None):
    return {"state": state, "reason": reason}


def _chatgpt(auth):
    profile = next((p for p in auth["profiles"] if p["id"] == auth["active"]), None)
    if profile is None or not profile["connected"]:
        return "sign_in_required"
    return None if profile["sharing"] else "plan_usage_not_enabled"


def generation(models):
    public = models.public()
    if public["error"]:
        return _item("degraded", public["error"])
    provider = public["provider"]
    if provider == "chatgpt":
        missing = _chatgpt(public["chatgpt"])
        return _item("unavailable", missing) if missing else _item("configured")
    if provider == "compatible" and models.llm_url is None:
        return _item("unavailable", "llm_service_off")
    if provider != "compatible" and not public["backends"][provider]["has_key"]:
        return _item("unavailable", "missing_api_key")
    return _item("configured")


def voice(server):
    state = server.voice.state()
    reason = state.reason
    if server.speech is None:
        return _item("unavailable", reason or "no_tts")  # NoVoice's reason: not configured, plug-in off, unsupported
    if reason is not None and reason.startswith(("base_absent", "base_downloading", "base_failed:", "probe:base_not_ready")):
        return _item("unavailable", reason)  # her engine's base model is not on disk yet
    if server.muted:
        return _item("configured", "muted")
    if reason is not None and reason.startswith(("engine_failed:", "probe:engine_failed")):
        return _item("degraded", reason)  # the local engine's processes failed; the next clause starts them again
    failed, last = server._speech_failed, server._tts_last
    # _speech_failed stays set; only a failure that is still the latest speech outcome counts.
    if failed and failed["reason"] and last and last["at"] == failed["at"]:
        return _item("degraded", failed["reason"])
    if state.state == "unreachable":  # the service could not be started or reached; the next speech tries again
        return _item("degraded", reason)
    return _item("ready")


def collect(server, list_devices=False):
    """GET /capabilities body: {"items": {name: {"state", "reason"}}, "plugins", "voice_slow", "at"}; voice_slow is
    whether the local voice engine would be slow here, None while unknown or without one. Reads only server's existing
    state; list_devices lets voice_slow list the devices once if no ask did yet."""
    models = server.models
    items = {
        "generation": _item("unknown", "not_running") if models is None else generation(models),
        "mouth": _item("unavailable", "no_llm") if server.mouth is None else _item("ready"),
        "voice": voice(server),
    }
    personal = server.character_agent
    if personal is not None:
        items["personal_agent"] = personal.capability()
        items["generation"] = dict(items["personal_agent"])
    for kind, on in server.consent.snapshot()[0].items():
        items["share_" + kind] = _item("configured") if on else _item("unavailable", "off")
    speed = server.voice_speed
    voice_slow = None if speed is None else speed.slow(list_now=list_devices)
    at = wall()
    return {"items": items, "plugins": plugins.resolved.copy(), "voice_slow": voice_slow, "at": at}
