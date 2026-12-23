"""Synthesize one silent test clause, or a voice tuning preview, and check the service's C2 stream."""
import base64
import http.client
import json
import secrets
import time

from traces.trace_store import new_trace_id
from voice.providers.base import EngineError
from voice.providers.c2_writer import C2_CHANNELS, C2_FORMAT, C2_SCHEMAS, SAMPLE_RATE, c2_items
from voice.reasons_generated import BAD_STREAM, EMPTY_STREAM, TIMEOUT, UNREACHABLE
from voice.speech import EXPIRES_MS, auth_headers, connect, get, read_capped

MAX_LINE_BYTES = 16 * 1024 * 1024
MAX_PCM_BYTES = 32 * 1024 * 1024


def failed(reason):
    return {"ok": False, "first_audio_ms": None, "total_ms": None, "reason": reason}


def hello(language):
    """What a test says."""
    return {"en": "Hello.", "ja": "こんにちは。"}.get(language, "你好。")


def _consume(lines, result, started, chunks):
    """Takes a test clause's C2 lines into result, timed from started, and each audio line's PCM bytes into the list
    chunks: ok once a whole stream with audio came. ValueError for a line out of order."""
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


def header_token(token):
    """Whether token can go in an Authorization header as it is: None or printable ASCII. http.client's refusal of
    anything else quotes the whole header."""
    return token is None or token.isascii() and token.isprintable()


def check(at, character, language, timeout=30, text=None, fields=None, chunks=None):
    """_consume()'s result for one test clause of the lip-sync service at the Endpoint or relay at; fields: more
    speech_stream body fields. Nothing is sent for a token header_token refuses."""
    if not header_token(at.token):
        return failed("invalid_token")
    result = failed(None)
    utterance_id = secrets.token_hex(6)
    body = json.dumps({"character": character, "language": language, "text": text or hello(language), **(fields or {}),
                       "accelerated": True,
                       "session_epoch": str(int(time.time())), "turn_id": secrets.token_hex(6),
                       "speech_id": secrets.token_hex(6), "expires_at_ms": int(time.time() * 1000) + EXPIRES_MS,
                       "utterance_id": utterance_id, "clause_id": f"{utterance_id}.c0", "clause_index": 0,
                       "spoken_text_revision": 1, "voice_profile_id": f"{character}.{language}.default",
                       "interrupt_policy": "immediate", "turn_generation": 0, "trace_id": new_trace_id()}).encode()
    conn = connect(at, timeout)
    try:
        response = get(conn, at, "/health")
        if response.status == 200:
            read_capped(response)  # so conn can carry the next request
            started = time.monotonic()
            conn.request("POST", f"{at.base}/speech_stream", body,
                         {"Content-Type": "application/json", **auth_headers(at.token)})
            response = conn.getresponse()
        if response.status != 200:
            return failed(f"http_{response.status}")
        _consume(_lines(response), result, started, [] if chunks is None else chunks)
    except TimeoutError:
        result["reason"] = TIMEOUT
    except OSError:
        result["reason"] = UNREACHABLE
    except (ValueError, http.client.HTTPException):
        result["reason"] = BAD_STREAM
    finally:
        conn.close()
    return result


def synthesized(engine, request, chunks=None):
    """_consume()'s result for request synthesized by engine."""
    result = failed(None)
    started = time.monotonic()
    stream = engine.synthesize_clause(request)
    try:
        _consume(c2_items(stream, request, engine), result, started, [] if chunks is None else chunks)
    except EngineError as e:
        result["reason"] = e.code
    except (ValueError, KeyError):
        result["reason"] = BAD_STREAM
    finally:
        stream.close()
    return result


def engine_preview(engine, request):
    chunks = []
    return _with_audio(synthesized(engine, request, chunks), chunks)


def preview(at, character, language, text, fields):
    chunks = []
    return _with_audio(check(at, character, language, text=text, fields=fields, chunks=chunks), chunks)


def _with_audio(result, chunks):
    """result plus the whole PCM, its length, rate and real-time factor."""
    pcm = b"".join(chunks) if result["ok"] else None
    audio_ms = None if pcm is None else len(pcm) * 1000 // (2 * SAMPLE_RATE)
    return {**result, "audio_ms": audio_ms, "rtf": round(result["total_ms"] / audio_ms, 2) if audio_ms else None,
            "sample_rate": None if pcm is None else SAMPLE_RATE,
            "pcm_base64": None if pcm is None else base64.b64encode(pcm).decode()}
