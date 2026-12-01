"""The external motion generator contract, shared by Kimodo and compatible adapters."""
import io
import json
import math
import threading
from typing import Protocol
import urllib.error
from urllib.parse import urlsplit
import urllib.request
import zipfile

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


class MotionProvider(Protocol):
    def generate(self, url, token, prompt, seconds, seed=None, steps=None, constraints=None, timeout=None) -> bytes: ...
    def skeleton(self, url, token) -> dict: ...
    def health(self, url, token) -> dict: ...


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
    def __init__(self, timeout=GENERATE_TIMEOUT, skeleton_timeout=SKELETON_TIMEOUT):
        self.timeout, self.skeleton_timeout = timeout, skeleton_timeout
        self._skeletons = {}  # service URL -> its skeleton document
        self._lock = threading.Lock()

    def generate(self, url, token, prompt, seconds, seed=None, steps=None, constraints=None, timeout=None):
        """The npz bytes of one generated motion; constraints: the service's {root, effectors}; timeout: s, None for
        GENERATE_TIMEOUT."""
        body = {"prompt": prompt, "seconds": seconds}
        body.update({k: v for k, v in (("seed", seed), ("steps", steps), ("constraints", constraints)) if v is not None})
        raw = self._call(url, "/v1/generate", token, self.timeout if timeout is None else timeout,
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

    def skeleton(self, url, token):
        """The service's skeleton document, fetched once per service URL."""
        with self._lock:
            if url in self._skeletons:
                return self._skeletons[url]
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
            doc = json.loads(self._call(url, path, token, self.skeleton_timeout))
        except (ValueError, UnicodeError) as error:
            raise ServiceError("invalid_motion_format") from error
        if not isinstance(doc, dict):
            raise ServiceError("invalid_motion_format")
        return doc

    def health(self, url, token):
        doc = self._document(url, "/v1/health", token)
        if doc.get("ok") is not True:
            raise ServiceError("provider_not_ready")
        if "format" in doc and doc["format"] != WIRE_FORMAT:
            raise ServiceError("unsupported_motion_format")
        self._skeleton(url, token)
        meta = {key: doc[key][:100] for key in ("model", "device") if isinstance(doc.get(key), str)}
        return {"ok": True, "format": WIRE_FORMAT, "busy": doc.get("busy") is True, **meta}

    @staticmethod
    def _call(url, path, token, timeout, data=None, *, limit=MAX_DOCUMENT_BYTES):
        headers = {"Content-Type": "application/json"} | ({"Authorization": f"Bearer {token}"} if token else {})
        request = urllib.request.Request(url.rstrip("/") + path, data=data, method="GET" if data is None else "POST",
                                         headers=headers)
        try:
            with urllib.request.build_opener(_MotionRedirect).open(request, timeout=timeout) as response:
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
