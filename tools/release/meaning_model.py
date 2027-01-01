#!/usr/bin/env python3
"""Makes the word table agentd finds memories by meaning with (agent/agentd/personal/meaning.py) in this checkout's
.local/cache, once: blink-multilingual-64M (MIT) cut to the scripts of Chinese, Japanese and English, in int8.

Usage: <a Python with numpy> -I tools/release/meaning_model.py"""
import json
from pathlib import Path
import re
import sys
import tempfile

import numpy

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(Path(__file__).resolve().parent), str(ROOT / 'agent/agentd')]
from harness_runtime import fetch  # noqa: E402
from personal.meaning import FOLDERS, VECTORS, WORDS  # noqa: E402

OUT = FOLDERS[1]
SOURCE = 'https://huggingface.co/minishlab/blink-multilingual-64M/resolve/6107aafa513a61d25f7604a2f392f1c0caeca0c9/'
FILES = {'tokenizer.json': 'ef35c27d219591f17dede1e0c14f4c5b9ccf5240faad4b1bb24bcbf51470b97d',
         'model.safetensors': 'e5709f744dde2ccdff6799e608308765cb55f7ca9287f33f38bfe2d4a965b3d0'}
KEPT = re.compile('[\x21-\x7e\u00a0-\u00ff\u2010-\u206f\u20a0-\u20bf\u2100-\u27bf\u3000-\u30ff\u31f0-\u31ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]+')


def embeddings(path):
    """The one tensor of a safetensors file: the length of its JSON header in 8 bytes, the header, the data."""
    with path.open('rb') as file:
        size = int.from_bytes(file.read(8), 'little')
        [tensor] = json.loads(file.read(size)).values()
    return numpy.memmap(path, '<f4', 'r', 8 + size, tuple(tensor['shape']))


def make(source, out):
    tokenizer = json.loads((source / 'tokenizer.json').read_text(encoding='utf-8'))
    whole = {token['content']: token['id'] for token in tokenizer['added_tokens'] if not token['special']}
    # [PAD] and the like are no words.
    pieces = {word: row for word, row in tokenizer['model']['vocab'].items()
              if KEPT.fullmatch(word) and not (word[0] == '[' and len(word) > 2)}
    table = embeddings(source / 'model.safetensors')[[*whole.values(), *pieces.values()]]
    (out / WORDS).write_text('\n'.join(whole) + '\n\n' + '\n'.join(pieces), encoding='utf-8', newline='\n')
    numpy.save(out / VECTORS, numpy.round(table / numpy.abs(table).max() * 127).astype(numpy.int8))


if __name__ == '__main__' and not OUT.is_dir():
    OUT.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.meaning-', dir=OUT.parent) as temporary:
        # Not in temporary: on Windows that directory admits only administrators, and what is moved out of it keeps its ACL.
        source, made = Path(temporary, 'source'), Path(temporary + '.made')
        for name, sha256 in FILES.items(): fetch(SOURCE + name, source / name, sha256)
        made.mkdir()
        make(source, made)
        made.rename(OUT)
