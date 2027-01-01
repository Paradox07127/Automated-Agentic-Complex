"""Synthesize one silent test clause, or a voice tuning preview, and check its C2 stream."""
import base64
import time

from voice.providers.base import EngineError
from voice.providers.c2_writer import SAMPLE_RATE, c2_items
from voice.reasons_generated import BAD_STREAM, EMPTY_STREAM

MAX_PCM_BYTES = 32 * 1024 * 1024


def failed(reason):
    return {"ok": False, "first_audio_ms": None, "total_ms": None, "reason": reason}


def hello(language):
    """What a test says."""
    return {"en": "Hello.", "ja": "こんにちは。"}.get(language, "你好。")


def header_token(token):
    """Whether token can go in an Authorization header as it is: None or printable ASCII. http.client's refusal of
    anything else quotes the whole header."""
    return token is None or token.isascii() and token.isprintable()


def synthesized(engine, request, chunks=None):
    """request synthesized by engine: ok once a whole stream with audio came. chunks: the list that gets each audio line's
    PCM bytes."""
    result = failed(EMPTY_STREAM)
    started = time.monotonic()
    stream = engine.synthesize_clause(request)
    try:
        for line in c2_items(stream, request, engine):
            if line["event"] == "audio":
                if line["start_sample"] * 2 > MAX_PCM_BYTES:
                    raise ValueError("endless stream")
                if result["first_audio_ms"] is None:
                    result["first_audio_ms"] = int((time.monotonic() - started) * 1000)
                if chunks is not None:
                    chunks.append(base64.b64decode(line["pcm_base64"]))
            elif line["event"] == "complete":
                if not line["total_samples"]:
                    raise ValueError("no audio")
                result.update(ok=True, total_ms=int((time.monotonic() - started) * 1000), reason=None)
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


def _with_audio(result, chunks):
    """result plus the whole PCM, its length, rate and real-time factor."""
    pcm = b"".join(chunks) if result["ok"] else None
    audio_ms = None if pcm is None else len(pcm) * 1000 // (2 * SAMPLE_RATE)
    return {**result, "audio_ms": audio_ms, "rtf": round(result["total_ms"] / audio_ms, 2) if audio_ms else None,
            "sample_rate": None if pcm is None else SAMPLE_RATE,
            "pcm_base64": None if pcm is None else base64.b64encode(pcm).decode()}
