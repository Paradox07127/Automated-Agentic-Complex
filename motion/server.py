#!/usr/bin/env python3
"""Motion service: keeps an ARDY (default) or Kimodo backend loaded and returns one generated SOMA-30 motion per request.

GET /v1/health, GET /v1/skeleton, POST /v1/generate (npz bytes, B=1), POST /v1/warm (202 at once, no body; a lazily
loaded text encoder loads on a thread). Every request needs `Authorization: Bearer <token>`.
Generations run one at a time on one worker thread; one more may wait, further requests get 503.
run_mac.sh and run_windows.bat start it with their text encoder.
"""
import argparse
import hashlib
import hmac
import io
import json
import os
import random
import sys
import threading
import time
import traceback
from concurrent.futures import ThreadPoolExecutor, wait
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from text_encoder_mlx import IDLE_S  # noqa: E402

FPS = 30
MAX_PROMPT = 300
SECONDS = (1, 10)
WEIGHT = (0.0, 5.0)  # what text_weight and path_weight may be
TIMEOUT_S = 30.0
MAX_BODY = 1 << 16
CAPACITY = 2  # one running, one waiting
EFFECTOR_JOINTS = ('LeftHand', 'RightHand', 'LeftFoot', 'RightFoot', 'Hips')
JOINTS = 30


class BadRequest(ValueError):
    pass


def _number(v, name, lo=-sys.float_info.max, hi=sys.float_info.max):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not lo <= v <= hi:
        raise BadRequest(f'{name} must be a number in [{lo:g}, {hi:g}]')
    return float(v)


def _numbers(v, name, *shape):
    """v, nested lists of numbers of this shape."""
    if not shape:
        return _number(v, name)
    if len(_list(v, name)) != shape[0]:
        raise BadRequest(f'{name} must have {shape[0]} entries')
    return [_numbers(x, f'{name}[{i}]', *shape[1:]) for i, x in enumerate(v)]


def _int(v, name, lo, hi):
    if isinstance(v, bool) or not isinstance(v, int) or not lo <= v <= hi:
        raise BadRequest(f'{name} must be an integer in [{lo}, {hi}]')
    return v


def _object(v, name, required, optional=()):
    if not isinstance(v, dict):
        raise BadRequest(f'{name} must be an object')
    unknown = sorted(set(v) - set(required) - set(optional))
    if unknown:
        raise BadRequest(f'unknown key in {name}: {unknown[0]}')
    missing = [k for k in required if k not in v]
    if missing:
        raise BadRequest(f'missing key in {name}: {missing[0]}')
    return v


def _list(v, name):
    if not isinstance(v, list):
        raise BadRequest(f'{name} must be a list')
    return v


def _segment(value, name):
    """(prompt, seconds) of an object with both."""
    prompt = value['prompt']
    if not isinstance(prompt, str) or len(prompt) > MAX_PROMPT:
        raise BadRequest(f'{name}prompt must be a string of at most {MAX_PROMPT} characters')
    return prompt, _number(value['seconds'], f'{name}seconds', *SECONDS)


def parse_generate(body, backend, default_steps):
    """backend.generate's arguments from the generate request: segments (prompt, frames) from prompt and seconds or from the
    segments list. Constraint times count from the start of the first segment."""
    options = ('seed', 'steps', 'text_weight', 'path_weight', 'constraints', 'style')
    if isinstance(body, dict) and 'segments' in body:
        body = _object(body, 'body', ('segments',), options)
        listed = _list(body['segments'], 'segments')
        if not 1 <= len(listed) <= backend.max_segments:
            raise BadRequest(f'segments must have 1 to {backend.max_segments} entries')
        asked = [_segment(_object(s, f'segments[{i}]', ('prompt', 'seconds')), f'segments[{i}].') for i, s in enumerate(listed)]
    else:
        body = _object(body, 'body', ('prompt', 'seconds'), options)
        asked = [_segment(body, '')]
    # Each ends on the frame nearest its end, so that the rounding does not add up.
    ends = [round(sum(s for _, s in asked[:i])*FPS) for i in range(len(asked)+1)]
    frames, seconds = ends[-1], sum(s for _, s in asked)
    if seconds > SECONDS[1] + 1e-6:
        raise BadRequest(f'segments must last at most {SECONDS[1]} seconds together')
    if 'style' in body and body['style'] not in backend.styles:
        raise BadRequest(f'unknown style: {body["style"]}')
    constraints = _object(body.get('constraints', {}), 'constraints', (), ('root', 'effectors', 'keyframes'))

    def keys(kind, required, optional=()):
        """(name, the constraint, its frame) of each constraint of kind."""
        for i, key in enumerate(_list(constraints.get(kind, []), kind)):
            name = f'{kind}[{i}]'
            t = _number(_object(key, name, ('t', *required), optional)['t'], f'{name}.t', 0, seconds + 1e-6)
            yield name, key, min(round(t*FPS), frames-1)

    root = [{'frame': frame, 'x': _number(key['x'], f'{name}.x'), 'z': _number(key['z'], f'{name}.z'),
             'yaw': _number(key['yaw'], f'{name}.yaw') if 'yaw' in key else None} for name, key, frame in keys('root', ('x', 'z'), ('yaw',))]
    effectors = []
    for name, key, frame in keys('effectors', ('joint', 'pos')):
        if key['joint'] not in EFFECTOR_JOINTS:
            raise BadRequest(f'unknown joint in {name}: {key["joint"]!r}')
        effectors.append({'joint': key['joint'], 'frame': frame, 'pos': _numbers(key['pos'], f'{name}.pos', 3)})
    return {'segments': [(prompt, ends[i+1]-ends[i]) for i, (prompt, _) in enumerate(asked)],
            'seed': _int(body['seed'], 'seed', 0, 2**32-1) if 'seed' in body else random.randrange(2**32),
            'steps': _int(body.get('steps', default_steps), 'steps', backend.min_steps, backend.max_steps),
            'weights': tuple(_number(body.get(k, d), k, *WEIGHT) for k, d in zip(('text_weight', 'path_weight'), backend.default_weights)),
            'root': root, 'effectors': effectors,
            'keyframes': [{'frame': frame, 'joints': _numbers(key['joints'], f'{name}.joints', JOINTS, 3),
                           'rotations': _numbers(key['rotations'], f'{name}.rotations', JOINTS, 3, 3)}
                          for name, key, frame in keys('keyframes', ('joints', 'rotations'))]}


class Worker:
    """Runs one job at a time and holds at most CAPACITY."""

    def __init__(self):
        self.lock = threading.Lock()
        self.pool = ThreadPoolExecutor(1, 'generate')
        self.jobs = []

    @property
    def busy(self):
        return any(not job.done() for job in self.jobs)

    def submit(self, fn, **kwargs):
        """The Future of fn(**kwargs), None when the worker is full."""
        with self.lock:
            self.jobs = [job for job in self.jobs if not job.done()]
            if len(self.jobs) >= CAPACITY:
                return None
            self.jobs.append(self.pool.submit(fn, **kwargs))
            return self.jobs[-1]


def serve(backend, token, host, port, default_steps):
    """A bound server, not yet serving, over backend."""
    expected, worker = f'Bearer {token}'.encode(), Worker()

    class Handler(BaseHTTPRequestHandler):
        timeout = TIMEOUT_S

        def _send(self, status, body, content_type='application/json', headers=()):
            self.send_response(status)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(body)))
            for k, v in headers:
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(body)

        def _json(self, status, obj):
            self._send(status, json.dumps(obj).encode())

        def _authorized(self):
            if hmac.compare_digest(self.headers.get('Authorization', '').encode(), expected):
                return True
            self._json(401, {'error': 'unauthorized'})
            return False

        def do_GET(self):
            if not self._authorized():
                return
            path, b = urlsplit(self.path).path, backend
            if path == '/v1/health':
                health = {'ok': True, 'model': b.model_name, 'device': b.device, 'busy': worker.busy, 'lora': b.lora,
                          'format': 'endfield-soma30-npz/v1',
                          'capabilities': {'effectors': list(EFFECTOR_JOINTS), 'max_seconds': SECONDS[1], 'fps': FPS,
                                           'keyframes': b.supports_keyframes, 'styles': b.styles, 'segments': b.max_segments},
                          'parameters': {'steps': {'min': b.min_steps, 'max': b.max_steps, 'default': default_steps},
                                         **{k: {'min': WEIGHT[0], 'max': WEIGHT[1], 'default': d}
                                            for k, d in zip(('text_weight', 'path_weight'), b.default_weights)}}}
                if hasattr(b, 'text_status'):
                    health['text_encoder'] = b.text_status()
                self._json(200, health)
            elif path == '/v1/skeleton':
                self._json(200, {**b.skeleton, 'lora': b.lora})
            else:
                self._json(404, {'error': 'not found'})

        def do_POST(self):
            deadline = time.monotonic() + TIMEOUT_S
            if not self._authorized():
                return
            path = urlsplit(self.path).path
            if path == '/v1/warm':
                if hasattr(backend, 'warm_text'):
                    threading.Thread(target=backend.warm_text, name='text-warm', daemon=True).start()
                return self._send(202, b'')
            if path != '/v1/generate':
                return self._json(404, {'error': 'not found'})
            try:
                length = int(self.headers.get('Content-Length', ''))
                if not 0 <= length <= MAX_BODY:
                    return self._json(413, {'error': f'body larger than {MAX_BODY} bytes'})
                raw = bytearray()
                while len(raw) < length:
                    self.connection.settimeout(max(deadline - time.monotonic(), 0.001))
                    chunk = self.rfile.read1(length - len(raw))
                    if not chunk:
                        return self._json(400, {'error': 'incomplete body'})
                    raw += chunk
                request = parse_generate(json.loads(raw), backend, default_steps)
            except TimeoutError:
                return self._json(408, {'error': 'body read timed out'})
            except ValueError as e:
                return self._json(400, {'error': str(e)})
            job = worker.submit(backend.generate, **request)
            if job is None:
                return self._json(503, {'error': 'busy'})
            if not wait([job], max(0.0, deadline - time.monotonic())).done:
                job.cancel()
                return self._json(504, {'error': 'timeout'})
            try:
                motion, encode_ms, generate_ms = job.result()
            except ValueError as e:
                return self._json(400, {'error': str(e)})
            except Exception:
                traceback.print_exc()
                return self._json(500, {'error': 'generation failed'})
            buf = io.BytesIO()
            np.savez(buf, fps=FPS, **motion)
            self._send(200, buf.getvalue(), 'application/octet-stream',
                       [('X-Generate-Ms', f'{generate_ms:.1f}'), ('X-Encode-Ms', f'{encode_ms:.1f}'), ('X-Seed', str(request['seed']))])

    return ThreadingHTTPServer((host, port), Handler)


def exit_with(parent):
    while os.getppid() == parent:
        time.sleep(1)
    os._exit(0)


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--token-file', required=True)
    p.add_argument('--backend', choices=('ardy', 'kimodo', 'both'), default='ardy')
    p.add_argument('--host', default='127.0.0.1')
    p.add_argument('--port', type=int, default=48830)
    p.add_argument('--parent-pid', type=int, help='exit once this process, which started the service, has')
    p.add_argument('--device', choices=('cuda', 'mps', 'cpu'), default='cuda')
    p.add_argument('--default-steps', type=int)
    text = p.add_argument_group('ardy and both')
    text.add_argument('--text-encoder', choices=('llama', 'adapter'), default='adapter')
    text.add_argument('--text-model', help='a directory for adapter, a GGUF for llama')
    text.add_argument('--text-projection')
    text.add_argument('--translate-model', help='adapter: the MLX Qwen3.5 directory')
    text.add_argument('--llama-server', help='llama: the llama-server executable')
    text.add_argument('--text-idle-s', type=float, default=IDLE_S, help='the encoder is released after so long unused; 0: never')
    text.add_argument('--embed-cache', help="an .npz file; its name gets the text model's name and a hash of the other text files")
    kimodo = p.add_argument_group('kimodo')
    kimodo.add_argument('--half', choices=('fp16', 'none'), default='none')
    kimodo.add_argument('--fast-sampler', choices=('on', 'off'), default='off')
    kimodo.add_argument('--warm-prompts', help='a JSON list of prompts to encode at start')
    kimodo.add_argument('--lora', help='lora.pt from lora/train.py')
    args = p.parse_args()
    token = Path(args.token_file).read_text(encoding='utf-8').strip()
    if not token:
        sys.exit(f'empty token file: {args.token_file}')
    if args.parent_pid is not None:
        threading.Thread(target=exit_with, args=(args.parent_pid,), daemon=True).start()
    if args.backend == 'kimodo':
        from backend_kimodo import KimodoBackend
        warm = json.loads(Path(args.warm_prompts).read_text(encoding='utf-8')) if args.warm_prompts else []
        backend = KimodoBackend(args.device, half=args.half, fast_sampler=args.fast_sampler == 'on', warm_prompts=warm, lora=args.lora)
    else:
        # These load on the first prompt, long after the service reports healthy.
        needed = [args.text_model, args.text_projection, args.translate_model if args.text_encoder == 'adapter' else args.llama_server]
        if args.text_encoder == 'adapter' and args.text_projection:
            needed.append(Path(args.text_projection).parent / 'config.json')
        missing = [str(f) for f in needed if not f or not Path(f).exists()]
        if missing:
            sys.exit(f'motion text models missing: {", ".join(missing)}; run the motion setup (setup_mac.py or setup_windows.py) again')
        cache = args.embed_cache and Path(args.embed_cache)
        if cache:  # one file per encoder: another quantization, projection or translator embeds differently
            files = hashlib.sha256('\0'.join((args.text_encoder, args.text_projection, args.translate_model or '')).encode()).hexdigest()[:8]
            cache = cache.with_name(f'{cache.stem}-{Path(args.text_model).name.removesuffix(".gguf")}-{files}{cache.suffix}')
        if args.backend == 'both':
            from backend_both import BothBackend as Backend
        else:
            from backend_ardy import ArdyBackend as Backend
        backend = Backend(args.device, text_encoder=args.text_encoder, text_model=args.text_model, text_projection=args.text_projection,
                          translate_model=args.translate_model, llama_server=args.llama_server, text_idle_s=args.text_idle_s,
                          embed_cache=cache)
    server = serve(backend, token, args.host, args.port, args.default_steps or backend.default_steps)
    print(f'listening on {args.host}:{server.server_address[1]} model {backend.model_name} device {args.device}', flush=True)
    server.serve_forever()


if __name__ == '__main__':
    main()
