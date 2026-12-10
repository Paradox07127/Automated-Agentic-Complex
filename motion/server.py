#!/usr/bin/env python3
"""Motion service: keeps an ARDY (default) or Kimodo backend loaded and returns one generated SOMA-30 motion per request.

GET /v1/health, GET /v1/skeleton, POST /v1/generate (npz bytes, B=1), POST /v1/warm (202 at once; a lazily loaded text
encoder loads on a thread). Every request needs `Authorization: Bearer <token>`.
Generations run one at a time on one worker thread; one more may wait, further requests get 503.
usage: server.py --token-file PATH [--backend ardy|kimodo] [--host 127.0.0.1] [--port 48830] [--device cuda|mps|cpu]
                 [--default-steps N] [--half fp16|none] [--fast-sampler on|off] [--mmap-vocab on|off]
                 [--warm-prompts PATH (JSON list of prompts)] [--text-encoder-url URL (ardy only)]
                 [--text-encoder torch|http|mlx|llama --text-model DIR|GGUF --text-projection FILE --text-idle-s S
                  --embed-cache PATH (ardy only; mlx and llama load on demand and close after S idle seconds, 0 never)]
                 [--llama-server PATH (llama-server executable for --text-encoder llama)]
                 [--lora PATH (kimodo only: lora.pt from lora/train.py)]
"""
import argparse
import hmac
import inspect
import io
import json
import math
import queue
import random
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

import numpy as np

FPS = 30
MAX_PROMPT = 300
SECONDS = (1, 10)
STEPS = (1, 100)
DEFAULT_BACKEND = 'ardy'
BACKEND_STEPS = {'ardy': (1, 10, 4), 'kimodo': (10, 100, 50)}
DEFAULT_STEPS = 4
TIMEOUT_S = 30.0
MAX_BODY = 1 << 16
CAPACITY = 2  # one running, one waiting
EFFECTOR_JOINTS = ('LeftHand', 'RightHand', 'LeftFoot', 'RightFoot', 'Hips')
JOINTS = 30
STYLE_MAX = 64


class BadRequest(ValueError):
    pass


def _number(v, name):
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        raise BadRequest(f'{name} must be a finite number')
    try:
        f = float(v)
    except OverflowError:
        raise BadRequest(f'{name} must be a finite number') from None
    if not math.isfinite(f):
        raise BadRequest(f'{name} must be a finite number')
    return f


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


def parse_generate(body, default_steps=DEFAULT_STEPS, steps_bounds=STEPS):
    """The validated generate request: prompt, frames, seed, steps (default_steps when absent), root keys, effectors, keyframes and style."""
    body = _object(body, 'body', ('prompt', 'seconds'), ('seed', 'steps', 'constraints', 'style'))
    prompt = body['prompt']
    if not isinstance(prompt, str) or len(prompt) > MAX_PROMPT:
        raise BadRequest(f'prompt must be a string of at most {MAX_PROMPT} characters')
    seconds = _number(body['seconds'], 'seconds')
    if not SECONDS[0] <= seconds <= SECONDS[1]:
        raise BadRequest(f'seconds must be in [{SECONDS[0]}, {SECONDS[1]}]')
    frames = round(seconds*FPS)
    seed = _int(body['seed'], 'seed', 0, 2**32-1) if 'seed' in body else random.randrange(2**32)
    steps = _int(body.get('steps', default_steps), 'steps', *steps_bounds)
    style = None
    if 'style' in body:
        style = body['style']
        if not isinstance(style, str) or not 1 <= len(style) <= STYLE_MAX:
            raise BadRequest(f'style must be a string of 1-{STYLE_MAX} characters')
    constraints = _object(body.get('constraints', {}), 'constraints', (), ('root', 'effectors', 'keyframes'))

    def frame(t, name):
        t = _number(t, name)
        if not 0 <= t <= seconds:
            raise BadRequest(f'{name} must be in [0, seconds]')
        return min(round(t*FPS), frames-1)

    root = []
    for i, key in enumerate(_list(constraints.get('root', []), 'root')):
        name = f'root[{i}]'
        key = _object(key, name, ('t', 'x', 'z'), ('yaw',))
        root.append({'frame': frame(key['t'], f'{name}.t'), 'x': _number(key['x'], f'{name}.x'), 'z': _number(key['z'], f'{name}.z'),
                     'yaw': _number(key['yaw'], f'{name}.yaw') if 'yaw' in key else None})
    effectors = []
    for i, effector in enumerate(_list(constraints.get('effectors', []), 'effectors')):
        name = f'effectors[{i}]'
        effector = _object(effector, name, ('joint', 't', 'pos'))
        if not isinstance(effector['joint'], str) or effector['joint'] not in EFFECTOR_JOINTS:
            raise BadRequest(f'unknown joint in {name}: {effector["joint"]!r}')
        pos = _list(effector['pos'], f'{name}.pos')
        if len(pos) != 3:
            raise BadRequest(f'{name}.pos must have 3 numbers')
        effectors.append({'joint': effector['joint'], 'frame': frame(effector['t'], f'{name}.t'),
                          'pos': [_number(p, f'{name}.pos') for p in pos]})
    keyframes = []
    for i, kf in enumerate(_list(constraints.get('keyframes', []), 'keyframes')):
        name = f'keyframes[{i}]'
        kf = _object(kf, name, ('t', 'joints', 'rotations'))
        joints = _list(kf['joints'], f'{name}.joints')
        rotations = _list(kf['rotations'], f'{name}.rotations')
        if len(joints) != JOINTS or len(rotations) != JOINTS:
            raise BadRequest(f'{name} must have {JOINTS} joints and rotations')
        parsed_joints, parsed_rots = [], []
        for j, p in enumerate(joints):
            p = _list(p, f'{name}.joints[{j}]')
            if len(p) != 3:
                raise BadRequest(f'{name}.joints[{j}] must have 3 numbers')
            parsed_joints.append([_number(v, f'{name}.joints[{j}]') for v in p])
        for j, mat in enumerate(rotations):
            mat = _list(mat, f'{name}.rotations[{j}]')
            if len(mat) != 3:
                raise BadRequest(f'{name}.rotations[{j}] must have 3 rows')
            rows = []
            for r, row in enumerate(mat):
                row = _list(row, f'{name}.rotations[{j}][{r}]')
                if len(row) != 3:
                    raise BadRequest(f'{name}.rotations[{j}][{r}] must have 3 numbers')
                rows.append([_number(v, f'{name}.rotations[{j}][{r}]') for v in row])
            parsed_rots.append(rows)
        keyframes.append({'frame': frame(kf['t'], f'{name}.t'), 'joints': parsed_joints, 'rotations': parsed_rots})
    return {'prompt': prompt, 'frames': frames, 'seed': seed, 'steps': steps, 'root': root, 'effectors': effectors,
            'keyframes': keyframes, 'style': style}


class Job:
    def __init__(self, request):
        self.request = request
        self.done = threading.Event()
        self.result = self.error = None
        self.cancelled = False


class Worker:
    """Runs backend.generate one job at a time; admits at most CAPACITY jobs in flight."""

    def __init__(self, backend):
        self.backend = backend
        self.lock = threading.Lock()
        self.inflight = 0
        self.jobs = queue.SimpleQueue()
        sig = inspect.signature(backend.generate)
        self._has_kwargs = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values())
        self._accepts = set(sig.parameters)
        threading.Thread(target=self._run, name='generate', daemon=True).start()

    @property
    def busy(self):
        return self.inflight > 0

    def reserve(self):
        with self.lock:
            if self.inflight >= CAPACITY:
                return False
            self.inflight += 1
            return True

    def release(self):
        with self.lock:
            self.inflight -= 1

    def submit(self, request):
        job = Job(request)
        self.jobs.put(job)
        return job

    def _run(self):
        while True:
            job = self.jobs.get()
            try:
                if not job.cancelled:
                    req = job.request if self._has_kwargs else {k: v for k, v in job.request.items() if k in self._accepts}
                    job.result = self.backend.generate(**req)
            except Exception as e:
                job.error = e
                if not isinstance(e, ValueError):
                    traceback.print_exc()
            finally:
                self.release()
                job.done.set()


def make_handler(worker, token, timeout=TIMEOUT_S, default_steps=None, steps_bounds=None):
    expected = f'Bearer {token}'.encode()
    b = worker.backend
    if steps_bounds is None:
        lo, hi = getattr(b, 'min_steps', None), getattr(b, 'max_steps', None)
        steps_bounds = (lo, hi) if type(lo) is int and type(hi) is int else STEPS
    if default_steps is None:
        ds = getattr(b, 'default_steps', None)
        default_steps = ds if type(ds) is int else DEFAULT_STEPS

    class Handler(BaseHTTPRequestHandler):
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

        def _warm(self):
            """202 at once; loading: the backend's text encoder was not loaded and loads now on a thread."""
            warm = getattr(worker.backend, 'warm_text', None)
            if warm is None:
                return self._json(202, {'loading': False})
            loading = not worker.backend.text_status()['loaded']
            threading.Thread(target=warm, name='text-warm', daemon=True).start()
            self._json(202, {'loading': loading})

        def do_GET(self):
            if not self._authorized():
                return
            path = urlsplit(self.path).path
            if path == '/v1/health':
                b = worker.backend
                styles = getattr(b, 'styles', None)
                if styles is None:
                    styles = [b.lora['name']] if getattr(b, 'lora', None) else []
                health = {'ok': True, 'model': b.model_name, 'device': b.device, 'default_steps': default_steps, 'busy': worker.busy,
                          'half': b.half, 'fast_sampler': b.fast_sampler, 'cache_size': len(b.cache), 'warm_prompts': b.warm_prompts,
                          'lora': b.lora, 'format': 'endfield-soma30-npz/v1',
                          'capabilities': {'effectors': list(EFFECTOR_JOINTS), 'max_seconds': SECONDS[1], 'fps': FPS,
                                           'keyframes': bool(getattr(b, 'supports_keyframes', False)), 'styles': list(styles)}}
                if hasattr(b, 'text_status'):
                    health['text_encoder'] = b.text_status()
                self._json(200, health)
            elif path == '/v1/skeleton':
                self._json(200, {**worker.backend.skeleton, 'lora': worker.backend.lora})
            else:
                self._json(404, {'error': 'not found'})

        def do_POST(self):
            deadline = time.monotonic() + timeout
            if not self._authorized():
                return
            path = urlsplit(self.path).path
            if path not in ('/v1/generate', '/v1/warm'):
                return self._json(404, {'error': 'not found'})
            try:
                length = int(self.headers.get('Content-Length', ''))
            except ValueError:
                return self._json(400, {'error': 'Content-Length required'})
            if not 0 <= length <= MAX_BODY:
                return self._json(413, {'error': f'body larger than {MAX_BODY} bytes'})
            try:
                raw = bytearray()
                while len(raw) < length:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0: raise TimeoutError
                    self.connection.settimeout(remaining)
                    chunk = self.rfile.read1(length - len(raw))
                    if not chunk: return self._json(400, {'error': 'incomplete body'})
                    raw.extend(chunk)
                if path == '/v1/warm':  # its body, if any, is read and ignored
                    return self._warm()
                request = parse_generate(json.loads(raw), default_steps, steps_bounds)
            except TimeoutError:
                return self._json(408, {'error': 'body read timed out'})
            except ValueError as e:
                return self._json(400, {'error': str(e)})
            if not worker.reserve():
                return self._json(503, {'error': 'busy'})
            job = None
            try:
                job = worker.submit(request)
            finally:
                if job is None: worker.release()
            if not job.done.wait(max(0.0, deadline-time.monotonic())):
                job.cancelled = True
                return self._json(504, {'error': 'timeout'})
            if job.error is not None:
                if isinstance(job.error, ValueError):
                    return self._json(400, {'error': str(job.error)})
                return self._json(500, {'error': 'generation failed'})
            motion, encode_ms, generate_ms = job.result
            buf = io.BytesIO()
            np.savez(buf, fps=FPS, **motion)
            self._send(200, buf.getvalue(), 'application/octet-stream',
                       [('X-Generate-Ms', f'{generate_ms:.1f}'), ('X-Encode-Ms', f'{encode_ms:.1f}'), ('X-Seed', str(request['seed']))])

    Handler.timeout = timeout
    return Handler


def serve(backend, token, host, port, timeout=TIMEOUT_S, default_steps=None, steps_bounds=None):
    """A bound ThreadingHTTPServer (not yet serving) over a fresh worker for backend."""
    worker = Worker(backend)
    server = ThreadingHTTPServer((host, port), make_handler(worker, token, timeout, default_steps, steps_bounds))
    server.daemon_threads = True
    server.worker = worker
    return server


def main():
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from text_encoder_mlx import IDLE_S
    p = argparse.ArgumentParser()
    p.add_argument('--token-file', required=True)
    p.add_argument('--backend', choices=('ardy', 'kimodo'), default=DEFAULT_BACKEND)
    p.add_argument('--host', default='127.0.0.1')
    p.add_argument('--port', type=int, default=48830)
    p.add_argument('--device', choices=('cuda', 'mps', 'cpu'), default='cuda')
    p.add_argument('--default-steps', type=int, default=None)
    p.add_argument('--half', choices=('fp16', 'none'), default='none')
    p.add_argument('--fast-sampler', choices=('on', 'off'), default='off')
    p.add_argument('--mmap-vocab', choices=('on', 'off'), default='off')
    p.add_argument('--warm-prompts')
    p.add_argument('--text-encoder-url')
    p.add_argument('--text-encoder', choices=('torch', 'http', 'mlx', 'llama'))
    p.add_argument('--text-model')
    p.add_argument('--text-projection')
    p.add_argument('--text-idle-s', type=float, default=IDLE_S)
    p.add_argument('--embed-cache')
    p.add_argument('--llama-server')
    p.add_argument('--lora')
    args = p.parse_args()
    min_s, max_s, fallback_steps = BACKEND_STEPS[args.backend]
    default_steps = fallback_steps if args.default_steps is None else args.default_steps
    if not min_s <= default_steps <= max_s:
        p.error(f'--default-steps must be in [{min_s}, {max_s}] for backend {args.backend}')
    text_encoder = args.text_encoder or ('http' if args.text_encoder_url else 'torch')
    if text_encoder == 'http' and not args.text_encoder_url:
        p.error('--text-encoder http needs --text-encoder-url')
    if text_encoder in ('mlx', 'llama') and not (args.text_model and args.text_projection):
        p.error(f'--text-encoder {text_encoder} needs --text-model and --text-projection')
    if text_encoder == 'llama' and not args.llama_server:
        p.error('--text-encoder llama needs --llama-server')
    if args.text_idle_s < 0:
        p.error('--text-idle-s must be 0 (never release) or more')
    token = Path(args.token_file).read_text().strip()
    if not token:
        sys.exit(f'empty token file: {args.token_file}')
    warm = json.loads(Path(args.warm_prompts).read_text()) if args.warm_prompts else []
    if args.backend == 'ardy':
        from backend_ardy import ArdyBackend
        backend = ArdyBackend(args.device, half=args.half, fast_sampler=args.fast_sampler == 'on',
                              mmap_vocab=args.mmap_vocab == 'on', warm_prompts=warm, lora=args.lora,
                              text_encoder_url=args.text_encoder_url, text_encoder=text_encoder, text_model=args.text_model,
                              text_projection=args.text_projection, text_idle_s=args.text_idle_s, embed_cache=args.embed_cache,
                              llama_server=args.llama_server)
    else:
        from backend_kimodo import KimodoBackend
        backend = KimodoBackend(args.device, half=args.half, fast_sampler=args.fast_sampler == 'on',
                                mmap_vocab=args.mmap_vocab == 'on', warm_prompts=warm, lora=args.lora)
    steps_bounds = (getattr(backend, 'min_steps', min_s), getattr(backend, 'max_steps', max_s))
    server = serve(backend, token, args.host, args.port, default_steps=default_steps, steps_bounds=steps_bounds)
    print(f'listening on {args.host}:{args.port} backend {args.backend} model {backend.model_name} device {args.device} '
          f'default steps {default_steps} half {args.half} fast sampler {args.fast_sampler} '
          f'mmap vocab {args.mmap_vocab} warm prompts {len(warm)} lora {backend.lora}'
          + (f' text encoder {text_encoder}' if args.backend == 'ardy' else ''), flush=True)
    server.serve_forever()


if __name__ == '__main__':
    main()
