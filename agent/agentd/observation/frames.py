import json

from infra.canonical_json import dump
from observation.timeline import KEEP_S

TABLES = ("observation_analyses", "observation_frames")
IMAGE_KEEP_S = 2 * 3600
REJECT_KEEP = 24 * 3600  # seconds a task the user rejected stays away, and a title of theirs stays without work on its task


class Frames:
    """The pictures, texts and steps the activity store keeps of what she saw, and the tasks read from them."""

    def __init__(self, db):
        self.db, self.lock = db, db.lock  # never held into memory's
        self.epoch = 0  # a deletion since takes what was read before it along

    def expire(self, now):
        with self.lock:
            with self.db:
                self.db.execute("DELETE FROM observation_analyses WHERE at<?", (now - REJECT_KEEP,))
                self.db.execute("DELETE FROM observation_frames WHERE at<?", (now - KEEP_S,))
                self.db.execute("UPDATE observation_frames SET image=NULL WHERE image IS NOT NULL AND at<?", (now - IMAGE_KEEP_S,))
            self.db.execute("PRAGMA incremental_vacuum(2000)").fetchall()

    def clear(self, since=None):
        self.epoch += 1
        with self.lock, self.db:
            for table in TABLES:
                self.db.execute(f"DELETE FROM {table} WHERE at>=?", (float("-inf") if since is None else since,))
        self.db.truncate_wal()

    def delete_hidden(self, hides, summaries):
        """The frames of windows hides() names, and the analyses that cite one of summaries."""
        self.epoch += 1
        with self.lock, self.db:
            frames = [ident for ident, meta in self.db.execute("SELECT id, metadata FROM observation_frames") if hides(json.loads(meta))]
            sources = set(summaries)
            analyses = [ident for ident, raw in self.db.execute("SELECT id,dependencies FROM observation_analyses")
                        if any(d["id"] in sources for d in json.loads(raw))]
            for table, gone in zip(TABLES, (analyses, frames)):
                self.db.execute(f"DELETE FROM {table} WHERE id IN (SELECT value FROM json_each(?))", (dump(gone),))
        self.db.truncate_wal()
