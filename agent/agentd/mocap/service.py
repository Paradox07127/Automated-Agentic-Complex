"""Client, bounded clip store, and capture orchestrator for external video mocap."""
from collections import OrderedDict
from functools import cached_property
import hashlib
import importlib
import json
import math
from pathlib import Path
import secrets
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
MAX_VIDEO_BYTES = 256 * 1024 * 1024
ALLOWED_VIDEO_EXTS = {".mp4", ".mov", ".webm", ".mkv", ".avi"}
MIN_SECONDS = 0.5
MAX_SECONDS = 30.0


class ServiceError(Exception):
    """reason: no_service, timeout, unreachable, ensure_failed, http_<status>, retarget_failed."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


def default_retarget(package_root, cache_dir):
    """MocapRetarget from the app's runtime/content when staged, else dev checkout's agentic_complex_build."""
    from motion_tool import importer
    return importlib.import_module(importer() + ".mocap_retarget").MocapRetarget(package_root, cache_dir)


class MocapStore:
    """In-memory bounded store mapping mc-<16 hex> to (meta_bytes, keys_bytes, face_bytes|None)."""

    def __init__(self, kept=KEPT):
        self.kept = kept
        self._clips = OrderedDict()
        self._lock = threading.Lock()

    def put(self, clip_id, meta_bytes, keys_bytes, face_bytes=None):
        with self._lock:
            self._clips[clip_id] = (meta_bytes, keys_bytes, face_bytes, time.time())
            while len(self._clips) > self.kept:
                self._clips.popitem(last=False)

    def get(self, clip_id):
        with self._lock:
            return self._clips.get(clip_id)


class MocapClient:
    """urllib HTTP client for external mocap server: GET /v1/health and POST /v1/analyze."""

    def health(self, url, token, timeout=HEALTH_TIMEOUT):
        if urlsplit(url).scheme not in ("http", "https"):
            raise ValueError("unsupported url scheme")
        headers = {}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        req = urllib.request.Request(url.rstrip("/") + "/v1/health", headers=headers, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as err:
            raise ServiceError(f"http_{err.code}") from err
        except TimeoutError as err:
            raise ServiceError("timeout") from err
        except urllib.error.URLError as err:
            raise ServiceError("timeout" if isinstance(err.reason, TimeoutError) else "unreachable") from err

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
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read(), {k.lower(): v for k, v in resp.headers.items()}
        except urllib.error.HTTPError as err:
            raise ServiceError(f"http_{err.code}") from err
        except TimeoutError as err:
            raise ServiceError("timeout") from err
        except urllib.error.URLError as err:
            raise ServiceError("timeout" if isinstance(err.reason, TimeoutError) else "unreachable") from err


def _is_finite_number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v))


def check_capture_body(body):
    """Validate POST /mocap/capture JSON payload; returns None if valid else an error string."""
    if not isinstance(body, dict):
        return "invalid_mocap_request"
    allowed = {"video_path", "engine", "include_hands", "include_face", "anime_style", "max_seconds"}
    if set(body) - allowed or not isinstance(body.get("video_path"), str) or not body["video_path"].strip():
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
    def __init__(self, settings, package_root, cache_dir, *, service_url=None, ensurer=None,
                 client=None, store=None, retarget=default_retarget):
        self.settings = settings
        self.package_root = package_root
        self.cache_dir = Path(cache_dir)
        self.service_url = service_url
        self.ensurer = ensurer
        if client is not None:
            self.client = client
        self.store = store or MocapStore()
        self._retarget_factory = retarget
        self._retargets = {}
        self._fit_lock = threading.Lock()

    @cached_property
    def client(self):
        return MocapClient()

    def _ensure(self, timeout=service_ensure.TIMEOUT):
        if self.ensurer is None:
            return
        self.ensurer.request()
        if not self.ensurer.wait_ready(timeout):
            raise ServiceError("ensure_failed")

    def _retarget_for(self, pkg_root):
        key = str(pkg_root)
        with self._fit_lock:
            if key not in self._retargets:
                self._retargets[key] = self._retarget_factory(pkg_root, self.cache_dir)
            return self._retargets[key]

    def health(self):
        pub = self.settings.public()
        if self.service_url is None:
            return {"ok": False, "configured": False, "reason": "no_service", **pub}
        try:
            self._ensure(service_ensure.TIMEOUT)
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
            "busy": bool(remote.get("busy", False)),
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

        cfg = self.settings.public()
        eff_engine = engine if engine in ENGINES else cfg["engine"]
        eff_hands = cfg["include_hands"] if include_hands is None else bool(include_hands)
        eff_face = cfg["include_face"] if include_face is None else bool(include_face)
        eff_anime = cfg["anime_style"] if anime_style is None else bool(anime_style)

        t0 = time.perf_counter()
        self._ensure(service_ensure.TIMEOUT)
        video_bytes = path.read_bytes()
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
            rt = self._retarget_for(Path(self.package_root()))
            clip_id = "mc-" + secrets.token_hex(8)
            meta, keys, face_doc, quality = rt.retarget_npz(npz_bytes, clip_id, anime_style=eff_anime)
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
            "meta_sha256": hashlib.sha256(meta_bytes).hexdigest(),
            "keys_sha256": hashlib.sha256(keys).hexdigest(),
            "rig_sha256": rt.rig_sha256,
            "length_s": float(length_s),
            "frames": int(quality.get("frames", 0)),
            "fps": int(quality.get("fps", 30)),
            "engine": hdrs.get("x-mocap-engine", eff_engine),
            "has_hands": bool(eff_hands),
            "has_face": face_doc is not None,
            "face_frames": int(face_doc.get("detected_frames", 0)) if face_doc is not None else 0,
            "quality": quality,
            "timing_ms": {
                "analyze": round(analyze_ms, 2),
                "retarget": round(retarget_ms, 2),
                "total": round((time.perf_counter() - t0) * 1000.0, 2),
            },
        }
