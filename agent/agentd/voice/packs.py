"""Voice packs (`endfield-voice-pack/v1`): read one's voice.json and upload it to the TTS service."""
import http.client
import json
import os
import re
import tarfile

from voice.speech import CONNECT_S, auth_headers, connect, health

SUFFIX = ".endfield-voice"
MAX_PACK = 4 << 30
MAX_MANIFEST = 1 << 20
CHUNK = 1 << 20
INSTALL_S = 600  # seconds the service may take to check and install a pack once it has it all
VOICE_ID = re.compile(r"^[a-z0-9_-]{1,64}$")
VERSION = re.compile(r"^[0-9A-Za-z._-]{1,32}$")
LANGUAGES = ("zh", "ja")


def manifest(path):
    """(voice_id, version, languages) of the pack at path, its voice.json the first member; ValueError otherwise."""
    if os.path.getsize(path) > MAX_PACK:
        raise ValueError("pack over 4 GiB")
    try:
        with tarfile.open(path, "r:") as tar:
            first = tar.next()
            if first is None or first.name != "voice.json" or not first.isreg() or first.size > MAX_MANIFEST:
                raise ValueError("voice.json is not the first member")
            voice = json.loads(tar.extractfile(first).read())
    except (tarfile.TarError, OSError, UnicodeDecodeError) as error:
        raise ValueError(str(error)) from error
    if not isinstance(voice, dict):
        raise ValueError("voice.json")
    languages = voice.get("languages")
    if not isinstance(voice.get("voice_id"), str) or not VOICE_ID.fullmatch(voice["voice_id"]) \
            or not isinstance(voice.get("version"), str) or not VERSION.fullmatch(voice["version"]) \
            or not isinstance(languages, dict) or not languages or not set(languages) <= set(LANGUAGES):
        raise ValueError("voice.json")
    return voice["voice_id"], voice["version"], sorted(languages)


def probe(relay):
    """GET /health of the relay's TTS: its status, else unreachable | timeout."""
    conn = connect(relay.scheme, relay.host, relay.port, CONNECT_S)
    try:
        return health(conn, relay.base, relay.token)
    except TimeoutError:
        return "timeout"
    except (OSError, http.client.HTTPException):
        return "unreachable"
    finally:
        conn.close()


def failure(code, detail=None):
    return {"event": "result", "ok": False, "error": code, "detail": detail}


def upload(relay, path, voice_id, emit):
    """PUT the pack at path to <tts>/voices/<voice_id>, emitting progress lines: None once installed, else the
    failed result line."""
    size = os.path.getsize(path)
    conn = connect(relay.scheme, relay.host, relay.port, CONNECT_S)
    try:
        conn.connect()
        conn.sock.settimeout(INSTALL_S)
        conn.putrequest("PUT", f"{relay.base}/voices/{voice_id}")
        for name, value in {"Content-Type": "application/x-tar", "Content-Length": str(size),
                            **auth_headers(relay.token)}.items():
            conn.putheader(name, value)
        conn.endheaders()
        sent, shown = 0, 0.0
        try:
            with open(path, "rb") as pack:
                while chunk := pack.read(CHUNK):
                    conn.send(chunk)
                    sent += len(chunk)
                    if sent / size - shown >= 0.01 or sent == size:
                        shown = sent / size
                        emit({"event": "progress", "stage": "upload", "fraction": round(shown, 4)})
            emit({"event": "progress", "stage": "install", "fraction": 0})
        except (BrokenPipeError, ConnectionResetError):
            pass  # the service answers some refusals (507, 413) before it has read the whole pack
        response = conn.getresponse()
        raw = response.read()
    except TimeoutError:
        return failure("timeout")
    except (OSError, http.client.HTTPException):
        return failure("unreachable")
    finally:
        conn.close()
    if response.status == 200:
        emit({"event": "progress", "stage": "install", "fraction": 1})
        return None
    if response.status == 401:
        return failure("http_401")
    try:
        reply = json.loads(raw)
    except ValueError:
        reply = None
    if not isinstance(reply, dict) or not isinstance(reply.get("error"), str):
        return failure(f"http_{response.status}")
    detail = reply.get("detail")
    return failure(reply["error"], detail if detail is None or isinstance(detail, str) else json.dumps(detail))


def language(languages, current):
    """The language to bind a voice in: current when the pack has it, else zh when it has it, else its first."""
    for choice in (current, "zh"):
        if choice in languages:
            return choice
    return languages[0]
