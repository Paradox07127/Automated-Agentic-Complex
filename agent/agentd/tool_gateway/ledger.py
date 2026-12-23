import json
import time


class Effect:
    """One prepared effect. replay is the answer for an id prepared before (None for a new one)."""
    def __init__(self, ledger, effect_id, old):
        self.ledger, self.effect_id, self.settled = ledger, effect_id, old is not None
        self.replay = None if old is None else \
            old["receipt"] if old["state"] == "committed" else {"error": {"code": "effect_unknown"}}

    def settle(self, state, receipt):
        self.ledger.settle(self.effect_id, state, receipt)
        self.settled = True

    def __enter__(self):
        return self

    def __exit__(self, kind, error, trace):
        # Only an Exception settles: a process exit leaves the row prepared for the restart sweep.
        if kind is not None and issubclass(kind, Exception) and not self.settled:
            self.settle("unknown", {"effect": "unknown"})
        return False


class EffectLedger:
    def __init__(self, run_store):
        self.db, self.lock = run_store.db, run_store.lock

    def prepare(self, effect_id, run_id, tool, input_hash):
        with self.lock:
            old = self.db.execute("SELECT * FROM character_effects WHERE effect_id=?", (effect_id,)).fetchone()
            if old:
                value = dict(old)
                if value["input_hash"] != input_hash or value["run_id"] != run_id:
                    raise ValueError("effect_conflict")
                value["receipt"] = json.loads(value["receipt"]) if value["receipt"] else None
                return value
            self.db.execute("INSERT INTO character_effects VALUES(?,?,?,?,?,?,?)",
                            (effect_id, run_id, tool, input_hash, "prepared", None, time.time()))
            self.db.commit()
            return None

    def settle(self, effect_id, state, receipt):
        with self.lock:
            self.db.execute("UPDATE character_effects SET state=?,receipt=? WHERE effect_id=?",
                            (state, json.dumps(receipt, ensure_ascii=False), effect_id))
            self.db.commit()

    def effect(self, effect_id, run_id, tool, input_hash):
        return Effect(self, effect_id, self.prepare(effect_id, run_id, tool, input_hash))

    def effects(self, run_id):
        with self.lock:
            rows = self.db.execute("SELECT * FROM character_effects WHERE run_id=? ORDER BY at", (run_id,)).fetchall()
        return [{**dict(row), "receipt": json.loads(row["receipt"]) if row["receipt"] else None} for row in rows]

    def acknowledge(self, run_id):
        """The tools whose effect in that run was never confirmed. The user's going on settles them: no later run is told again."""
        left = [e for e in self.effects(run_id) if e["state"] not in ("committed", "acknowledged")]
        for effect in left:
            self.settle(effect["effect_id"], "acknowledged", effect["receipt"])
        return [e["tool"] for e in left]
