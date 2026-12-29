#!/usr/bin/env python3
"""Motion service: keeps an ARDY (default), Kimodo or HY-Motion backend loaded and returns one generated SOMA-30 motion per request.

GET /v1/health, GET /v1/skeleton, POST /v1/generate (npz bytes, B=1), POST /v1/warm (202 at once, no body; the
text encoder loads on a thread). Every request needs `Authorization: Bearer <token>`.
Generations run one at a time on one worker thread; one more may wait, further requests get 503.
run_mac.sh and run_windows.bat start it.
"""
import argparse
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
from socketserver import TCPServer
from urllib.parse import urlsplit

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from text_encoder import IDLE_S, LazyTextEncoder  # noqa: E402

FPS = 30
MAX_PROMPT = 300
SECONDS = (1, 10)
WEIGHT = (0.0, 5.0)  # what text_weight and path_weight may be
TIMEOUT_S = 30.0
MAX_BODY = 1 << 16
CAPACITY = 2  # one running, one waiting
TEXT_FILES = ('config.json', 'encoder.json', 'tokenizer.json', 'model.safetensors')
HYMOTION_FILES = ('motion.ckpt', 'joints.bin', *(f'{part}/{name}' for part in ('qwen', 'clip') for name in ('tokenizer.json', 'model.safetensors')))
EFFECTOR_JOINTS = ('LeftHand', 'RightHand', 'LeftFoot', 'RightFoot', 'Hips')


class BadRequest(ValueError):
    pass


def _number(v, name, lo=-sys.float_info.max, hi=sys.float_info.max):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not lo <= v <= hi:
        raise BadRequest(f'{name} must be a number in [{lo:g}, {hi:g}]')
    return float(v)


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
    options = ('seed', 'steps', 'text_weight', 'path_weight', 'constraints')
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
    constraints = _object(body.get('constraints', {}), 'constraints', (), ('root', 'effectors'))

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
        if len(_list(key['pos'], f'{name}.pos')) != 3:
            raise BadRequest(f'{name}.pos must have 3 entries')
        effectors.append({'joint': key['joint'], 'frame': frame, 'pos': [_number(v, f'{name}.pos') for v in key['pos']]})
    if (root or effectors) and not backend.constraints:
        raise BadRequest(f'{backend.model_name} takes no constraints')
    return {'segments': [(prompt, ends[i+1]-ends[i]) for i, (prompt, _) in enumerate(asked)],
            'seed': _int(body['seed'], 'seed', 0, 2**32-1) if 'seed' in body else random.randrange(2**32),
            'steps': _int(body.get('steps', default_steps), 'steps', backend.min_steps, backend.max_steps),
            'weights': tuple(None if d is None else _number(body.get(k, d), k, *WEIGHT) for k, d in zip(('text_weight', 'path_weight'), backend.default_weights)),
            'root': root, 'effectors': effectors}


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


class Server(ThreadingHTTPServer):
    def server_bind(self):
        # HTTPServer's own asks the DNS for this address's name: half a minute on a Mac whose DNS does not answer.
        TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]


def serve(backend, token, host, port, default_steps):
    """A bound server, not yet serving, over backend."""
    expected, worker = f'Bearer {token}'.encode(), Worker()
    # The graphics card loads its code in its first run, which the first request would wait for. Without words, so the text
    # encoder stays closed, and not through submit, where it would take a request's place.
    worker.pool.submit(backend.generate, segments=[('', FPS)], seed=0, steps=backend.min_steps, weights=backend.default_weights,
                       root=[], effectors=[])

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
                health = {'ok': True, 'model': b.model_name, 'device': b.device, 'busy': worker.busy, 'lora': b.lora, 'text_encoder': b.text.status(),
                          'format': 'endfield-soma30-npz/v1',
                          'capabilities': {'effectors': list(EFFECTOR_JOINTS) if b.constraints else [], 'root': b.constraints, 'max_seconds': SECONDS[1], 'fps': FPS, 'segments': b.max_segments},
                          'parameters': {'steps': {'min': b.min_steps, 'max': b.max_steps, 'default': default_steps},
                                         **{k: {'min': WEIGHT[0], 'max': WEIGHT[1], 'default': d}
                                            for k, d in zip(('text_weight', 'path_weight'), b.default_weights) if d is not None}}}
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
                threading.Thread(target=backend.text.warm, name='text-warm', daemon=True).start()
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

    return Server((host, port), Handler)


def exit_with(parent):
    while os.getppid() == parent:
        time.sleep(1)
    os._exit(0)


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--token-file', required=True)
    p.add_argument('--backend', choices=('ardy', 'kimodo', 'both', 'hymotion', 'hymotion-lite'), default='ardy')
    p.add_argument('--host', default='127.0.0.1')
    p.add_argument('--port', type=int, default=48830)
    p.add_argument('--parent-pid', type=int, help='exit once this process, which started the service, has')
    p.add_argument('--device', choices=('cuda', 'mps', 'cpu'), default='cuda')
    p.add_argument('--default-steps', type=int)
    p.add_argument('--text-model', type=Path, help="the text encoder's directory; HY-Motion has its own")
    p.add_argument('--warm', action='store_true', help="the text encoder loads beside the motion model, not at the first prompt; not HY-Motion's")
    p.add_argument('--text-idle-s', type=float, default=IDLE_S, help='the encoder is released after so long unused; 0: never')
    kimodo = p.add_argument_group('kimodo')
    kimodo.add_argument('--lora', help='lora.pt from lora/train.py')
    p.add_argument('--hymotion', type=Path, help=f"HY-Motion's directory: {', '.join(HYMOTION_FILES)}")
    args = p.parse_args()
    token = Path(args.token_file).read_text(encoding='utf-8').strip()
    if not token:
        sys.exit(f'empty token file: {args.token_file}')
    if args.parent_pid is not None:
        threading.Thread(target=exit_with, args=(args.parent_pid,), daemon=True).start()
    # Without --warm it loads long after the service reports healthy.
    hymotion = args.backend.startswith('hymotion')
    folder, needed = (args.hymotion, HYMOTION_FILES) if hymotion else (args.text_model, TEXT_FILES)
    if folder is None:
        p.error(f"--backend {args.backend} needs {'--hymotion' if hymotion else '--text-model'}")
    missing = [str(folder / name) for name in needed if not (folder / name).exists()]
    if missing:
        sys.exit(f'model files missing: {", ".join(missing)}; run the motion setup (setup_mac.py or setup_windows.py) again')
    text = LazyTextEncoder(folder, args.device, args.text_idle_s)
    if args.warm and not hymotion:
        threading.Thread(target=text.warm, name='text-warm', daemon=True).start()
    if hymotion:
        from backend_hymotion import HyMotionBackend
        backend = HyMotionBackend(args.backend, folder, args.device, text)
    elif args.backend == 'kimodo':
        from backend_kimodo import KimodoBackend
        backend = KimodoBackend(args.device, text, lora=args.lora)
    elif args.backend == 'both':
        from backend_both import BothBackend
        backend = BothBackend(args.device, text)
    else:
        from backend_ardy import ArdyBackend
        backend = ArdyBackend(args.device, text)
    server = serve(backend, token, args.host, args.port, args.default_steps or backend.default_steps)
    print(f'listening on {args.host}:{server.server_address[1]} model {backend.model_name} device {args.device}', flush=True)
    server.serve_forever()


if __name__ == '__main__':
    main()
