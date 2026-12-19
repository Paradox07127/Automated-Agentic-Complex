"""Client, bounded clip store, and capture orchestrator for external video mocap."""
from collections import OrderedDict
from functools import cached_property
import http.client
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
from mocap.settings import ENGINES

KEPT = 8
HEALTH_TIMEOUT = 3.0
ANALYZE_TIMEOUT = 120.0
LIVE_TIMEOUT = 10.0
HEALTH_ENSURE = 30.0  # the settings page's test waits this long for a cold start, as the motion service's does
MAX_CLIP_BYTES = 64 * 1024 * 1024
MAX_HEALTH_BYTES = 64 * 1024
MAX_FRAME_BYTES = 1024 * 1024
MAX_VIDEO_BYTES = 256 * 1024 * 1024
MAX_LIVE_IMAGE_BYTES = 2 * 1024 * 1024
ALLOWED_VIDEO_EXTS = {".mp4", ".mov", ".webm", ".mkv", ".avi"}
MIN_SECONDS = 0.5
MAX_SECONDS = 30.0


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
    """The last `kept` clips as files root/<mc-<16 hex>>/{meta.json, keys.bin, face.json}, read back as (meta_bytes,
    keys_bytes, face_bytes|None, created); a clip runs to megabytes. A new store removes the clips of the last run."""

    def __init__(self, root, kept=KEPT):
        self.root, self.kept = Path(root), kept
        self._clips = OrderedDict()  # clip_id -> created, oldest first
        self._lock = threading.Lock()
        shutil.rmtree(self.root, ignore_errors=True)
        self.root.mkdir(parents=True, exist_ok=True)

    def put(self, clip_id, meta_bytes, keys_bytes, face_bytes=None):
        with self._lock:
            clip = self.root / clip_id
            clip.mkdir()
            (clip / "meta.json").write_bytes(meta_bytes)
            (clip / "keys.bin").write_bytes(keys_bytes)
            if face_bytes is not None: (clip / "face.json").write_bytes(face_bytes)
            self._clips[clip_id] = time.time()
            while len(self._clips) > self.kept:
                shutil.rmtree(self.root / self._clips.popitem(last=False)[0], ignore_errors=True)

    def clear(self):
        """POST /reset: every clip gone from memory and disk."""
        with self._lock:
            self._clips.clear()
            shutil.rmtree(self.root)
            self.root.mkdir(parents=True)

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
        doc = json.loads(raw.decode("utf-8"))
    except ValueError as err:
        raise ServiceError("invalid_response") from err
    if not isinstance(doc, dict):
        raise ServiceError("invalid_response")
    return doc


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
    """urllib HTTP client for external mocap server: GET /v1/health and POST /v1/analyze."""

    def __init__(self):
        self._conn_lock = threading.Lock()
        self._conn = None
        self._conn_key = None
        self._opener = urllib.request.build_opener(_MocapRedirect())

    def health(self, url, token, timeout=HEALTH_TIMEOUT):
        if urlsplit(url).scheme not in ("http", "https"):
            raise ValueError("unsupported url scheme")
        headers = {}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        req = urllib.request.Request(url.rstrip("/") + "/v1/health", headers=headers, method="GET")
        try:
            with self._opener.open(req, timeout=timeout) as resp:
                raw = resp.read(MAX_HEALTH_BYTES + 1)
                if len(raw) > MAX_HEALTH_BYTES:
                    raise ServiceError("mocap_response_too_large")
        except urllib.error.HTTPError as err:
            raise ServiceError(f"http_{err.code}") from err
        except TimeoutError as err:
            raise ServiceError("timeout") from err
        except urllib.error.URLError as err:
            raise ServiceError("timeout" if isinstance(err.reason, TimeoutError) else "unreachable") from err
        return _json_object(raw)

    def analyze(self, url, token, video_bytes, *, ext=".mp4", engine="auto", include_hands=True,
                include_face=True, max_seconds=15.0, timeout=ANALYZE_TIMEOUT):
        if urlsplit(url).scheme not in ("http", "https"):
            raise ValueError("unsupported url scheme")
        query = urlencode({
            "engine": engine,
            "hands": "1" if include_hands else "0",
            "face": "1" if include_face else "0",
            "max_seconds": f"{float(max_seconds):.2f}",
            "ext": ext,
        })
        headers = {"Content-Type": "application/octet-stream"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        req = urllib.request.Request(
            f"{url.rstrip('/')}/v1/analyze?{query}",
            data=video_bytes,
            headers=headers,
            method="POST",
        )
        try:
            with self._opener.open(req, timeout=timeout) as resp:
                raw = resp.read(MAX_CLIP_BYTES + 1)
                if len(raw) > MAX_CLIP_BYTES:
                    raise ServiceError("mocap_response_too_large")
                return raw, {k.lower(): v for k, v in resp.headers.items()}
        except urllib.error.HTTPError as err:
            raise ServiceError(f"http_{err.code}") from err
        except TimeoutError as err:
            raise ServiceError("timeout") from err
        except urllib.error.URLError as err:
            raise ServiceError("timeout" if isinstance(err.reason, TimeoutError) else "unreachable") from err

    def _post_keepalive(self, url, token, path_with_query, body_bytes, content_type, timeout=LIVE_TIMEOUT):
        parsed = urlsplit(url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise ValueError("unsupported url scheme")
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        key = (parsed.scheme, parsed.hostname, port)
        prefix = parsed.path.rstrip("/")
        full_path = f"{prefix}{path_with_query}"
        headers = {"Content-Type": content_type, "Content-Length": str(len(body_bytes))}
        if token:
            headers["Authorization"] = f"Bearer {token}"

        with self._conn_lock:
            for attempt in range(2):
                if self._conn is None or self._conn_key != key:
                    if self._conn is not None:
                        try:
                            self._conn.close()
                        except Exception:
                            pass
                    cls = http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection
                    self._conn = cls(parsed.hostname, port, timeout=timeout)
                    self._conn_key = key
                else:
                    self._conn.timeout = timeout
                try:
                    self._conn.request("POST", full_path, body=body_bytes, headers=headers)
                    resp = self._conn.getresponse()
                    raw = resp.read(MAX_FRAME_BYTES + 1)
                except (ConnectionError, http.client.HTTPException, OSError) as err:
                    try:
                        self._conn.close()
                    except Exception:
                        pass
                    self._conn = None
                    # a dropped keep-alive connection is sent again once; a timeout is not
                    if attempt == 0 and not isinstance(err, TimeoutError):
                        continue
                    raise ServiceError("timeout" if isinstance(err, TimeoutError) else "unreachable") from err
                if len(raw) > MAX_FRAME_BYTES:
                    self._conn.close()  # the rest of the body is unread
                    self._conn = None
                    raise ServiceError("mocap_response_too_large")
                if resp.status >= 400:
                    raise ServiceError(f"http_{resp.status}")
                return _json_object(raw)

    def analyze_frame(self, url, token, jpeg_bytes, *, stream_id="default", engine="auto",
                      include_hands=True, include_face=True, dt=1.0 / 24.0, timeout=LIVE_TIMEOUT):
        query = urlencode({
            "engine": engine,
            "hands": "1" if include_hands else "0",
            "face": "1" if include_face else "0",
            "stream": stream_id,
            "dt": f"{float(dt):.4f}",
        })
        return self._post_keepalive(url, token, f"/v1/frame?{query}", jpeg_bytes, "application/octet-stream", timeout=timeout)

    def reset_stream(self, url, token, stream_id="default", timeout=HEALTH_TIMEOUT):
        body = json.dumps({"stream_id": stream_id}).encode("utf-8")
        try:
            return self._post_keepalive(url, token, "/v1/stream/reset", body, "application/json", timeout=timeout)
        except ServiceError:
            return {"ok": False}


def _is_finite_number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v))


def check_capture_body(body):
    """Validate POST /mocap/capture JSON payload; returns None if valid else an error string."""
    if not isinstance(body, dict):
        return "invalid_mocap_request"
    if not isinstance(body.get("video_path"), str) or not body["video_path"].strip():
        return "invalid_mocap_request"
    if "engine" in body and body["engine"] not in ENGINES:
        return "invalid_engine"
    for flag in ("include_hands", "include_face", "anime_style"):
        if flag in body and not isinstance(body[flag], bool):
            return f"invalid_{flag}"
    if "max_seconds" in body:
        s = body["max_seconds"]
        if not _is_finite_number(s) or not MIN_SECONDS <= float(s) <= MAX_SECONDS:
            return "invalid_max_seconds"
    return None


class MocapService:
    def __init__(self, settings, package, cache_dir, *, service_url=None, ensurer=None,
                 client=None, store=None, retarget=default_retarget):
        """package() -> the current character's installed Package; retarget(package, cache_dir) -> a MocapRetarget."""
        self.settings = settings
        self.package = package
        self.cache_dir = Path(cache_dir)
        self.service_url = service_url
        self.ensurer = ensurer
        if client is not None:
            self.client = client
        self.store = store or MocapStore(self.cache_dir / "clips")
        self._retarget_factory = retarget
        self._retargets = {}
        self._fit_lock = threading.Lock()
        self._live_lock = threading.Lock()
        self._live_states = {}
        self._live_pending = {}

    @cached_property
    def client(self):
        return MocapClient()

    def _ensure(self, timeout=service_ensure.TIMEOUT):
        if self.ensurer is None:
            return
        self.ensurer.request()
        if not self.ensurer.wait_ready(timeout):
            raise ServiceError("ensure_failed")

    def _retarget_for(self, package):
        key = package.key
        with self._fit_lock:
            if key not in self._retargets:
                # Only the current package's: each switch or overlay change is a new key.
                self._retargets = {key: self._retarget_factory(package, self.cache_dir)}
            return self._retargets[key]

    def health(self):
        pub = self.settings.public()
        if self.service_url is None:
            return {"ok": False, "configured": False, "reason": "no_service", **pub}
        try:
            self._ensure(HEALTH_ENSURE)
            remote = self.client.health(self.service_url, self.settings.token())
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
        path = Path(video_path).expanduser()
        if not path.is_file():
            raise ServiceError("video_not_found")
        ext = path.suffix.lower() or ".mp4"
        if ext not in ALLOWED_VIDEO_EXTS:
            raise ServiceError("unsupported_video_format")
        size = path.stat().st_size
        if size <= 0 or size > MAX_VIDEO_BYTES:
            raise ServiceError("invalid_video_size")
        if self.service_url is None:
            raise ServiceError("no_service")
        video_bytes = path.read_bytes()

        cfg = self.settings.public()
        eff_engine = engine if engine in ENGINES else cfg["engine"]
        eff_hands = cfg["include_hands"] if include_hands is None else bool(include_hands)
        eff_face = cfg["include_face"] if include_face is None else bool(include_face)
        eff_anime = cfg["anime_style"] if anime_style is None else bool(anime_style)

        t0 = time.perf_counter()
        try:  # the character the capture started on, also after a switch meanwhile
            package = self.package()
        except Exception as err:
            raise ServiceError("retarget_failed") from err
        self._ensure(service_ensure.TIMEOUT)
        t_analyze0 = time.perf_counter()
        npz_bytes, hdrs = self.client.analyze(
            self.service_url,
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
        self.store.put(clip_id, meta_bytes, keys, face_bytes)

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
            "timing_ms": {
                "analyze": round(analyze_ms, 2),
                "retarget": round(retarget_ms, 2),
                "total": round((time.perf_counter() - t0) * 1000.0, 2),
            },
        }

    def live_frame(self, jpeg_bytes, *, stream_id="default", engine=None, include_hands=None,
                   include_face=None, anime_style=None, dt=1.0 / 24.0):
        if self.service_url is None:
            raise ServiceError("no_service")
        with self._live_lock:
            self._live_pending[stream_id] = ticket = object()
        try:
            return self._live_frame(ticket, jpeg_bytes, stream_id, engine, include_hands, include_face, anime_style, dt)
        finally:
            with self._live_lock:
                if self._live_pending.get(stream_id) is ticket:
                    del self._live_pending[stream_id]

    def _live_frame(self, ticket, jpeg_bytes, stream_id, engine, include_hands, include_face, anime_style, dt):
        cfg = self.settings.public()
        eff_engine = engine if engine in ENGINES else cfg["engine"]
        eff_hands = cfg["include_hands"] if include_hands is None else bool(include_hands)
        eff_face = cfg["include_face"] if include_face is None else bool(include_face)
        eff_anime = cfg["anime_style"] if anime_style is None else bool(anime_style)

        t0 = time.perf_counter()
        try:
            package = self.package()
        except Exception as err:
            raise ServiceError("retarget_failed") from err
        self._ensure(service_ensure.TIMEOUT)
        t_analyze0 = time.perf_counter()
        frame_doc = self.client.analyze_frame(
            self.service_url,
            self.settings.token(),
            jpeg_bytes,
            stream_id=stream_id,
            engine=eff_engine,
            include_hands=eff_hands,
            include_face=eff_face,
            dt=dt,
        )
        analyze_ms = (time.perf_counter() - t_analyze0) * 1000.0

        t_retarget0 = time.perf_counter()
        key = (package.key, stream_id)
        states = self._live_states
        try:
            rt = self._retarget_for(package)
            with self._live_lock:
                if self._live_pending.get(stream_id) is not ticket or self.package().key != package.key:
                    raise ServiceError("stream_ended")
                state = states.get(key)
                if state is None:
                    while len(states) >= 4:
                        oldest = next(iter(states))
                        states.pop(oldest, None)
                    mod = importlib.import_module(rt.__class__.__module__)
                    state = mod.LiveRetargetState()
                    states[key] = state
                pose = rt.step_live(
                    frame_doc,
                    state,
                    anime_style=eff_anime,
                    include_hands=eff_hands,
                    include_face=eff_face,
                )
                has_hands = state.has_hands
        except ServiceError:
            raise
        except Exception as err:
            raise ServiceError("retarget_failed") from err
        retarget_ms = (time.perf_counter() - t_retarget0) * 1000.0

        return {
            "ok": True,
            "pose": pose,
            "has_hands": has_hands,
            "detected_person": bool(frame_doc.get("detected_person", False)),
            "detected_face": bool(frame_doc.get("detected_face", False)),
            "engine": str(frame_doc.get("engine", eff_engine)),
            "timing_ms": {
                "analyze": round(analyze_ms, 2),
                "retarget": round(retarget_ms, 2),
                "total": round((time.perf_counter() - t0) * 1000.0, 2),
            },
        }

    def stop_live(self, *, stream_id="default"):
        with self._live_lock:
            self._live_pending.pop(stream_id, None)
            for k in [k for k in self._live_states if k[1] == stream_id]:
                self._live_states.pop(k, None)
        if self.service_url is not None:
            self.client.reset_stream(self.service_url, self.settings.token(), stream_id=stream_id)
        return {"ok": True, "pose": {"active": False}}
