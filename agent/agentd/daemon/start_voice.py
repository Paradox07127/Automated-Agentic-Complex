import threading

from daemon.arguments import voice_url
from daemon.optional import start_optional
from infra import paths, plugins
from infra.secrets import ModelError
from observation.privacy import saved_table, saved_value
from voice.base_model import move_recognizer, recognizer_model
from voice.breeze_models import BreezeModels
from voice.own_sounds import OwnSounds
from voice.providers.breeze_cpp_proc import BreezeSpeed
from voice.providers.gsv_cpp_proc import VoiceSpeed
from voice.reasons_generated import PLUGIN_OFF, START_FAILED
from voice.speech import TEXT_LANGUAGES
from voice.tuning import request_fields, speech_gain
from voice.voice_provider import (ENGINE_INFO, SERVICES, NoVoice, EngineVoice, gsv_base, make_provider,
                                  without_character)

def use_voice(server, args, cid):
    """cid None: a library without characters."""
    server.voice_kind = None
    if "speech" in server.degraded:
        server.degraded.remove("speech")

    def spoken_with():
        cid = server.character
        # a package that cannot be read now is refused by the engine, which reads it too
        voice = server.bindings.effective(cid)["voice"] if server.characters.available(cid) else None
        return (None, None, None) if voice is None else (voice["voice_id"], voice["language"], voice.get("package"))

    def build():
        if cid is None:
            server.voice = without_character(args, server.bindings)
            return
        kind = server.bindings.voice_provider
        service = SERVICES.get(kind)
        try:
            token = server.tts_credentials[service].get() if service is not None and server.bindings.voice_url else None
        except ModelError as error:
            server.voice = NoVoice(str(error))
            server.degraded.append("speech")
            return
        voice = make_provider(args, server.bindings, cid, server.registry.epoch, token,
                              models=server.breeze_models, tuning=server.voice_tuning)
        if isinstance(voice, EngineVoice) and voice.processes is not None:
            voice.speaks = lambda: server.character_voice_enabled and not server.muted and server.avatar["visible"]
            voice.processes.awaited = server.voice_awaited
            voice.processes.held = lambda: server.motion_holds > 0
        server.voice, server.voice_kind = voice, kind
        relay = server.voice.relay()
        if relay is not None:
            relay.lines = server.speech_lines
            relay.current_generation = lambda: server.turn_generation
            relay.on_event = server.on_speech_event
            relay.voice = spoken_with
            relay.tuning = lambda: request_fields(server.voice_tuning.get(server.character))
            relay.text_language = lambda: TEXT_LANGUAGES.get(server.reply_language_now())
            relay.on_screen = lambda: server.character
            relay.gain = lambda: spoken_gain(server)
            relay.phrasing = lambda: saved_value(args.privacy_config, "voice_phrasing")
    if not start_optional(server, "speech", build):
        server.voice = NoVoice(START_FAILED)
    with server._voiced_lock:
        server.speech, server._voiced = server.voice.relay(), None
    if isinstance(server.voice, EngineVoice):
        threading.Thread(target=__import__, args=("voice.postprocess",), name="voice-import", daemon=True).start()
        server.voice.probe()
    elif isinstance(server.voice, NoVoice):
        server.publish_voice(server.voice.state())  # a NoVoice reports no change


def start_own_sounds(server):
    def package():
        cid = server.character
        of = server.bindings.package(cid) if server.characters.available(cid) else None
        return server.characters.package(of) if of is not None and server.characters.available(of) else None
    server.own_sounds = own = OwnSounds(server.registry.epoch, package)
    own.relay.lines, own.relay.current_generation = server.speech_lines, lambda: server.turn_generation
    own.relay.gain = lambda: spoken_gain(server)


def spoken_gain(server):
    return speech_gain(server.voice_volume, server.voice_tuning.get(server.character)["loudness_db"])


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


def voice_speed(args, provider, state_dir):
    if args.gsv_server and ENGINE_INFO[provider].model == "gsv_base":
        return VoiceSpeed(args.gsv_server, state_dir)
    if args.breeze_server and provider == "breeze_cpp":
        return BreezeSpeed(args.breeze_server, state_dir)
    return None


def start(server, args, secret_store):
    from voice.credential import TtsCredential
    voice_on, state_dir = plugins.on("voice"), server.state_dir
    server.tts_credentials = {service: TtsCredential(getattr(args, f"{service}_token_file")
                                                     or paths.TOKEN_DIR / f"{service}-token", secret_store)
                              for service in SERVICES.values()}
    server.voice_speed = voice_speed(args, args.voice_provider, state_dir)
    source = lambda: saved_value(args.privacy_config, "voice_model_source")
    recognizer_models = paths.recognizer_models_dir(state_dir)
    if state_dir == paths.app_state_dir():
        move_recognizer(paths.program_models_dir(), recognizer_models)
    server.recognizer_model = recognizer_model(source, recognizer_models)
    server.breeze_models = BreezeModels(paths.local_support_dir(state_dir), source,
                                        on_current=lambda path: follow_breeze_model(server, path))
    server.gsv_base = gsv_base(args)
    for id, models in (("voice.breeze", server.breeze_models), ("voice.base", server.gsv_base),
                       ("voice.recognizer", server.recognizer_model)):
        models.follow(lambda job, id=id: server.feed.publish("voice_download", {"id": id, "job": job and job.wire()}))
    server.recognizer_model.clean_stale()
    if not voice_on:
        server.voice = NoVoice(PLUGIN_OFF)
    else:
        server.breeze_models.resume()
        server.gsv_base.resume()
        server.rebuild_voice = lambda cid: use_voice(server, args, cid)
        server.rebuild_voice(args.character)
        start_own_sounds(server)

    def follow(provider):
        bindings, url = server.bindings, voice_url(saved_table(args.privacy_config, "services"), provider)
        if (provider, url) == (bindings.voice_provider, bindings.voice_url):
            with server._voice_lock:  # after a rebuild under way, which may have read the token
                if provider in SERVICES and server.speech is not None and not server.tts_credentials[SERVICES[provider]].saved():
                    server.speech.token = None  # set aside by the shell: another service may take this address
            return
        with server._voice_lock:  # who reads an address and its key under the lock gets those of one service
            bindings.voice_provider, bindings.voice_url = provider, url
            server.voice_kind = None  # a new voice for another address of the same engine too
        server.voice_speed = voice_speed(args, provider, state_dir)
        server._follow_voice()
        server._speech_failed = server._tts_last = None  # the engine's before
    server.follow_voice_settings = follow
