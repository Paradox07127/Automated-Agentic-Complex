#!/usr/bin/env python3
"""External video motion-capture HTTP service for Agentic Complex.

Endpoints (all require Authorization: Bearer <token> when started with --token-file; without it none is checked; a request with
Origin, or one naming a Host other than loopback to a service listening on loopback, gets 403):
- GET /v1/health
- POST /v1/analyze (raw video bytes + query params engine, hands, face, max_seconds, ext)
- GET /v1/stream (WebSocket, query param engine): live frames, one at a time. The client sends a frame as a binary message,
  HEAD then the JPEG, and the next once this one is answered; the text message {"face": bool} sets the option of the
  frames after it. A frame is answered with its pose, or with {"status", "error"}, after which the service closes the
  stream. Each stream tracks on its own.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor, wait
import hmac
import ipaddress
import json
import math
import os
import signal
import socket
import struct
import sys
import tempfile
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit

from websockets.exceptions import ConnectionClosed, InvalidHandshake
from websockets.server import ServerProtocol
from websockets.sync.server import ServerConnection

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # the repository root, for `python3 -I mocap/server.py`
from mocap.backend_gemx_fah import GemxFahBackend  # noqa: E402
from mocap.backend_instant import InstantHmrBackend  # noqa: E402
from mocap.sequence import MAX_SECONDS, SCHEMA  # noqa: E402

MAX_BODY = 256 * 1024 * 1024
MAX_FRAME = 4 * 1024 * 1024
HEAD = struct.Struct('<5d')  # before a live frame's JPEG: dt, then left, top, right and bottom of the part it shows, in fractions
CAPACITY = 2  # 1 running + 1 waiting
# Below agentd's LIVE_TIMEOUT and ANALYZE_TIMEOUT (agent/agentd/mocap/service.py), so agentd receives the 504.
FRAME_TIMEOUT_S = 8.0
ANALYZE_TIMEOUT_S = 110.0
ALLOWED_EXTS = {'.mp4', '.mov', '.webm', '.mkv', '.avi'}
MAX_PIXELS = 3840 * 2160


def _loopback(host):
    if host.lower() == 'localhost':
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def load_backends(mode, weights_dir, instanthmr_dir=None, gemx_repo=None, fah_repo=None, device='auto'):
    """{name: backend}, the one the engine auto means first."""
    backends = []
    if mode != 'instant':
        backends.append(GemxFahBackend(weights_dir=weights_dir, gemx_repo=gemx_repo, fah_repo=fah_repo,
                                       device='cuda' if device == 'auto' else device))
    if mode != 'gemx_fah':
        backends.append(InstantHmrBackend(weights_dir=weights_dir, instanthmr_dir=instanthmr_dir, fah_repo=fah_repo, device=device))
    if mode == 'auto':
        backends = [b for b in backends if b.weights_ready] or backends[-1:]  # no weights: health says so
    if len(backends) == 2:
        import torch
        if not torch.cuda.is_available():  # GEM-X has no Metal path, and on CPU it is far slower than InstantHMR
            backends.reverse()
    return {b.name: b for b in backends}


def _pick(backends, engine, streams=False):
    for backend in backends.values():
        if engine in ('auto', backend.name) and (not streams or hasattr(backend, 'step_frame')):
            return backend
    raise ValueError(f'engine_unavailable:{engine}')


def _parse_bool(v):
    low = v.strip().lower()
    if low not in ('1', 'true', 'yes', 'on', '0', 'false', 'no', 'off'):
        raise ValueError('boolean expected')
    return low in ('1', 'true', 'yes', 'on')


class Worker:
    """Runs one job at a time and holds at most CAPACITY."""

    def __init__(self):
        self.lock = threading.Lock()
        self.pool = ThreadPoolExecutor(1, 'mocap-worker')
        self.jobs = set()  # emptied as each ends: a failed one holds the video it was given

    @property
    def busy(self):
        return any(not job.done() for job in tuple(self.jobs))

    def run(self, fn, timeout):
        """(200, fn's result), else (503, 504, 400 or 500, {'error': reason})."""
        with self.lock:
            if sum(not job.done() for job in tuple(self.jobs)) >= CAPACITY:
                return 503, {'error': 'busy'}
            job = self.pool.submit(fn)
            self.jobs.add(job)
        job.add_done_callback(self.jobs.discard)
        if not wait([job], timeout).done:
            job.cancel()
            return 504, {'error': 'timeout'}
        try:
            return 200, job.result()
        except ValueError as exc:
            return 400, {'error': str(exc)}
        except Exception as exc:
            traceback.print_exc()
            return 500, {'error': str(exc)}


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


def _decode(jpeg):
    import cv2
    import numpy as np
    img = cv2.imdecode(np.frombuffer(jpeg, dtype=np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError('invalid_image')
    if img.shape[0] * img.shape[1] > MAX_PIXELS:
        raise ValueError('image_too_large')
    return img


def _answer_frames(ws, worker, backend):
    stream, face = backend.new_stream(), True
    timeout = ANALYZE_TIMEOUT_S  # of the first frame, which may find the models not loaded: over a minute once on a Mac
    for message in ws:
        try:
            if isinstance(message, str):
                face = json.loads(message)['face']
                if not isinstance(face, bool):
                    raise ValueError('face takes a boolean')
                continue
            if len(message) <= HEAD.size:
                raise ValueError('no image')
            dt, left, top, right, bottom = HEAD.unpack_from(message)
            if not (math.isfinite(dt) and 0 <= left < right <= 1 and 0 <= top < bottom <= 1):
                raise ValueError('dt or region')
        except (ValueError, KeyError, TypeError, struct.error) as exc:
            ws.close(1007, type(exc).__name__)
            return
        status, result = worker.run(lambda: backend.step_frame(
            stream, _decode(message[HEAD.size:]), include_face=face, dt=min(max(dt, 1.0 / 60.0), 0.25),
            region=(left, top, right, bottom)), timeout)
        timeout = FRAME_TIMEOUT_S
        ws.send(json.dumps(result if status == 200 else {'status': status, **result}))
        if status != 200:
            return


def make_handler(backends, token, uploads=None):
    """uploads: the folder for upload copies, else the temporary directory."""
    expected = f'Bearer {token}'.encode('utf-8') if token else None
    worker = Worker()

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
                self.send_header('Connection', 'close')
            for k, v in headers:
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(body)

        def _json(self, status, obj):
            self._send(status, json.dumps(obj).encode('utf-8'))

        def _authorized(self):
            if not self._from_program():
                self._json(403, {'error': 'forbidden'})
                return False
            auth = self.headers.get('Authorization', '').encode('utf-8')
            if expected is None or hmac.compare_digest(auth, expected):
                return True
            self._json(401, {'error': 'unauthorized'})
            return False

        def _from_program(self):
            """False for a request a web page made: browsers send Origin, and a page that rebound its own name to this address
            sends that name as Host. A service listening beyond loopback is reached by other names."""
            host = self.headers.get('Host', '')
            name = host[1:].partition(']')[0] if host.startswith('[') else host.partition(':')[0]
            return self.headers.get('Origin') is None and (_loopback(name) or not _loopback(self.server.server_address[0]))

        def do_GET(self):
            if not self._authorized():
                return
            url = urlsplit(self.path)
            if url.path == '/v1/health':
                active = next(iter(backends.values()))
                self._json(200, {
                    'ok': active.weights_ready,
                    **({} if active.weights_ready else {'reason': 'weights_missing'}),
                    'schema': SCHEMA,
                    'backend': active.name,
                    'available_backends': list(backends),
                    'device': active.device,
                    'weights_ready': active.weights_ready,
                    'face_ready': active.face_ready,
                    'hands_ready': active.hands_ready,
                    'busy': worker.busy,
                })
            elif url.path == '/v1/stream':
                self._handle_stream(dict(parse_qsl(url.query)))
            else:
                self._json(404, {'error': 'not_found'})

        def _handle_stream(self, query):
            try:
                backend = _pick(backends, query.get('engine', 'auto'), streams=True)
            except ValueError as exc:
                self._json(400, {'error': str(exc)})
                return
            self.close_connection = True
            try:
                with _websocket(self) as ws:
                    _answer_frames(ws, worker, backend)
            except (InvalidHandshake, ConnectionClosed):
                pass  # not a WebSocket request, which has its answer, or the client is gone

        def do_POST(self):
            if not self._authorized():
                return
            url = urlsplit(self.path)
            if url.path != '/v1/analyze':
                self._json(404, {'error': 'not_found'})
                return
            query = dict(parse_qsl(url.query))
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if length > MAX_BODY:
                    self._json(413, {'error': 'invalid_body_size'})
                    return
                raw = self.rfile.read(max(length, 0))
                if not raw or len(raw) != length:
                    raise ValueError('invalid_body_size')
                backend = _pick(backends, query.get('engine', 'auto'))
                hands, face = (_parse_bool(query.get(k, '1')) for k in ('hands', 'face'))
                seconds, ext = float(query.get('max_seconds', 15)), '.' + query.get('ext', 'mp4').lstrip('.').lower()
                if not 0.5 <= seconds <= MAX_SECONDS or ext not in ALLOWED_EXTS:
                    raise ValueError(f'max_seconds must be in [0.5, {MAX_SECONDS}] and ext one of {sorted(ALLOWED_EXTS)}')
            except ValueError as exc:
                self._json(400, {'error': str(exc)})
                return

            def run():
                # Closed before the backend opens it by name: Windows refuses a second open of an open temporary file.
                with tempfile.NamedTemporaryFile(suffix=ext, dir=uploads, delete_on_close=False) as copy:
                    copy.write(raw)
                    copy.close()
                    return backend.analyze(Path(copy.name), include_hands=hands, include_face=face, max_seconds=seconds)

            status, result = worker.run(run, ANALYZE_TIMEOUT_S)
            if status == 200:
                self._send(200, result, 'application/x-npz', [('X-Mocap-Engine', backend.name)])
            else:
                self._json(status, result)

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
    uploads.cleanup()
    os._exit(0)


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--token-file', type=Path)
    p.add_argument('--host', default='127.0.0.1')
    p.add_argument('--port', type=int, default=48840)
    p.add_argument('--backend', choices=('auto', 'instant', 'gemx_fah'), default='auto')
    p.add_argument('--device', choices=('auto', 'coreml', 'cuda', 'cpu'), default='auto')
    p.add_argument('--weights-dir', type=Path, default=Path('.'))
    p.add_argument('--instanthmr-dir', type=Path)
    p.add_argument('--gemx-repo', type=Path)
    p.add_argument('--fah-repo', type=Path)
    p.add_argument('--parent-pid', type=int, help='exit once this process, which started the service, has')
    args = p.parse_args(argv)

    token = None
    if args.token_file is not None:
        token = args.token_file.read_text(encoding='utf-8').strip()
        if not token:
            print('empty token file', file=sys.stderr)
            return 2

    backends = load_backends(args.backend, args.weights_dir, args.instanthmr_dir, args.gemx_repo, args.fah_repo, args.device)
    # Windows refuses to delete a copy the backend still has open: agentd empties the service's temporary folder at its next start.
    uploads = tempfile.TemporaryDirectory(prefix='mocap-', ignore_cleanup_errors=True)
    if args.parent_pid is not None:
        threading.Thread(target=exit_with, args=(args.parent_pid, uploads), daemon=True).start()
    srv = Server((args.host, args.port), make_handler(backends, token, uploads.name))
    print(f'mocap service listening on http://{args.host}:{srv.server_address[1]} backend={next(iter(backends))}', flush=True)
    previous = signal.signal(signal.SIGTERM, _stop)  # a stop request, so the finally below removes the uploads
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
        uploads.cleanup()
        signal.signal(signal.SIGTERM, previous)
    return 0


if __name__ == '__main__':
    os._exit(main())  # SystemExit would wait for the analysis that is running
