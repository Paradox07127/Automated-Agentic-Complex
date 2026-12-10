"""Qwen3-8B GGUF text encoder for ARDY on llama.cpp's llama-server (Vulkan on Windows, Metal on macOS).

The same embedding as MLXQwen3Encoder: Qwen3's last hidden state after its final norm, mean-pooled over the prompt's
tokens and put through the kimodo-qwen3-projection linear layer. One llama-server started with
`--embeddings --pooling none` answers both: /embedding returns that hidden state per token, and /v1/chat/completions
translates a Chinese prompt with text_encoder_mlx's prompt first. `server.py --text-encoder llama` runs it through
LazyTextEncoder, so llama-server starts on the first prompt missing from the cache and stops when the encoder is released.
"""
import json
import os
import secrets
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

import numpy as np

from text_encoder_mlx import MAX_TOKENS, TRANSLATE_SHOTS, TRANSLATE_SYSTEM

CTX = 2048  # tokens: the translation turn or one embedded prompt of at most MAX_TOKENS
READY_S = 300.0  # seconds llama-server may take to load the model
REQUEST_S = 60.0
EOS = 151645  # Qwen3's <|im_end|>, embedded in place of an empty prompt as MLX does


def http_post(base, key):
    """post(path, doc) -> the JSON answer of llama-server at base, authorized by key."""
    def post(path, doc):
        req = urllib.request.Request(base + path, data=json.dumps(doc).encode(), method='POST',
                                     headers={'Content-Type': 'application/json', 'Authorization': f'Bearer {key}'})
        with urllib.request.urlopen(req, timeout=REQUEST_S) as resp:
            return json.loads(resp.read())
    return post


class LlamaQwen3Encoder:
    """embed and translate over post(path, doc), a llama-server's JSON API; stop() runs on close()."""

    def __init__(self, post, projection_path, stop=lambda: None):
        from safetensors.numpy import load_file
        sd = load_file(str(projection_path))
        self.proj_w = np.asarray(sd['weight'], dtype=np.float32)
        self.proj_b = np.asarray(sd['bias'], dtype=np.float32)
        self._post = post
        self._stop = stop

    def embed(self, text):
        """Uncached float32 embedding of text, the projection's output size ([4096])."""
        ids = self._post('/tokenize', {'content': text, 'add_special': True})['tokens'][:MAX_TOKENS] or [EOS]
        rows = self._post('/embedding', {'content': ids})[0]['embedding']
        h = np.asarray(rows, dtype=np.float32)  # [T, hidden]
        if h.shape != (len(ids), self.proj_w.shape[1]):
            raise ValueError(f'llama-server returned hidden states {h.shape} for {len(ids)} tokens')
        return h.mean(axis=0) @ self.proj_w.T + self.proj_b

    def translate(self, text):
        """English for a Chinese motion description: a greedy, non-thinking turn of the same Qwen3."""
        messages = [{'role': 'system', 'content': TRANSLATE_SYSTEM}]
        for chinese, english in TRANSLATE_SHOTS:
            messages += [{'role': 'user', 'content': chinese}, {'role': 'assistant', 'content': english}]
        messages.append({'role': 'user', 'content': text})
        t0 = time.perf_counter()
        doc = self._post('/v1/chat/completions', {'messages': messages, 'max_tokens': 60, 'temperature': 0, 'top_k': 1,
                                                  'chat_template_kwargs': {'enable_thinking': False}})
        lines = (doc['choices'][0]['message']['content'] or '').strip().splitlines()
        english = lines[0].strip() if lines else text
        print(f'translated in {(time.perf_counter() - t0) * 1000:.0f} ms: {text} -> {english}', file=sys.stderr, flush=True)
        return english

    def close(self):
        self._stop()


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def start(server, model, projection, gpu_layers=None):
    """LlamaQwen3Encoder over a llama-server (the executable server) started now on model, a Qwen3-8B GGUF; gpu_layers
    is its -ngl (None: llama.cpp fits the layers into free GPU memory). Raises RuntimeError when it exits or is not
    ready within READY_S."""
    port, key = free_port(), secrets.token_hex(16)
    command = [str(server), '-m', str(model), '--host', '127.0.0.1', '--port', str(port), '--embeddings',
               '--pooling', 'none', '-c', str(CTX), '-np', '1', '-b', str(MAX_TOKENS), '-ub', str(MAX_TOKENS),
               '--no-webui'] + ([] if gpu_layers is None else ['-ngl', str(gpu_layers)])
    proc = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=sys.stderr, env={**os.environ, 'LLAMA_API_KEY': key})
    base = f'http://127.0.0.1:{port}'

    def stop():
        proc.kill()
        proc.wait()

    t0 = time.perf_counter()
    deadline = time.monotonic() + READY_S
    while True:
        if proc.poll() is not None:
            raise RuntimeError(f'llama-server exited with {proc.returncode} while loading {model}')
        try:
            with urllib.request.urlopen(base + '/health', timeout=2) as resp:
                if resp.status == 200:
                    break
        except (urllib.error.URLError, OSError):
            pass
        if time.monotonic() > deadline:
            stop()
            raise RuntimeError(f'llama-server not ready within {READY_S:.0f} s')
        time.sleep(0.2)
    print(f'llama-server ready in {time.perf_counter() - t0:.1f} s on port {port}', file=sys.stderr, flush=True)
    try:
        return LlamaQwen3Encoder(http_post(base, key), projection, stop)
    except BaseException:
        stop()
        raise
