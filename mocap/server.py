#!/usr/bin/env python3
"""External video motion-capture HTTP service for Agentic Complex.

Endpoints (all require Authorization: Bearer <token> when started with --token-file; without it none is checked; a request with
Origin, or one naming a Host other than loopback to a service listening on loopback, gets 403):
- GET /v1/health
- POST /v1/analyze (raw video bytes + query params engine, hands, face, max_seconds, ext)
- GET /v1/stream (WebSocket, query param engine): live frames, one at a time. The client sends a frame as a binary message,
  HEAD then the JPEG, and the next once this one is answered; the text message {"hands": bool, "face": bool} sets the
  options of the frames after it. A frame is answered with its pose, or with {"status", "error"}, after which the service
  closes the stream. Closing it drops the stream's tracking state.
"""
import argparse
import contextlib
import hmac
import ipaddress
import json
import math
import os
import queue
import secrets
import signal
import socket
import stat
import struct
import sys
import tempfile
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from websockets.exceptions import ConnectionClosed, InvalidHandshake
from websockets.server import ServerProtocol
from websockets.sync.server import ServerConnection

try:
    import fcntl
except ImportError:  # Windows
    fcntl = None

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # the repository root, for `python3 -I mocap/server.py`
from mocap.backend_gemx_fah import GemxFahBackend  # noqa: E402
from mocap.backend_instant import InstantHmrBackend  # noqa: E402
from mocap.backend_mock import MockMocapBackend  # noqa: E402
from mocap.sequence import MAX_SECONDS, SCHEMA  # noqa: E402

FPS_DEFAULT = 30
MAX_BODY = 256 * 1024 * 1024  # 256 MiB max video upload
MAX_FRAME = 4 * 1024 * 1024
HEAD = struct.Struct('<5d')  # before a live frame's JPEG: dt, then left, top, right and bottom of the part it shows, in fractions
CAPACITY = 2  # 1 running + 1 waiting
# Below agentd's LIVE_TIMEOUT and ANALYZE_TIMEOUT (agent/agentd/mocap/service.py), so agentd receives the 504.
FRAME_TIMEOUT_S = 8.0
ANALYZE_TIMEOUT_S = 110.0
ENGINES = ('auto', 'instant', 'gemx_fah', 'mock')
ALLOWED_EXTS = {'.mp4', '.mov', '.webm', '.mkv', '.avi'}
MAX_PIXELS = 3840 * 2160
UPLOAD_PREFIX = 'mocap-upload-'  # of each run's folder for its upload copies in the temporary directory
UPLOAD_LOCK = 'lock'  # in a run's folder, held by the run while it serves
UPLOAD_MARK = 'owner'  # in a run's folder, written with UPLOAD_OWNER once the lock is in place
UPLOAD_OWNER = b'mocap service upload folder\n'


def _ours(entry):
    """Whether entry, in a run's folder, is a file a run writes there."""
    name = entry.name
    return entry.is_file(follow_symlinks=False) and (
        name in (UPLOAD_LOCK, UPLOAD_MARK) or name.startswith(UPLOAD_PREFIX) and os.path.splitext(name)[1] in ALLOWED_EXTS)


# Where the system can, a folder is checked and emptied through one descriptor opened without following a link, so a
# link or another folder put at its name between the check and the removal is not touched.
_BY_FD = {os.open, os.unlink} <= os.supports_dir_fd and os.scandir in os.supports_fd


def _open_folder(path):
    """A handle on path when it is a real folder, not a link or junction; raises OSError otherwise."""
    if _BY_FD:
        return os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    st = os.lstat(path)
    if not stat.S_ISDIR(st.st_mode) or getattr(st, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise NotADirectoryError(path)
    return os.fspath(path)


def _close_folder(folder):
    if isinstance(folder, int):
        os.close(folder)


def _in(folder, name):
    return (name, {'dir_fd': folder}) if isinstance(folder, int) else (os.path.join(folder, name), {})


def _open_in(folder, name):
    path, kw = _in(folder, name)
    return open(os.open(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
                        | getattr(os, 'O_BINARY', 0), **kw), 'rb')


def _unlink_in(folder, name):
    path, kw = _in(folder, name)
    os.unlink(path, **kw)


def _list(folder):
    with os.scandir(folder) as entries:
        return list(entries)


def _abandoned(folder):
    """Whether folder, a handle on a folder named with UPLOAD_PREFIX, is a run's folder that no running service holds and
    that holds only files a run writes; raises OSError when that cannot be told."""
    if not all(map(_ours, _list(folder))):
        return False
    with _open_in(folder, UPLOAD_MARK) as f:
        if f.read(len(UPLOAD_OWNER) + 1) != UPLOAD_OWNER:
            return False
    if fcntl is None:  # Windows refuses to delete a file a running service holds open
        _unlink_in(folder, UPLOAD_LOCK)
        return True
    with _open_in(folder, UPLOAD_LOCK) as f:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return False
    return True


def _drop_copies(folder):
    """Unlinks the upload copies in folder that can be; the lock and the mark stay."""
    for entry in _list(folder):
        if _ours(entry) and entry.name not in (UPLOAD_LOCK, UPLOAD_MARK):
            with contextlib.suppress(OSError):  # an open copy, on Windows
                _unlink_in(folder, entry.name)


def _drop_rest(path, folder):
    """When folder at path holds no more than the lock and the mark, unlinks them, the mark last, and then the folder."""
    rest = _list(folder)
    if not all(map(_ours, rest)) or not {entry.name for entry in rest} <= {UPLOAD_LOCK, UPLOAD_MARK}:
        return
    for name in sorted((entry.name for entry in rest), key=lambda name: name == UPLOAD_MARK):
        _unlink_in(folder, name)
    if isinstance(folder, int) and not os.path.samestat(os.lstat(path), os.fstat(folder)):
        return  # another folder took its name
    os.rmdir(path)


def _drop_abandoned_uploads(root):
    """Removes the folders under root that runs killed or cut off mid-analysis left; another service may share root."""
    for path in Path(root).glob(f'{UPLOAD_PREFIX}*'):
        with contextlib.suppress(OSError):
            folder = _open_folder(path)
            try:
                if _abandoned(folder):
                    _drop_copies(folder)
                    _drop_rest(path, folder)
            finally:
                _close_folder(folder)


def _open_upload_folder(root):
    """Makes this run's folder for upload copies under root; returns it and its lock, held until the run ends."""
    folder = tempfile.mkdtemp(prefix=UPLOAD_PREFIX, dir=root)
    if fcntl is None:
        lock = open(os.path.join(folder, UPLOAD_LOCK), 'xb')
    else:  # locked before it takes its name, so no start finds it unlocked
        fd, name = tempfile.mkstemp(dir=folder)
        lock = os.fdopen(fd, 'wb')
        fcntl.flock(lock, fcntl.LOCK_EX)
        os.replace(name, os.path.join(folder, UPLOAD_LOCK))
    Path(folder, UPLOAD_MARK).write_bytes(UPLOAD_OWNER)
    return folder, lock


def _drop_own_uploads(path, lock):
    """On Windows, which refuses to delete an open file, a copy the backend still has open stays, with the lock and the
    mark, for the next start to remove."""
    try:
        with contextlib.suppress(OSError):
            folder = _open_folder(path)
            try:
                _drop_copies(folder)
                lock.close()
                _drop_rest(path, folder)
            finally:
                _close_folder(folder)
    finally:
        lock.close()


def _loopback(host):
    if host.lower() == 'localhost':
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


class BadRequest(ValueError):
    pass


def _parse_bool(v, default):
    if v is None:
        return default
    low = v.strip().lower()
    if low in ('1', 'true', 'yes', 'on'):
        return True
    if low in ('0', 'false', 'no', 'off'):
        return False
    raise BadRequest('boolean expected')


def _parse_seconds(v, default=15.0):
    if v is None:
        return default
    try:
        val = float(v)
    except ValueError as exc:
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
                 face_task=None, device='auto'):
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

    def pick_stream(self, requested):
        """pick for live frames: auto takes the first backend that streams, the default one first."""
        if requested in (None, '', 'auto'):
            for backend in (self.backends[self.default_backend], *self.backends.values()):
                if hasattr(backend, 'step_frame'):
                    return backend
        return self.pick(requested)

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
    def __init__(self, fn, reserved):
        self.fn = fn
        self.reserved = reserved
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

    def submit(self, fn, reserved=True):
        """reserved=False for a job that holds no slot, which reserve() then did not count."""
        job = Job(fn, reserved)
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
                job.fn = None
                if job.reserved:
                    self.release()
                job.done.set()
                del job


def run_job(worker, fn, timeout):
    """(200, fn's result) from the worker, else (503, 504, 400 or 500, {'error': reason})."""
    if not worker.reserve():
        return 503, {'error': 'busy'}
    job = worker.submit(fn)
    if not job.done.wait(timeout=timeout):
        job.cancelled = True
        return 504, {'error': 'timeout'}
    if job.error is not None:
        return 400 if isinstance(job.error, ValueError) else 500, {'error': str(job.error)}
    return 200, job.result


def _websocket(handler):
    """The WebSocket of the GET that BaseHTTPRequestHandler has read off its socket; the request is given to it again."""
    sock = handler.connection
    sock.settimeout(None)
    sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, True)
    protocol = ServerProtocol(max_size=MAX_FRAME)
    head = f'{handler.requestline}\r\n' + ''.join(f'{k}: {v}\r\n' for k, v in handler.headers.items()) + '\r\n'
    protocol.receive_data(head.encode('latin-1'))
    if protocol.handshake_exc is not None:  # else handshake() would wait for a request that never comes
        handler._json(400, {'error': 'invalid_handshake'})
        raise protocol.handshake_exc
    ws = ServerConnection(sock, protocol, close_timeout=2)
    with ws.protocol_mutex:
        for event in protocol.events_received():
            ws.process_event(event)
    ws.handshake()
    ws.start_keepalive()
    return ws


def _decode(backend, jpeg):
    if backend.name == 'mock':
        return jpeg
    import cv2
    import numpy as np
    img = cv2.imdecode(np.frombuffer(jpeg, dtype=np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError('invalid_image')
    if img.shape[0] * img.shape[1] > MAX_PIXELS:
        raise ValueError('image_too_large')
    return img


def _answer_frames(ws, worker, backend, stream):
    hands = face = True
    timeout = ANALYZE_TIMEOUT_S  # of the first frame, which may find the models not loaded: over a minute once on a Mac
    for message in ws:
        try:
            if isinstance(message, str):
                options = json.loads(message)
                hands, face = options['hands'], options['face']
                if not (isinstance(hands, bool) and isinstance(face, bool)):
                    raise ValueError('hands and face take booleans')
                continue
            if len(message) <= HEAD.size:
                raise ValueError('no image')
            dt, *region = HEAD.unpack_from(message)
            left, top, right, bottom = region
            if not (math.isfinite(dt) and 0 <= left < right <= 1 and 0 <= top < bottom <= 1):
                raise ValueError('dt or region')
        except (ValueError, KeyError, TypeError, struct.error) as exc:
            ws.close(1007, type(exc).__name__)
            return
        dt = min(max(dt, 1.0 / 60.0), 0.25)
        status, result = run_job(worker, lambda: backend.step_frame(
            _decode(backend, message[HEAD.size:]), stream_id=stream, include_hands=hands, include_face=face, dt=dt, region=region), timeout)
        timeout = FRAME_TIMEOUT_S
        ws.send(json.dumps(result if status == 200 else {'status': status, **result}))
        if status != 200:
            return


def make_handler(worker, token, uploads=None):
    """uploads: the folder for upload copies, else the temporary directory."""
    expected = f'Bearer {token}'.encode('utf-8') if token else None

    class Handler(BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'
        timeout = 30

        def log_message(self, format, *args):
            pass

        def _send(self, status, body, content_type='application/json', headers=()):
            self.send_response(status)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(body)))
            if status >= 400:  # a refused request's unread body would parse as the next request on this connection
                self.close_connection = True
                self.send_header('Connection', 'close')
            for k, v in headers:
                self.send_header(k, str(v))
            self.end_headers()
            self.wfile.write(body)

        def _json(self, status, obj):
            self._send(status, json.dumps(obj).encode('utf-8'))

        def _authorized(self):
            if not self._from_program():
                return False
            auth = self.headers.get('Authorization', '').encode('utf-8')
            if expected is None or hmac.compare_digest(auth, expected):
                return True
            self._json(401, {'error': 'unauthorized'})
            return False

        def _from_program(self):
            """False, answered 403, for a request a web page made: browsers send Origin, and a page that rebound its own
            name to this address sends that name as Host. A service listening beyond loopback is reached by other names."""
            host = self.headers.get('Host', '')
            name = host[1:].partition(']')[0] if host.startswith('[') else host.partition(':')[0]
            if self.headers.get('Origin') is None and (_loopback(name) or not _loopback(self.server.server_address[0])):
                return True
            self._json(403, {'error': 'forbidden'})
            return False

        def do_GET(self):
            if not self._authorized():
                return
            if urlsplit(self.path).path == '/v1/health':
                payload = worker.router.health()
                payload['busy'] = worker.busy
                self._json(200, payload)
                return
            if urlsplit(self.path).path == '/v1/stream':
                self._handle_stream(urlsplit(self.path))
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

        def _handle_stream(self, parsed):
            try:
                backend = worker.router.pick_stream(parse_qs(parsed.query).get('engine', ['auto'])[0])
                if not hasattr(backend, 'step_frame'):
                    raise BadRequest(f'streaming_unsupported:{backend.name}')
            except BadRequest as exc:
                self._json(400, {'error': str(exc)})
                return
            self.close_connection = True
            stream = secrets.token_hex(8)
            opened = False
            try:
                with _websocket(self) as ws:
                    opened = True
                    _answer_frames(ws, worker, backend, stream)
            except (InvalidHandshake, ConnectionClosed):
                pass  # not a WebSocket request, which has its answer, or the client is gone
            finally:  # the backends' stream dicts are only touched on the worker
                if opened:
                    worker.submit(lambda: backend.reset_stream(stream_id=stream), reserved=False)

        def do_POST(self):
            if not self._authorized():
                return
            parsed = urlsplit(self.path)
            if parsed.path != '/v1/analyze':
                self._json(404, {'error': 'not_found'})
                return
            raw = self._read_body(MAX_BODY)
            if raw is None:
                return

            qs = parse_qs(parsed.query)
            try:
                engine = qs.get('engine', ['auto'])[0]
                include_hands = _parse_bool(qs.get('hands', [None])[0], True)
                include_face = _parse_bool(qs.get('face', [None])[0], True)
                max_seconds = _parse_seconds(qs.get('max_seconds', [None])[0], 15.0)
                ext = _parse_ext(qs.get('ext', ['.mp4'])[0])
                backend = worker.router.pick(engine)
            except BadRequest as exc:
                self._json(400, {'error': str(exc)})
                return

            def run():
                # Closed before the backend opens it by name: Windows refuses a second open of an open temporary file.
                tmp = tempfile.NamedTemporaryFile(prefix=UPLOAD_PREFIX, suffix=ext, delete=False, dir=uploads)
                try:
                    with tmp:
                        tmp.write(raw)
                    return backend.analyze(
                        Path(tmp.name),
                        include_hands=include_hands,
                        include_face=include_face,
                        max_seconds=max_seconds,
                        fps=FPS_DEFAULT,
                    )
                finally:
                    Path(tmp.name).unlink(missing_ok=True)

            status, res = run_job(worker, run, ANALYZE_TIMEOUT_S)
            if status != 200:
                self._json(status, res)
                return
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


class Server(ThreadingHTTPServer):
    def server_bind(self):
        # Windows lets another process bind a port taken with SO_REUSEADDR and take its connections; exclusive use refuses it.
        exclusive = getattr(socket, 'SO_EXCLUSIVEADDRUSE', None)
        if exclusive is not None:
            self.allow_reuse_address = False
            self.socket.setsockopt(socket.SOL_SOCKET, exclusive, 1)
        super().server_bind()


def _stop(signum, frame):
    raise KeyboardInterrupt


def exit_with(parent, uploads):
    while os.getppid() == parent:
        time.sleep(1)
    _drop_own_uploads(*uploads)
    os._exit(0)


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--token-file', type=Path)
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
    p.add_argument('--parent-pid', type=int, help='exit once this process, which started the service, has')
    args = p.parse_args(argv)

    token = None
    if args.token_file is not None:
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
        device=args.device,
    )
    worker = Worker(router)
    _drop_abandoned_uploads(tempfile.gettempdir())
    folder, lock = _open_upload_folder(tempfile.gettempdir())
    if args.parent_pid is not None:
        threading.Thread(target=exit_with, args=(args.parent_pid, (folder, lock)), daemon=True).start()
    srv = Server((args.host, args.port), make_handler(worker, token, folder))
    print(f'mocap service listening on http://{args.host}:{srv.server_address[1]} backend={router.default_backend}', flush=True)
    previous = signal.signal(signal.SIGTERM, _stop)  # a stop request, so the finally below removes the uploads
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
        _drop_own_uploads(folder, lock)
        signal.signal(signal.SIGTERM, previous)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
