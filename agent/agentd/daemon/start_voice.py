"""Starts her voice, and builds it again when its character, model or engine changes."""
import threading

from daemon.optional import start_optional
from infra import paths, plugins
from infra.secrets import ModelError
from observation.privacy import saved_value
from voice.breeze_models import BreezeModels
from voice.providers.breeze_cpp_proc import BreezeSpeed
from voice.providers.gsv_cpp_proc import VoiceSpeed
from voice.reasons_generated import PLUGIN_OFF, START_FAILED
from voice.speech import TEXT_LANGUAGES
from voice.tuning import request_fields, speech_gain
from voice.voice_provider import (ENGINE_INFO, SERVICES, NoVoice, EngineVoice, gsv_base, make_provider,
                                  without_character)


def use_voice(server, args, cid):
    """Makes cid's provider the voice; a failed build leaves the lines text only and "speech" in server.degraded."""
    server.voice_kind = None

    def build():
        kind = server.bindings.voice_provider
        service = SERVICES.get(kind)
        remote = service is not None and getattr(args, f"{service}_url")
        try:
            token = server.tts_credentials[service].get() if remote else None
        except ModelError as error:
            server.voice = NoVoice(str(error))
            server.degraded.append("speech")
            return
        if remote and token is None and kind == "gsv_remote":  # the other interfaces may run without a token
            server.errors.record("tts_token_missing", "no TTS token saved; set it in 设置 or run tools/tts_token.py ensure")
        server.voice = make_provider(args, server.bindings, cid, server.registry.epoch, token,
                                     models=server.breeze_models, tuning=server.voice_tuning, muted=server.muted,
                                     hidden=not server.avatar["visible"], handoff=server.vram_handoff)
        server.voice_kind = kind
        relay = server.voice.relay()
        if relay is not None:
            relay.on_event = server.on_speech_event
            relay.tuning = lambda: request_fields(server.voice_tuning.get(server.character))
            relay.text_language = lambda: TEXT_LANGUAGES.get(server.reply_language_now())
            relay.on_screen = lambda: server.character
            relay.gain = lambda: speech_gain(server.voice_volume,
                                             server.voice_tuning.get(server.character)["loudness_db"])
    if not start_optional(server, "speech", build):
        server.voice = NoVoice(START_FAILED)  # text-only, as without --tts-url
    server.speech, server.tts_ensurer = server.voice.relay(), server.voice.ensurer
    if isinstance(server.voice, EngineVoice):
        threading.Thread(target=__import__, args=("voice.postprocess",), name="voice-import", daemon=True).start()
        server.voice.probe()


def follow_breeze_model(server, path):
    """path None, before the current model's file is deleted: her voice is rebuilt text only."""
    with server._voice_lock:
        if server.voice_kind != "breeze_cpp" or server.rebuild_voice is None:
            return
        if path is not None and isinstance(server.voice, EngineVoice):
            server.voice.processes.set_model(path)
            server.voice.probe()
        else:
            server._rebuild_voice_locked()


def voice_speed(args, state_dir):
    if args.gsv_server and ENGINE_INFO[args.voice_provider].model == "gsv_base":
        return VoiceSpeed(args.gsv_server, state_dir)
    if args.breeze_server and args.voice_provider == "breeze_cpp":
        return BreezeSpeed(args.breeze_server, state_dir)
    return None


def start(server, args, secret_store):
    from voice.credential import TtsCredential
    voice_on, state_dir = plugins.on("voice"), server.state_dir
    server.tts_credentials = {service: TtsCredential(getattr(args, f"{service}_token_file")
                                                     or paths.TTS_TOKEN_FILE.with_name(f"{service}-token"), secret_store)
                              for service in SERVICES.values()}
    # also with the plug-in off, so a slow machine can say so before voice is turned on
    server.voice_speed = voice_speed(args, state_dir)
    server.breeze_models = BreezeModels(paths.local_support_dir(state_dir),
                                        lambda: saved_value(args.privacy_config, "voice_model_source"),
                                        on_current=lambda path: follow_breeze_model(server, path))
    # managed under any engine; the gsv_cpp provider gets this same object
    server.gsv_base = gsv_base(args)
    if not voice_on:
        server.voice = NoVoice(PLUGIN_OFF)
    else:
        server.breeze_models.resume()
        if server.gsv_base is not None:
            server.gsv_base.resume()
        server.tts_urls = {service: getattr(args, f"{service}_url") for service in SERVICES.values()}
        server.gsv_variant = args.gsv_variant
    if voice_on and args.character is not None:
        use_voice(server, args, args.character)
        server.rebuild_voice = lambda cid: use_voice(server, args, cid)
    elif voice_on:
        server.voice = without_character(args)
