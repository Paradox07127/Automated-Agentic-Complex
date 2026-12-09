#!/usr/bin/env python3
"""Lightweight Apple Silicon MLX 4-bit Qwen3-8B + linear projection text encoder service for ARDY / Kimodo.

Serves GET /health and POST /encode {"text": "..."} -> {"embedding": [4096 floats], "encode_ms": float}.
Pairs with `motion/server.py --backend ardy --text-encoder-url http://127.0.0.1:48831/encode` so Mac
deployments use ~4.1 GB for the text encoder instead of ~16.5 GB BF16 PyTorch weights.
"""
import argparse
import json
import threading
import time
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

import numpy as np

CACHE = 256
MAX_TOKENS = 512
MAX_BODY = 1 << 16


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
        # Drop lm_head when present: we only need the backbone's post-norm hidden states.
        if hasattr(self.lm, 'lm_head'):
            self.lm.lm_head = None
        sd = load_file(self.projection_path)
        self.proj_w = mx.array(np.asarray(sd['weight'], dtype=np.float32))
        self.proj_b = mx.array(np.asarray(sd['bias'], dtype=np.float32))
        mx.eval(self.proj_w, self.proj_b)
        self.load_s = time.perf_counter() - t0
        self._cache = OrderedDict()
        self._lock = threading.Lock()
        for prompt in warm_prompts:
            self.encode(prompt)
        self.warm_prompts = len(warm_prompts)

    def encode(self, prompt):
        mx = self._mx
        text = prompt.strip()
        with self._lock:
            cached = self._cache.get(text)
            if cached is not None:
                self._cache.move_to_end(text)
                return cached, 0.0
            t0 = time.perf_counter()
            ids = self.tokenizer.encode(text, add_special_tokens=True)[:MAX_TOKENS]
            if not ids:
                ids = [self.tokenizer.eos_token_id or 0]
            h = self.lm.model(mx.array([ids], dtype=mx.int32))  # [1, T, 4096]
            pooled = mx.mean(h.astype(mx.float32), axis=1)[0]  # [4096]
            feat = pooled @ self.proj_w.T + self.proj_b
            mx.eval(feat)
            vec = np.asarray(feat, dtype=np.float32).tolist()
            ms = (time.perf_counter() - t0) * 1000.0
            self._cache[text] = vec
            if len(self._cache) > CACHE:
                self._cache.popitem(last=False)
            return vec, ms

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
    p.add_argument('--model', required=True, help='Path to MLX 4-bit Qwen3-8B directory')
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
