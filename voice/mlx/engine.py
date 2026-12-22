"""The resident MLX v5turbo engine behind gsv_mlx_server: base models, the current voice's AR, per-reference cache,
segment streaming as gsv_server does it, and unloading after a quiet spell."""
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
import ctypes
import glob
import json
import os
import random
import re
import sys
import threading
import time
import urllib.request

import mlx.core as mx
import numpy as np

from ar_fast import FastAR
from ar_gguf import load_ar
from audio import load_audio
import base_gguf
from gsvmlx.pipeline import build_sovits_v3, build_vocoder_v4, denorm_spec, norm_spec
from gsvmlx.sovits.cfm import synthesize_v5_mel
from gsvmlx.text.bert import BertModel
from gsvmlx.text.hubert import HubertModel
from gsvmlx.text.mel_frontend import mel_spectrogram, spectrogram

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tts-service"))
import postprocess  # noqa: E402  the ws service's `fix`, numpy only

SR = 48000
# The base model's files, as agentd's gsv_base_manifest.json names them (gsv_cpp.py BASE_FILES).
BASE_FILES = {"bert": "gsv-bert-f16.gguf", "hubert": "gsv-hubert-f16.gguf", "cond": "gsv-cond-f16.gguf",
              "dit": "gsv-dit-f16all.gguf", "refcode": "gsv-refcode.gguf", "vocoder": "gsv-vocoder-f32.gguf"}
QOS_CLASS_USER_INTERACTIVE = 0x21  # <sys/qos.h>
PUNCT = set("。！？；：，、…—.!?;:,~\n")
UP_SPLITS = "，。？！,.?!~:：—…"  # upstream TextPreprocessor's splits: sentence ends it checks for


def split_text_stream(text, min_chars=4, max_chars=60):
    """gsv_server's streaming split (svc_core.h:317): cut after punctuation, join pieces up to min_chars (4, as
    gsv_server does), hard-cut any piece longer than max_chars."""
    raw, cur = [], ""
    for ch in text:
        cur += ch
        if ch in PUNCT:
            raw.append(cur)
            cur = ""
    if cur:
        raw.append(cur)
    out, acc = [], ""
    for s in raw:
        if len(s) > max_chars:
            if acc:
                out.append(acc)
                acc = ""
            out += [s[i:i + max_chars] for i in range(0, len(s), max_chars)]
            continue
        acc += s
        if len(acc) >= min_chars:
            out.append(acc)
            acc = ""
    if acc:
        out.append(acc)
    return out or [text]


def upstream_mark(lang):
    """The mark upstream pads and ends text with: . for English, else 。."""
    return "." if lang == "en" else "。"


def upstream_text(text, lang):
    """Upstream pre_seg_text's padding: a leading mark when the text's first clause is under 4 characters (else a
    short line is spoken too fast)."""
    text = text.strip("\n")
    if text and text[0] not in UP_SPLITS and len(re.split(f"[{re.escape(UP_SPLITS)}]", text)[0].strip()) < 4:
        text = upstream_mark(lang) + text
    return text


def end_stop(text, lang):
    """text with a trailing mark unless it is empty or already ends in one of upstream's splits, as upstream does per
    segment and for the reference text."""
    return text if not text or text[-1] in UP_SPLITS else text + upstream_mark(lang)


def text_segments(text, lang):
    """text's streamed segments as gsv_server cuts them: split first, then pad the first segment, end each."""
    segs = split_text_stream(text.strip("\n"))
    segs[0] = upstream_text(segs[0], lang)
    return [end_stop(s, lang) for s in segs]


class LRU(OrderedDict):
    def __init__(self, size):
        super().__init__()
        self.size = size

    def get_or(self, key, make):
        if key in self:
            self.move_to_end(key)
            return self[key]
        value = self[key] = make()
        while len(self) > self.size:
            self.popitem(last=False)
        return value


class Engine:
    def __init__(self, models_dir, sidecar, idle_unload_s, log):
        """models_dir: the gsv base directory (its GGUFs, voices/ beside them); sidecar: (host, port) of
        text_sidecar.py; idle_unload_s: seconds without a request before the models are released (0 = never)."""
        self.models_dir, self.sidecar, self.idle_unload_s, self.log = models_dir, sidecar, idle_unload_s, log
        self.lock = threading.Lock()  # one request (load, voice switch or synthesis) at a time
        # MLX streams are per thread and a lazy array only evaluates on the thread that built it, so every MLX call
        # runs on this one thread.
        self._mlx = ThreadPoolExecutor(1, thread_name_prefix="mlx", initializer=lambda: ctypes.CDLL(None)
                                       .pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0))
        self._g2p = ThreadPoolExecutor(1, thread_name_prefix="g2p")  # sidecar calls, off the MLX thread
        self.texts = LRU(64)  # (text, lang) -> (phone ids, [1024, phones] BERT features)
        self.voice = ""  # the current voice's name; "" before the first switch
        self.loaded = False
        self.last_used = time.monotonic()
        self.run(self._unload)
        if idle_unload_s > 0:
            threading.Thread(target=self._idle_loop, daemon=True).start()

    def run(self, fn, *args):
        return self._mlx.submit(fn, *args).result()

    # ---- models ----
    def _unload(self):
        if getattr(self, "gpt", None) is not None:
            self.gpt._steps.clear()  # its compiled steps close over it: a cycle only a full GC would free
        self.bert = self.sov = self.voc = self.gpt = None
        self.voice_ar = None  # (name, ar path) of the loaded AR
        self.refs = LRU(4)
        self.vocs = LRU(64)  # mel length -> the vocoder compiled for it; as many as cached texts
        self.loaded = False
        mx.clear_cache()

    def _base(self, part):
        return os.path.join(self.models_dir, BASE_FILES[part])

    def ensure_loaded(self):
        with self.lock:
            self.run(self._load)

    def _load(self):
        if self.loaded:
            return
        t = time.perf_counter()
        self.bert = BertModel(*base_gguf.load_bert(self._base("bert")))
        self.sov = build_sovits_v3(*base_gguf.load_sovits(self._base("cond"), self._base("dit"), self._base("refcode")))
        self.voc = build_vocoder_v4(*base_gguf.load_vocoder(self._base("vocoder")))
        self.loaded = True
        self.log(f"base loaded in {time.perf_counter() - t:.2f} s")
        t = time.perf_counter()
        self._warm()
        self.log(f"base warmed in {time.perf_counter() - t:.2f} s")

    def _warm(self):
        """Runs BERT, the reference path, decode_encp, the DiT and the vocoder once on synthetic input, so the first
        request does not pay for MLX's graph tracing and Metal pipeline builds."""
        rng = np.random.default_rng(0)
        mx.eval(self.bert.get_bert_feature(mx.array([[101] + [100] * 8 + [102]], mx.int32), mx.ones((1, 10)), [2] * 8))
        noise = lambda n: (rng.standard_normal(n) * 0.05).astype(np.float32)
        ref = self._ref(noise(16000 * 5), noise(32000 * 5), [int(i) for i in rng.integers(1, 300, 30)],
                        np.zeros((1024, 30), np.float32))
        codes = mx.array(rng.integers(0, 1024, (1, 60)), mx.int32)
        self._synth(ref, codes, [int(i) for i in rng.integers(1, 300, 20)], 1.0, 4, 0.0, mx.random.key(0))

    def _idle_loop(self):
        while True:
            time.sleep(5)
            if (self.loaded and time.monotonic() - self.last_used > self.idle_unload_s
                    and self.lock.acquire(blocking=False)):
                try:
                    self.run(self._unload)
                    self.log(f"models released after {self.idle_unload_s} s idle")
                finally:
                    self.lock.release()

    def voices(self):
        """{name: ar path} of every v5turbo voices/<dir>/manifest.json."""
        found = {}
        for path in glob.glob(os.path.join(self.models_dir, "voices", "*", "manifest.json")):
            doc = json.load(open(path, encoding="utf-8"))
            # The base files are always v5turbo's; a voice of another variant would speak on the wrong ones.
            if doc.get("version") == "v5turbo":
                found[doc["name"]] = os.path.join(os.path.dirname(path), doc["ar"])
        return found

    def _ar_path(self, name):
        """name's AR path, the loaded voice's without reading the manifests; KeyError when no manifest names it."""
        loaded = self.voice_ar
        return loaded[1] if loaded and loaded[0] == name else self.voices()[name]

    def switch_voice(self, name):
        """Load name's AR unless it is current; KeyError when no manifest names it."""
        with self.lock:
            self.run(self._switch, name, self._ar_path(name))

    def _switch(self, name, ar):
        self._load()
        if self.voice_ar != (name, ar):
            t = time.perf_counter()
            gpt = FastAR(load_ar(ar))
            gpt.warm((15, 1.0, 1.0, 1.35))  # gsv_server's sampling defaults; agentd sends none
            if self.gpt is not None:
                self.gpt._steps.clear()
            self.gpt, self.voice_ar, self.voice = gpt, (name, ar), name
            self.refs.clear()
            self.log(f"voice {name} loaded in {time.perf_counter() - t:.2f} s")

    # ---- text and reference ----
    def g2p(self, text, lang):
        req = urllib.request.Request(f"http://{self.sidecar[0]}:{self.sidecar[1]}/g2p",
                                     data=json.dumps({"text": text, "lang": lang}).encode(),
                                     headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=60) as r:
            return json.loads(r.read())

    def sidecar_alive(self):
        try:
            with urllib.request.urlopen(f"http://{self.sidecar[0]}:{self.sidecar[1]}/health", timeout=1) as r:
                return r.status == 200
        except OSError:
            return False

    def _bert(self, g):
        """[1024, phones] BERT features: per bert_seg scattered at its start (mixed language), else the whole text."""
        feats = np.zeros((1024, len(g["phones"])), np.float32)
        segs = g["bert_segs"] or ([{"ids": g["bert_ids"], "w2p": g["word2ph"], "start": 0}] if g["bert_ids"] else [])
        for s in segs:
            x = np.array(self.bert.get_bert_feature(mx.array([s["ids"]], mx.int32),
                                                    mx.ones((1, len(s["ids"])), mx.float32), s["w2p"]), np.float32)
            feats[:, s["start"]:s["start"] + x.shape[1]] = x
        return feats

    def text_prep(self, text, lang, g2p=None):
        """g2p: a future of self.g2p(text, lang) already sent, or None to call it here."""
        def make():
            g = g2p.result() if g2p else self.g2p(text, lang)
            return g["phones"], self._bert(g)
        return self.texts.get_or((text, lang), make)

    def ref_prep(self, ref_path, prompt_text, prompt_lang):
        prompt_text = end_stop(prompt_text.strip("\n"), prompt_lang)
        return self.refs.get_or((ref_path, os.path.getmtime(ref_path), prompt_text, prompt_lang), lambda: self._ref(
            load_audio(ref_path, 16000), load_audio(ref_path, 32000), *self.text_prep(prompt_text, prompt_lang)))

    def _ref(self, w16, w32, p_ids, p_bert):
        """The reference's prompt codes, mel and features; w16, w32: its audio at 16 and 32 kHz."""
        w16 = np.concatenate([w16, np.zeros(9600, np.float32)])  # + 0.3 s, as upstream
        hubert = HubertModel(*base_gguf.load_hubert(self._base("hubert")))
        prompt_sem = self.sov.extract_latent(mx.transpose(hubert(mx.array(w16[None])), (0, 2, 1)))
        refer = spectrogram(mx.array(w32[None]), 2048, 640, 2048)[:, :704, :]
        mask = mx.ones((1, 1, refer.shape[2]), dtype=refer.dtype)
        ge = self.sov.ref_enc(refer * mask, mask)
        fea_ref, ge = self.sov.decode_encp(prompt_sem[None], mx.array([p_ids], mx.int32), ge=ge)
        mel2 = norm_spec(mel_spectrogram(mx.array(w32[None]), 1280, 100, 32000, 320, 1280, 0, None))
        mx.eval(prompt_sem, fea_ref, ge, mel2)
        return dict(prompt_sem=prompt_sem, ge=ge, fea_ref=fea_ref, mel2=mel2, p_ids=p_ids, p_bert=p_bert)

    # ---- synthesis ----
    def segment(self, ref, text, p, timing, g2p=None):
        t = time.perf_counter()
        ids, bert = self.text_prep(text, p["text_lang"], g2p)
        timing["text"] += time.perf_counter() - t
        t = time.perf_counter()
        seq = self.gpt.infer(mx.array([ref["p_ids"] + ids], mx.int32),
                             mx.array(np.concatenate([ref["p_bert"], bert], axis=1)[None]), ref["prompt_sem"],
                             top_k=p["top_k"], top_p=p["top_p"], temperature=p["temperature"],
                             repetition_penalty=p["repetition_penalty"], early_stop_num=p["max_steps"], key=p["key"])
        mx.eval(seq)
        timing["ar"] += time.perf_counter() - t
        timing["tokens"] += int(seq.shape[1])
        t = time.perf_counter()
        audio = self._synth(ref, seq, ids, p["speed_factor"], p["sample_steps"], p["cfg_rate"], p["key"])
        timing["synth"] += time.perf_counter() - t
        return audio

    def _synth(self, ref, codes, ids, speed, steps, cfg, key):
        """48 kHz float32 PCM for semantic codes [1, T] and the segment's phone ids."""
        fea, _ = self.sov.decode_encp(codes[:, None, :], mx.array([ids], mx.int32), ge=ref["ge"], speed=speed)
        mel = synthesize_v5_mel(self.sov, ref["fea_ref"], fea, ref["mel2"], sample_steps=steps, cfg_rate=cfg, key=key)
        # Generator.infer would keep a compiled graph for every mel length it ever saw; self.vocs keeps the newest.
        mel = denorm_spec(mel).astype(self.voc.conv_pre.weight.dtype)
        audio = self.vocs.get_or(mel.shape[-1], lambda: mx.compile(self.voc.__call__))(mel).astype(mx.float32)
        mx.eval(audio)
        return np.array(audio, np.float32)[0, 0]

    def synth_stream(self, p, timing):
        """Yields float32 48 kHz PCM: each text segment's audio, with fragment_interval of silence between them.
        timing["voice"]: the voice it speaks with."""
        with self.lock:
            self.last_used = time.monotonic()
            name = timing["voice"] = p["voice"] or self.voice  # the current voice's AR is gone after an idle unload
            ar = self._ar_path(name) if name else None

            def begin():
                if name:
                    self._switch(name, ar)
                self._load()
                if self.gpt is None:
                    raise RuntimeError("no voice loaded")
                p["key"] = mx.random.key(p["seed"] if p["seed"] >= 0 else random.getrandbits(31))
                return self.ref_prep(p["ref_audio_path"], p["prompt_text"], p["prompt_lang"])
            segs = text_segments(p["text"], p["text_lang"])
            timing["segments"] = len(segs)
            lang = p["text_lang"]
            g2ps = [None if (seg, lang) in self.texts else self._g2p.submit(self.g2p, seg, lang) for seg in segs]
            try:
                t = time.perf_counter()
                ref = self.run(begin)
                timing["ref"] = time.perf_counter() - t
                job = self._mlx.submit(self.segment, ref, segs[0], p, timing, g2ps[0])
                for i in range(len(segs)):
                    audio = job.result()
                    last = i + 1 == len(segs)
                    if not last:  # the next segment generates while this one is post-processed and sent
                        job = self._mlx.submit(self.segment, ref, segs[i + 1], p, timing, g2ps[i + 1])
                    audio = postprocess.fix(audio, SR) if last else postprocess.suppress_lines(audio, SR)
                    yield audio
                    if not last and p["fragment_interval"] > 0:
                        yield np.zeros(int(p["fragment_interval"] * SR), np.float32)
            finally:
                self.run(mx.clear_cache)  # also after a client that hung up mid-stream
                self.last_used = time.monotonic()
