"""gsv_server's HTTP API over the resident MLX engine; agentd's gsv_api provider (the service
tts_api) speaks through it: GET /health, GET /set_gpt_weights, POST /tts (stream = chunked 48 kHz s16le
mono WAV, PCM per segment)."""
import argparse
import hmac
import itertools
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import struct
import sys
import tempfile
import time
from socketserver import TCPServer
from urllib.parse import parse_qs, urlsplit

import mlx.core as mx
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # python -I leaves the script's directory off sys.path
from engine import SR, Engine  # noqa: E402

MAX_BODY = 1 << 20  # bytes; a request is a few sentences
SEND = 1 << 16  # bytes in one write: the socket's timeout counts a whole write, however steadily the client reads
STALL_S = 60  # a client that takes no audio for this long is dropped, since it holds the engine
# What the engine can run: its position table holds 4096 audio tokens, the reference's included, its vocabulary 1025.
LIMITS = {"max_steps": (1, 3000), "top_k": (-1, 1025), "speed_factor": (0.1, 10), "fragment_interval": (-1, 10)}


def wav_header(n_bytes=0xFFFFFFFF):
    riff = 0xFFFFFFFF if n_bytes == 0xFFFFFFFF else 36 + n_bytes
    return (b"RIFF" + struct.pack("<I", riff) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, SR, SR * 2, 2, 16)
            + b"data" + struct.pack("<I", n_bytes))


def pcm16(wav):
    return np.rint(np.clip(wav, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()  # gsv_server: lrintf(c * 32767)


def params(body):
    """gsv_server's parse_params defaults (gsv_server.cpp:213-248, gsv_sampler.h:19-22) for the fields agentd and
    api_v2 send; v5turbo's auto cfg is 0 and steps 4. Raises when a value is one the engine cannot run."""
    def num(k, d):
        v = body.get(k)
        value = d if v is None or v == "" else type(d)(v)
        low, high = LIMITS.get(k, (value, value))
        if not low <= value <= high:
            raise ValueError(f"{k} must be between {low} and {high}")
        return value
    steps, cfg = num("sample_steps", -1), num("cfg_rate", -1.0)
    steps, cfg = 4 if steps < 0 else steps, 0.0 if cfg < 0 else cfg
    if steps not in (4, 8, 16, 32):
        raise ValueError("sample_steps must be one of 4, 8, 16, 32")
    if not 0 <= cfg <= 2:
        raise ValueError("cfg_rate must be a finite value between 0 and 2")
    return {"text": str(body.get("text", "")), "text_lang": str(body.get("text_lang", "zh")),
            "ref_audio_path": str(body.get("ref_audio_path", "")), "prompt_text": str(body.get("prompt_text", "")),
            "prompt_lang": str(body.get("prompt_lang", "zh")), "voice": str(body.get("voice", "")),
            "sample_steps": steps, "cfg_rate": cfg, "seed": num("seed", -1),
            "max_steps": num("max_steps", 1500), "speed_factor": num("speed_factor", 1.0),
            "fragment_interval": num("fragment_interval", 0.3), "top_k": num("top_k", 15), "top_p": num("top_p", 1.0),
            "temperature": num("temperature", 1.0), "repetition_penalty": num("repetition_penalty", 1.35),
            "stream": str(body.get("stream", False)).lower() in ("true", "1")}


class Server(ThreadingHTTPServer):
    def server_bind(self):
        # HTTPServer's own asks the DNS for this address's name: half a minute on a Mac whose DNS does not answer.
        TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--models", required=True)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=9880)
    ap.add_argument("--sidecar", default="127.0.0.1:9882")
    ap.add_argument("--token", default="")
    ap.add_argument("--allow-path", action="append", default=[])
    ap.add_argument("--idle-unload", type=float, default=float(os.environ.get("GSV_MLX_IDLE_UNLOAD_S", 600)),
                    help="seconds without a request before the models are released; 0 keeps them loaded")
    ap.add_argument("--cache-mb", type=int, default=int(os.environ.get("GSV_MLX_CACHE_MB", 512)),
                    help="MLX buffer cache limit; unlimited it grew to tens of GB under load")
    a = ap.parse_args()
    if a.host not in ("127.0.0.1", "::1", "localhost") and not a.token:
        ap.error("a --host other than loopback needs --token")
    mx.set_cache_limit(a.cache_mb << 20)

    def log(msg):
        print(f"[gsv_mlx {time.strftime('%H:%M:%S')}] {msg}", flush=True)

    host, port = a.sidecar.rsplit(":", 1)
    engine = Engine(a.models, (host, int(port)), a.idle_unload, log)
    engine.ensure_loaded()
    # gsv_server's default when no --allow-path is given.
    allowed = [os.path.realpath(p) for p in a.allow_path or [os.getcwd(), os.path.join(tempfile.gettempdir(), "gsv_refs")]]

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        timeout = STALL_S

        def log_message(self, fmt, *args):
            pass

        def _json(self, code, obj):
            body = json.dumps(obj).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            if self.close_connection:
                self.send_header("Connection", "close")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _error(self, code, ec, msg):
            self._json(code, {"code": code, "error": ec, "message": msg})

        def _authorized(self):
            return not a.token or hmac.compare_digest(self.headers.get("Authorization", "").encode(),
                                                      ("Bearer " + a.token).encode())

        def do_GET(self):
            url = urlsplit(self.path)
            if url.path == "/health":
                return self._json(200, {"ok": True, "engine": "ready", "voice": engine.voice,
                                        "sidecar": engine.sidecar_alive()})
            if not self._authorized():
                return self._error(401, "unauthorized", "missing or invalid token")
            if url.path == "/set_sovits_weights":
                # One voice name covers both weights here; /set_gpt_weights switches it, so api_v2 clients may send any path.
                return self._json(200, {"voice": engine.voice})
            if url.path == "/set_gpt_weights":
                q = parse_qs(url.query)
                want = (q.get("weights_path") or [""])[0]
                if not want:
                    return self._error(400, "bad_request", "weights_path is required")
                t = time.perf_counter()
                try:
                    engine.switch_voice(want)
                except KeyError:
                    return self._error(400, "bad_request", f"unknown voice '{want}'")
                return self._json(200, {"voice": want, "load_ms": (time.perf_counter() - t) * 1000})
            self._error(404, "not_found", url.path)

        def do_POST(self):
            # Read before any answer: what is left unread would be taken for the connection's next request.
            if "Transfer-Encoding" in self.headers:
                self.close_connection = True
                return self._error(411, "length_required", "send the body with a Content-Length")
            size = left = int(self.headers.get("Content-Length", 0))
            while left > MAX_BODY and (dropped := self.rfile.read(SEND)):
                left -= len(dropped)
            raw = self.rfile.read(left)
            if not self._authorized():
                return self._error(401, "unauthorized", "missing or invalid token")
            if urlsplit(self.path).path != "/tts":
                return self._error(404, "not_found", self.path)
            if size > MAX_BODY:
                return self._error(413, "too_large", f"the body is over {MAX_BODY} bytes")
            try:
                p = params(json.loads(raw or b"{}"))
            except (AttributeError, OverflowError, TypeError, ValueError) as e:
                return self._error(400, "bad_request", str(e))
            ref = os.path.realpath(p["ref_audio_path"])
            if not any(os.path.commonpath([ref, d]) == d for d in allowed):
                return self._error(403, "forbidden", "ref_audio_path is outside --allow-path")
            if not p["text"] or not os.path.isfile(ref):
                return self._error(400, "bad_request", "text and an existing ref_audio_path are required")
            p["ref_audio_path"] = ref
            timing = {"text": 0.0, "ar": 0.0, "synth": 0.0, "tokens": 0}
            t0 = time.perf_counter()
            wavs = engine.synth_stream(p, timing)
            try:
                # Synthesis starts before any response, so an unknown voice or a failed reference still gets an HTTP error.
                head = [next(wavs)] if p["stream"] else list(wavs)
            except KeyError as e:
                return self._error(400, "bad_request", f"unknown voice {e}")
            except (OSError, RuntimeError, ValueError) as e:
                log(f"tts failed: {e!r}")
                return self._error(500, "synthesis_failed", str(e))
            try:
                if p["stream"]:
                    self.send_response(200)
                    self.send_header("Content-Type", "audio/wav")
                    self.send_header("Transfer-Encoding", "chunked")
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    first = None
                    self._chunk(wav_header())
                    n = 0
                    for wav in itertools.chain(head, wavs):
                        first = first or time.perf_counter() - t0
                        n += len(wav)
                        self._chunk(pcm16(wav))
                    self._chunk(b"")
                else:
                    pcm = b"".join(pcm16(w) for w in head)
                    n, first = len(pcm) // 2, None
                    body = wav_header(len(pcm)) + pcm
                    self.send_response(200)
                    self.send_header("Content-Type", "audio/wav")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self._send(body)
            except (OSError, RuntimeError, ValueError) as e:  # the client is gone, or a later segment failed
                log(f"tts cut short: {e!r}")
                self.close_connection = True  # without the last chunk, so the client sees that speech is missing
                return
            total = time.perf_counter() - t0
            log(f"tts voice={timing.get('voice')} segs={timing.get('segments')} tokens={timing['tokens']} | "
                f"ref {timing.get('ref', 0) * 1000:.0f} text {timing['text'] * 1000:.0f} ar {timing['ar'] * 1000:.0f} "
                f"synth {timing['synth'] * 1000:.0f} | first {(first or total) * 1000:.0f} total {total * 1000:.0f} ms "
                f"audio {n / SR:.2f} s")

        def _send(self, data):
            for i in range(0, len(data), SEND):
                self.wfile.write(data[i:i + SEND])

        def _chunk(self, data):
            self._send(b"%x\r\n" % len(data) + data + b"\r\n")

    server = Server((a.host, a.port), Handler)
    log(f"listening on {a.host}:{a.port}")
    server.serve_forever()


if __name__ == "__main__":
    sys.exit(main())
