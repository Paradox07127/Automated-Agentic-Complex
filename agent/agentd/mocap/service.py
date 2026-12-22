"""Client, bounded clip store, and capture orchestrator for external video mocap."""
from collections import OrderedDict, deque
from contextlib import contextmanager
import importlib
import json
import math
from pathlib import Path
import secrets
import shutil
import threading
import time
import urllib.error
from urllib.parse import urlencode, urlsplit
import urllib.request

from infra import service_ensure
from infra.urls import is_loopback

KEPT = 8
HEALTH_TIMEOUT = 3.0
ANALYZE_TIMEOUT = 120.0
LIVE_TIMEOUT = 10.0
HEALTH_ENSURE = 30.0  # the settings page's test waits this long for a cold start, as the motion service's does
MAX_CLIP_BYTES = 64 * 1024 * 1024
MAX_HEALTH_BYTES = 64 * 1024
MAX_FRAME_BYTES = 1024 * 1024
MAX_LIVE_MESSAGE = 2 * 1024 * 1024
MAX_VIDEO_BYTES = 256 * 1024 * 1024
ALLOWED_VIDEO_EXTS = {".mp4", ".mov", ".webm", ".mkv", ".avi"}
MIN_SECONDS = 0.5
MAX_SECONDS = 30.0
CLEAR_TRIES = 5  # deletions of the clips a reset tries: another process (a scanner on Windows) may hold a file briefly
CLEAR_WAIT = 0.2  # s between two of them


class ServiceError(Exception):
    """reason: no_service, timeout, unreachable, ensure_failed, http_<status>, invalid_response,
    mocap_response_too_large, retarget_failed."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


def default_retarget(package, cache_dir):
    """MocapRetarget from the app's runtime/content when staged, else dev checkout's agentic_complex_build."""
    from motion_tool import importer
    return importlib.import_module(importer() + ".mocap_retarget").MocapRetarget(package, cache_dir)


class MocapStore:
    """The last KEPT clips as files root/<mc-<16 hex>>/{meta.json, keys.bin, face.json}, read back as (meta_bytes,
    keys_bytes, face_bytes|None, created); a clip runs to megabytes. A new store removes the clips of the last run."""

    def __init__(self, root):
        self.root = Path(root)
        self._clips = OrderedDict()  # clip_id -> created, oldest first
        self._lock = threading.Lock()
        self.generation = 0  # bumped by clear(), so a capture begun before a reset keeps nothing
        self.left = 0  # files the last clear() could not delete
        shutil.rmtree(self.root, ignore_errors=True)
        self.root.mkdir(parents=True, exist_ok=True)

    def put(self, clip_id, meta_bytes, keys_bytes, face_bytes=None, *, generation):
        """False, and nothing written, when clear() ran since `generation` was read."""
        with self._lock:
            if generation != self.generation:
                return False
            clip = self.root / clip_id
            clip.mkdir()
            (clip / "meta.json").write_bytes(meta_bytes)
            (clip / "keys.bin").write_bytes(keys_bytes)
            if face_bytes is not None: (clip / "face.json").write_bytes(face_bytes)
            self._clips[clip_id] = time.time()
            while len(self._clips) > KEPT:
                shutil.rmtree(self.root / self._clips.popitem(last=False)[0], ignore_errors=True)
            return True

    def clear(self):
        """POST /reset: every clip gone from memory and disk; a file still held after CLEAR_TRIES tries counts in left
        until the next start's store removes it."""
        with self._lock:
            self.generation += 1
            self._clips.clear()
            for _ in range(CLEAR_TRIES):
                shutil.rmtree(self.root, ignore_errors=True)
                if not self.root.exists():
                    break
                time.sleep(CLEAR_WAIT)
            self.left = sum(path.is_file() for path in self.root.rglob("*"))
            self.root.mkdir(parents=True, exist_ok=True)

    def get(self, clip_id):
        with self._lock:
            created = self._clips.get(clip_id)
            if created is None:
                return None
            clip = self.root / clip_id
            try:
                face = clip / "face.json"
                return (clip / "meta.json").read_bytes(), (clip / "keys.bin").read_bytes(), \
                    face.read_bytes() if face.exists() else None, created
            except OSError:
                return None


def _json_object(raw):
    try:
        doc = json.loads(raw)
    except ValueError as err:
        raise ServiceError("invalid_response") from err
    if not isinstance(doc, dict):
        raise ServiceError("invalid_response")
    return doc


def _live_answer(raw):
    """A /v1/stream answer of the service: its error, or what _send_poses reads of a picture; ServiceError invalid_response
    for one without it, which a service set up by the user can send."""
    frame = _json_object(raw)
    if "error" in frame:
        return frame
    region = frame.get("region")
    if not (isinstance(region, list) and len(region) == 4 and all(map(_is_finite_number, region))) \
            or type(frame.get("detected_person")) is not bool or type(frame.get("detected_face")) is not bool \
            or frame["detected_person"] and type(frame.get("new_person")) is not bool:
        raise ServiceError("invalid_response")
    return frame


def _options_query(engine, include_hands, include_face, **more):
    return urlencode({"engine": engine, "hands": "1" if include_hands else "0", "face": "1" if include_face else "0", **more})


def _end(ws, reason):
    from websockets.exceptions import ConnectionClosed
    try:
        ws.send(json.dumps({"error": reason}))
    except ConnectionClosed:
        return
    ws.close()


def _timing_ms(t0, analyze_ms, retarget_ms):
    return {"analyze": round(analyze_ms, 2), "retarget": round(retarget_ms, 2),
            "total": round((time.perf_counter() - t0) * 1000.0, 2)}


def _origin(url):
    parts = urlsplit(url)
    port = parts.port if parts.port is not None else (443 if parts.scheme == "https" else 80)
    return parts.scheme, parts.hostname, port


class _MocapRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if redirected is not None and _origin(req.full_url) != _origin(newurl):
            redirected.remove_header("Authorization")
        return redirected


class MocapClient:
    """Client of the external mocap server: GET /v1/health and POST /v1/analyze over urllib, GET /v1/stream as a WebSocket."""

    def __init__(self):
        self._opener = urllib.request.build_opener(_MocapRedirect())
        # A service on this machine (the installed one, an ssh tunnel's end) never goes through a proxy of the environment.
        self._direct = urllib.request.build_opener(urllib.request.ProxyHandler({}), _MocapRedirect())

    def _open(self, req, token, limit, timeout):
        """(body of at most limit bytes, lower-cased headers) of req sent with the Bearer token."""
        if urlsplit(req.full_url).scheme not in ("http", "https"):
            raise ValueError("unsupported url scheme")
        if token:
            req.add_header("Authorization", f"Bearer {token}")
        try:
            with (self._direct if is_loopback(req.full_url) else self._opener).open(req, timeout=timeout) as resp:
                raw = resp.read(limit + 1)
                if len(raw) > limit:
                    raise ServiceError("mocap_response_too_large")
                return raw, {k.lower(): v for k, v in resp.headers.items()}
        except urllib.error.HTTPError as err:
            raise ServiceError(f"http_{err.code}") from err
        except TimeoutError as err:
            raise ServiceError("timeout") from err
        except urllib.error.URLError as err:
            raise ServiceError("timeout" if isinstance(err.reason, TimeoutError) else "unreachable") from err

    def health(self, url, token, timeout=HEALTH_TIMEOUT):
        req = urllib.request.Request(url.rstrip("/") + "/v1/health", method="GET")
        return _json_object(self._open(req, token, MAX_HEALTH_BYTES, timeout)[0])

    def analyze(self, url, token, video_bytes, *, ext=".mp4", engine="auto", include_hands=True,
                include_face=True, max_seconds=15.0, timeout=ANALYZE_TIMEOUT):
        query = _options_query(engine, include_hands, include_face, max_seconds=f"{float(max_seconds):.2f}", ext=ext)
        req = urllib.request.Request(f"{url.rstrip('/')}/v1/analyze?{query}", data=video_bytes,
                                     headers={"Content-Type": "application/octet-stream"}, method="POST")
        return self._open(req, token, MAX_CLIP_BYTES, timeout)

    def stream(self, url, token, engine):
        """The WebSocket of GET /v1/stream (mocap/server.py)."""
        from websockets.exceptions import InvalidStatus, WebSocketException
        from websockets.sync.client import connect
        parts = urlsplit(url)
        if parts.scheme not in ("http", "https"):
            raise ValueError("unsupported url scheme")
        address = f"{'wss' if parts.scheme == 'https' else 'ws'}://{parts.netloc}{parts.path.rstrip('/')}/v1/stream"
        try:
            return connect(f"{address}?{urlencode({'engine': engine})}", compression=None, proxy=None, max_size=MAX_FRAME_BYTES,
                           open_timeout=HEALTH_TIMEOUT, close_timeout=1,
                           additional_headers={"Authorization": f"Bearer {token}"} if token else None)
        except InvalidStatus as err:
            raise ServiceError(f"http_{err.response.status_code}") from err
        except TimeoutError as err:
            raise ServiceError("timeout") from err
        except (OSError, WebSocketException) as err:
            raise ServiceError("unreachable") from err


def _is_finite_number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v))


def check_capture_body(body):
    """What the POST /mocap/capture schema cannot say: a blank video_path or max_seconds out of range; None if valid
    else an error string."""
    if not body["video_path"].strip():
        return "invalid_mocap_request"
    if "max_seconds" in body:
        s = body["max_seconds"]
        if not _is_finite_number(s) or not MIN_SECONDS <= float(s) <= MAX_SECONDS:
            return "invalid_max_seconds"
    return None


class MocapService:
    def __init__(self, settings, package, cache_dir, *, service_url=None, ensurer=None, installed=None,
                 retarget=default_retarget):
        """package() -> the current character's installed Package; retarget(package, cache_dir) -> a MocapRetarget.
        installed: the mocap.installed.Server used in place of service_url."""
        self.settings = settings
        self.package = package
        self.cache_dir = Path(cache_dir)
        self.service_url = service_url
        self.ensurer = ensurer
        self.installed = installed
        self.client = MocapClient()
        self.store = MocapStore(self.cache_dir / "clips")
        self._retarget_factory = retarget
        self._retargets = {}
        self._fit_lock = threading.Lock()

    def available(self):
        """Whether there is a service to use: one installed here, or an address."""
        return self.service_url is not None if self.installed is None else self.installed.payload() is not None

    def close(self):
        """At agentd's exit: ends the installed service it runs."""
        if self.installed is not None:
            self.installed.close()

    @contextmanager
    def _service(self, timeout=service_ensure.TIMEOUT):
        """The service's base URL while the block runs, once it is up; ServiceError when there is none or it did not start."""
        if not self.available():
            raise ServiceError("no_service")
        if self.installed is not None:
            with self.installed.running() as url:
                if url is None:
                    raise ServiceError("ensure_failed")
                yield url
            return
        if self.ensurer is not None:
            self.ensurer.request()
            if not self.ensurer.wait_ready(timeout):
                raise ServiceError("ensure_failed")
        yield self.service_url

    def _retarget_for(self, package):
        key = package.key
        with self._fit_lock:
            if key not in self._retargets:
                # Only the current package's: each switch or overlay change is a new key.
                self._retargets = {key: self._retarget_factory(package, self.cache_dir)}
            return self._retargets[key]

    def _start(self, engine, include_hands, include_face, anime_style):
        """(engine, hands, face, anime, package): the options given over the saved ones, and the current character's
        package."""
        s = self.settings
        options = (s.engine if engine is None else engine, s.include_hands if include_hands is None else include_hands,
                   s.include_face if include_face is None else include_face, s.anime_style if anime_style is None else anime_style)
        try:  # the character the capture started on, also after a switch meanwhile
            package = self.package()
        except Exception as err:
            raise ServiceError("retarget_failed") from err
        return (*options, package)

    def health(self):
        pub = self.settings.public()
        if not self.available():
            return {"ok": False, "configured": False, "reason": "no_service", **pub}
        try:
            with self._service(HEALTH_ENSURE) as url:
                remote = self.client.health(url, self.settings.token())
        except ServiceError as err:
            return {"ok": False, "configured": True, "reason": err.reason, **pub}
        return {
            "ok": bool(remote.get("ok", False)),
            "configured": True,
            "service_backend": remote.get("backend"),
            "available_backends": remote.get("available_backends", []),
            "device": remote.get("device"),
            "weights_ready": bool(remote.get("weights_ready", False)),
            "face_ready": bool(remote.get("face_ready", False)),
            "hands_ready": bool(remote.get("hands_ready", False)),
            "busy": bool(remote.get("busy", False)),
            **({"reason": remote["reason"]} if "reason" in remote else {}),
            **pub,
        }

    def capture_video(self, video_path, *, engine=None, include_hands=None, include_face=None,
                      anime_style=None, max_seconds=15.0):
        generation = self.store.generation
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
        video_bytes = path.read_bytes()

        t0 = time.perf_counter()
        eff_engine, eff_hands, eff_face, eff_anime, package = self._start(engine, include_hands, include_face, anime_style)
        with self._service() as url:
            t_analyze0 = time.perf_counter()
            npz_bytes, hdrs = self.client.analyze(
                url,
                self.settings.token(),
                video_bytes,
                ext=ext,
                engine=eff_engine,
                include_hands=eff_hands,
                include_face=eff_face,
                max_seconds=max_seconds,
            )
        analyze_ms = (time.perf_counter() - t_analyze0) * 1000.0

        t_retarget0 = time.perf_counter()
        try:
            rt = self._retarget_for(package)
            clip_id = "mc-" + secrets.token_hex(8)
            meta, keys, face_doc, quality = rt.retarget_npz(npz_bytes, clip_id, anime_style=eff_anime, include_hands=eff_hands)
        except Exception as err:
            raise ServiceError("retarget_failed") from err
        retarget_ms = (time.perf_counter() - t_retarget0) * 1000.0

        length_s = meta.get("length")
        if not isinstance(length_s, (int, float)) or not math.isfinite(length_s) or length_s <= 0:
            raise ServiceError("retarget_failed")

        meta_bytes = json.dumps(meta, ensure_ascii=False).encode("utf-8")
        face_bytes = json.dumps(face_doc, ensure_ascii=False).encode("utf-8") if face_doc is not None else None
        if not self.store.put(clip_id, meta_bytes, keys, face_bytes, generation=generation):
            raise ServiceError("reset")

        return {
            "id": clip_id,
            "package": rt.rig_package,
            "length_s": float(length_s),
            "frames": int(quality.get("frames", 0)),
            "fps": int(quality.get("fps", 30)),
            "engine": hdrs.get("x-mocap-engine", eff_engine),
            "has_hands": quality["hand_frames"] > 0,
            "has_face": face_doc is not None,
            "face_frames": int(face_doc.get("detected_frames", 0)) if face_doc is not None else 0,
            "quality": quality,
            "timing_ms": _timing_ms(t0, analyze_ms, retarget_ms),
        }

    def live_stream(self, ws):
        """Follows the pictures of `ws`, a WebSocket of the shell, until either side closes it; the reason of a failure, else
        None. A binary message is a picture as mocap/server.py's /v1/stream takes it, and a text message sets any of
        include_hands, include_face and anime_style, else the saved ones, for the pictures after it. Once the service has read a
        picture, {"next": region} asks for that part of the one after it, which the service reads while this one's pose is
        fitted; then the pose follows, null while no person is found. A failure ends with {"error": reason}."""
        s = self.settings
        try:
            with self._service() as url:
                return self._follow(ws, self.client.stream(url, s.token(), s.engine))
        except ServiceError as err:
            _end(ws, err.reason)
            return err.reason

    def _follow(self, ws, upstream):
        from websockets.exceptions import ConnectionClosed
        from websockets.protocol import State
        s = self.settings
        live = {"include_hands": s.include_hands, "include_face": s.include_face, "anime_style": s.anime_style}
        reason = []
        sent = deque()  # (when, options) of each picture the service has not answered
        poses = threading.Thread(target=self._send_poses, args=(ws, upstream, sent, reason), name="mocap-live", daemon=True)

        def options():
            upstream.send(json.dumps({"hands": live["include_hands"], "face": live["include_face"]}))

        with upstream:
            poses.start()
            try:
                options()
                for message in ws:
                    if ws.state is not State.OPEN:  # read from its buffer after the shell stopped following
                        break
                    if isinstance(message, str):
                        live.update(json.loads(message))
                        options()
                    else:
                        sent.append((time.perf_counter(), dict(live)))
                        upstream.send(message)
            except ConnectionClosed:
                pass  # of the shell, or of the service, which _send_poses reports
        poses.join()
        return reason[0] if reason else None

    def _send_poses(self, ws, upstream, sent, reason):
        """Until either side closes: each frame of `upstream` fitted to the current character and sent; a failure goes to
        `reason` and ends `ws`."""
        from websockets.exceptions import ConnectionClosed
        from websockets.protocol import State
        key = state = None
        timeout = ANALYZE_TIMEOUT  # of the first answer: the service may have its models to load
        try:
            while True:
                frame = _live_answer(upstream.recv(timeout=timeout))
                timeout = LIVE_TIMEOUT
                if "error" in frame:
                    raise ServiceError(f"http_{frame.get('status')}")
                if not sent:  # an answer to no picture
                    raise ServiceError("invalid_response")
                (t0, live), t_retarget0 = sent.popleft(), time.perf_counter()
                ws.send(json.dumps({"next": frame["region"]}))
                pose = None
                try:
                    if frame["detected_person"]:
                        package = self.package()
                        rt = self._retarget_for(package)
                        if package.key != key or frame["new_person"]:
                            key, state = package.key, importlib.import_module(type(rt).__module__).LiveRetargetState()
                        pose = rt.step_live(frame, state, **live)
                        if self.package().key != key:  # switched while it was fitted: a pose of the old skeleton
                            pose = None
                except Exception as err:
                    raise ServiceError("retarget_failed") from err
                ws.send(json.dumps({
                    "pose": pose,
                    "has_hands": pose is not None and state.has_hands,
                    "detected_person": frame["detected_person"],
                    "detected_face": frame["detected_face"],
                    "timing_ms": _timing_ms(t0, (t_retarget0 - t0) * 1000.0, (time.perf_counter() - t_retarget0) * 1000.0),
                }))
        except ServiceError as err:
            reason.append(err.reason)
        except TimeoutError:
            reason.append("timeout")
        except ConnectionClosed:
            if ws.state is State.OPEN:
                reason.append("unreachable")
        if reason:
            _end(ws, reason[0])
