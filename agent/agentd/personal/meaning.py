"""How close two texts are in meaning, from a table with one vector per word (blink-multilingual-64M, NOTICE)."""
import functools
import logging
from pathlib import Path
import re
import unicodedata

LOG = logging.getLogger(__name__)
_AGENTD = Path(__file__).resolve().parents[1]
# In the app; in a checkout, where tools/release/meaning_model.py makes it.
FOLDERS = (_AGENTD.parent / "meaning", _AGENTD.parents[1] / ".local/cache/meaning/6107aafa")
WORDS, VECTORS = "words.txt", "words.npy"
KEPT_TEXTS = 10000  # more than the texts of one search, each some KB
SENTENCE = re.compile(r"(?<=[。！？!?\n])|(?<=\. )")
_CJK = re.compile("[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U0002ceaf\U0002f800-\U0002fa1f]")


def _spaced(ch):
    """ch as the model's tokenizer reads it: Chinese characters and punctuation are words of their own."""
    kind = unicodedata.category(ch)[0]
    if ch.isspace():
        return " "
    if kind == "C":
        return ""
    return f" {ch} " if kind == "P" or ch in "$+<=>^`|~" or _CJK.match(ch) else ch


class Encoder:
    def __init__(self, folder):
        import numpy
        # Chinese words found before a text is split, an empty line, then the pieces the rest is made of (## inside a word).
        whole, pieces = (part.split("\n") for part in (folder / WORDS).read_text(encoding="utf-8").split("\n\n"))
        self.whole = {word: row for row, word in enumerate(whole)}
        self.pieces = {word: row for row, word in enumerate(pieces, len(whole))}
        self.longest = max(map(len, whole))
        self.table = numpy.load(folder / VECTORS, mmap_mode="r")

    def _rows(self, text):
        at = rest = 0
        while at < len(text):
            size = next((n for n in range(self.longest, 1, -1) if text[at:at + n] in self.whole), 0) if text[at] > "\u3000" else 0
            if size:
                yield from self._split(text[rest:at])
                yield self.whole[text[at:at + size]]
                rest = at + size
            at += size or 1
        yield from self._split(text[rest:])

    def _split(self, text):
        for run in "".join(map(_spaced, text.lower())).split():
            for word in (run[i:i + 100] for i in range(0, len(run), 100)):
                start, found = 0, []
                while start < len(word):
                    prefix = "##" if start else ""
                    end = next((end for end in range(len(word), start, -1) if prefix + word[start:end] in self.pieces), None)
                    if end is None:
                        found = []
                        break
                    found.append(self.pieces[prefix + word[start:end]])
                    start = end
                yield from found

    def vector(self, text):
        import numpy
        total = self.table[list(self._rows(text))].sum(0, dtype=numpy.float32)
        return total / max(float(numpy.linalg.norm(total)), 1e-9)


@functools.cache
def encoder():
    """None without the model's files, or when they cannot be read."""
    try:
        # Asking for a file raises too, in a folder that may not be read.
        folder = next((folder for folder in FOLDERS if (folder / VECTORS).is_file()), None)
        if folder is not None:
            return Encoder(folder)
        LOG.warning("no %s in %s: she finds memories by their words only", VECTORS, " or ".join(map(str, FOLDERS)))
    except (OSError, ValueError):
        LOG.warning("%s cannot be read: she finds memories by their words only", WORDS, exc_info=True)
    return None


@functools.lru_cache(maxsize=KEPT_TEXTS)
def _sentences(text):
    import numpy
    return numpy.array([encoder().vector(part) for part in SENTENCE.split(text) if part.strip()] or [encoder().vector("")])


def closeness(query, texts):
    """The cosine of query and the closest sentence of each of texts."""
    if not texts:
        return []
    import numpy
    found = [_sentences(text) for text in texts]
    starts = numpy.cumsum([0, *map(len, found[:-1])])
    return numpy.maximum.reduceat(numpy.concatenate(found) @ encoder().vector(query), starts).tolist()
