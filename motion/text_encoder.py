"""The text encoder as the service holds it: loaded on the first prompt it has not read lately and closed again when idle."""
import functools
import re
import threading

import acts

IDLE_S = 900.0
KEPT = 256  # prompts
KANA_OR_HAN = re.compile('[\u3040-\u30ff\u3400-\u9fff]')


class LazyTextEncoder:
    """What the encoder load() gives, or text_encoder_multilingual.py's of directory, says of a prompt. It is closed after idle_s
    seconds without a new prompt (0: never)."""

    def __init__(self, directory, device, idle_s=IDLE_S, load=None):
        self.directory, self.device, self.idle_s, self.load = directory, device, idle_s, load
        self._read = functools.lru_cache(KEPT)(self._embed)
        self._encoder = None
        self._timer = None
        self._lock = threading.Lock()  # held while the encoder loads, encodes or closes

    def status(self):
        return {'kind': 'multilingual' if self.load is None else 'own', 'loaded': self._encoder is not None, 'cache_size': self._read.cache_info().currsize}

    def encode(self, prompt):
        """What the motion model reads: of the multilingual one, the float32 [4096] vector."""
        return self._read(prompt.strip())[0]

    def travels(self, prompt):
        """Whether the act goes somewhere. The words of an English prompt tell better than the encoder does."""
        return self._read(prompt.strip())[1][0] if KANA_OR_HAN.search(prompt) else acts.travels(prompt)

    def goes(self, prompt):
        """Whether the act goes somewhere or turns her around."""
        return any(self._read(prompt.strip())[1]) if KANA_OR_HAN.search(prompt) else acts.goes(prompt)

    def warm(self):
        with self._lock:
            self._used()

    def _embed(self, text):
        with self._lock:
            return self._used().embed(text)

    def _used(self):
        """The encoder, loaded when it is closed, its idle clock restarted; called under _lock."""
        if self._encoder is None:
            if self.load is None:
                from text_encoder_multilingual import MultilingualEncoder  # needs torch, which server.py's own tests run without
                self._encoder = MultilingualEncoder(self.directory, self.device)
            else:
                self._encoder = self.load()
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
