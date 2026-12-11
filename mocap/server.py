#!/usr/bin/env python3
"""External video motion-capture HTTP service for Agentic Complex.

Endpoints (all require Authorization: Bearer <token>):
- GET /v1/health
- POST /v1/analyze (raw video bytes + query params, OR JSON {video_b64, engine, include_hands, include_face, max_seconds, fps})
"""
import argparse
import base64
import binascii
import hmac
import json
import math
import os
import queue
import sys
import tempfile
import threading
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # the repository root, for `python3 -I mocap/server.py`
from mocap.backend_gemx_fah import GemxFahBackend  # noqa: E402
from mocap.backend_instant import InstantHmrBackend  # noqa: E402
from mocap.backend_mock import MockMocapBackend  # noqa: E402
from mocap.sequence import MAX_SECONDS, SCHEMA  # noqa: E402

FPS_DEFAULT = 30
MAX_BODY = 256 * 1024 * 1024  # 256 MiB max video upload
CAPACITY = 2  # 1 running + 1 waiting
FRAME_TIMEOUT_S = 15.0
ANALYZE_TIMEOUT_S = 180.0
ENGINES = ('auto', 'instant', 'gemx_fah', 'mock')
ALLOWED_EXTS = {'.mp4', '.mov', '.webm', '.mkv', '.avi'}


class BadRequest(ValueError):
    pass


def _parse_bool(v, default):
    if v is None:
        return default
    if isinstance(v, bool):
        return v
    if isinstance(v, str):
        low = v.strip().lower()
        if low in ('1', 'true', 'yes', 'on'):
            return True
        if low in ('0', 'false', 'no', 'off'):
            return False
    raise BadRequest('boolean expected')


def _parse_seconds(v, default=15.0):
    if v is None:
        return default
    if isinstance(v, bool):
        raise BadRequest('max_seconds must be a number')
    try:
        val = float(v)
    except (TypeError, ValueError) as exc:
        raise BadRequest('max_seconds must be a finite number') from exc
    if not math.isfinite(val) or not 0.5 <= val <= MAX_SECONDS:
        raise BadRequest(f'max_seconds must be in [0.5, {MAX_SECONDS}]')
    return val


def _parse_ext(v):
    if not v:
        return '.mp4'
    ext = ('.' + v.lstrip('.')).lower()
    if ext not in ALLOWED_EXTS:
        raise BadRequest(f'unsupported video ext: {ext}')
    return ext


def _has_cuda():
    # GEM-X's SOMA runtime (sparse CSR, Warp kernels) has no Metal path, and on CPU it is far slower than InstantHMR.
    try:
        import torch
    except ImportError:
        return False
    return torch.cuda.is_available()


class BackendRouter:
    """Routes analyze calls across configured real backends (instant, gemx_fah) and optional mock."""

    def __init__(self, *, mode='auto', weights_dir=None, aux_weights_dir=None, instanthmr_dir=None, gemx_repo=None, fah_repo=None,
                 face_task=None, face_controls=None, device='auto'):
        self.mode = mode
        self.backends = {}
        wdir = Path(weights_dir) if weights_dir else Path('.')
        if mode == 'mock':
            self.backends['mock'] = MockMocapBackend()
            self.default_backend = 'mock'
            return

        if mode in ('auto', 'instant'):
            inst = InstantHmrBackend(
                weights_dir=wdir,
                aux_weights_dir=aux_weights_dir,
                instanthmr_dir=instanthmr_dir,
                fah_repo=fah_repo,
                face_task=face_task,
                face_controls=face_controls,
                device=device,
            )
            if inst.weights_ready or mode == 'instant':
                self.backends['instant'] = inst

        if mode in ('auto', 'gemx_fah'):
            gx = GemxFahBackend(
                weights_dir=wdir,
                gemx_repo=gemx_repo,
                fah_repo=fah_repo,
                face_task=face_task,
                face_controls=face_controls,
                device='cuda' if device == 'auto' else device,
            )
            if gx.weights_ready or mode == 'gemx_fah':
                self.backends['gemx_fah'] = gx

        if not self.backends:  # no weights: health says so instead of serving made-up motion
            self.backends['instant'] = inst

        if mode != 'auto' and mode in self.backends:
            self.default_backend = mode
        elif 'gemx_fah' in self.backends and self.backends['gemx_fah'].weights_ready and _has_cuda():
            self.default_backend = 'gemx_fah'
        elif 'instant' in self.backends and self.backends['instant'].weights_ready:
            self.default_backend = 'instant'
        else:
            self.default_backend = next(iter(self.backends))

    def pick(self, requested):
        if requested in (None, '', 'auto'):
            return self.backends[self.default_backend]
        if requested in self.backends:
            return self.backends[requested]
        raise BadRequest(f'engine_unavailable:{requested}')

    def health(self):
        active = self.backends[self.default_backend]
        return {
            'ok': bool(active.weights_ready),
            **({} if active.weights_ready else {'reason': 'weights_missing'}),
            'schema': SCHEMA,
            'backend': active.name,
            'available_backends': list(self.backends.keys()),
            'device': active.device,
            'weights_ready': bool(active.weights_ready),
            'face_ready': bool(active.face_ready),
            'hands_ready': bool(active.hands_ready),
        }


class Job:
    def __init__(self, fn):
        self.fn = fn
        self.done = threading.Event()
        self.result = None
        self.error = None
        self.cancelled = False


class Worker:
    """Runs mocap inference one job at a time with bounded queue capacity."""

    def __init__(self, router):
        self.router = router
        self.lock = threading.Lock()
        self.inflight = 0
        self.jobs = queue.SimpleQueue()
        threading.Thread(target=self._run, name='mocap-worker', daemon=True).start()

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

    def submit(self, fn):
        job = Job(fn)
        self.jobs.put(job)
        return job

    def _run(self):
        while True:
            job = self.jobs.get()
            try:
                if not job.cancelled:
                    job.result = job.fn()
            except Exception as exc:
                job.error = exc
                if not isinstance(exc, ValueError):
                    traceback.print_exc()
            finally:
                self.release()
                job.done.set()


def make_handler(worker, token):
    expected = f'Bearer {token}'.encode('utf-8')

    class Handler(BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'

        def log_message(self, format, *args):
            pass

        def _send(self, status, body, content_type='application/json', headers=()):
            self.send_response(status)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(body)))
            for k, v in headers:
                self.send_header(k, str(v))
            self.end_headers()
            self.wfile.write(body)

        def _json(self, status, obj):
            self._send(status, json.dumps(obj).encode('utf-8'))

        def _authorized(self):
            auth = self.headers.get('Authorization', '').encode('utf-8')
            if hmac.compare_digest(auth, expected):
                return True
            self._json(401, {'error': 'unauthorized'})
            return False

        def do_GET(self):
            if not self._authorized():
                return
            if urlsplit(self.path).path == '/v1/health':
                payload = worker.router.health()
                payload['busy'] = worker.busy
                self._json(200, payload)
                return
            self._json(404, {'error': 'not_found'})

        def _read_body(self, limit):
            try:
                length = int(self.headers.get('Content-Length', '0'))
            except ValueError:
                self._json(400, {'error': 'invalid_content_length'})
                return None
            if length <= 0 or length > limit:
                self._json(400 if length <= 0 else 413, {'error': 'invalid_body_size'})
                return None
            raw = self.rfile.read(length)
            if len(raw) != length:
                self._json(400, {'error': 'truncated_body'})
                return None
            return raw

        def _handle_frame(self, parsed):
            raw = self._read_body(4 * 1024 * 1024)
            if raw is None:
                return
            qs = parse_qs(parsed.query)
            try:
                engine = qs.get('engine', ['auto'])[0]
                include_hands = _parse_bool(qs.get('hands', [None])[0], True)
                include_face = _parse_bool(qs.get('face', [None])[0], True)
                stream_id = (qs.get('stream', ['default'])[0] or 'default')[:64]
                dt_raw = qs.get('dt', [None])[0]
                dt = 1.0 / 24.0 if dt_raw is None else float(dt_raw)
                if not math.isfinite(dt):
                    raise BadRequest('dt must be a finite number')
                dt = min(max(dt, 1.0 / 60.0), 0.25)
                if engine not in ENGINES:
                    raise BadRequest(f'unknown engine: {engine}')
                backend = worker.router.pick(engine)
                if not hasattr(backend, 'step_frame'):
                    raise BadRequest(f'streaming_unsupported:{backend.name}')
            except (ValueError, BadRequest) as exc:
                self._json(400, {'error': str(exc)})
                return

            if not worker.reserve():
                self._json(503, {'error': 'busy'})
                return

            def run():
                if backend.name == 'mock':
                    img = raw
                else:
                    import cv2
                    import numpy as np
                    arr = np.frombuffer(raw, dtype=np.uint8)
                    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
                    if img is None:
                        raise ValueError('invalid_image')
                return backend.step_frame(img, stream_id=stream_id, include_hands=include_hands, include_face=include_face, dt=dt)

            job = worker.submit(run)
            if not job.done.wait(timeout=FRAME_TIMEOUT_S):
                job.cancelled = True
                self._json(504, {'error': 'timeout'})
                return
            if job.error is not None:
                code = 400 if isinstance(job.error, ValueError) else 500
                self._json(code, {'error': str(job.error)})
                return
            self._json(200, job.result)

        def _handle_stream_reset(self):
            raw = self._read_body(4096)
            if raw is None:
                return
            try:
                doc = json.loads(raw.decode('utf-8'))
                if not isinstance(doc, dict):
                    raise BadRequest('body must be a JSON object')
                stream_id = str(doc.get('stream_id', 'default'))[:64]
            except (UnicodeDecodeError, json.JSONDecodeError, BadRequest) as exc:
                self._json(400, {'error': str(exc)})
                return
            for b in worker.router.backends.values():
                if hasattr(b, 'reset_stream'):
                    b.reset_stream(stream_id)
            self._json(200, {'ok': True, 'stream_id': stream_id})

        def do_POST(self):
            if not self._authorized():
                return
            parsed = urlsplit(self.path)
            if parsed.path == '/v1/frame':
                self._handle_frame(parsed)
                return
            if parsed.path == '/v1/stream/reset':
                self._handle_stream_reset()
                return
            if parsed.path != '/v1/analyze':
                self._json(404, {'error': 'not_found'})
                return
            raw = self._read_body(MAX_BODY)
            if raw is None:
                return

            qs = parse_qs(parsed.query)
            ctype = self.headers.get('Content-Type', '').split(';', 1)[0].strip().lower()
            try:
                if ctype == 'application/json':
                    doc = json.loads(raw.decode('utf-8'))
                    if not isinstance(doc, dict) or not isinstance(doc.get('video_b64'), str):
                        raise BadRequest('video_b64 required')
                    try:
                        video_bytes = base64.b64decode(doc['video_b64'], validate=True)
                    except (binascii.Error, ValueError) as exc:
                        raise BadRequest('invalid video_b64') from exc
                    engine = doc.get('engine', 'auto')
                    include_hands = _parse_bool(doc.get('include_hands'), True)
                    include_face = _parse_bool(doc.get('include_face'), True)
                    max_seconds = _parse_seconds(doc.get('max_seconds'), 15.0)
                    ext = _parse_ext(doc.get('ext', '.mp4'))
                else:
                    video_bytes = raw
                    engine = qs.get('engine', ['auto'])[0]
                    include_hands = _parse_bool(qs.get('hands', [None])[0], True)
                    include_face = _parse_bool(qs.get('face', [None])[0], True)
                    max_seconds = _parse_seconds(qs.get('max_seconds', [None])[0], 15.0)
                    ext = _parse_ext(qs.get('ext', ['.mp4'])[0])
                if engine not in ENGINES:
                    raise BadRequest(f'unknown engine: {engine}')
                backend = worker.router.pick(engine)
            except (UnicodeDecodeError, json.JSONDecodeError, BadRequest) as exc:
                self._json(400, {'error': str(exc)})
                return

            if not worker.reserve():
                self._json(503, {'error': 'busy'})
                return

            def run():
                # Closed before the backend opens it by name: Windows refuses a second open of an open temporary file.
                tmp = tempfile.NamedTemporaryFile(suffix=ext, delete=False)
                try:
                    with tmp:
                        tmp.write(video_bytes)
                    return backend.analyze(
                        Path(tmp.name),
                        include_hands=include_hands,
                        include_face=include_face,
                        max_seconds=max_seconds,
                        fps=FPS_DEFAULT,
                    )
                finally:
                    Path(tmp.name).unlink(missing_ok=True)

            job = worker.submit(run)
            if not job.done.wait(timeout=ANALYZE_TIMEOUT_S):
                job.cancelled = True
                self._json(504, {'error': 'timeout'})
                return
            if job.error is not None:
                code = 400 if isinstance(job.error, ValueError) else 500
                self._json(code, {'error': str(job.error)})
                return
            res = job.result
            self._send(
                200,
                res['npz'],
                content_type='application/x-npz',
                headers=(
                    ('X-Mocap-Engine', res['engine']),
                    ('X-Mocap-Frames', res['frames']),
                    ('X-Mocap-Face-Frames', res['face_frames']),
                    ('X-Mocap-Analyze-Ms', res['analyze_ms']),
                ),
            )

    return Handler


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--token-file', type=Path, required=True)
    p.add_argument('--host', default='127.0.0.1')
    p.add_argument('--port', type=int, default=48840)
    p.add_argument('--backend', choices=ENGINES, default='auto')
    p.add_argument('--device', choices=('auto', 'coreml', 'cuda', 'cpu'), default='auto')
    p.add_argument('--weights-dir', type=Path, default=os.environ.get('AAC_MOCAP_WEIGHTS_DIR'))
    p.add_argument('--aux-weights-dir', type=Path, default=os.environ.get('AAC_MOCAP_AUX_WEIGHTS_DIR'))
    p.add_argument('--instanthmr-dir', type=Path, default=os.environ.get('AAC_INSTANTHMR_DIR'))
    p.add_argument('--gemx-repo', type=Path, default=os.environ.get('AAC_GEMX_REPO'))
    p.add_argument('--fah-repo', type=Path, default=os.environ.get('AAC_FAH_REPO'))
    p.add_argument('--face-task', type=Path, default=os.environ.get('AAC_FACE_TASK'))
    p.add_argument('--face-controls', type=Path, default=None)
    args = p.parse_args(argv)

    token = args.token_file.read_text(encoding='utf-8').strip()
    if not token:
        print('empty token file', file=sys.stderr)
        return 2

    router = BackendRouter(
        mode=args.backend,
        weights_dir=args.weights_dir,
        aux_weights_dir=args.aux_weights_dir,
        instanthmr_dir=args.instanthmr_dir,
        gemx_repo=args.gemx_repo,
        fah_repo=args.fah_repo,
        face_task=args.face_task,
        face_controls=args.face_controls,
        device=args.device,
    )
    worker = Worker(router)
    srv = ThreadingHTTPServer((args.host, args.port), make_handler(worker, token))
    print(f'mocap service listening on http://{args.host}:{srv.server_address[1]} backend={router.default_backend}', flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
