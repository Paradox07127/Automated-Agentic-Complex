#!/usr/bin/env python3
"""External video motion-capture HTTP service for Agentic Complex.

Endpoints (all require Authorization: Bearer <token> when started with --token-file; without it none is checked; a request with
Origin, or one naming a Host other than loopback to a service listening on loopback, gets 403):
- GET /v1/health
- POST /v1/analyze (raw video bytes + query params max_seconds, ext)
- GET /v1/stream (WebSocket): live frames. The client sends a frame as a binary message, HEAD then the
  JPEG, and the next once it has this one's region; the text message {"face": bool} sets the option of the
  frames after it. A frame is answered with {"region"}, the part of the picture to send next, as soon as the person in it is
  found, and then with its pose and the milliseconds each step took, once the frame after it is worked out too, or with
  {"status", "error"}, after which the service closes the stream. Each stream tracks on its own.
"""
import argparse
from collections import deque
import contextlib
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
import types
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from socketserver import TCPServer
from urllib.parse import parse_qsl, urlsplit

from websockets.exceptions import ConnectionClosed, InvalidHandshake
from websockets.protocol import State
from websockets.server import ServerProtocol
from websockets.sync.server import ServerConnection

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # the repository root, for `python3 -I mocap/server.py`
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
os.environ['OPENCV_IO_MAX_IMAGE_PIXELS'] = str(3840 * 2160)  # cv2 refuses a larger picture before it decodes it


def _loopback(host):
    if host.lower() == 'localhost':
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


class Worker:
    """Runs one job at a time and holds at most CAPACITY."""

    def __init__(self):
        self.lock = threading.Lock()
        self.pool = ThreadPoolExecutor(1, 'mocap-worker')
        self.jobs = set()  # emptied as each ends: a failed one holds what it was given

    @property
    def busy(self):
        return any(not job.done() for job in tuple(self.jobs))

    def run(self, fn, timeout):
        """(200, fn's result), else (503, 504, 400 or 500, {'error': reason})."""
        work = [fn]  # emptied when given up: the pool keeps a cancelled job until its turn
        with self.lock:
            if sum(not job.done() for job in tuple(self.jobs)) >= CAPACITY:
                return 503, {'error': 'busy'}
            job = self.pool.submit(lambda: work.pop()())
            self.jobs.add(job)
        job.add_done_callback(self.jobs.discard)
        if not wait([job], timeout).done:
            if job.cancel():
                work.clear()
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
    server = types.SimpleNamespace(socket_closed=threading.Event())  # handshake() refuses the request once this is set
    ws = ServerConnection(sock, protocol, server, close_timeout=2)
    with ws.protocol_mutex:
        for event in protocol.events_received():
            ws.process_event(event)
    ws.handshake()
    if protocol.handshake_exc is not None:
        raise protocol.handshake_exc
    ws.start_keepalive()
    return ws


def _decode(jpeg):
    import cv2
    import numpy as np
    img = cv2.imdecode(np.frombuffer(jpeg, dtype=np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError('invalid_image')
    return img


def _answer_frames(ws, workers, backend):
    """Three pictures are worked on at once: the person of one is looked for while the body network fits the one before and the
    pose of the one before that is worked out."""
    stream, face, posed = backend.new_stream(), True, False
    finder, fitter, poser = workers
    untold = deque()  # of the frames whose pose is not sent yet: the ms of each step, and when it came
    sending = threading.Lock()  # held from an error to the end of the stream

    def timed(spent, step, fn):
        t0 = time.perf_counter()
        try:
            return fn()
        finally:
            spent[step] = (time.perf_counter() - t0) * 1000.0

    def find(spent, message, dt, region):
        picture = timed(spent, 'decode', lambda: _decode(message))
        return timed(spent, 'find', lambda: backend.find(stream, picture, dt=dt, region=region))

    def limit():
        """Until the first pose the models may still load: over a minute once on a Mac."""
        return FRAME_TIMEOUT_S if posed else ANALYZE_TIMEOUT_S

    def fit(face, found, spent, begun):
        """Hands the frame on for its pose once the pose before is sent; whether that one was a pose."""
        nonlocal answered
        if ws.state is not State.OPEN:
            return False
        status, result = found
        timeout = limit()
        until = time.perf_counter() + timeout  # for both steps: agentd waits for the pose since the region
        if status == 200:
            status, result = fitter.run(lambda: timed(spent, 'fit', lambda: backend.fit(stream, found[1], include_face=face)), timeout)
        if answered is not None and not answered.result():
            return False
        if status == 200:
            untold.append((spent, begun))
        answered = answers.submit(answer, status, result, spent, until)
        return status == 200

    def answer(status, frame, spent, until):
        """Sends the poses that are ready with `frame`, None for the end of the pictures; else the one that still waits and the error, or the
        error alone when a pose failed: what comes after that one belongs to other pictures. Whether there was none."""
        nonlocal posed
        if ws.state is not State.OPEN:
            return False
        until, error = min(until, time.perf_counter() + limit()), None
        if status != 200:
            error, frame = {'status': status, **frame}, None
        status, result = poser.run(lambda: timed(spent, 'pose', lambda: backend.pose(stream, frame)), until - time.perf_counter())
        if status != 200:
            error = error or {'status': status, **result}
        with contextlib.suppress(ConnectionClosed), sending:
            for pose in result if status == 200 else ():
                steps, came = untold.popleft()
                steps['wait'] = (time.perf_counter() - came) * 1000.0 - sum(steps.values())
                ws.send(json.dumps({**pose, 'timing_ms': {step: round(ms, 2) for step, ms in steps.items()}}))
                posed = posed or pose['detected_person']
            if error:
                ws.send(json.dumps(error))
                ws.close()
        return error is None

    with ThreadPoolExecutor(1, 'mocap-answers') as answers, ThreadPoolExecutor(1, 'mocap-fits') as fits:
        fitted = answered = None
        for message in ws:
            if ws.state is not State.OPEN:
                return
            begun, spent = time.perf_counter(), {}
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
                if fitted is not None and fitted.result() and answered.result():
                    answer(200, None, spent, begun + limit())
                ws.close(1007, type(exc).__name__)
                return
            found = finder.run(lambda: find(spent, message[HEAD.size:], min(max(dt, 1.0 / 120.0), 0.25), (left, top, right, bottom)), limit())
            # Each step has one frame and none waits: a frame that would is sent for only now.
            if fitted is not None and not fitted.result():
                return
            if found[0] == 200:
                with sending:
                    ws.send(json.dumps({'region': found[1]['region']}))
            fitted = fits.submit(fit, face, found, spent, begun)
            if found[0] != 200:
                return
            del found  # it holds the picture, and the next may be long in coming


def make_handler(backend, token, uploads=None):
    """uploads: the folder for upload copies, else the temporary directory."""
    expected = f'Bearer {token}'.encode('utf-8') if token else None
    # A thread for each step of a live frame. `worker` alone runs the body network: a captured CUDA graph takes no second thread.
    finder, worker, poser = Worker(), Worker(), Worker()
    # Not through run, where it would take a request's place. A picture that comes meanwhile waits for it, and says why it failed.
    worker.pool.submit(backend.load)

    class Handler(BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'
        timeout = 30

        def log_message(self, format, *args):
            pass

        def _send(self, status, body, content_type='application/json'):
            self.send_response(status)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(body)))
            if status >= 400:  # a refused request's unread body would parse as the next request on this connection
                self.send_header('Connection', 'close')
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
                self._json(200, {
                    'ok': backend.weights_ready,
                    **({} if backend.weights_ready else {'reason': 'weights_missing'}),
                    'schema': SCHEMA,
                    'device': backend.device,
                    'face_ready': backend.face_ready,
                    'busy': any(step.busy for step in (finder, worker, poser)),
                })
            elif url.path == '/v1/stream':
                self._handle_stream()
            else:
                self._json(404, {'error': 'not_found'})

        def _handle_stream(self):
            self.close_connection = True
            try:
                with _websocket(self) as ws:
                    _answer_frames(ws, (finder, worker, poser), backend)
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
                seconds, ext = float(query.get('max_seconds', 15)), '.' + query.get('ext', 'mp4').lstrip('.').lower()
                if not 0.5 <= seconds <= MAX_SECONDS or ext not in ALLOWED_EXTS:
                    raise ValueError(f'max_seconds must be in [0.5, {MAX_SECONDS}] and ext one of {sorted(ALLOWED_EXTS)}')
            except ValueError as exc:
                self._json(400, {'error': str(exc)})
                return

            # An analysis that takes too long still has it open, and Windows refuses to delete it then: `uploads` goes with the service.
            with tempfile.TemporaryDirectory(dir=uploads, ignore_cleanup_errors=True) as folder:
                video = Path(folder) / f'video{ext}'
                with video.open('wb') as copy:
                    while copy.tell() < length and (chunk := self.rfile.read(min(length - copy.tell(), 1 << 20))):
                        copy.write(chunk)
                    whole = copy.tell() == length > 0
                status, result = worker.run(lambda: backend.analyze(video, max_seconds=seconds), ANALYZE_TIMEOUT_S) if whole \
                    else (400, {'error': 'invalid_body_size'})
            if status == 200:
                self._send(200, result, 'application/x-npz')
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
        # HTTPServer's own asks the DNS for this address's name: half a minute on a Mac whose DNS does not answer.
        TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]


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
    p.add_argument('--device', choices=('auto', 'coreml', 'cuda', 'cpu'), default='auto')
    p.add_argument('--weights-dir', type=Path, default=Path('.'))
    p.add_argument('--instanthmr-dir', type=Path)
    p.add_argument('--parent-pid', type=int, help='exit once this process, which started the service, has')
    args = p.parse_args(argv)

    token = None
    if args.token_file is not None:
        token = args.token_file.read_text(encoding='utf-8').strip()
        if not token:
            print('empty token file', file=sys.stderr)
            return 2

    backend = InstantHmrBackend(weights_dir=args.weights_dir, instanthmr_dir=args.instanthmr_dir, device=args.device)
    # Windows refuses to delete a copy the backend still has open: agentd empties the service's temporary folder at its next start.
    uploads = tempfile.TemporaryDirectory(prefix='mocap-', ignore_cleanup_errors=True)
    if args.parent_pid is not None:
        threading.Thread(target=exit_with, args=(args.parent_pid, uploads), daemon=True).start()
    srv = Server((args.host, args.port), make_handler(backend, token, uploads.name))
    print(f'mocap service listening on http://{args.host}:{srv.server_address[1]}', flush=True)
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
