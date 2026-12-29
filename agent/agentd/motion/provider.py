import io
import json
import math
import threading
import zipfile

from infra.service_http import ServiceError, call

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
PARAMETERS = ("steps", "text_weight", "path_weight")
DOCUMENT_TIMEOUT = 2.0  # s


class HttpMotionProvider:
    def __init__(self):
        self._capabilities = {}
        self._parameters = {}
        self._lock = threading.Lock()

    def capabilities(self, url):
        with self._lock:
            return self._capabilities.get(url, {})

    def parameters(self, url):
        with self._lock:
            return self._parameters.get(url, {})

    def answered(self, url):
        with self._lock:
            return url in self._parameters

    def forget(self, url):
        """Another model answers there from now on."""
        with self._lock:
            self._capabilities.pop(url, None)
            self._parameters.pop(url, None)

    def generate(self, url, token, parts, *, timeout, seed=None, constraints=None, **parameters):
        """The npz bytes of one motion that does parts [(prompt, seconds)] in a row; constraints: the service's {root};
        timeout: s; parameters: numbers for those of parameters(url), kept within their range. A request
        beyond the service's declared capabilities is refused without a call."""
        seconds = sum(s for _, s in parts)
        declared, ranges = self.capabilities(url), self.parameters(url)
        if len(parts) > declared.get("segments", 1):
            raise ServiceError("unsupported_segments")
        if "max_seconds" in declared and seconds > declared["max_seconds"]:
            raise ServiceError("exceeds_max_seconds")
        if constraints is not None and not declared.get("root", True):
            raise ServiceError("unsupported_constraints")
        listed = [{"prompt": prompt, "seconds": s} for prompt, s in parts]
        body = listed[0] if len(listed) == 1 else {"segments": listed}
        body.update({k: v for k, v in (("seed", seed), ("constraints", constraints)) if v is not None})
        body.update({k: min(max(v, ranges[k]["min"]), ranges[k]["max"]) for k, v in parameters.items() if k in ranges})
        raw = self._call(url, "/v1/generate", token, timeout, json.dumps(body).encode(), limit=MAX_MOTION_BYTES)
        try:
            with zipfile.ZipFile(io.BytesIO(raw)) as archive:
                files = archive.infolist()
                names = {f.filename for f in files}
                required = {"fps.npy", "posed_joints.npy", "global_rot_mats.npy", "foot_contacts.npy",
                            "smooth_root_pos.npy"}
                if (not required <= names or len(files) != len(names) or len(files) > 32
                        or sum(f.file_size for f in files) > MAX_DECODED_BYTES):
                    raise ServiceError("invalid_motion_format")
        except (ValueError, zipfile.BadZipFile) as error:
            raise ServiceError("invalid_motion_format") from error
        return raw

    def warms(self):
        """Whether the text encoder may load before there is a prompt."""
        return True

    def warm(self, url, token, timeout):
        """timeout: s."""
        self._call(url, "/v1/warm", token, timeout, b"")

    def skeleton(self, url, token):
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
            doc = json.loads(self._call(url, path, token, DOCUMENT_TIMEOUT))
        except ValueError as error:
            raise ServiceError("invalid_motion_format") from error
        if not isinstance(doc, dict):
            raise ServiceError("invalid_motion_format")
        return doc

    def health(self, url, token):
        """{model?, device?} of GET /v1/health, which must declare WIRE_FORMAT and may declare capabilities
        {root, max_seconds, fps, segments} and parameters {<PARAMETERS>: {min, max, default}}; keeps both for generate."""
        doc = self._document(url, "/v1/health", token)
        if doc.get("ok") is not True:
            raise ServiceError("provider_not_ready")
        if doc.get("format") != WIRE_FORMAT:
            raise ServiceError("unsupported_motion_format")
        declared = doc.get("capabilities", {})
        if not isinstance(declared, dict):
            raise ServiceError("invalid_motion_capabilities")
        most = declared.get("max_seconds", 1)
        segments, parameters = declared.get("segments", 1), doc.get("parameters", {})
        if not (type(most) in (int, float) and most > 0 and declared.get("fps", FPS) == FPS
                and type(segments) is int and segments > 0 and type(declared.get("root", True)) is bool and isinstance(parameters, dict)
                and all(isinstance(p, dict) and all(type(p.get(k)) in (int, float) for k in ("min", "max", "default"))
                        for p in parameters.values())):
            raise ServiceError("invalid_motion_capabilities")
        with self._lock:
            self._capabilities[url] = declared
            self._parameters[url] = {k: {b: parameters[k][b] for b in ("min", "max", "default")} for k in PARAMETERS
                                     if k in parameters}
        return {key: doc[key][:100] for key in ("model", "device") if isinstance(doc.get(key), str)}

    @staticmethod
    def _call(url, path, token, timeout, data=None, *, limit=MAX_DOCUMENT_BYTES):
        return call(url.rstrip("/") + path, token, timeout, data, limit=limit, too_large="motion_response_too_large")[0]
