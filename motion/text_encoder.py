"""The text encoder as the service holds it: loaded by warm() or the first prompt it has not read lately, closed again when idle."""
import contextlib
import re
import threading

import acts

IDLE_S = 900.0
FIRST = 'A person stands.'
KEPT = 256  # prompts
KANA_OR_HAN = re.compile('[\u3040-\u30ff\u3400-\u9fff]')


class LazyTextEncoder:
    """What the encoder load() gives, or text_encoder_multilingual.py's of directory, says of a prompt. It is closed after idle_s
    seconds without a new prompt (0: never)."""

    def __init__(self, directory, device, idle_s=IDLE_S, load=None):
        self.directory, self.device, self.idle_s, self.load = directory, device, idle_s, load
        self._kept = {}  # what the encoder said of the last KEPT prompts, the one read longest ago first
        self._encoder = None
        self._cold = True  # the encoder has read nothing since it loaded
        self._timer = None
        self._lock = threading.Lock()  # held while the encoder loads, encodes or closes

    def encode(self, prompt):
        """What the motion model reads: of the multilingual one, the float32 [4096] vector."""
        return self.encode_all([prompt])[0]

    def encode_all(self, prompts):
        """encode of each, the new ones read together."""
        return [said for said, _ in self._read([prompt.strip() for prompt in prompts])]

    def travels(self, prompt):
        """Whether the act goes somewhere. The words of an English prompt tell better than the encoder does."""
        return self._read([prompt.strip()])[0][1][0] if KANA_OR_HAN.search(prompt) else acts.travels(prompt)

    def goes(self, prompt):
        """Whether the act goes somewhere or turns her around, or may: PromptEncoder does not tell."""
        if not KANA_OR_HAN.search(prompt):
            return acts.goes(prompt)
        said = self._read([prompt.strip()])[0][1]
        return said is None or any(said)

    def warm(self):
        """Loads a closed encoder and has it read FIRST: what it reads first takes several times as long on CUDA."""
        with self._used() as encoder:
            if self._cold:
                encoder.embed_all([FIRST])
                self._cold = False

    def _read(self, prompts):
        said = {prompt: self._kept.pop(prompt) for prompt in dict.fromkeys(prompts) if prompt in self._kept}
        if new := [prompt for prompt in dict.fromkeys(prompts) if prompt not in said]:
            with self._used() as encoder:
                said |= zip(new, encoder.embed_all(new))
                self._cold = False
        self._kept |= said
        for prompt in list(self._kept)[:-KEPT]:
            del self._kept[prompt]
        return [said[prompt] for prompt in prompts]

    @contextlib.contextmanager
    def _used(self):
        """The encoder under _lock, loaded when it is closed. Its idle clock starts when the use ends."""
        with self._lock:
            if self._encoder is None:
                if self.load is None:
                    from text_encoder_multilingual import MultilingualEncoder  # needs torch, which server.py's own tests run without
                    self._encoder = MultilingualEncoder(self.directory, self.device)
                else:
                    self._encoder = self.load()
            if self._timer is not None:
                self._timer.cancel()
            try:
                yield self._encoder
            finally:
                if self.idle_s > 0:
                    self._timer = threading.Timer(self.idle_s, self._release)
                    self._timer.daemon = True
                    self._timer.start()

    def _release(self):
        with self._lock:
            if threading.current_thread() is self._timer:  # else it was used while this waited for the lock
                self._encoder.close()
                self._encoder, self._cold = None, True
