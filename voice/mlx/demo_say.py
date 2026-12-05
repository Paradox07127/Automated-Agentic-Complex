"""Type a line, hear it as gsv_mlx_server streams it, and see first-audio latency and RTF per line. Starts the text
sidecar and the server itself (--base, --models, --sidecar-python, --sidecar-script), or uses one already running
(--url). Needs sounddevice beside requirements.lock. --out writes each line's audio to a WAV instead of playing it."""
import argparse
import json
import os
import socket
import subprocess
import sys
import time
import urllib.request
import wave

HERE = os.path.dirname(os.path.abspath(__file__))


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def launch(a, log_dir):
    """Starts the sidecar and the server; returns (url, processes) once /health says ready."""
    base = a.base
    env = dict(os.environ, GSV_G2PW_MODEL=base + "/frontend/g2pw", GSV_BERT_DIR=base + "/frontend/bert_tokenizer",
               NLTK_DATA=base + "/nltk_data", GSV_FAST_LANGDETECT=base + "/frontend/fast_langdetect",
               OPEN_JTALK_DICT_DIR=base + "/frontend/open_jtalk_dic_utf_8-1.11", HF_HUB_OFFLINE="1", PYTHONUTF8="1")
    sport, port = free_port(), free_port()
    os.makedirs(log_dir, exist_ok=True)
    procs = [subprocess.Popen([a.sidecar_python, "-B", a.sidecar_script, "--host", "127.0.0.1", "--port", str(sport)],
                              env=env, cwd=log_dir, stdout=open(log_dir + "/sidecar.log", "w"), stderr=subprocess.STDOUT),
             subprocess.Popen([sys.executable, "-u", HERE + "/gsv_mlx_server.py", "--port", str(port), "--token", a.token,
                               "--models", a.models, "--sidecar", f"127.0.0.1:{sport}", "--log-dir", log_dir,
                               "--allow-path", os.path.dirname(os.path.abspath(a.ref))],
                              env=env, cwd=log_dir, stdout=open(log_dir + "/server.log", "w"), stderr=subprocess.STDOUT)]
    url, t = f"http://127.0.0.1:{port}", time.perf_counter()
    while True:
        if any(p.poll() is not None for p in procs):
            sys.exit(f"a process exited before ready; see {log_dir}")
        try:
            h = json.loads(request(url, a.token, "/health"))
            if h["engine"] == "ready" and h["sidecar"]:
                break
        except OSError:
            pass
        time.sleep(0.1)
    print(f"server ready in {time.perf_counter() - t:.1f} s (logs: {log_dir})")
    return url, procs


def request(url, token, path, body=None):
    r = urllib.request.Request(url + path, data=body and json.dumps(body, ensure_ascii=False).encode(),
                               headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
    with urllib.request.urlopen(r, timeout=300) as resp:
        return resp.read()


def say(a, url, text, n):
    """Streams text; plays each chunk as it arrives (or collects it for --out); prints the timings."""
    request(url, a.token, "/set_gpt_weights?weights_path=" + a.voice)
    body = dict(text=text, text_lang=a.lang, voice=a.voice, ref_audio_path=os.path.abspath(a.ref),
                prompt_text=a.prompt_text, prompt_lang=a.prompt_lang, stream=True)
    r = urllib.request.Request(url + "/tts", data=json.dumps(body, ensure_ascii=False).encode(),
                               headers={"Authorization": "Bearer " + a.token, "Content-Type": "application/json"})
    out = None
    if not a.out:
        import sounddevice
        out = sounddevice.RawOutputStream(samplerate=48000, channels=1, dtype="int16")
        out.start()
    t0, first, pcm, carry = time.perf_counter(), None, bytearray(), b""
    with urllib.request.urlopen(r, timeout=300) as resp:
        resp.read(44)
        while chunk := resp.read1(65536):
            first = first or time.perf_counter() - t0
            chunk, carry = carry + chunk, b""
            if len(chunk) % 2:  # s16 samples may split across reads
                chunk, carry = chunk[:-1], chunk[-1:]
            pcm += chunk
            if out is not None:
                out.write(chunk)
    total, audio = time.perf_counter() - t0, len(pcm) / 96000
    if out is not None:
        out.stop()  # returns once the queued audio has played
        out.close()
    else:
        path = os.path.join(a.out, f"line-{n:03d}.wav")
        with wave.open(path, "wb") as w:
            w.setnchannels(1), w.setsampwidth(2), w.setframerate(48000), w.writeframes(bytes(pcm))
        print("  wrote", path)
    print(f"  first audio {first:.2f} s | generated in {total:.2f} s | audio {audio:.2f} s | RTF {total / audio:.2f}")


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--url", help="a running gsv_mlx_server; otherwise one is started")
    ap.add_argument("--token", default="demo")
    ap.add_argument("--base", help="gsv base directory (frontend/, nltk_data/) for the sidecar")
    ap.add_argument("--models", help="the server's --models: the gsv base directory with voices/")
    ap.add_argument("--sidecar-python")
    ap.add_argument("--sidecar-script", help="gsv.cpp tools/text_sidecar.py")
    ap.add_argument("--voice", required=True)
    ap.add_argument("--ref", required=True, help="reference audio")
    ap.add_argument("--prompt-text", required=True, help="what the reference audio says")
    ap.add_argument("--prompt-lang", default="zh")
    ap.add_argument("--lang", default="zh")
    ap.add_argument("--text", action="append", help="say these lines and exit, instead of reading stdin")
    ap.add_argument("--out", help="directory for WAVs instead of playing")
    ap.add_argument("--log-dir", default=os.path.join(os.environ.get("TMPDIR", "/tmp"), "gsv-mlx-demo"))
    a = ap.parse_args()
    url, procs = (a.url, []) if a.url else launch(a, a.log_dir)
    if a.out:
        os.makedirs(a.out, exist_ok=True)
    try:
        lines = a.text or iter(lambda: input("> "), "")
        for n, line in enumerate(lines):
            if line.strip():
                say(a, url, line.strip(), n)
    except (EOFError, KeyboardInterrupt):
        pass
    finally:
        for p in procs:
            p.terminate()


if __name__ == "__main__":
    main()
