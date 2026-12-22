"""The external motion generator contract, shared by Kimodo and compatible adapters."""
import io
import json
import math
import threading
import urllib.error
from urllib.parse import urlsplit
import urllib.request
import zipfile

from infra.urls import is_loopback

WIRE_FORMAT = "endfield-soma30-npz/v1"
MAX_MOTION_BYTES = 8 * 1024 * 1024
MAX_DECODED_BYTES = 24 * 1024 * 1024
MAX_DOCUMENT_BYTES = 64 * 1024
SOMA_NAMES = (
    "Hips", "Spine1", "Spine2", "Chest", "Neck1", "Neck2", "Head", "Jaw", "LeftEye", "RightEye",
    "LeftShoulder", "LeftArm", "LeftForeArm", "LeftHand", "LeftHandThumbEnd", "LeftHandMiddleEnd",
    "RightShoulder", "RightArm", "RightForeArm", "RightHand", "RightHandThumbEnd", "RightHandMiddleEnd",
    "LeftLeg", "LeftShin", "LeftFoot", "LeftToeBase", "RightLeg", "RightShin", "RightFoot", "RightToeBase",
)
FOOT_NAMES = {"LeftFoot", "LeftToeBase", "RightFoot", "RightToeBase"}
FPS = 30
PARAMETERS = ("steps", "text_weight", "path_weight")  # what the user may set of how the service generates


# The existing Kimodo service also implements this wire format.
GENERATE_TIMEOUT = 2.0  # s
SKELETON_TIMEOUT = 2.0  # s


class ServiceError(Exception):
    """reason: timeout, unreachable or http_<status>."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


def _origin(url):
    parts = urlsplit(url)
    port = parts.port if parts.port is not None else (443 if parts.scheme == "https" else 80)
    return parts.scheme, parts.hostname, port


class _MotionRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if _origin(req.full_url) != _origin(newurl):
            redirected.remove_header("Authorization")
        return redirected


class HttpMotionProvider:
    def __init__(self):
        self._skeletons = {}  # service URL -> its skeleton document
        self._capabilities = {}  # service URL -> the capabilities its latest health declared
        self._parameters = {}  # service URL -> the parameters its latest health declared
        self._lock = threading.Lock()

    def capabilities(self, url):
        """Shallow copy of the capabilities declared by url's latest /v1/health."""
        with self._lock:
            return dict(self._capabilities.get(url, {}))

    def parameters(self, url):
        """{steps, text_weight, path_weight: {min, max, default}}, those url's latest /v1/health declared."""
        with self._lock:
            return dict(self._parameters.get(url, {}))

    def generate(self, url, token, parts, seed=None, constraints=None, style=None, timeout=None, **parameters):
        """The npz bytes of one motion that does parts [(prompt, seconds)] in a row; constraints: the service's {root,
        effectors, keyframes}; timeout: s, None for GENERATE_TIMEOUT; parameters: numbers for those of parameters(url), kept
        within their range. A request beyond the service's declared capabilities is refused without a call."""
        seconds = sum(s for _, s in parts)
        with self._lock:
            declared, ranges = self._capabilities.get(url, {}), self._parameters.get(url, {})
        if len(parts) > declared.get("segments", 1):
            raise ServiceError("unsupported_segments")
        if "max_seconds" in declared and seconds > declared["max_seconds"]:
            raise ServiceError("exceeds_max_seconds")
        if "effectors" in declared and any(e.get("joint") not in declared["effectors"]
                                           for e in (constraints or {}).get("effectors", [])):
            raise ServiceError("unsupported_effector")
        if "keyframes" in declared and not declared["keyframes"] and (constraints or {}).get("keyframes"):
            raise ServiceError("unsupported_keyframes")
        if "styles" in declared and style is not None and style not in declared["styles"]:
            raise ServiceError("unsupported_style")
        listed = [{"prompt": prompt, "seconds": s} for prompt, s in parts]
        body = listed[0] if len(listed) == 1 else {"segments": listed}
        body.update({k: v for k, v in (("seed", seed), ("constraints", constraints), ("style", style)) if v is not None})
        body.update({k: min(max(v, ranges[k]["min"]), ranges[k]["max"]) for k, v in parameters.items() if k in ranges})
        raw = self._call(url, "/v1/generate", token, GENERATE_TIMEOUT if timeout is None else timeout,
                         json.dumps(body).encode(), limit=MAX_MOTION_BYTES)
        try:
            with zipfile.ZipFile(io.BytesIO(raw)) as archive:
                files = archive.infolist()
                names = {f.filename for f in files}
                required = {"fps.npy", "posed_joints.npy", "global_rot_mats.npy", "foot_contacts.npy", "smooth_root_pos.npy"}
                if (not required <= names or len(files) != len(names) or len(files) > 32
                        or sum(f.file_size for f in files) > MAX_DECODED_BYTES):
                    raise ServiceError("invalid_motion_format")
        except (ValueError, zipfile.BadZipFile) as error:
            raise ServiceError("invalid_motion_format") from error
        return raw

    def warm(self, url, token, timeout):
        """POST /v1/warm: the service loads what its next generate needs; timeout: s."""
        self._call(url, "/v1/warm", token, timeout, b"")

    def skeleton(self, url, token):
        """The service's skeleton document, fetched once per service URL after its health declared the format."""
        with self._lock:
            if url in self._skeletons:
                return self._skeletons[url]
        self._health(url, token)
        doc = self._skeleton(url, token)
        with self._lock:
            return self._skeletons.setdefault(url, doc)

    def _skeleton(self, url, token):
        doc = self._document(url, "/v1/skeleton", token)
        names, parents, neutral = (doc.get(key) for key in ("names", "parents", "neutral_joints"))
        feet, root = doc.get("foot_indices"), doc.get("root_idx", 0)
        valid = (
            all(isinstance(x, list) and len(x) == 30 for x in (names, parents, neutral))
            and all(isinstance(n, str) for n in names) and set(names) == set(SOMA_NAMES)
            and type(root) is int and 0 <= root < 30 and names[root] == "Hips"
            and all(type(p) is int and (p == -1 if i == root else 0 <= p < i) for i, p in enumerate(parents))
            and isinstance(feet, list) and len(feet) == 4
            and all(type(i) is int and 0 <= i < 30 for i in feet) and {names[i] for i in feet} == FOOT_NAMES
            and all(isinstance(p, list) and len(p) == 3 and
                    all(type(v) in (float, int) and -100 < v < 100 and math.isfinite(v) for v in p) for p in neutral)
        )
        if not valid:
            raise ServiceError("invalid_motion_skeleton")
        return doc

    def _document(self, url, path, token):
        try:
            doc = json.loads(self._call(url, path, token, SKELETON_TIMEOUT))
        except (ValueError, UnicodeError) as error:
            raise ServiceError("invalid_motion_format") from error
        if not isinstance(doc, dict):
            raise ServiceError("invalid_motion_format")
        return doc

    def health(self, url, token):
        """The service's health and a fresh check of its skeleton: {ok, format, busy, model?, device?}."""
        doc = self._health(url, token)
        self._skeleton(url, token)
        meta = {key: doc[key][:100] for key in ("model", "device") if isinstance(doc.get(key), str)}
        return {"ok": True, "format": WIRE_FORMAT, "busy": doc.get("busy") is True, **meta}

    def _health(self, url, token):
        """GET /v1/health, which must declare WIRE_FORMAT and may declare capabilities {effectors, max_seconds, fps, keyframes, styles,
        segments} and parameters {steps, text_weight, path_weight: {min, max, default}}; keeps both for generate."""
        doc = self._document(url, "/v1/health", token)
        if doc.get("ok") is not True:
            raise ServiceError("provider_not_ready")
        if doc.get("format") != WIRE_FORMAT:
            raise ServiceError("unsupported_motion_format")
        declared = doc.get("capabilities", {})
        if not isinstance(declared, dict):
            raise ServiceError("invalid_motion_capabilities")
        effectors, most = declared.get("effectors", []), declared.get("max_seconds", 1)
        keyframes, styles, segments = declared.get("keyframes", False), declared.get("styles"), declared.get("segments", 1)
        parameters = doc.get("parameters", {})
        if not (isinstance(effectors, list) and all(isinstance(e, str) for e in effectors)
                and type(most) in (int, float) and most > 0 and declared.get("fps", FPS) == FPS
                and type(keyframes) is bool and type(segments) is int and segments > 0 and isinstance(parameters, dict)
                and all(isinstance(p, dict) and all(type(p.get(k)) in (int, float) for k in ("min", "max", "default"))
                        for p in parameters.values())
                and (styles is None or isinstance(styles, list) and all(isinstance(s, str) for s in styles))):
            raise ServiceError("invalid_motion_capabilities")
        with self._lock:
            self._capabilities[url] = {k: declared[k] for k in ("effectors", "max_seconds", "keyframes", "styles", "segments")
                                       if k in declared}
            self._parameters[url] = {k: {b: parameters[k][b] for b in ("min", "max", "default")} for k in PARAMETERS
                                     if k in parameters}
        return doc

    @staticmethod
    def _call(url, path, token, timeout, data=None, *, limit=MAX_DOCUMENT_BYTES):
        headers = {"Content-Type": "application/json"} | ({"Authorization": f"Bearer {token}"} if token else {})
        request = urllib.request.Request(url.rstrip("/") + path, data=data, method="GET" if data is None else "POST",
                                         headers=headers)
        try:
            direct = (urllib.request.ProxyHandler({}),) if is_loopback(url) else ()  # never a proxy of the environment
            with urllib.request.build_opener(*direct, _MotionRedirect).open(request, timeout=timeout) as response:
                raw = response.read(limit + 1)
                if len(raw) > limit:
                    raise ServiceError("motion_response_too_large")
                return raw
        except urllib.error.HTTPError as error:
            raise ServiceError(f"http_{error.code}") from error
        except TimeoutError as error:
            raise ServiceError("timeout") from error
        except urllib.error.URLError as error:
            raise ServiceError("timeout" if isinstance(error.reason, TimeoutError) else "unreachable") from error
