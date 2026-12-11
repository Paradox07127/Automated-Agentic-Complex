#!/usr/bin/env python3
"""Lightweight Apple Silicon MLX Qwen3-8B (8-bit, or 6-bit at 16 GB or less) + linear projection text encoder service
for ARDY / Kimodo.

Serves GET /health and POST /encode {"text": "..."} -> {"embedding": [4096 floats], "encode_ms": float}.
Pairs with `motion/server.py --backend ardy --text-encoder-url http://127.0.0.1:48831/encode` so Mac
deployments hold a quantized text encoder instead of ~16.5 GB BF16 PyTorch weights.
`server.py --text-encoder mlx` runs the same encoder in-process through LazyTextEncoder and EmbedCache.
"""
import argparse
import gc
import json
import os
import re
import sys
import threading
import time
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

import numpy as np

CACHE = 256
DISK_CACHE = 4096
IDLE_S = 900.0
MAX_TOKENS = 512
MAX_BODY = 1 << 16
TEXT_DIM = 4096
CJK = re.compile(r'[\u3400-\u9fff]')
# The projection and the motion model only know English captions: a prompt with Chinese is translated before it is embedded.
TRANSLATE_SYSTEM = (
    "You translate a Chinese description of a human body motion into English for a text-to-motion model.\n"
    "Rules: write one plain English sentence that starts with 'A person'. Translate only what is said: never add a side "
    "(left/right), a count, a body part or an action that the Chinese does not state. Keep every side, count, direction "
    "and manner it does state. Use only English words. Output the sentence and nothing else.")
TRANSLATE_SHOTS = (
    ("挥手", "A person waves a hand."),
    ("举起右手，在头顶左右挥动几下，然后放下", "A person raises the right hand above the head, waves it side to side a few times, then lowers it."),
    ("害羞地双手放在身后", "A person shyly puts both hands behind the back."),
    ("踢腿", "A person kicks a leg."),
)


def embed_prompt(encoder, text):
    """encoder's embedding of text, of its English translation when text has Chinese."""
    return encoder.embed(encoder.translate(text) if CJK.search(text) else text)


class EmbedCache:
    """Stripped prompt -> float16 [4096] embedding, kept in an .npz file (None: memory only); least recently used goes first.
    Safe across threads; a failed file write is logged and the entry stays in memory."""

    def __init__(self, path, limit=DISK_CACHE):
        self.path = Path(path) if path else None
        self.limit = limit
        self._items = OrderedDict()
        self._lock = threading.Lock()
        self._write_lock = threading.Lock()
        if self.path is not None and self.path.exists():
            with np.load(self.path, allow_pickle=False) as z:
                for prompt, vec in zip(z['prompts'].tolist(), z['vectors']):
                    self._items[prompt] = vec

    def __len__(self):
        return len(self._items)

    def __contains__(self, prompt):
        return prompt in self._items

    def get(self, prompt):
        with self._lock:
            vec = self._items.get(prompt)
            if vec is not None:
                self._items.move_to_end(prompt)
            return vec

    def put(self, prompt, vec):
        """Stores vec and returns the stored float16 copy."""
        vec = np.asarray(vec, dtype=np.float16)
        with self._lock:
            self._items[prompt] = vec
            self._items.move_to_end(prompt)
            while len(self._items) > self.limit:
                self._items.popitem(last=False)
        if self.path is not None:
            self._write()
        return vec

    def _write(self):
        # The snapshot is taken under the write lock so a later snapshot is never overwritten by an earlier one.
        with self._write_lock:
            with self._lock:
                items = list(self._items.items())
            tmp = self.path.with_name(f'.{self.path.name}.{os.getpid()}.tmp')
            try:
                with open(tmp, 'wb') as f:
                    np.savez(f, prompts=np.array([p for p, _ in items], dtype=str),
                             vectors=np.stack([v for _, v in items]) if items else np.zeros((0, TEXT_DIM), np.float16))
                os.replace(tmp, self.path)
            except OSError as e:
                tmp.unlink(missing_ok=True)
                print(f'embed cache not written to {self.path}: {e}', file=sys.stderr, flush=True)


class LazyTextEncoder:
    """Embeddings from cache, else from an encoder made by load() on the first miss and closed after idle_s seconds
    without encoding (0: never). A cache hit takes only the cache's lock; loading, encoding and release share _lock,
    so a release never closes an encoder in use."""

    def __init__(self, load, idle_s=IDLE_S, cache=None, clock=time.monotonic):
        self._load = load
        self.idle_s = idle_s
        self.cache = cache if cache is not None else EmbedCache(None)
        self._clock = clock
        self._encoder = None
        self._last = 0.0
        self._lock = threading.Lock()

    @property
    def loaded(self):
        return self._encoder is not None

    def status(self):
        return {'loaded': self.loaded, 'cache_size': len(self.cache)}

    def encode(self, prompt):
        text = prompt.strip()
        vec = self.cache.get(text)
        if vec is not None:
            return vec
        with self._lock:
            if self._encoder is None:
                self._encoder = self._load()
            vec = embed_prompt(self._encoder, text)
            self._last = self._clock()
        return self.cache.put(text, vec)

    def warm(self):
        """Loads the encoder if it is closed and restarts the idle clock; True when it loaded now."""
        with self._lock:
            loading = self._encoder is None
            if loading:
                self._encoder = self._load()
            self._last = self._clock()
            return loading

    def release_if_idle(self):
        with self._lock:
            if self._encoder is None or self.idle_s <= 0 or self._clock() - self._last < self.idle_s:
                return False
            self._encoder.close()
            self._encoder = None
            return True

    def start_reaper(self, interval=None):
        """Checks for an idle encoder in a daemon thread; nothing to do when idle_s is 0."""
        if self.idle_s <= 0:
            return
        interval = interval or min(5.0, self.idle_s / 4)

        def run():
            while True:
                time.sleep(interval)
                self.release_if_idle()

        threading.Thread(target=run, name='text-encoder-reaper', daemon=True).start()


class MLXQwen3Encoder:
    def __init__(self, model_dir, projection_path, warm_prompts=()):
        import mlx.core as mx
        from mlx_lm import load as mlx_load
        from safetensors.numpy import load_file

        self._mx = mx
        self.model_dir = str(model_dir)
        self.projection_path = str(projection_path)
        t0 = time.perf_counter()
        self.lm, self.tokenizer = mlx_load(self.model_dir)
        sd = load_file(self.projection_path)
        self.proj_w = mx.array(np.asarray(sd['weight'], dtype=np.float32))
        self.proj_b = mx.array(np.asarray(sd['bias'], dtype=np.float32))
        mx.eval(self.proj_w, self.proj_b)
        self.load_s = time.perf_counter() - t0
        self._cache = EmbedCache(None, CACHE)
        self._lock = threading.Lock()
        for prompt in warm_prompts:
            self.encode(prompt)
        self.warm_prompts = len(warm_prompts)

    def embed(self, text):
        """Uncached float32 [4096] embedding of text."""
        mx = self._mx
        ids = self.tokenizer.encode(text, add_special_tokens=True)[:MAX_TOKENS]
        if not ids:
            ids = [self.tokenizer.eos_token_id or 0]
        h = self.lm.model(mx.array([ids], dtype=mx.int32))  # [1, T, 4096]
        pooled = mx.mean(h.astype(mx.float32), axis=1)[0]  # [4096]
        feat = pooled @ self.proj_w.T + self.proj_b
        mx.eval(feat)
        return np.asarray(feat, dtype=np.float32)

    def translate(self, text):
        """English for a Chinese motion description: a greedy, non-thinking turn of the loaded Qwen3."""
        from mlx_lm import generate
        messages = [{'role': 'system', 'content': TRANSLATE_SYSTEM}]
        for chinese, english in TRANSLATE_SHOTS:
            messages += [{'role': 'user', 'content': chinese}, {'role': 'assistant', 'content': english}]
        messages.append({'role': 'user', 'content': text})
        prompt = self.tokenizer.apply_chat_template(messages, add_generation_prompt=True, tokenize=False, enable_thinking=False)
        t0 = time.perf_counter()
        lines = generate(self.lm, self.tokenizer, prompt=prompt, max_tokens=60, verbose=False).strip().splitlines()
        english = lines[0].strip() if lines else text
        print(f'translated in {(time.perf_counter() - t0) * 1000:.0f} ms: {text} -> {english}', file=sys.stderr, flush=True)
        return english

    def encode(self, prompt):
        text = prompt.strip()
        cached = self._cache.get(text)
        if cached is not None:
            return cached.tolist(), 0.0
        with self._lock:
            t0 = time.perf_counter()
            vec = embed_prompt(self, text)
            ms = (time.perf_counter() - t0) * 1000.0
        return self._cache.put(text, vec).tolist(), ms

    def close(self):
        """Drops the weights and returns MLX's buffer cache to the system."""
        self.lm = self.tokenizer = self.proj_w = self.proj_b = None
        gc.collect()
        self._mx.clear_cache()

    def memory_mb(self):
        mx = self._mx
        return {
            'active_mb': round(mx.get_active_memory() / (1024 * 1024), 1),
            'peak_mb': round(mx.get_peak_memory() / (1024 * 1024), 1),
        }


def serve(encoder, host='127.0.0.1', port=48831):
    class Handler(BaseHTTPRequestHandler):
        def _json(self, status, obj):
            body = json.dumps(obj).encode()
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if urlsplit(self.path).path != '/health':
                return self._json(404, {'error': 'not found'})
            self._json(200, {
                'ok': True,
                'model': encoder.model_dir,
                'cache_size': len(encoder._cache),
                'warm_prompts': encoder.warm_prompts,
                'load_s': round(encoder.load_s, 3),
                **encoder.memory_mb(),
            })

        def do_POST(self):
            if urlsplit(self.path).path != '/encode':
                return self._json(404, {'error': 'not found'})
            try:
                length = int(self.headers.get('Content-Length', ''))
            except ValueError:
                return self._json(400, {'error': 'Content-Length required'})
            if not 0 <= length <= MAX_BODY:
                return self._json(413, {'error': 'body too large'})
            try:
                doc = json.loads(self.rfile.read(length))
                text = doc['text']
                if not isinstance(text, str):
                    raise ValueError('text must be a string')
            except (ValueError, KeyError) as e:
                return self._json(400, {'error': str(e)})
            vec, ms = encoder.encode(text)
            self._json(200, {'embedding': vec, 'encode_ms': round(ms, 2)})

    server = ThreadingHTTPServer((host, port), Handler)
    server.daemon_threads = True
    return server


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--model', required=True, help='Path to an MLX Qwen3-8B directory')
    p.add_argument('--projection', required=True, help='Path to qwen3_8b_projection.safetensors')
    p.add_argument('--host', default='127.0.0.1')
    p.add_argument('--port', type=int, default=48831)
    p.add_argument('--warm-prompts', help='Optional JSON list of prompts to pre-encode')
    args = p.parse_args()
    warm = json.loads(Path(args.warm_prompts).read_text(encoding='utf-8')) if args.warm_prompts else []
    enc = MLXQwen3Encoder(args.model, args.projection, warm_prompts=warm)
    srv = serve(enc, args.host, args.port)
    print(f'listening on {args.host}:{args.port} load_s={enc.load_s:.2f} mem={enc.memory_mb()}', flush=True)
    srv.serve_forever()


if __name__ == '__main__':
    main()
