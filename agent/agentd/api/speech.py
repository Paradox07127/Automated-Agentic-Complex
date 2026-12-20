"""POST /say, /speech/cancel, /speech/playback, /turn/cancel, /feedback, /voice/reset, /voice/preview, /voice/packs,
/voice/base/retry, /voice/base/cancel and /voice/base/import, GET /speech, /voice/reference and /voice/base, DELETE
/voice/base and /voice/base/old/<version>, and GET and PUT /characters/<id>/voice and /characters/<id>/voice/breeze."""
import copy
import json
import os
import secrets
import time
from urllib.parse import parse_qs, urlparse

from character.binding import INTERFACE_FIELDS, interface_voice
from daemon.constants import FEEDBACK, MAX_SAY, say_text
from infra.errors_generated import DETAIL_MAX
from infra.secrets import ModelError
from voice.providers.base import ClauseRequest
from voice.providers.gsv_cpp import package_profile, voice_model
from voice.providers.gsv_remote import GsvRemoteEngine
from voice.providers.openai_speech import voices
from voice.reasons_generated import UNREACHABLE
from voice.references import USER_ID, References
from voice.speech import EXPIRES_MS, REASONS, SpeechRelay, endpoint, port
from api.views import _is_dir
from character_agent.turn_context import SURFACE_NAMES
from voice import packs
from voice.tuning import (BREEZE_INSTRUCTIONS, EMOTION_STRENGTH, PROFILE, profiles, reference_audio, request_fields,
                          valid, valid_breeze, wav_reply)
from voice.voice_provider import ENGINE_INFO, SERVICES, EngineVoice, base_wire, unsupported
from voice.voice_test import check, engine_preview, preview, synthesized

PLAYBACK_STATES = ("started", "buffering", "resumed", "ended", "interrupted", "failed", "degraded")
ENSURE_S = 60.0  # seconds a voice tab read waits for an on-demand TTS start, as SpeechRelay._run does
PREVIEW = ("ok", "reason", "first_audio_ms", "total_ms", "audio_ms", "rtf", "sample_rate", "pcm_base64")


def started(relay, call, down):
    """call(); when down(its result) and an ensurer can start the TTS, start it (the ws TTS stops when idle) and call
    once more."""
    result = call()
    if down(result) and relay.ensurer is not None:
        relay.ensurer.request()
        if relay.ensurer.wait_ready(ENSURE_S):
            result = call()
    return result


def relay_url(relay):
    """The TTS address the relay speaks to."""
    host = f"[{relay.host}]" if ":" in relay.host else relay.host
    return f"{relay.scheme}://{host}:{relay.port}{relay.base}"


def clause(relay, text, voice, language, tuning, character, package):
    """A ClauseRequest of text that reaches no renderer, in voice and language of package's voice model for
    character."""
    ids = {"session_epoch": relay.epoch, "turn_id": secrets.token_hex(6), "speech_id": secrets.token_hex(6)}
    return ClauseRequest(text, voice, language, ids, None, int(time.time() * 1000) + EXPIRES_MS, tuning,
                         character=character, package=package)


def _incomplete(error):
    """The error body of a delete that left a file behind."""
    return {"error": "delete_incomplete", "detail": f"{type(error).__name__}: {error}"[:DETAIL_MAX]}


def engine_check(relay, character, engine):
    """check()'s result for engine, the relay's own or one of its kind: one test clause synthesized through it for
    character."""
    _, why = engine.health()
    if why == "base_not_ready":  # the processes start with the clause; only a missing base model stops it
        return {"ok": False, "first_audio_ms": None, "total_ms": None, "reason": why}
    return synthesized(engine, clause(relay, {"en": "Hello.", "ja": "こんにちは。"}.get(relay.language, "你好。"),
                                      relay.character, relay.language, relay.tuning() if relay.tuning else {},
                                      character, relay.package))


class WithToken:
    """The relay as an engine's endpoint, with another token."""

    def __init__(self, relay, token):
        self.relay, self.token = relay, token

    def __getattr__(self, name):
        return getattr(self.relay, name)


class SpeechMixin:
    def _chat_prewarm(self, body):
        from character_agent.harness.transport import HarnessError
        agent = self.server.character_agent
        if self.server.closing or agent is None:
            return self._json(503, {"error": "shutting_down" if self.server.closing else "no_llm"})
        status = agent.public()["routes"]["chat"]
        if not status["ready"]:
            return self._json(503, {"error": status["error"]})
        try:
            agent.prewarm()
        except (HarnessError, ValueError) as failure:
            return self._json(503, {"error": str(failure)})
        return self._json(200, {"ready": True})

    def _say(self, body):
        """(code, body) of one /say."""
        text = body.get("text") if isinstance(body, dict) else None
        if not say_text(text, MAX_SAY):
            return 400, {"error": "invalid_text"}
        source = body.get("source", "text")
        if source not in ("text", "voice"):
            return 400, {"error": "invalid_source"}
        look = body.get("look", False)
        if not isinstance(look, bool):
            return 400, {"error": "invalid_look"}
        no_memory = body.get("no_memory", False)
        if not isinstance(no_memory, bool):
            return 400, {"error": "invalid_no_memory"}
        cwd = body.get("cwd")
        if cwd is not None and not (_is_dir(cwd) and os.path.isabs(cwd)):
            return 400, {"error": "invalid_payload", "field": "cwd"}
        verify_cmd = body.get("verify_cmd")
        if verify_cmd is not None and not isinstance(verify_cmd, str):
            return 400, {"error": "invalid_payload", "field": "verify_cmd"}
        voice_timing = body.get("voice_timing")
        if voice_timing is not None:
            keys = ("pressed_ms", "released_ms", "final_ms")
            marks = [voice_timing.get(k) for k in keys] if isinstance(voice_timing, dict) else []
            if source != "voice" or len(marks) != 3 \
                    or not all(isinstance(m, int) and not isinstance(m, bool) and m > 0 for m in marks) \
                    or not marks[0] <= marks[1] <= marks[2]:
                return 400, {"error": "invalid_payload", "field": "voice_timing"}
            voice_timing = dict(zip(keys, marks))
        surface = body.get("surface")
        if surface is not None and surface not in SURFACE_NAMES:
            return 400, {"error": "invalid_payload", "field": "surface"}
        quote = body.get("quote")
        if quote is not None:
            if not isinstance(quote, dict) or not set(quote) <= {"text", "app"} \
                    or not say_text(quote.get("text"), MAX_SAY) \
                    or not isinstance(quote.get("app"), (str, type(None))):
                return 400, {"error": "invalid_payload", "field": "quote"}
            quote = {"text": quote["text"], "app": quote.get("app")}
        reply_to = body.get("reply_to")
        if reply_to is not None and (not isinstance(reply_to, dict) or set(reply_to) != {"kind", "id"}
                                     or reply_to["kind"] not in ("line", "thought")
                                     or not isinstance(reply_to["id"], str) or not reply_to["id"]):
            return 400, {"error": "invalid_payload", "field": "reply_to"}
        look_window = body.get("look_window")
        positive = lambda value: isinstance(value, int) and not isinstance(value, bool) and value > 0  # noqa: E731
        if look_window is not None and (look or not isinstance(look_window, dict)
                                        or not set(look_window) <= {"window_id", "pid"}
                                        or not positive(look_window.get("window_id"))
                                        or "pid" in look_window and not positive(look_window["pid"])):
            return 400, {"error": "invalid_payload", "field": "look_window"}
        # 读网页: the page the user asked her to read, whose site this turn may read without asking.
        read_url = body.get("read_url")
        if read_url is not None:
            from tool_gateway.web import page_host
            try:
                page_host(read_url)
            except ValueError:
                return 400, {"error": "invalid_payload", "field": "read_url"}
        from character_agent.routes.http import validate_say
        try:
            options = validate_say(body)
        except ValueError as error:
            return 400, {"error": str(error)}
        return self.server.say(text, source, not no_memory, look, cwd, verify_cmd,
                               voice_timing=voice_timing, surface=surface, quote=quote, reply_to=reply_to,
                               look_window=look_window, read_url=read_url, **options)

    def _speech_cancel(self, body):
        relay = self.server.speech
        if relay is None:
            return self._json(503, {"error": "no_tts"})
        if not isinstance(body, dict):
            return self._json(400, {"error": "invalid_payload"})
        speech_id = body.get("speech_id")
        reason = body.get("reason", "client_cancel")
        barge_in = reason == "barge_in"
        if barge_in:
            reason = "client_cancel"  # C2 `cancelled` has no barge_in reason
        if "speech_id" not in body:
            if reason not in REASONS:
                return self._json(400, {"error": "invalid_payload"})
            if barge_in:  # the user talks over her: the whole turn ends, the line still being generated too
                cut = any(self.server.cancel_turn(self.server._keeping("barge_in"))[2].values())
            else:
                cut = self.server._cut("tap", reason=reason)[2]["speech"]
            if not cut:
                return self._json(404, {"error": "no_speech"})
            return self._json(202, {"ok": True})
        if not isinstance(speech_id, str) or reason not in REASONS:
            return self._json(400, {"error": "invalid_payload"})
        utterance_id = relay.utterance_of(speech_id)
        voiced = (relay.turn_of(speech_id), utterance_id, None) if utterance_id is not None else None
        result = relay.cancel_speech(speech_id, reason)
        if result == "unknown":
            return self._json(404, {"error": "unknown_speech"})
        if result == "ended":
            return self._json(409, {"error": "already_ended"})
        self.server._speech_cancelled(speech_id, reason)
        self.server._dropped(voiced)
        self._json(202, {"ok": True})

    def _speech_playback(self, body):
        if self.server.speech is None:
            return self._json(503, {"error": "no_speech"})
        short = lambda value: isinstance(value, str) and 0 < len(value.encode()) <= 64  # noqa: E731
        count = lambda value: isinstance(value, int) and not isinstance(value, bool) and value >= 0  # noqa: E731
        if not isinstance(body, dict) or not short(body.get("speech_id")) \
                or not (body.get("clause_id") is None or isinstance(body["clause_id"], str)) \
                or body.get("state") not in PLAYBACK_STATES or not count(body.get("sample")) \
                or not count(body.get("rate")) or body["rate"] == 0 \
                or body["state"] in ("interrupted", "failed", "degraded") and not short(body.get("reason")):
            return self._json(400, {"error": "invalid_payload"})
        applied, why = self.server.playback(body["speech_id"], body["state"], body["sample"], body["rate"],
                                            body.get("reason"))
        self._json(200, {"applied": applied, "why": why})

    def _turn_cancel(self, body):
        generation = body.get("generation") if isinstance(body, dict) else None
        line_id = body.get("line_id") if isinstance(body, dict) else None
        if not isinstance(body, dict) or body.get("reason") not in ("barge_in", "client_cancel") \
                or not (generation is None or isinstance(generation, int) and not isinstance(generation, bool)) \
                or not (line_id is None or isinstance(line_id, str) and 0 < len(line_id.encode()) <= 64):
            return self._json(400, {"error": "invalid_payload"})
        result = self.server.cancel_turn(self.server._keeping(body["reason"]), generation, line_id)
        if result[0] == "stale_line":
            return self._json(409, {"error": "stale_line"})
        if result[0] == "stale":
            return self._json(409, {"error": "stale_generation", "generation": result[1]})
        self._json(202, {"generation": result[1], "cancelled": result[2]})

    def _feedback(self, body):
        line_id = body.get("line_id") if isinstance(body, dict) else None
        if not isinstance(line_id, str) or not 0 < len(line_id.encode()) <= 64 or body.get("value") not in FEEDBACK:
            return self._json(400, {"error": "invalid_payload"})
        if not self.server.feedback(line_id, body["value"]):
            return self._json(404, {"error": "unknown_line"})
        self._json(200, {})

    def _speech(self):
        """C2 NDJSON for the avatar host: a `stream.hello` line, then lines from now on (or after ?after=) with their
        `stream_seq`; blank-line heartbeat every 10 s."""
        relay = self.server.speech
        if relay is None:
            self._error_recorded = True  # voice is off: the avatar host asks once per /events connection
            return self._json(503, {"error": "no_tts"})
        after = parse_qs(urlparse(self.path).query).get("after", [None])[0]
        lines = relay.lines
        try:  # before the headers, as in _sse
            seq, state, problem = self._stream_cursor(lines, after)
        except ValueError:
            return self._json(400, {"error": "invalid_cursor"})
        self.close_connection = True
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        with self.server._diag_lock:
            self.server.speech_readers += 1
        try:
            controls = [{"event": "stream.hello", **state}]
            if problem:
                controls.append({"event": f"stream.{problem[0]}", **problem[1]})
            for line in controls:
                self.wfile.write((json.dumps(line) + "\n").encode())
            while True:
                for item in lines.since(seq):
                    self.wfile.write((json.dumps({**item["data"], "stream_seq": item["seq"]}, ensure_ascii=False)
                                      + "\n").encode())
                    seq = item["seq"]
                self.wfile.flush()
                with lines.cv:  # held across the check, so a relay's wake_readers cannot slip in before the wait
                    if self.server.speech is relay:
                        lines.wait(seq, 10)
                if self.server.speech is not relay:  # the voice was rebuilt: the host reconnects to the new relay
                    break
                if not lines.since(seq):
                    self.wfile.write(b"\n")
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            with self.server._diag_lock:
                self.server.speech_readers -= 1

    def _voice_reset(self, body):
        """POST /voice/reset: forget the voice's failures and probe a remote-ws voice again; {"tts": wire}."""
        voice = self.server.voice
        voice.reset("user")
        if isinstance(voice, EngineVoice):
            voice.probe()
        self._json(200, {"tts": voice.state().wire(voice.clock())})

    def _base_reply(self, base):
        self._json(200, base_wire(base, in_use=self.server.voice.base is base))

    def _voice_base(self):
        """GET /voice/base: the GPT-SoVITS base model main() built, whichever engine runs (base_wire); 404 without it."""
        base = getattr(self.server, "gsv_base", None)
        if base is None:
            return self._json(404, {"error": "no_base"})
        self._base_reply(base)

    def _voice_base_retry(self, body):
        """POST /voice/base/retry: download an absent or failed base model again; base_wire after."""
        base, voice = getattr(self.server, "gsv_base", None), self.server.voice
        if base is None:
            return self._json(404, {"error": "no_base"})
        if voice.base is base:  # its engine follows the download
            voice.retry_base()
        elif base.state().name in ("absent", "failed"):
            base.start()
        self._base_reply(base)

    def _voice_base_cancel(self, body):
        """POST /voice/base/cancel: stop the running download or copy, which then ends absent; base_wire after."""
        base = getattr(self.server, "gsv_base", None)
        if base is None:
            return self._json(404, {"error": "no_base"})
        base.cancel()
        self._base_reply(base)

    def _voice_base_import(self, body):
        """POST /voice/base/import {"folder"}: copy an absent or failed base model's files from a folder the user
        picked; base_wire after."""
        if not isinstance(body, dict) or not _is_dir(body.get("folder")):
            return self._json(400, {"error": "invalid_payload"})
        base, voice = getattr(self.server, "gsv_base", None), self.server.voice
        if base is None:
            return self._json(404, {"error": "no_base"})
        if voice.base is base:
            voice.import_base(body["folder"])
        elif base.state().name in ("absent", "failed"):
            base.start(source=body["folder"])
        self._base_reply(base)

    def _voice_base_delete(self):
        """DELETE /voice/base: delete the current version's files; 409 busy while its download or copy runs. Under
        gsv_cpp the voice is rebuilt once the base reads absent, which stops its processes before the files go, and
        speaks text only until the base is back; base_wire after."""
        base, voice = getattr(self.server, "gsv_base", None), self.server.voice
        if base is None:
            return self._json(404, {"error": "no_base"})
        release = self.server.renew_voice if isinstance(voice, EngineVoice) and voice.base is base else None
        try:
            if not base.delete(release):
                return self._json(409, {"error": "busy"})
        except OSError as error:  # a file stays, held open or refused
            return self._json(500, _incomplete(error))
        self._base_reply(base)

    def _voice_base_delete_old(self, version):
        """DELETE /voice/base/old/<version>: delete a version directory an earlier manifest left; 400 for a name that
        is not plain, 409 for the current version; base_wire after."""
        base = getattr(self.server, "gsv_base", None)
        if base is None:
            return self._json(404, {"error": "no_base"})
        if version == base.manifest.version:
            return self._json(409, {"error": "current"})
        try:
            base.delete_old(version)
        except ValueError:
            return self._json(400, {"error": "invalid_payload"})
        except FileNotFoundError:
            return self._json(404, {"error": "unknown_version"})
        except OSError as error:
            return self._json(500, _incomplete(error))
        self._base_reply(base)

    def _voice_test(self, body):
        if not isinstance(body, dict) or any(key in body and not isinstance(body[key], str)
                                             for key in ("url", "token")):
            return self._json(400, {"error": "invalid_payload"})
        relay = self.server.speech
        if relay is None:
            return self._json(503, {"error": "no_tts"})
        if not self.server.character_voice_enabled:
            return self._json(200, {"ok": False, "first_audio_ms": None, "total_ms": None, "reason": "no_voice"})
        if "url" not in body:
            engine = relay.engine
            if "token" in body and engine.kind == "remote":  # the token on screen, before it is saved
                engine = copy.copy(engine)
                engine.endpoint = WithToken(relay, body["token"])
            return self._json(200, engine_check(relay, self.server.character, engine))
        url = body["url"]
        try:
            parts = endpoint(url)
            own = (parts.scheme, parts.hostname, port(parts)) == \
                (relay.scheme, relay.host, relay.port)
        except ValueError:
            own = False
        # The saved token goes only to the address it was saved for; another address gets the caller's token or none.
        self._json(200, check(url, body.get("token", relay.token if own else None), relay.character, relay.language))

    def _voice_token(self, body):
        """Saves the token of one remote interface: service tts_api, tts_openai or tts_breeze, the lip-sync service
        without; the running relay takes it when it speaks through that interface."""
        token = body.get("token") if isinstance(body, dict) else None
        if not isinstance(token, str) or not token.strip():
            return self._json(400, {"error": "invalid_token"})
        service = body.get("service", "tts")
        if "service" in body and service not in ("tts_api", "tts_openai", "tts_breeze"):
            return self._json(400, {"error": "invalid_service"})
        token = token.strip()
        self.server.tts_credentials[service].put(token)
        if self.server.speech is not None and SERVICES.get(self.server.voice_kind) == service:
            self.server.speech.token = token
        self._json(200, {"ok": True})

    def _lip_sync_relay(self, bindings, cid):
        """The running relay; under gsv_remote without one (the on-screen character has no voice) a relay to --tts-url
        with the saved token that speaks for no one, so cid's voice can still be read and installed; None without that
        address or when the token cannot be read."""
        relay, url = self.server.speech, self.server.tts_urls.get("tts")
        if relay is not None or url is None or bindings.provider(cid) != "gsv_remote":
            return relay
        try:
            token = self.server.tts_credentials["tts"].get()
        except ModelError:
            return None
        return SpeechRelay(url, self.server.registry.epoch, None, None, token=token)

    def _character_voice_get(self, cid):
        bindings = self.server.bindings
        try:
            voice = bindings.voice(cid)
        except ValueError:
            return self._json(404, {"error": "unknown_character"})
        provider = bindings.provider(cid)
        if voice is None:
            found, reason = [], "no_voice"
        elif provider == "gsv_cpp":
            profile = package_profile(bindings.repository, bindings.package(cid), voice[1], self.server.gsv_variant)
            found, reason = [] if profile is None else [profile], None
        elif provider != "gsv_remote":  # the interfaces list no profiles
            found, reason = [], None
        elif (relay := self._lip_sync_relay(bindings, cid)) is None:
            found, reason = [], "no_tts"
        else:
            found, reason = started(relay, lambda: profiles(relay, *voice), lambda r: r[1] in ("unreachable", "timeout"))
        self._json(200, {"tuning": self.server.voice_tuning.get(cid), "language": None if voice is None else voice[1],
                         "service": {"profiles": found, "reason": reason}, "gsv_api": bindings.api_voice(cid),
                         "openai_speech": bindings.openai_voice(cid),
                         "openai_voices": self._openai_voices() if provider == "openai_speech" else []})

    def _character_voice_breeze_get(self, cid):
        """cid's saved Breeze parameters, and the engine's defaults that the unset ones take."""
        try:
            self.server.bindings.voice(cid)
        except ValueError:
            return self._json(404, {"error": "unknown_character"})
        self._json(200, {"tuning": self.server.voice_tuning.breeze(cid),
                         "defaults": {"emotion_strength": EMOTION_STRENGTH, "instructions": BREEZE_INSTRUCTIONS}})

    def _character_voice_breeze_put(self, cid):
        """Saves cid's Breeze parameters."""
        body = self.body_or_none()
        if not isinstance(body, dict) or set(body) != {"tuning"} or not valid_breeze(body["tuning"]):
            return self._json(400, {"error": "invalid_payload"})
        try:
            self.server.bindings.voice(cid)
        except ValueError:
            return self._json(404, {"error": "unknown_character"})
        self.server.voice_tuning.put_breeze(cid, body["tuning"])
        self._json(200, {"tuning": self.server.voice_tuning.breeze(cid)})

    def _openai_voices(self):
        """The OpenAI-compatible service's voices, at the running relay's address with its token, else at
        --tts_openai-url with the saved token; [] without either."""
        relay = self.server.speech
        if relay is not None:
            return voices(relay_url(relay), relay.token)
        url = self.server.tts_urls.get("tts_openai")
        if url is None:
            return []
        try:
            token = self.server.tts_credentials["tts_openai"].get()
        except ModelError:  # the voices are listed when the token can be read again
            return []
        return voices(url, token)

    def _character_voice_put(self, cid):
        """Saves cid's tuning and, when given, her interface voices (null clears one); a change to the on-screen
        character's voice decides at once whether she can be voiced."""
        bindings = self.server.bindings
        body = self.body_or_none()
        if not isinstance(body, dict) or "tuning" not in body or not set(body) <= {"tuning", *INTERFACE_FIELDS} \
                or not valid(body["tuning"]) or any(body[key] is not None and interface_voice(key, body[key]) is None
                                                    for key in INTERFACE_FIELDS if key in body):
            return self._json(400, {"error": "invalid_payload"})
        if body.get("openai_speech") is not None and not body["openai_speech"]["model"].strip():
            return self._json(400, {"error": "invalid_payload", "field": "openai_speech",
                                    "detail": "请填写模型名称：语音服务需要它才能发声"})
        try:
            bindings.voice(cid)
        except ValueError:
            return self._json(404, {"error": "unknown_character"})
        self.server.voice_tuning.put(cid, body["tuning"])
        given = {key: None if body[key] is None else interface_voice(key, body[key])
                 for key in INTERFACE_FIELDS if key in body}
        if given:
            bindings.set_interface_voice(cid, **given)
            if cid == self.server.character:
                self.server._follow_voice()
        self._json(200, {"tuning": self.server.voice_tuning.get(cid), "gsv_api": bindings.api_voice(cid),
                         "openai_speech": bindings.openai_voice(cid)})

    def _voice_preview(self, body):
        text = body.get("text") if isinstance(body, dict) else None
        if not isinstance(body, dict) or not isinstance(body.get("character"), str) or not isinstance(text, str) \
                or not 1 <= len(text) <= 200 or not text.strip() or not valid(body.get("tuning")):
            return self._json(400, {"error": "invalid_payload"})
        bindings, cid = self.server.bindings, body["character"]
        relay = self._lip_sync_relay(bindings, cid)
        if relay is None:
            return self._json(503, {"error": "no_tts"})
        try:
            voice, provider = bindings.voice(cid), bindings.provider(cid)
        except ValueError:
            return self._json(404, {"error": "unknown_character"})
        if voice is None:
            return self._json(200, {**dict.fromkeys(PREVIEW), "ok": False, "reason": "no_voice"})
        fields = request_fields(body["tuning"])
        if provider == "gsv_remote":  # the lip-sync service previews by its own address
            return self._json(200, started(relay, lambda: preview(relay_url(relay), relay.token, *voice, text, fields),
                                           lambda r: r["reason"] in ("unreachable", "timeout")))
        reason = unsupported(bindings, cid)
        if reason is None and ENGINE_INFO[provider].model == "gsv_base" \
                and relay.engine.health()[1] == "base_not_ready":  # as engine_check: nothing to start
            reason = "base_not_ready"
        if reason is not None:
            return self._json(200, {**dict.fromkeys(PREVIEW), "ok": False, "reason": reason})
        self._json(200, engine_preview(relay.engine, clause(relay, text, *voice, fields, cid, bindings.package(cid))))

    def _voice_packs(self, body):
        """Upload a voice pack to the TTS service and bind the character to it; NDJSON progress, then one result."""
        path = body.get("path") if isinstance(body, dict) else None
        if not isinstance(body, dict) or set(body) != {"path", "character"} or not isinstance(body["character"], str) \
                or not isinstance(path, str) or not os.path.isabs(path) or not path.endswith(packs.SUFFIX) \
                or not os.path.isfile(path):
            return self._json(400, {"error": "invalid_payload"})
        bindings, cid = self.server.bindings, body["character"]
        relay = self._lip_sync_relay(bindings, cid)
        if relay is None:
            return self._json(503, {"error": "no_tts"})
        if not isinstance(relay.engine, GsvRemoteEngine):  # only the lip-sync service installs voice packs
            return self._json(409, {"error": "local_engine"})
        try:
            current = bindings.voice(cid)
        except ValueError:
            return self._json(404, {"error": "unknown_character"})
        try:
            voice_id, version, languages = packs.manifest(path)
        except ValueError as error:
            return self._json(400, {"error": "invalid_pack", "detail": str(error)})
        self.close_connection = True
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

        def emit(line):
            try:
                self.wfile.write((json.dumps(line, ensure_ascii=False) + "\n").encode())
                self.wfile.flush()
            except OSError:
                pass  # the app went away: the install and the binding still go on

        _, down = started(relay, relay.engine.health, lambda health: health[1] == UNREACHABLE)
        result = packs.failure(down) if down == UNREACHABLE else packs.upload(relay, path, voice_id, emit)
        if result is None:
            bound = {"voice_id": voice_id, "language": packs.language(languages, current and current[1])}
            with self.server._switch_lock:  # a switch reads the binding, then sets the relay's voice, under it
                bindings.set_voice(cid, bound["voice_id"], bound["language"])
                if cid == self.server.character:
                    relay.character, relay.language, relay.package = bound["voice_id"], bound["language"], None
                    self.server.character_voice_enabled = True
            if cid == self.server.character and relay is not self.server.speech:  # she had no voice to retarget
                self.server._follow_voice()
            result = {"event": "result", "ok": True, "voice_id": voice_id, "version": version, "languages": languages,
                      "bound": bound}
        emit(result)

    def _voice_reference(self):
        query = {name: values[0] for name, values in parse_qs(urlparse(self.path).query).items()}
        profile = query.get("profile", "")
        if not query.get("character") or not query.get("id") or profile and not PROFILE.fullmatch(profile):
            return self._json(400, {"error": "invalid_payload"})
        bindings = self.server.bindings
        try:
            voice, provider = bindings.voice(query["character"]), bindings.provider(query["character"])
        except ValueError:
            return self._json(404, {"error": "unknown_character"})
        if voice is None:
            return self._json(409, {"error": "no_voice"})
        # A clip the user added, or one Breeze speaks from.
        if USER_ID.fullmatch(query["id"]) or provider in ("breeze_cpp", "breeze_api"):
            found = References(bindings.repository, self.server.voice_tuning).clip(
                query["character"], bindings.package(query["character"]), voice[1], query["id"])
            if found is None:
                return self._json(404, {"error": "no_reference"})
            error, reply = wav_reply(found[0].read_bytes())
        elif provider == "gsv_cpp":  # the package's reference clip in her language whose id the id names
            model = voice_model(bindings.repository, bindings.package(query["character"]), voice[1],
                                self.server.gsv_variant, query["id"])
            if model is None or model.reference.stem != query["id"]:
                return self._json(404, {"error": "no_reference"})
            error, reply = wav_reply(model.reference.read_bytes())
        elif provider != "gsv_remote":
            return self._json(409, {"error": "local_engine"})
        elif (relay := self._lip_sync_relay(bindings, query["character"])) is None:
            return self._json(503, {"error": "no_tts"})
        else:
            error, reply = started(relay, lambda: reference_audio(relay, *voice, profile, query["id"]),
                                   lambda r: r[0] == "unreachable")
        if error is not None:
            return self._json(502, {"error": error})
        self._json(200, reply)
