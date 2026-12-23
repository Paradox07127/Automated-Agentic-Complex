"""What the lazily loaded text encoders share: the embedding cache file, load on demand with idle release, and the
translation of Chinese motion descriptions, here by an MLX Qwen3 or Qwen3.5 on Apple Silicon.
"""
import gc
import os
import re
import sys
import threading
import time
import zipfile
from collections import OrderedDict
from pathlib import Path

import numpy as np

DISK_CACHE = 4096
WRITE_DELAY_S = 10.0  # a new embedding reaches the cache file at most this long after it was made
IDLE_S = 900.0
MAX_TOKENS = 512
CJK = re.compile(r'[\u3400-\u9fff]')
# The text encoders and the motion model only know English captions: a prompt with Chinese is translated before it is embedded.
TRANSLATE_SYSTEM = (
    "You translate a Chinese description of a human body motion into English for a text-to-motion model.\n"
    "Rules: write one plain English sentence that starts with 'A person'. Translate only what is said: never add a side "
    "(left/right), a count, a body part or an action that the Chinese does not state. Keep every side, count, direction "
    "and manner it does state. Use only English words. Output the sentence and nothing else.")
TRANSLATE_SHOTS = (
    ("挥手", "A person waves a hand."),
    ("举起右手，在头顶左右挥动几下，然后放下", "A person raises the right hand above the head, waves it side to side a few times, then lowers it."),
    ("害羞地双手放在身后", "A person shyly puts both hands behind the back."),
    ("踢腿", "A person kicks a leg."),
)


def translate_messages(text):
    """The chat messages asking for the English of text, a Chinese motion description."""
    turns = [('system', TRANSLATE_SYSTEM), *((role, said) for shot in TRANSLATE_SHOTS for role, said in zip(('user', 'assistant'), shot)),
             ('user', text)]
    return [{'role': role, 'content': said} for role, said in turns]


def translation(text, reply, t0):
    """The first line of reply (text when it has none), logged with the time since t0."""
    lines = reply.strip().splitlines()
    english = lines[0].strip() if lines else text
    print(f'translated in {(time.perf_counter() - t0) * 1000:.0f} ms: {text} -> {english}', file=sys.stderr, flush=True)
    return english


class EmbedCache:
    """Stripped prompt -> (float16 [4096] embedding, the English it embeds), kept in an .npz file (None: memory only); least
    recently used goes first. The file is written on a timer's thread WRITE_DELAY_S after a put."""

    def __init__(self, path):
        self.path = Path(path) if path else None
        self._items = OrderedDict()
        self._lock = threading.Lock()
        self._timer = None
        if self.path is not None and self.path.exists():
            try:
                with np.load(self.path, allow_pickle=False) as z:
                    self._items.update(zip(z['prompts'].tolist(), zip(z['vectors'], z['english'].tolist())))
            except (OSError, ValueError, zipfile.BadZipFile, KeyError) as exc:
                print(f'embed cache {self.path} unreadable, starting empty: {exc}', file=sys.stderr, flush=True)

    def __len__(self):
        return len(self._items)

    def get(self, prompt):
        """(vector, English) of prompt, None when it is not kept."""
        with self._lock:
            entry = self._items.get(prompt)
            if entry is not None:
                self._items.move_to_end(prompt)
            return entry

    def put(self, prompt, vec, english):
        """Stores vec with the English it embeds and returns the stored entry."""
        entry = np.asarray(vec, dtype=np.float16), english
        with self._lock:
            self._items[prompt] = entry
            if len(self._items) > DISK_CACHE:
                self._items.popitem(last=False)
            if self.path is not None and self._timer is None:
                self._timer = threading.Timer(WRITE_DELAY_S, self._write)
                self._timer.daemon = True
                self._timer.start()
        return entry

    def _write(self):
        with self._lock:
            self._timer = None
            items = list(self._items.items())
        tmp = self.path.with_name(f'.{self.path.name}.{os.getpid()}.tmp')
        try:
            with open(tmp, 'wb') as f:
                np.savez(f, prompts=np.array([p for p, _ in items]), vectors=np.stack([v for _, (v, _) in items]),
                         english=np.array([e for _, (_, e) in items]))
            os.replace(tmp, self.path)
        except OSError as e:
            tmp.unlink(missing_ok=True)
            print(f'embed cache not written to {self.path}: {e}', file=sys.stderr, flush=True)


class LazyTextEncoder:
    """Embeddings from cache, else from an encoder made by load() on the first miss and closed after idle_s seconds
    without encoding (0: never)."""

    def __init__(self, load, idle_s, cache):
        self._load = load
        self.idle_s = idle_s
        self.cache = cache
        self._encoder = None
        self._timer = None
        self._lock = threading.Lock()  # held while the encoder loads, encodes or closes

    @property
    def loaded(self):
        return self._encoder is not None

    def encode(self, prompt):
        return self._entry(prompt)[0]

    def english(self, prompt):
        """The English prompt is embedded as: its translation when it has Chinese."""
        return self._entry(prompt)[1]

    def _entry(self, prompt):
        text = prompt.strip()
        entry = self.cache.get(text)
        if entry is not None:
            return entry
        with self._lock:
            encoder = self._used()
            english = encoder.translate(text) if CJK.search(text) else text
            return self.cache.put(text, encoder.embed(english), english)

    def warm(self):
        with self._lock:
            self._used()

    def _used(self):
        """The encoder, loaded when it is closed, its idle clock restarted; called under _lock."""
        if self._encoder is None:
            self._encoder = self._load()
        if self._timer is not None:
            self._timer.cancel()
        if self.idle_s > 0:
            self._timer = threading.Timer(self.idle_s, self._release)
            self._timer.daemon = True
            self._timer.start()
        return self._encoder

    def _release(self):
        with self._lock:
            if threading.current_thread() is self._timer:  # else it was used while this waited for the lock
                self._encoder.close()
                self._encoder = None


class MLXTranslator:
    def __init__(self, model_dir):
        from mlx_lm import load
        self.lm, self.tokenizer = load(str(model_dir))

    def translate(self, text):
        """English for a Chinese motion description, by a greedy, non-thinking turn."""
        from mlx_lm import generate
        prompt = self.tokenizer.apply_chat_template(translate_messages(text), add_generation_prompt=True, tokenize=False,
                                                    enable_thinking=False)
        t0 = time.perf_counter()
        return translation(text, generate(self.lm, self.tokenizer, prompt=prompt, max_tokens=60, verbose=False), t0)

    def close(self):
        import mlx.core as mx
        self.lm = self.tokenizer = None
        gc.collect()
        mx.clear_cache()
