from infra import plugins
from infra.localtime import wall
from observation.privacy import switch_of


def item(state, reason=None):
    return {"state": state, "reason": reason}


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
    if failed and failed["reason"] and last and last["at"] == failed["at"]:
        return item("degraded", failed["reason"])
    if state.state == "unreachable":
        return item("degraded", reason)
    return item("ready")


def collect(server, list_devices=False):
    """voice_slow: None while unknown or without a local engine; list_devices lets it list the devices once."""
    items = {
        "generation": item("unknown", "not_running"),
        "mouth": item("unavailable", "no_llm") if server.mouth is None else item("ready"),
        "voice": voice(server),
    }
    personal = server.character_agent
    if personal is not None:
        items["personal_agent"] = personal.engine.capability()
        items["generation"] = dict(items["personal_agent"])
    for kind, on in server.consent.snapshot()[0].items():
        items[switch_of(kind)] = item("configured") if on else item("unavailable", "off")
    speed = server.voice_speed
    voice_slow = None if speed is None else speed.slow(list_now=list_devices)
    at = wall()
    return {"items": items, "plugins": plugins.resolved.copy(), "voice_slow": voice_slow, "at": at}
