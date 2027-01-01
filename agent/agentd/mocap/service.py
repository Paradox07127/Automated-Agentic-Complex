from collections import deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import importlib
import json
import logging
import math
from pathlib import Path
import secrets
import threading
import time
from urllib.parse import urlencode

from infra.fault import fault
from infra.service_http import ServiceError, call

LOG = logging.getLogger(__name__)
HEALTH_TIMEOUT = 3.0
ANALYZE_TIMEOUT = 120.0
LIVE_TIMEOUT = 10.0
GONE_SECONDS = 1.0  # without anybody in the picture until she goes back to what she does of her own
MAX_CLIP_BYTES = 64 * 1024 * 1024
MAX_HEALTH_BYTES = 64 * 1024
MAX_FRAME_BYTES = 1024 * 1024
MAX_LIVE_MESSAGE = 2 * 1024 * 1024
MAX_VIDEO_BYTES = 256 * 1024 * 1024
ALLOWED_VIDEO_EXTS = {".mp4", ".mov", ".webm", ".mkv", ".avi"}


def default_retarget(package, cache_dir):
    from motion_tool import content_module
    return content_module("mocap_retarget").MocapRetarget(package, cache_dir)


def _json_object(raw):
    try:
        doc = json.loads(raw)
    except ValueError as err:
        raise ServiceError("invalid_response") from err
    if not isinstance(doc, dict):
        raise ServiceError("invalid_response")
    return doc


def _live_answer(raw):
    frame = _json_object(raw)
    if "error" in frame and type(frame.get("status")) is int:
        return frame
    if "region" in frame:
        region = frame["region"]
        if not (isinstance(region, list) and len(region) == 4 and all(map(_is_finite_number, region))
                and 0 <= region[0] < region[2] <= 1 and 0 <= region[1] < region[3] <= 1):
            raise ServiceError("invalid_response")
    elif type(frame.get("detected_person")) is not bool or type(frame.get("detected_face")) is not bool \
            or frame["detected_person"] and (type(frame.get("new_person")) is not bool
                                             or not _is_finite_number(frame.get("dt")) or frame["dt"] <= 0) \
            or not isinstance(frame.get("timing_ms", {}), dict):
        raise ServiceError("invalid_response")
    return frame


def _end(ws, reason):
    from websockets.exceptions import ConnectionClosed
    try:
        ws.send(json.dumps({"error": reason}))
    except ConnectionClosed:
        return
    ws.close()


class MocapClient:
    def health(self, url, token):
        return _json_object(call(url.rstrip("/") + "/v1/health", token, HEALTH_TIMEOUT, limit=MAX_HEALTH_BYTES,
                                 too_large="mocap_response_too_large")[0])

    def analyze(self, url, token, video_bytes, **query):
        try:
            return call(f"{url.rstrip('/')}/v1/analyze?{urlencode(query)}", token, ANALYZE_TIMEOUT, video_bytes, limit=MAX_CLIP_BYTES,
                        too_large="mocap_response_too_large", content_type="application/octet-stream")[0]
        except ServiceError as err:
            if err.reason == "http_400" and _json_object(err.__cause__.read(MAX_HEALTH_BYTES)).get("error") == "no_person":
                raise ServiceError("no_person") from err
            raise

    def stream(self, url, token):
        from websockets.exceptions import InvalidStatus, WebSocketException
        from websockets.sync.client import connect
        address = f"ws{url[len('http'):].rstrip('/')}/v1/stream"
        try:
            return connect(address, compression=None, proxy=None, max_size=MAX_FRAME_BYTES, open_timeout=HEALTH_TIMEOUT,
                           close_timeout=1,
                           additional_headers={"Authorization": f"Bearer {token}"} if token else None)
        except InvalidStatus as err:
            raise ServiceError(f"http_{err.response.status_code}") from err
        except TimeoutError as err:
            raise ServiceError("timeout") from err
        except (OSError, WebSocketException) as err:
            raise ServiceError("unreachable") from err


def _is_finite_number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and abs(v) < math.inf


class MocapService:
    def __init__(self, settings, package, library, fit_dir, *, service_url=None, installed=None,
                 retarget=default_retarget, hold=lambda on: None, changed=lambda: None):
        """library: the Performer, whose motions a captured one joins. hold: told whether a live follow moves her body.
        changed(): analyzing() may have changed."""
        self._hold, self._changed = hold, changed
        self._analyzing = 0
        self.settings = settings
        self.package, self.library = package, library
        self.fit_dir = fit_dir
        self.service_url = service_url
        self.installed = installed
        self.client = MocapClient()
        self._retarget_factory = retarget
        self._retargets = {}
        self._fit_lock = threading.Lock()
        self._holding, self._hold_lock = 0, threading.Lock()  # live streams that move her body

    def available(self):
        return self.service_url is not None if self.installed is None else self.installed.payload() is not None

    @contextmanager
    def _at_work(self):
        with self._fit_lock:
            self._analyzing += 1
        self._changed()
        try:
            yield
        finally:
            with self._fit_lock:
                self._analyzing -= 1
            self._changed()

    def _count_hold(self, on):
        """A live stream begins or ends to move her body."""
        with self._hold_lock:
            self._holding += 1 if on else -1
            if self._holding == on:  # the first began or the last ended
                self._hold(on)

    def analyzing(self):
        return self._analyzing > 0

    def close(self):
        if self.installed is not None:
            self.installed.close()

    @contextmanager
    def _service(self):
        if not self.available():
            raise ServiceError("no_service")
        if self.installed is not None:
            with self.installed.running() as (url, _):
                if url is None:
                    raise ServiceError("ensure_failed")
                yield url
            return
        yield self.service_url

    def _retarget_for(self, package):
        with self._fit_lock:
            if package.build_key not in self._retargets:
                self._retargets = {package.build_key: self._retarget_factory(package, self.fit_dir)}
            return self._retargets[package.build_key]

    def health(self):
        pub = self.settings.public()
        if not self.available():
            return {"ok": False, "configured": False, "reason": "no_service", **pub}
        try:
            with self._service() as url:
                remote = self.client.health(url, self.settings.token())
        except ServiceError as err:
            return {"ok": False, "configured": True, "reason": err.reason, **pub}
        return {
            "ok": bool(remote.get("ok")),
            "configured": True,
            "device": remote.get("device"),
            "busy": bool(remote.get("busy")),
            **{key: remote[key] for key in ("reason", "face_ready") if key in remote},
            **pub,
        }

    def capture_video(self, video_path, max_seconds):
        """The motion {id, package, length_s} made of a video, among her motions under the video's name."""
        path = Path(video_path).expanduser()
        if not path.is_file():
            raise ServiceError("video_not_found")
        ext = path.suffix.lower() or ".mp4"
        if ext not in ALLOWED_VIDEO_EXTS:
            raise ServiceError("unsupported_video_format")
        size = path.stat().st_size
        if size <= 0 or size > MAX_VIDEO_BYTES:
            raise ServiceError("invalid_video_size")
        if not self.available():
            raise ServiceError("no_service")
        draft = self.library.tried.begin(self.package)
        video_bytes = path.read_bytes()
        with self._service() as url:
            self.library.tried.check(draft)
            with self._at_work():
                npz_bytes = self.client.analyze(url, self.settings.token(), video_bytes, max_seconds=f"{max_seconds:.2f}", ext=ext)
        motion_id = "gm-" + secrets.token_hex(8)
        try:
            meta, keys = self._retarget_for(draft.package).retarget_npz(npz_bytes, motion_id, include_hands=self.settings.include_hands)
        except Exception as err:
            LOG.warning("mocap retarget failed: %s", type(err).__name__, extra=fault(err, req="engine mocap"))
            raise ServiceError("retarget_failed") from err
        return self.library.add_captured(draft, motion_id, meta, keys, path.stem)

    def live_stream(self, ws):
        try:
            with self._service() as url:
                return self._follow(ws, self.client.stream(url, self.settings.token()))
        except ServiceError as err:
            _end(ws, err.reason)
            return err.reason

    def _follow(self, ws, upstream):
        from websockets.exceptions import ConnectionClosed
        from websockets.protocol import State
        reason = []
        sent = deque()
        poses = threading.Thread(target=self._send_poses, args=(ws, upstream, sent, reason), name="mocap-live",
                                 daemon=True)

        face = None
        with upstream:
            poses.start()
            try:
                for picture in ws:
                    if ws.state is not State.OPEN:
                        break
                    live = self.settings._fields()
                    if face != live["include_face"]:
                        face = live["include_face"]
                        upstream.send(json.dumps({"face": face}))
                    sent.append((time.perf_counter(), live))
                    upstream.send(picture)
            except ConnectionClosed:
                pass
        poses.join()
        return reason[0] if reason else None

    def _send_poses(self, ws, upstream, sent, reason):
        """The next picture is asked for while the pose of the one before is still fitted to her."""
        from websockets.exceptions import ConnectionClosed
        from websockets.protocol import State
        key = state = None
        held, seen = False, 0.0

        def settle():
            """Takes her body, or gives it back, and tells the shell."""
            nonlocal held
            if held != (time.monotonic() - seen < GONE_SECONDS):
                held = not held
                self._count_hold(held)
                ws.send(json.dumps({"held": held}))

        def fit(frame, came, t0, live):
            nonlocal key, state, seen
            t_retarget0, pose = time.perf_counter(), None
            try:
                if frame["detected_person"]:
                    package = self.package()
                    rt = self._retarget_for(package)
                    if package.key != key or frame["new_person"]:
                        before, stays = state, held and package.key == key
                        key, state = package.key, importlib.import_module(type(rt).__module__).LiveRetargetState()
                        if stays:  # she goes over to somebody else where she stands
                            state.at = before.at
                    pose = rt.step_live(frame, state, **live)
                    if self.package().key != key:
                        pose = None
                    elif frame["new_person"]:
                        pose["new_person"] = True
            except Exception as err:
                LOG.warning("mocap retarget failed: %s", type(err).__name__, extra=fault(err, req="engine mocap"))
                raise ServiceError("retarget_failed") from err
            if ws.state is not State.OPEN:
                return
            seen = time.monotonic() if pose is not None else seen
            settle()
            ws.send(json.dumps({
                "pose": pose,
                "has_hands": pose is not None and state.has_hands,
                "detected_person": frame["detected_person"],
                "detected_face": frame["detected_face"],
                **{field: frame[field] for field in ("joints2d", "legs") if field in frame},
                # The service's own steps are parts of `analyze`.
                "timing_ms": {**frame.get("timing_ms", {}), "analyze": round((came - t0) * 1000.0, 2),
                              "retarget": round((time.perf_counter() - t_retarget0) * 1000.0, 2),
                              "total": round((time.perf_counter() - t0) * 1000.0, 2)},
            }))

        def answer():
            """The service's next one; a fit that failed and a body nobody moves do not wait for it."""
            for _ in range(int(timeout / GONE_SECONDS)):
                try:
                    return _live_answer(upstream.recv(timeout=GONE_SECONDS))
                except TimeoutError:
                    if before is not None:
                        before.result()
                    settle()
            raise TimeoutError

        timeout, before = ANALYZE_TIMEOUT, None
        try:
            with ThreadPoolExecutor(1, "mocap-fit") as fits:
                try:
                    while True:
                        frame, came = answer(), time.perf_counter()
                        if "error" in frame:
                            raise ServiceError(f"http_{frame['status']}")
                        if "region" in frame:
                            ws.send(json.dumps({"next": frame["region"]}))
                            continue
                        if not sent:
                            raise ServiceError("invalid_response")
                        if frame["detected_person"]:  # until then the service may still load its models
                            timeout = LIVE_TIMEOUT
                        if before is not None:
                            before.result()
                        before = fits.submit(fit, frame, came, *sent.popleft())
                finally:
                    if before is not None:
                        before.result()  # a fit that failed is why the stream ended
        except ServiceError as err:
            reason.append(err.reason)
        except TimeoutError:
            reason.append("timeout")
        except ConnectionClosed:
            if ws.state is State.OPEN:
                reason.append("unreachable")
        finally:
            if held:
                self._count_hold(False)
        if reason:
            _end(ws, reason[0])
            if reason[0] == "http_500" and self.installed is not None:
                self.installed.failed()
