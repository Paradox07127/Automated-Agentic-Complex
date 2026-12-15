"""Stands in for gsv.cpp's gsv_server and tools/text_sidecar.py: the same flags, /health and --parent-pid watchdog;
the server also answers GET /set_gpt_weights, GET /metrics and POST /tts with stream: true as gsv_server does.

The first argument picks the program: "server" or "sidecar". Environment:
FAKE_GSV_RECORD     a file that gets one JSON line per start, {"who", "pid", "argv", "at"}, and per /tts request
                    ("tts", with its "body") and per stream the client left ("tts-disconnected"); "at" is time.time()
FAKE_GSV_DEVICES    what --list-devices prints
FAKE_GSV_LIST_S     seconds --list-devices takes before it records and prints
FAKE_GSV_SERVER_EXIT  set: the server prints a load error and exits 1, as when the default voice fails to load
FAKE_GSV_SIDECAR_NEVER_READY  set: the sidecar's /health keeps saying ready: false
FAKE_GSV_SIDECAR_WARM_FILE  a file: the sidecar's /health says ready: false until it exists, as while it warms its
                    Chinese front end
FAKE_GSV_SIDECAR_WARM_FAIL  set: the sidecar's warm-up thread dies of a missing module and its /health keeps saying
                    ready: false, each one logged after the traceback as text_sidecar.py logs them
FAKE_GSV_TTS_STATUS  an HTTP status /tts answers with a sidecar error instead of audio
FAKE_GSV_TTS_EMPTY  set: the stream ends after its WAV header, as when synthesis fails once streaming
FAKE_GSV_TTS_FAIL   set: synthesis fails after the first segment; the stream counts it in /metrics' errors and then
                    ends as a whole one does (gsv_server.cpp:1150-1157)
FAKE_GSV_TTS_HOLD   set: the stream keeps sending segments until the client disconnects
FAKE_GSV_HIDE_VOICES  set: a rescan finds no voice under <models>/voices"""
import argparse
import glob
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import struct
import sys
import threading
import time
from urllib.parse import parse_qs, urlsplit

SEGMENTS = 3  # segments a stream sends
SEGMENT_SAMPLES = 2400  # 48 kHz samples per segment


def record(who, **extra):
    path = os.environ.get("FAKE_GSV_RECORD")
    if not path:
        return
    line = (json.dumps({"who": who, "pid": os.getpid(), "argv": sys.argv[2:], "at": time.time(), **extra}) + "\n").encode()
    if os.name != "nt":
        with open(path, "ab") as file:
            file.write(line)
        return
    # Windows' "a" mode seeks to the end and then writes, so processes recording at once overwrite each other's lines; a
    # handle opened with only FILE_APPEND_DATA appends each WriteFile whole.
    import ctypes
    from ctypes import wintypes
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateFileW.restype = wintypes.HANDLE
    kernel32.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID, wintypes.DWORD,
                                     wintypes.DWORD, wintypes.HANDLE]
    kernel32.WriteFile.argtypes = [wintypes.HANDLE, wintypes.LPCVOID, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD),
                                   wintypes.LPVOID]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel32.CreateFileW(path, 0x4, 0x7, None, 4, 0x80, None)  # FILE_APPEND_DATA, share all, OPEN_ALWAYS
    if handle == wintypes.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        written = wintypes.DWORD()
        if not kernel32.WriteFile(handle, line, len(line), ctypes.byref(written), None):
            raise ctypes.WinError(ctypes.get_last_error())
    finally:
        kernel32.CloseHandle(handle)


def segment_pcm(index):
    """Segment index's s16le samples: a ramp that differs per segment."""
    return struct.pack(f"<{SEGMENT_SAMPLES}h", *((index * 1000 + n) % 30000 for n in range(SEGMENT_SAMPLES)))


def wav_stream_header():
    """The 44-byte WAV header gsv_server streams first, with 0xFFFFFFFF sizes (gsv_server.cpp:1076-1084)."""
    return (b"RIFF" + struct.pack("<I", 0xFFFFFFFF) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, 48000, 96000, 2, 16)
            + b"data" + struct.pack("<I", 0xFFFFFFFF))


def watch_parent(pid):
    def gone():
        if os.name == "nt":
            import ctypes
            kernel32 = ctypes.windll.kernel32
            handle = kernel32.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
            if not handle:
                return True
            ended = kernel32.WaitForSingleObject(handle, 0) == 0
            kernel32.CloseHandle(handle)
            return ended
        try:
            os.kill(pid, 0)
        except OSError:
            return True
        return False

    def loop():
        while not gone():
            time.sleep(0.2)
        os._exit(0)
    if pid:
        threading.Thread(target=loop, daemon=True).start()


def serve(port, health, routes=None):
    """routes: (method, path) -> callable(handler) for the server's own routes."""
    routes = routes or {}

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"  # a stream goes out chunked

        def log_message(self, *args):
            pass

        def do_GET(self):
            route = routes.get(("GET", urlsplit(self.path).path))
            if route is not None:
                return route(self)
            body = json.dumps(health()).encode() if self.path == "/health" else b"{}"
            self.send_response(200 if self.path == "/health" else 404)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            route = routes.get(("POST", urlsplit(self.path).path))
            if route is None:
                return answer(self, 404, {"code": "not_found", "message": self.path})
            route(self)
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()


def answer(handler, status, document):
    body = json.dumps(document).encode()
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json")
    handler.send_header("Content-Length", str(len(body)))
    handler.end_headers()
    handler.wfile.write(body)


def error(handler, status, code, message):
    """gsv_server's error body (gsv_server.cpp:105-107)."""
    answer(handler, status, {"message": message, "code": code})


def sidecar(argv):
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=9882)
    parser.add_argument("--parent-pid", type=int, default=0)
    args = parser.parse_args(argv)
    record("sidecar")
    watch_parent(args.parent_pid)
    never = os.environ.get("FAKE_GSV_SIDECAR_NEVER_READY")
    warm_file = os.environ.get("FAKE_GSV_SIDECAR_WARM_FILE")
    warm_fail = os.environ.get("FAKE_GSV_SIDECAR_WARM_FAIL")
    if warm_fail:
        def warm():
            raise ModuleNotFoundError("No module named 'cn2an'")
        thread = threading.Thread(target=warm, name="Thread-2 (warm)")
        thread.start()
        thread.join()

    def health():
        if warm_fail:
            print('[sidecar] "GET /health HTTP/1.1" 200 -', flush=True)
        return {"ok": True, "ready": not never and not warm_fail and (not warm_file or os.path.exists(warm_file)),
                "warm_ms": 0.0}
    serve(args.port, health)


def server(argv):
    values = {"--models": None, "--device": None, "--host": "127.0.0.1", "--port": "9880", "--sidecar": None,
              "--log-dir": None, "--token": None, "--parent-pid": "0"}
    allow, list_devices = [], False
    i = 0
    while i < len(argv):
        flag = argv[i]
        if flag == "--list-devices":
            list_devices = True
        elif flag == "--allow-path":
            i += 1
            allow.append(argv[i])
        elif flag in values:
            i += 1
            values[flag] = argv[i]
        else:
            print(f"unknown option {flag}", file=sys.stderr)
            sys.exit(2)
        i += 1
    if list_devices:
        time.sleep(float(os.environ.get("FAKE_GSV_LIST_S", "0")))
        record("list-devices")
        print(os.environ.get("FAKE_GSV_DEVICES", "ggml devices (0):"))
        return
    record("server")
    watch_parent(int(values["--parent-pid"]))
    if os.environ.get("FAKE_GSV_SERVER_EXIT"):
        print("[gsv_server] voice load failed", file=sys.stderr, flush=True)
        sys.exit(1)
    side_host, side_port = values["--sidecar"].rsplit(":", 1)

    def sidecar_alive():
        conn = http.client.HTTPConnection(side_host, int(side_port), timeout=1)
        try:
            conn.request("GET", "/health")
            return conn.getresponse().status == 200
        except OSError:
            return False
        finally:
            conn.close()

    def scan():
        """The voices under <models>/voices/*/manifest.json by their "name" (svc_core.h:466-523)."""
        if os.environ.get("FAKE_GSV_HIDE_VOICES"):
            return {"default"}
        names = {"default"}
        for path in glob.glob(os.path.join(values["--models"], "voices", "*", "manifest.json")):
            with open(path, encoding="utf-8") as file:
                names.add(json.load(file).get("name", os.path.basename(os.path.dirname(path))))
        return names
    voices = scan()
    errors = 0

    def authorized(handler):
        """Every route but /health needs the bearer token (gsv_server.cpp:829-836, svc_core.h:405-410)."""
        if values["--token"] is None or handler.headers.get("Authorization") == f"Bearer {values['--token']}":
            return True
        error(handler, 401, "unauthorized", "missing or invalid token")
        return False

    def set_gpt_weights(handler):
        """A voice it does not know is looked for again under voices/ first (gsv_server.cpp:987-1006)."""
        nonlocal voices
        if not authorized(handler):
            return
        want = parse_qs(urlsplit(handler.path).query).get("weights_path", [""])[0]
        if want not in voices:
            voices = scan()
            if want not in voices:
                return error(handler, 400, "bad_request", f"unknown voice '{want}'")
        answer(handler, 200, {"voice": want, "load_ms": 0.0})

    def metrics(handler):
        if not authorized(handler):
            return
        answer(handler, 200, {"tts_requests": 0, "errors": errors})

    def tts(handler):
        nonlocal errors
        if not authorized(handler):
            return
        body = json.loads(handler.rfile.read(int(handler.headers["Content-Length"])))
        record("tts", body=body)
        status = os.environ.get("FAKE_GSV_TTS_STATUS")
        if status:
            return error(handler, int(status), "sidecar", "text sidecar unreachable")
        ref = os.path.abspath(body.get("ref_audio_path", ""))
        if not any(ref.startswith(os.path.join(os.path.abspath(path), "")) for path in allow):  # gsv_server.cpp:334-336
            return error(handler, 403, "forbidden", "ref_audio_path is not under an allowed directory")
        if not os.path.exists(ref):
            return error(handler, 400, "bad_request", "ref_audio_path does not exist")
        if body.get("voice") and body["voice"] not in voices:  # no rescan here (gsv_server.cpp:1108-1110)
            return error(handler, 500, "engine", f"unknown voice: {body['voice']}")
        if body.get("stream") is not True:
            return error(handler, 501, "not_implemented", "the fake streams only")
        handler.send_response(200)
        handler.send_header("Content-Type", "audio/wav")
        handler.send_header("Transfer-Encoding", "chunked")
        handler.end_headers()

        def chunk(data):
            handler.wfile.write(b"%x\r\n%s\r\n" % (len(data), data))
            handler.wfile.flush()
        try:
            chunk(wav_stream_header())
            if not os.environ.get("FAKE_GSV_TTS_EMPTY"):
                index = 0
                deadline = time.monotonic() + 20
                while index < SEGMENTS or os.environ.get("FAKE_GSV_TTS_HOLD") and time.monotonic() < deadline:
                    chunk(segment_pcm(index))
                    index += 1
                    if os.environ.get("FAKE_GSV_TTS_FAIL"):
                        errors += 1
                        break
                    if os.environ.get("FAKE_GSV_TTS_HOLD"):
                        time.sleep(0.05)
            chunk(b"")
        except OSError:  # the client left: gsv_server stops at the next segment boundary (svc_core.h:1505,1531)
            record("tts-disconnected")
    serve(int(values["--port"]), lambda: {"ok": True, "engine": "ready", "voice": "default",
                                          "sidecar": sidecar_alive(), "queue": 0},
          {("GET", "/set_gpt_weights"): set_gpt_weights, ("GET", "/metrics"): metrics, ("POST", "/tts"): tts})


if __name__ == "__main__":
    {"server": server, "sidecar": sidecar}[sys.argv[1]](sys.argv[2:])
