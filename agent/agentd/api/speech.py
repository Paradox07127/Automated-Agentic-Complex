import copy
from functools import partial
import json
import os
import secrets

from brain.language import detect, mismatch
from character.binding import INTERFACE_FIELDS, interface_voice
from daemon.constants import MAX_MESSAGE, say_text
from daemon.line import Message
from infra import plugins
from infra.inputs import clean_secret
from infra.secrets import ModelError
from infra.token_settings import header_token
from voice.providers.gsv_api import GsvApiEngine
from voice.providers.gsv_cpp import package_profile, voice_clip
from voice.providers.openai_speech import OpenAiSpeechEngine, voices
from voice.reasons_generated import UNSUPPORTED_NO_API_VOICE, UNSUPPORTED_NO_OPENAI_VOICE
from voice.references import USER_ID, References
from voice.speech import TEXT_LANGUAGES, Endpoint, endpoint
from api.views import _incomplete
from voice.tuning import EMOTION_STRENGTH, request_fields, wav_reply
from voice.voice_provider import ENGINE_INFO, SERVICES, EngineVoice, NoVoice, base_wire, make_provider, unsupported
from voice.voice_test import engine_preview, failed, hello, synthesized

PREVIEW = ("ok", "reason", "first_audio_ms", "total_ms", "audio_ms", "rtf", "sample_rate", "pcm_base64")
# Why a service runs no relay before she has a voice there -> the engine that checks its address all the same.
VOICELESS = {UNSUPPORTED_NO_API_VOICE: ("gsv_api", GsvApiEngine), UNSUPPORTED_NO_OPENAI_VOICE: ("openai_speech", OpenAiSpeechEngine)}


def _release_base(server):
    voice = server.voice
    if isinstance(voice, EngineVoice) and voice.base is server.gsv_base:
        server.renew_voice()


def clause(relay, *said, text_language=None, emotion=None):
    """One clause as a reply's is asked for; said: the text, voice, language, tuning, character and package.
    text_language: the one (zh, en, ja) the text is written in, None the voice's."""
    ids = {"session_epoch": relay.epoch, "turn_id": secrets.token_hex(6), "speech_id": secrets.token_hex(6)}
    return relay.request_for(*said, text_language=text_language, ids=ids, emotion=emotion)


class SpeechMixin:
    def _chat_prewarm(self, body):
        from character_agent.harness.transport import HarnessError
        agent = self.server.character_agent
        if self.server.closing:
            return self.json(503, {"error": "shutting_down"})
        status = agent.engine.route()
        if not status["ready"]:
            return self.json(503, {"error": status["error"]})
        try:
            agent.prewarm()
        except (HarnessError, ValueError) as failure:
            return self.json(503, {"error": getattr(failure, "code", None) or str(failure)})
        return self.json(200, {"ready": True})

    def _say(self, body):
        text = body["text"]
        if not say_text(text, MAX_MESSAGE):
            return 400, {"error": "invalid_text"}
        source = body.get("source", "text")
        voice_timing = body.get("voice_timing")
        if voice_timing is not None:
            keys = ("pressed_ms", "released_ms", "final_ms")
            marks = [voice_timing[k] for k in keys]
            if source != "voice" or not marks[0] <= marks[1] <= marks[2]:
                return 400, {"error": "invalid_payload", "field": "voice_timing"}
            voice_timing = dict(zip(keys, marks))
        quote = body.get("quote")
        if quote is not None:
            if not say_text(quote["text"], MAX_MESSAGE):
                return 400, {"error": "invalid_payload", "field": "quote"}
            if not quote.get("dropped") and not plugins.on("screen_reading"):
                return 409, {"error": "plugin_off", "plugin": "screen_reading"}
            quote = {"text": quote["text"], "app": quote.get("app")}
        shown = body.get("shown")
        if shown is None and body.get("surface") == "thought_offer":
            shown = ""  # she wrote text, and the page did not say what of it the user saw
        reply_to = body.get("reply_to")
        look_window = body.get("look_window")
        read_url = body.get("read_url")
        if read_url is not None:
            from tool_gateway.web import page_host
            try:
                page_host(read_url)
            except ValueError:
                return 400, {"error": "invalid_payload", "field": "read_url"}
        status, answer = self.server.say(Message(text, source, shown=shown, look=body.get("look", False),
                                                 voice_timing=voice_timing, surface=body.get("surface"), quote=quote, reply_to=reply_to,
                                                 look_window=look_window, read_url=read_url, scope_id=body.get("scope_id"),
                                                 answering=body.get("answering")))
        if reply_to is not None and status < 400:
            self.server.inbox.drop_unread(reply_to["id"])
        return status, answer

    def _speech_cancel(self, body):
        speech_id = body.get("speech_id")
        relay = self.server.relay_of(speech_id)
        if relay is None and (speech_id is not None or self.server.own_sounds is None):
            return self.json(503, {"error": "no_tts"})
        reason = body.get("reason", "client_cancel")
        barge_in = reason == "barge_in"
        if barge_in:
            reason = "client_cancel"
        if "speech_id" not in body:
            if barge_in:
                cut = any(self.server.cancel_turn(self.server._keeping("barge_in"))[2].values())
            else:
                cut = self.server._cut("tap", reason=reason)[2]["speech"]
            if not cut:
                return self.json(404, {"error": "no_speech"})
            return self.json(202, {"ok": True})
        voiced = (relay.turn_of(speech_id), relay.utterance_of(speech_id), None)
        result = relay.cancel_speech(speech_id, reason)
        if result == "unknown":
            return self.json(404, {"error": "unknown_speech"})
        if result == "replaced":
            return self.json(409, {"error": "already_ended"})
        # The renderer's word for a stop pressed there. After her run her voice was all there was to stop.
        agent = self.server.character_agent
        if relay is self.server.speech and reason == "client_cancel" and not barge_in and not agent.busy() and not self.server._live_lines:
            agent.drop_waiting()
        if result == "ended":
            return self.json(409, {"error": "already_ended"})
        self.server._speech_cancelled(speech_id, reason)
        if relay is self.server.speech:
            self.server._dropped(voiced)
        self.json(202, {"ok": True})

    def _speech_hold(self, body):
        self.server.hold_speech(body["on"])
        self.json(200, {"ok": True})

    def _speech_playback(self, body):
        speech_id = body["speech_id"]
        relay = self.server.relay_of(speech_id)
        if relay is None:
            return self.json(503, {"error": "no_speech"})
        if body["state"] in ("interrupted", "failed", "degraded") and not 0 < len((body.get("reason") or "").encode()) <= 64:
            return self.json(400, {"error": "invalid_payload"})
        applied, why = self.server.playback(speech_id, body["state"], body["sample"], body["rate"], body.get("reason"), relay)
        turn = relay.turn_of(speech_id)
        self.json(200, {"applied": applied, "why": why,
                        "own": turn is not None and self.server.of_her_own(turn) and relay.goes_on(speech_id)})

    def _turn_cancel(self, body):
        generation, line_id = body.get("generation"), body.get("line_id")
        if body["reason"] == "client_cancel":
            result = self.server.stop_turn("client_cancel", generation, line_id)
        else:
            result = self.server.cancel_turn(self.server._keeping(body["reason"]), generation, line_id, body.get("speaking", False))
        if result[0] == "not_stopped":
            return self.json(409, {"error": "not_stopped"})
        if result[0] == "stale_line":
            return self.json(409, {"error": "stale_line"})
        if result[0] == "stale":
            return self.json(409, {"error": "stale_generation", "generation": result[1]})
        self.json(202, {"generation": result[1], "cancelled": result[2]})

    def _feedback(self, body):
        if not self.server.feedback(body["line_id"], body["value"]):
            return self.json(404, {"error": "unknown_line"})
        self.json(200, {})

    def _speech(self):
        lines = self.server.speech_lines
        try:
            seq, state, problem = self._stream_cursor(lines, self.arg("after"))
        except ValueError:
            return self.json(400, {"error": "invalid_cursor"})
        self._stream_head("application/x-ndjson")
        with self._counted("speech_readers"):
            controls = [{"event": "stream.hello", **state}]
            if problem:
                controls.append({"event": f"stream.{problem[0]}", **problem[1]})
            for line in controls:
                self.wfile.write((json.dumps(line) + "\n").encode())
            self._pump(lines.since, lines.wait, seq, lambda item: (json.dumps(
                {**item["data"], "stream_seq": item["seq"]}, ensure_ascii=False) + "\n").encode(), b"\n")

    def _voice_reset(self, body):
        voice = self.server.voice
        voice.reset()
        if isinstance(voice, EngineVoice):
            voice.probe()
        self.json(200, {"tts": voice.state().wire()})

    def _base_reply(self, base):
        self.json(200, base_wire(base, in_use=self.server.voice.base is base))

    def _voice_base(self):
        self._base_reply(self.server.gsv_base)

    def _voice_base_retry(self, body):
        base = self.server.gsv_base
        if base.state().state in ("absent", "failed"):
            base.start()
        self._base_reply(base)

    def _voice_base_cancel(self, body):
        self.server.gsv_base.cancel()
        self._voice_base()

    def _voice_base_import(self, body):
        if not os.path.isdir(body["folder"]):
            return self.json(400, {"error": "invalid_payload"})
        base = self.server.gsv_base
        if not base.start(source=body["folder"], release=partial(_release_base, self.server)):
            return self.json(409, {"error": "busy"})
        self._base_reply(base)

    def _voice_base_delete(self):
        base = self.server.gsv_base
        try:
            if not base.delete(partial(_release_base, self.server), all_versions=True):
                return self.json(409, {"error": "busy"})
        except OSError as error:
            return self.json(500, _incomplete(error))
        self._base_reply(base)

    def _voice_test(self, body):
        relay, voice = self.server.speech, self.server.voice
        if relay is None and isinstance(voice, NoVoice) and voice.reason in VOICELESS:
            provider, engine = VOICELESS[voice.reason]
            with self.server._voice_lock:  # the key with the address it is for
                if self.server.bindings.voice_provider != provider:  # a switch, whose new voice is not made yet
                    return self.json(503, {"error": "no_tts"})
                url = self.server.bindings.voice_url
                if "token" in body:
                    token = clean_secret(body["token"])
                else:
                    try:
                        token = self.server.tts_credentials[SERVICES[provider]].get()
                    except ModelError as error:
                        return self.json(200, failed(str(error)))
            if not header_token(token):
                return self.json(200, failed("invalid_token"))
            reached, reason = engine(endpoint(url, token), None).health()
            return self.json(200, failed(voice.reason if reached else reason))
        if relay is None:
            return self.json(503, {"error": "no_tts"})
        if not self.server.character_voice_enabled:
            return self.json(200, failed("no_voice"))
        engine = relay.engine
        if "token" in body and engine.kind == "remote":
            raw = clean_secret(body["token"])
            if not header_token(raw):  # http.client's refusal would quote the whole header
                return self.json(200, failed("invalid_token"))
            engine = copy.copy(engine)
            engine.endpoint = Endpoint(relay.scheme, relay.host, relay.port, relay.base, raw)
        if engine.health()[1] == "base_not_ready":
            return self.json(200, failed("base_not_ready"))
        speaker, language, package = relay.voice()
        request = clause(relay, hello(language), speaker, language, relay.tuning(), self.server.character, package,
                         text_language=language)
        with self.server.voice_trial():
            result = synthesized(engine, request)
        self.json(200, result)

    def _voice_token(self, body):
        token, service = clean_secret(body["token"]) or None, body["service"]
        if not header_token(token):
            return self.json(400, {"error": "invalid_token"})
        credential = self.server.tts_credentials[service]
        with self.server._voice_lock:  # a voice being rebuilt reads the credential for its own relay
            if token is None:
                credential.remove()
            else:
                credential.put(token)
            if self.server.speech is not None and SERVICES.get(self.server.voice_kind) == service:
                self.server.speech.token = token
        self.json(200, {"ok": True})

    def _character_voice_get(self, cid):
        bindings = self.server.bindings
        try:
            voice = bindings.voice(cid)
        except ValueError:
            return self.json(404, {"error": "unknown_character"})
        provider = bindings.voice_provider
        if voice is None:
            found, reason = [], "no_voice"
        elif provider == "gsv_cpp":
            profile = package_profile(bindings.repository, bindings.package(cid), voice[1])
            found, reason = [] if profile is None else [profile], None
        else:
            found, reason = [], None
        self.json(200, {"tuning": self.server.voice_tuning.get(cid), "language": None if voice is None else voice[1],
                         "service": {"profiles": found, "reason": reason},
                         "gsv_api": bindings.interface(cid, "gsv_api"),
                         "openai_speech": bindings.interface(cid, "openai_speech"),
                         "openai_voices": self._openai_voices() if provider == "openai_speech" else []})

    def _character_voice_breeze_get(self, cid):
        if not self.server.bindings.repository.available(cid):
            return self.json(404, {"error": "unknown_character"})
        self.json(200, {"tuning": self.server.voice_tuning.breeze(cid),
                         "defaults": {"emotion_strength": EMOTION_STRENGTH}})

    def _character_voice_breeze_put(self, cid):
        body = self.body()
        if not self.server.bindings.repository.available(cid):
            return self.json(404, {"error": "unknown_character"})
        self.server.voice_tuning.put_breeze(cid, body["tuning"])
        self.json(200, {"tuning": self.server.voice_tuning.breeze(cid)})

    def _openai_voices(self):
        relay = self.server.speech
        if relay is not None:
            return voices(relay)
        with self.server._voice_lock:  # the key with the address it is for
            url = self.server.bindings.voice_url
            if url is None or self.server.bindings.voice_provider != "openai_speech" or not plugins.on("voice"):
                return []
            try:
                token = self.server.tts_credentials["tts_openai"].get()
            except ModelError:
                return []
        return voices(endpoint(url, token))

    def _character_voice_put(self, cid):
        bindings = self.server.bindings
        body = self.body()
        if any(body[key] is not None and interface_voice(key, body[key]) is None for key in INTERFACE_FIELDS if key in body):
            return self.json(400, {"error": "invalid_payload"})
        if body.get("openai_speech") is not None and not body["openai_speech"]["model"].strip():
            return self.json(400, {"error": "voice_model_missing", "field": "openai_speech"})
        if not bindings.repository.available(cid):
            return self.json(404, {"error": "unknown_character"})
        self.server.voice_tuning.put(cid, body["tuning"])
        given = {key: None if body[key] is None else interface_voice(key, body[key])
                 for key in INTERFACE_FIELDS if key in body}
        if given:
            bindings.set(cid, **given)
            if cid == self.server.character:
                self.server._follow_voice()
        self.json(200, {"tuning": self.server.voice_tuning.get(cid), "gsv_api": bindings.interface(cid, "gsv_api"),
                         "openai_speech": bindings.interface(cid, "openai_speech")})

    def _voice_preview(self, body):
        text, bindings, cid, relay = body["text"], self.server.bindings, body["character"], self.server.speech
        with self.server._voice_lock:  # the key with the address it is for
            try:
                voice, provider = bindings.voice(cid), bindings.voice_provider
            except ValueError:
                return self.json(404, {"error": "unknown_character"})
            reason = unsupported(bindings, cid)
            if reason is None and relay is None and provider in SERVICES:
                # A relay runs only for a character on screen who has a voice there; another one can still be heard.
                try:
                    token = self.server.tts_credentials[SERVICES[provider]].get()
                except ModelError as error:
                    return self.json(200, {**dict.fromkeys(PREVIEW), "ok": False, "reason": str(error)})
                relay = make_provider(None, bindings, cid, self.server.registry.epoch, token, tuning=self.server.voice_tuning).relay()
        if reason is None and relay is None:
            return self.json(503, {"error": "no_tts"})
        if reason is None and ENGINE_INFO[provider].model == "gsv_base" \
                and relay.engine.health()[1] == "base_not_ready":
            reason = "base_not_ready"
        if reason is not None:
            return self.json(200, {**dict.fromkeys(PREVIEW), "ok": False, "reason": reason})
        # A GPT-SoVITS service takes text without a language for one in its reference's.
        own = bindings.interface(cid, "gsv_api")["prompt_lang"] if provider == "gsv_api" else voice[1]
        written = TEXT_LANGUAGES[detect(text)] if mismatch(voice[1], text) or mismatch(own, text) else None
        request = clause(relay, text, *voice, request_fields(body["tuning"]), cid, bindings.package(cid),
                         text_language=written, emotion=body.get("emotion"))
        with self.server.voice_trial():
            result = engine_preview(relay.engine, request)
        self.json(200, result)

    def _voice_reference(self):
        cid, ref_id = self.arg("character"), self.arg("id")
        if cid is None or ref_id is None:
            return self.json(400, {"error": "invalid_payload"})
        bindings = self.server.bindings
        try:
            voice, provider = bindings.voice(cid), bindings.voice_provider
        except ValueError:
            return self.json(404, {"error": "unknown_character"})
        if voice is None:
            return self.json(409, {"error": "no_voice"})
        if USER_ID.fullmatch(ref_id) or provider in ("breeze_cpp", "breeze_api"):
            found = References(bindings.repository, self.server.voice_tuning).clip(cid, bindings.package(cid), voice[1], ref_id)
            if found is None:
                return self.json(404, {"error": "no_reference"})
        elif provider == "gsv_cpp":
            found = voice_clip(bindings.repository, bindings.package(cid), voice[1], ref_id)
            if found is None or found[0].stem != ref_id:
                return self.json(404, {"error": "no_reference"})
        else:
            return self.json(409, {"error": "local_engine"})
        try:
            error, reply = wav_reply(found[0].read_bytes())
        except FileNotFoundError:  # deleted since its lookup
            return self.json(404, {"error": "no_reference"})
        if error is not None:
            return self.json(502, {"error": error})
        self.json(200, reply)
