#!/usr/bin/env python3
"""Motion service: keeps an ARDY (default) or Kimodo backend loaded and returns one generated SOMA-30 motion per request.

GET /v1/health, GET /v1/skeleton, POST /v1/generate (npz bytes, B=1), POST /v1/warm (202 at once, no body; a lazily
loaded text encoder loads on a thread). Every request needs `Authorization: Bearer <token>`.
Generations run one at a time on one worker thread; one more may wait, further requests get 503.
usage: server.py --token-file PATH [--backend ardy|kimodo|both] [--host 127.0.0.1] [--port 48830] [--device cuda|mps|cpu]
                 [--default-steps N] [--half fp16|none] [--fast-sampler on|off (kimodo only)] [--mmap-vocab on|off]
                 [--warm-prompts PATH (JSON list of prompts)]
                 [--text-encoder torch|llama|adapter --text-model DIR|GGUF --text-projection FILE --text-idle-s S
                  --embed-cache PATH --translate-model DIR (MLX Qwen3 for --text-encoder adapter)
                  (ardy only; llama and adapter load on demand and close after S idle seconds, 0 never;
                  the cache file takes the text model's name and a hash of the other text files:
                  embed-cache.npz -> embed-cache-Qwen3-Embedding-0.6B-<hash>.npz)]
                 [--llama-server PATH (llama-server executable for --text-encoder llama)]
                 [--lora PATH (kimodo only: lora.pt from lora/train.py)]
"""
import argparse
import hashlib
import hmac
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
WEIGHT = (0.0, 5.0)  # what text_weight and path_weight may be
DEFAULT_BACKEND = 'ardy'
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


def _segment(value, name):
    """(prompt, seconds) of an object with both."""
    prompt = value['prompt']
    if not isinstance(prompt, str) or len(prompt) > MAX_PROMPT:
        raise BadRequest(f'{name}prompt must be a string of at most {MAX_PROMPT} characters')
    seconds = _number(value['seconds'], f'{name}seconds')
    if not SECONDS[0] <= seconds <= SECONDS[1]:
        raise BadRequest(f'{name}seconds must be in [{SECONDS[0]}, {SECONDS[1]}]')
    return prompt, seconds


def parse_generate(body, backend, default_steps):
    """The validated generate request: segments (prompt, frames) from prompt and seconds or from the segments list, seed,
    steps (default_steps when absent), weights (text, path; the backend's where absent), root keys, effectors, keyframes
    and style. Constraint times count from the start of the first segment."""
    options = ('seed', 'steps', 'text_weight', 'path_weight', 'constraints', 'style')
    if isinstance(body, dict) and 'segments' in body:
        body = _object(body, 'body', ('segments',), options)
        listed = _list(body['segments'], 'segments')
        if not 1 <= len(listed) <= backend.max_segments:
            raise BadRequest(f'segments must have 1 to {backend.max_segments} entries')
        segments = [_segment(_object(s, f'segments[{i}]', ('prompt', 'seconds')), f'segments[{i}].') for i, s in enumerate(listed)]
    else:
        body = _object(body, 'body', ('prompt', 'seconds'), options)
        segments = [_segment(body, '')]
    # Each ends on the frame nearest its end, so that the rounding does not add up.
    ends = [round(sum(s for _, s in segments[:i])*FPS) for i in range(len(segments)+1)]
    asked, segments = segments, [(prompt, ends[i+1]-ends[i]) for i, (prompt, _) in enumerate(segments)]
    frames = ends[-1]; seconds = sum(s for _, s in asked)
    if seconds > SECONDS[1] + 1e-6:
        raise BadRequest(f'segments must last at most {SECONDS[1]} seconds together')
    weights = []
    for key, default in zip(('text_weight', 'path_weight'), backend.default_weights):
        weight = _number(body.get(key, default), key)
        if not WEIGHT[0] <= weight <= WEIGHT[1]:
            raise BadRequest(f'{key} must be in [{WEIGHT[0]}, {WEIGHT[1]}]')
        weights.append(weight)
    seed = _int(body['seed'], 'seed', 0, 2**32-1) if 'seed' in body else random.randrange(2**32)
    steps = _int(body.get('steps', default_steps), 'steps', backend.min_steps, backend.max_steps)
    style = None
    if 'style' in body:
        style = body['style']
        if not isinstance(style, str) or not 1 <= len(style) <= STYLE_MAX:
            raise BadRequest(f'style must be a string of 1-{STYLE_MAX} characters')
    constraints = _object(body.get('constraints', {}), 'constraints', (), ('root', 'effectors', 'keyframes'))

    def frame(t, name):
        t = _number(t, name)
        if not 0 <= t <= seconds + 1e-6:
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
    return {'segments': segments, 'seed': seed, 'steps': steps, 'weights': tuple(weights), 'root': root, 'effectors': effectors,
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
                    job.result = self.backend.generate(**job.request)
            except Exception as e:
                job.error = e
                if not isinstance(e, ValueError):
                    traceback.print_exc()
            finally:
                self.release()
                job.done.set()


def make_handler(worker, token, timeout=TIMEOUT_S, default_steps=None):
    expected = f'Bearer {token}'.encode()
    if default_steps is None:
        default_steps = worker.backend.default_steps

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
            """202 at once with no body; a backend with a lazy text encoder loads it on a thread."""
            warm = getattr(worker.backend, 'warm_text', None)
            if warm is not None:
                threading.Thread(target=warm, name='text-warm', daemon=True).start()
            self._send(202, b'')

        def do_GET(self):
            if not self._authorized():
                return
            path = urlsplit(self.path).path
            if path == '/v1/health':
                b = worker.backend
                health = {'ok': True, 'model': b.model_name, 'device': b.device, 'busy': worker.busy,
                          'half': b.half, 'fast_sampler': b.fast_sampler, 'cache_size': len(b.cache), 'warm_prompts': b.warm_prompts,
                          'lora': b.lora, 'format': 'endfield-soma30-npz/v1',
                          'capabilities': {'effectors': list(EFFECTOR_JOINTS), 'max_seconds': SECONDS[1], 'fps': FPS,
                                           'keyframes': b.supports_keyframes, 'styles': list(b.styles), 'segments': b.max_segments},
                          'parameters': {'steps': {'min': b.min_steps, 'max': b.max_steps, 'default': default_steps},
                                         **{k: {'min': WEIGHT[0], 'max': WEIGHT[1], 'default': d}
                                            for k, d in zip(('text_weight', 'path_weight'), b.default_weights)}}}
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
                request = parse_generate(json.loads(raw), worker.backend, default_steps)
            except TimeoutError:
                return self._json(408, {'error': 'body read timed out'})
            except ValueError as e:
                return self._json(400, {'error': str(e)})
            if not worker.reserve():
                return self._json(503, {'error': 'busy'})
            job = worker.submit(request)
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


def serve(backend, token, host, port, timeout=TIMEOUT_S, default_steps=None):
    """A bound ThreadingHTTPServer (not yet serving) over a fresh worker for backend."""
    worker = Worker(backend)
    server = ThreadingHTTPServer((host, port), make_handler(worker, token, timeout, default_steps))
    server.daemon_threads = True
    server.worker = worker
    return server


def main():
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from text_encoder_mlx import IDLE_S
    p = argparse.ArgumentParser()
    p.add_argument('--token-file', required=True)
    p.add_argument('--backend', choices=('ardy', 'kimodo', 'both'), default=DEFAULT_BACKEND)
    p.add_argument('--host', default='127.0.0.1')
    p.add_argument('--port', type=int, default=48830)
    p.add_argument('--device', choices=('cuda', 'mps', 'cpu'), default='cuda')
    p.add_argument('--default-steps', type=int, default=None)
    p.add_argument('--half', choices=('fp16', 'none'), default='none')
    p.add_argument('--fast-sampler', choices=('on', 'off'), default='off')
    p.add_argument('--mmap-vocab', choices=('on', 'off'), default='off')
    p.add_argument('--warm-prompts')
    p.add_argument('--text-encoder', choices=('torch', 'llama', 'adapter'), default='torch')
    p.add_argument('--text-model')
    p.add_argument('--text-projection')
    p.add_argument('--text-idle-s', type=float, default=IDLE_S)
    p.add_argument('--embed-cache')
    p.add_argument('--llama-server')
    p.add_argument('--translate-model')
    p.add_argument('--lora')
    args = p.parse_args()
    if args.backend != 'kimodo' and (args.fast_sampler == 'on' or args.lora):
        p.error('--fast-sampler and --lora are kimodo only')
    if args.backend == 'kimodo' and args.text_encoder != 'torch':
        p.error('--backend kimodo has its own text encoder: --text-encoder llama and adapter are ardy only')
    if args.text_encoder == 'torch' and (args.text_model or args.text_projection or args.llama_server or args.embed_cache):
        p.error('--text-model, --text-projection, --llama-server and --embed-cache are for --text-encoder llama or adapter')
    text_encoder = args.text_encoder
    if text_encoder in ('llama', 'adapter') and not (args.text_model and args.text_projection):
        p.error(f'--text-encoder {text_encoder} needs --text-model and --text-projection')
    if text_encoder == 'llama' and not args.llama_server:
        p.error('--text-encoder llama needs --llama-server')
    if (text_encoder == 'adapter') != bool(args.translate_model):
        p.error('--translate-model is for, and needed by, --text-encoder adapter')
    if text_encoder != 'llama' and args.llama_server:
        p.error('--llama-server is for --text-encoder llama')
    if text_encoder != 'torch' and args.mmap_vocab == 'on':
        p.error('--mmap-vocab is for --text-encoder torch')
    if not math.isfinite(args.text_idle_s) or args.text_idle_s < 0:
        p.error('--text-idle-s must be 0 (never release) or more')
    if text_encoder != 'torch':  # these load on the first prompt, long after the service reports healthy
        needed = [args.text_model, args.text_projection] + (
            [Path(args.text_projection).parent / 'config.json', args.translate_model] if text_encoder == 'adapter' else [args.llama_server])
        missing = [str(f) for f in needed if not Path(f).exists()]
        if missing:
            sys.exit(f'motion text models missing: {", ".join(missing)}; run the motion setup (setup_mac.py or setup_windows.py) again')
    token = Path(args.token_file).read_text(encoding='utf-8').strip()
    if not token:
        sys.exit(f'empty token file: {args.token_file}')
    warm = json.loads(Path(args.warm_prompts).read_text(encoding='utf-8')) if args.warm_prompts else []
    embed_cache = args.embed_cache
    if embed_cache and args.text_model:  # one file per encoder: another quantization, projection or translator embeds differently
        embed_cache = Path(embed_cache)
        files = hashlib.sha256('\0'.join((text_encoder, args.text_projection, args.translate_model or '')).encode()).hexdigest()[:8]
        embed_cache = str(embed_cache.with_name(
            f'{embed_cache.stem}-{Path(args.text_model).name.removesuffix(".gguf")}-{files}{embed_cache.suffix}'))
    if args.backend != 'kimodo':
        if args.backend == 'both':
            from backend_both import BothBackend as Backend
        else:
            from backend_ardy import ArdyBackend as Backend
        backend = Backend(args.device, half=args.half, mmap_vocab=args.mmap_vocab == 'on', warm_prompts=warm,
                          text_encoder=text_encoder, text_model=args.text_model, text_projection=args.text_projection,
                          text_idle_s=args.text_idle_s, embed_cache=embed_cache, llama_server=args.llama_server,
                          translate_model=args.translate_model)
    else:
        from backend_kimodo import KimodoBackend
        backend = KimodoBackend(args.device, half=args.half, fast_sampler=args.fast_sampler == 'on',
                                mmap_vocab=args.mmap_vocab == 'on', warm_prompts=warm, lora=args.lora)
    default_steps = backend.default_steps if args.default_steps is None else args.default_steps
    if not backend.min_steps <= default_steps <= backend.max_steps:
        p.error(f'--default-steps must be in [{backend.min_steps}, {backend.max_steps}] for {backend.model_name}')
    server = serve(backend, token, args.host, args.port, default_steps=default_steps)
    print(f'listening on {args.host}:{args.port} backend {args.backend} model {backend.model_name} device {args.device} '
          f'default steps {default_steps} half {args.half} fast sampler {args.fast_sampler} '
          f'mmap vocab {args.mmap_vocab} warm prompts {len(warm)} lora {backend.lora}'
          + (f' text encoder {text_encoder}' if args.backend != 'kimodo' else ''), flush=True)
    server.serve_forever()


if __name__ == '__main__':
    main()
