"""Synthesize one silent test clause, or a voice tuning preview, and check the service's C2 stream."""
import base64
import http.client
import json
import secrets
import time
from types import SimpleNamespace

from traces.trace_store import new_trace_id
from voice.providers.base import EngineError
from voice.providers.c2_writer import c2_items
from voice.providers.openai_speech import OpenAiSpeechEngine
from voice.reasons_generated import BAD_STREAM, EMPTY_STREAM, TIMEOUT, UNREACHABLE, UNSUPPORTED_NO_OPENAI_VOICE
from voice.speech import (C2_CHANNELS, C2_FORMAT, C2_SCHEMAS, SAMPLE_RATE, connect, endpoint, health, port,
                          request_stream)

MAX_LINE_BYTES = 16 * 1024 * 1024
MAX_PCM_BYTES = 32 * 1024 * 1024


def _result():
    return {"ok": False, "first_audio_ms": None, "total_ms": None, "reason": None}


def _consume(lines, result, started, chunks=None):
    """Takes a test clause's C2 lines (decoded JSON, as they come) into result, timed from started: ok once a
    speech.begin of the C2 format at its rate came first, its audio ran on from sample 0 and a complete counted that
    audio's samples, at least one; else reason bad_stream, or empty_stream without a line. ValueError for a line out of
    that order. chunks: a list each audio line's PCM bytes go into."""
    first, samples = True, 0
    for line in lines:
        if not isinstance(line, dict):
            raise ValueError
        event = line.get("event")
        if first:
            clock = line.get("clock")
            if event != "speech.begin" or line.get("schema") not in C2_SCHEMAS \
                    or not isinstance(clock, dict) or clock.get("sample_rate") != SAMPLE_RATE \
                    or line.get("format") != C2_FORMAT or line.get("channels") != C2_CHANNELS:
                raise ValueError
            first = False
        elif event == "audio":
            if type(line.get("start_sample")) is not int or line["start_sample"] != samples \
                    or type(line.get("samples")) is not int or line["samples"] < 0:
                raise ValueError
            if (samples + line["samples"]) * 2 > MAX_PCM_BYTES:
                raise ValueError
            pcm = line.get("pcm_base64")
            if not isinstance(pcm, str) or not pcm:
                raise ValueError
            pcm = base64.b64decode(pcm, validate=True)
            if len(pcm) != 2 * line["samples"]:
                raise ValueError
            if chunks is not None:
                chunks.append(pcm)
            if result["first_audio_ms"] is None:
                result["first_audio_ms"] = int((time.monotonic() - started) * 1000)
            samples += line["samples"]
        elif event == "complete":
            if type(line.get("total_samples")) is not int or line["total_samples"] != samples or not samples:
                raise ValueError
            result.update(ok=True, total_ms=int((time.monotonic() - started) * 1000))
            return
        elif event not in ("segment", "cues"):
            raise ValueError
    result["reason"] = EMPTY_STREAM if first else BAD_STREAM


def _lines(response):
    """response's C2 lines, decoded; ValueError for one over MAX_LINE_BYTES."""
    while raw := response.readline(MAX_LINE_BYTES + 1):
        if len(raw) > MAX_LINE_BYTES:
            raise ValueError
        yield json.loads(raw)


def _header_token(token):
    """Whether token can go in an Authorization header as it is: None or printable ASCII. http.client's refusal of
    anything else quotes the whole header."""
    return token is None or token.isascii() and token.isprintable()


def check(url, token, character, language, timeout=30, text=None, fields=None, chunks=None):
    """_consume()'s result for one test clause POST <url>/speech_stream answers after GET <url>/health, without an
    engine: text: what to say, a short test sentence by default; fields: more speech_stream body fields; chunks: as
    _consume's. Reason invalid_token, and nothing sent, for a token _header_token refuses."""
    result = _result()
    try:
        parts = endpoint(url)
        tts_port = port(parts)
    except ValueError:
        result["reason"] = "invalid_url"
        return result
    if not _header_token(token):
        result["reason"] = "invalid_token"
        return result
    base = parts.path.rstrip("/")
    utterance_id = secrets.token_hex(6)
    text = text or {"en": "Hello.", "ja": "こんにちは。"}.get(language, "你好。")
    body = json.dumps({"character": character, "language": language, "text": text, **(fields or {}),
                       "accelerated": True,
                       "session_epoch": str(int(time.time())), "turn_id": secrets.token_hex(6),
                       "speech_id": secrets.token_hex(6), "expires_at_ms": int(time.time() * 1000) + 120_000,
                       "utterance_id": utterance_id, "clause_id": f"{utterance_id}.c0", "clause_index": 0,
                       "spoken_text_revision": 1, "voice_profile_id": f"{character}.{language}.default",
                       "interrupt_policy": "immediate", "turn_generation": 0, "trace_id": new_trace_id()}).encode()
    conn = connect(parts.scheme, parts.hostname, tts_port, timeout)
    try:
        status = health(conn, base, token)
        if status != 200:
            result["reason"] = f"http_{status}"
            return result
        started = time.monotonic()
        response = request_stream(conn, base, token, body)
        if response.status != 200:
            result["reason"] = f"http_{response.status}"
            return result
        _consume(_lines(response), result, started, chunks)
    except TimeoutError:
        result["reason"] = TIMEOUT
    except OSError:
        result["reason"] = UNREACHABLE
    except (ValueError, http.client.HTTPException):
        result["reason"] = BAD_STREAM
    finally:
        conn.close()
    return result


def unvoiced_openai(url, token):
    """_result() of the OpenAI-compatible service at url while no voice of hers is chosen there, by its GET /v1/models:
    reason unsupported:no_openai_voice on 200, else the probe's (http_<status>, unreachable, bad_response);
    invalid_url for an unusable address, invalid_token as check's."""
    result = _result()
    try:
        parts = endpoint(url)
        at = SimpleNamespace(scheme=parts.scheme, host=parts.hostname, port=port(parts), base=parts.path.rstrip("/"),
                             token=token)
    except ValueError:
        result["reason"] = "invalid_url"
        return result
    if not _header_token(token):
        result["reason"] = "invalid_token"
        return result
    reached, reason = OpenAiSpeechEngine(at, None).health()
    result["reason"] = UNSUPPORTED_NO_OPENAI_VOICE if reached else reason
    return result


def synthesized(engine, request, chunks=None):
    """_consume()'s result for request synthesized by engine, whose stream is closed after; chunks: as _consume's."""
    result = _result()
    started = time.monotonic()
    stream = engine.synthesize_clause(request)
    try:
        _consume((item.line for item in c2_items(stream, request, engine)), result, started, chunks)
    except EngineError as e:
        result["reason"] = e.code
    except (ValueError, KeyError):
        result["reason"] = BAD_STREAM
    finally:
        stream.close()
    return result


def engine_preview(engine, request):
    """synthesized() of request plus the whole PCM, its length, rate and real-time factor, as preview() answers."""
    chunks = []
    return _with_audio(synthesized(engine, request, chunks), chunks)


def preview(url, token, character, language, text, fields):
    """check() of text with the tuning's request fields, plus the whole PCM, its length, rate and real-time factor."""
    chunks = []
    return _with_audio(check(url, token, character, language, text=text, fields=fields, chunks=chunks), chunks)


def _with_audio(result, chunks):
    pcm = b"".join(chunks) if result["ok"] else None
    audio_ms = None if pcm is None else len(pcm) * 1000 // (2 * SAMPLE_RATE)
    return {**result, "audio_ms": audio_ms, "rtf": round(result["total_ms"] / audio_ms, 2) if audio_ms else None,
            "sample_rate": None if pcm is None else SAMPLE_RATE,
            "pcm_base64": None if pcm is None else base64.b64encode(pcm).decode()}
