#!/usr/bin/env python3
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
TEXT_DIM = 4096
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


def in_english(encoder, text):
    """text, or encoder's English translation of it when it has Chinese."""
    return encoder.translate(text) if CJK.search(text) else text


def embed_prompt(encoder, text):
    """encoder's embedding of text, of its English translation when text has Chinese."""
    return encoder.embed(in_english(encoder, text))


def translate_messages(text):
    """The chat messages asking for the English of text, a Chinese motion description."""
    messages = [{'role': 'system', 'content': TRANSLATE_SYSTEM}]
    for chinese, english in TRANSLATE_SHOTS:
        messages += [{'role': 'user', 'content': chinese}, {'role': 'assistant', 'content': english}]
    messages.append({'role': 'user', 'content': text})
    return messages


def translation(text, reply, t0):
    """The first line of reply (text when it has none), logged with the time since t0."""
    lines = reply.strip().splitlines()
    english = lines[0].strip() if lines else text
    print(f'translated in {(time.perf_counter() - t0) * 1000:.0f} ms: {text} -> {english}', file=sys.stderr, flush=True)
    return english


class EmbedCache:
    """Stripped prompt -> (float16 [4096] embedding, the English it embeds), kept in an .npz file (None: memory only); least
    recently used goes first. Safe across threads; the file is written on a timer WRITE_DELAY_S after a put, or by flush();
    a failed write is logged and the entry stays in memory."""

    def __init__(self, path, limit=DISK_CACHE):
        self.path = Path(path) if path else None
        self.limit = limit
        self._items = OrderedDict()
        self._lock = threading.Lock()
        self._write_lock = threading.Lock()
        self._timer = None
        if self.path is not None and self.path.exists():
            try:
                with np.load(self.path, allow_pickle=False) as z:
                    for prompt, vec, english in zip(z['prompts'].tolist(), z['vectors'], z['english'].tolist()):
                        self._items[prompt] = vec, english
            except (OSError, ValueError, zipfile.BadZipFile, KeyError) as exc:
                self._items.clear()
                print(f'embed cache {self.path} unreadable, starting empty: {exc}', file=sys.stderr, flush=True)

    def __len__(self):
        return len(self._items)

    def __contains__(self, prompt):
        return prompt in self._items

    def get(self, prompt):
        """(vector, English) of prompt, None when it is not kept."""
        with self._lock:
            entry = self._items.get(prompt)
            if entry is not None:
                self._items.move_to_end(prompt)
            return entry

    def put(self, prompt, vec, english):
        """Stores vec with the English it embeds and returns (the stored float16 copy, english)."""
        entry = np.asarray(vec, dtype=np.float16), english
        with self._lock:
            self._items[prompt] = entry
            self._items.move_to_end(prompt)
            while len(self._items) > self.limit:
                self._items.popitem(last=False)
            timer = None
            if self.path is not None and self._timer is None:
                timer = self._timer = threading.Timer(WRITE_DELAY_S, self.flush)
                timer.daemon = True
        if timer is not None:
            timer.start()
        return entry

    def flush(self):
        """Writes the file now when a put is not yet written."""
        with self._lock:
            timer, self._timer = self._timer, None
        if timer is not None:
            timer.cancel()
            self._write()

    def _write(self):
        # The snapshot is taken under the write lock so a later snapshot is never overwritten by an earlier one.
        with self._write_lock:
            with self._lock:
                items = list(self._items.items())
            tmp = self.path.with_name(f'.{self.path.name}.{os.getpid()}.tmp')
            try:
                with open(tmp, 'wb') as f:
                    np.savez(f, prompts=np.array([p for p, _ in items], dtype=str),
                             vectors=np.stack([v for _, (v, _) in items]) if items else np.zeros((0, TEXT_DIM), np.float16),
                             english=np.array([e for _, (_, e) in items], dtype=str))
                os.replace(tmp, self.path)
            except OSError as e:
                tmp.unlink(missing_ok=True)
                print(f'embed cache not written to {self.path}: {e}', file=sys.stderr, flush=True)


class LazyTextEncoder:
    """Embeddings from cache, else from an encoder made by load() on the first miss and closed after idle_s seconds
    without encoding (0: never). A cache hit takes only the cache's lock; loading, encoding and release share _lock,
    so a release never closes an encoder in use."""

    def __init__(self, load, idle_s, cache, clock=time.monotonic):
        self._load = load
        self.idle_s = idle_s
        self.cache = cache
        self._clock = clock
        self._encoder = None
        self._last = 0.0
        self._timer = None
        self._lock = threading.Lock()

    @property
    def loaded(self):
        return self._encoder is not None

    def status(self):
        return {'loaded': self.loaded, 'cache_size': len(self.cache)}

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
            if self._encoder is None:
                self._encoder = self._load()
            try:
                english = in_english(self._encoder, text)
                vec = self._encoder.embed(english)
            finally:
                self._used()
        return self.cache.put(text, vec, english)

    def warm(self):
        """Loads the encoder if it is closed and restarts the idle clock; True when it loaded now."""
        with self._lock:
            loading = self._encoder is None
            if loading:
                self._encoder = self._load()
            self._used()
            return loading

    def _used(self):
        """Restarts the idle clock and arms the release for idle_s from now; called under _lock."""
        self._last = self._clock()
        if self.idle_s > 0:
            self._arm(self.idle_s)

    def _arm(self, delay):
        if self._timer is not None:
            self._timer.cancel()
        self._timer = threading.Timer(delay, self.release_if_idle)
        self._timer.daemon = True
        self._timer.start()

    def release_if_idle(self):
        with self._lock:
            if self._encoder is None or self.idle_s <= 0:
                return False
            left = self.idle_s - (self._clock() - self._last)
            if left > 0:
                self._arm(left)
                return False
            if self._timer is not None:
                self._timer.cancel()
                self._timer = None
            self._encoder.close()
            self._encoder = None
            return True


class MLXTranslator:
    """An MLX Qwen3 that turns Chinese motion descriptions into English."""

    def __init__(self, model_dir):
        import mlx.core as mx
        from mlx_lm import load as mlx_load

        self._mx = mx
        self.lm, self.tokenizer = mlx_load(str(model_dir))

    def translate(self, text):
        """English for a Chinese motion description: a greedy, non-thinking turn of the loaded Qwen3."""
        from mlx_lm import generate
        prompt = self.tokenizer.apply_chat_template(translate_messages(text), add_generation_prompt=True, tokenize=False,
                                                    enable_thinking=False)
        t0 = time.perf_counter()
        return translation(text, generate(self.lm, self.tokenizer, prompt=prompt, max_tokens=60, verbose=False), t0)

    def close(self):
        """Drops the weights and returns MLX's buffer cache to the system."""
        self.lm = self.tokenizer = None
        gc.collect()
        self._mx.clear_cache()
