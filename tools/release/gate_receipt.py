#!/usr/bin/env python3
"""Gate receipts (schema endfield-gate-receipt/v1): what tools/qa/gate.py ran, on which sources, and the result.

The store is <checkout>/.local/gate-receipts/<profile>/, one file per run. Stdlib only.
"""
import json
from pathlib import Path
import time

import source_fingerprint

SCHEMA = 'endfield-gate-receipt/v1'
KEEP = 20
# All worktrees share one store: a session's dev receipt must outlast a day of other runs until it lands.
KEEP_S = 24 * 3600
MAX_KEEP = 500
LATEST = 'gate-receipt.json'


def build(**fields):
    return dict(schema=SCHEMA, **fields)


def store_dir(checkout):
    return Path(checkout) / '.local/gate-receipts'


def write(receipt, logs=None, store=None):
    """Writes <logs>/gate-receipt.json and the store copy; returns the store path (None without a store)."""
    text = json.dumps(receipt, indent=1) + '\n'
    if logs is not None:
        Path(logs, LATEST).write_text(text, encoding='utf-8')
    if store is None:
        return None
    folder = Path(store, receipt['profile'])
    folder.mkdir(parents=True, exist_ok=True)
    stem = receipt['started_at'].replace('-', '').replace(':', '') + '-' + receipt['source']['fingerprint'][:12]
    # Two checkouts write and prune one store at once: each file is created exclusively, and an old one may be gone.
    path, n = folder / f'{stem}.json', 1
    while True:
        try:
            with open(path, 'x', encoding='utf-8') as stream:
                stream.write(text)
            break
        except FileExistsError:
            n += 1
            path = folder / f'{stem}-{n}.json'
    prune(runs(folder))
    return path


def prune(listed):
    """Deletes the old ones of the receipts listed, oldest first."""
    stale = time.time() - KEEP_S
    for n, old in enumerate(listed[:-KEEP]):
        try:
            if n < len(listed) - MAX_KEEP or old.stat().st_mtime < stale:
                old.unlink()
        except FileNotFoundError:
            pass


def runs(folder):
    """The per-run receipts in a profile folder, oldest first (names start with the UTC time)."""
    def order(path):
        stamp, _, run = path.stem.partition('-')
        fingerprint, _, sequence = run.partition('-')
        return stamp, fingerprint, int(sequence or 1)
    return sorted(Path(folder).glob('[0-9]*.json'), key=order)


def runner_digest(root, checkout=None):
    files = {name: source_fingerprint.digest(Path(root, name)) for name in source_fingerprint.RELEASE_TOOLS}
    files.update(source_fingerprint.profile_inputs(checkout or root))
    return source_fingerprint.fingerprint(files)
