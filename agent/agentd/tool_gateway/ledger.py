import json
import time
import uuid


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


ACT = "desktop_act.said"  # the tool of a row that holds an act the user had to say or allow; its state is what became of it


class EffectLedger:
    def __init__(self, run_store):
        self.db, self.lock = run_store.db, run_store.lock

    def prepare(self, effect_id, run_id, tool, input_hash):
        with self.lock:
            old = self.db.execute("SELECT * FROM character_effects WHERE effect_id=?", (effect_id,)).fetchone()
            if old:
                value = dict(old)
                if value["input_hash"] != input_hash or value["run_id"] != run_id or value["tool"] != tool:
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
            rows = self.db.execute("SELECT * FROM character_effects WHERE run_id=? AND tool!=? ORDER BY at", (run_id, ACT)).fetchall()
        return [{**dict(row), "receipt": json.loads(row["receipt"]) if row["receipt"] else None} for row in rows]

    def note(self, run_id, state, act):
        """Keeps what became of an act of a run, for the whole conversation; the row's id, for became."""
        ident = f"{run_id}:act:{uuid.uuid4()}"
        with self.lock:
            self.db.execute("INSERT INTO character_effects VALUES(?,?,?,'',?,?,?)",
                            (ident, run_id, ACT, state, json.dumps(act, ensure_ascii=False), time.time()))
            self.db.commit()
        return ident

    def became(self, ident, state):
        """state: None for an act that was not sent. What the row says of the act is left as it is: it may have been deleted since."""
        with self.lock:
            if state is None:
                self.db.execute("DELETE FROM character_effects WHERE effect_id=?", (ident,))
            else:
                self.db.execute("UPDATE character_effects SET state=? WHERE effect_id=?", (state, ident))
            self.db.commit()

    def noted(self, run_id):
        """[(run id, state, act, Unix seconds)] of the acts noted in the conversation of a run, oldest first; of those done the last 40."""
        with self.lock:
            rows = self.db.execute("SELECT e.run_id, e.state, e.receipt, e.at FROM character_effects e JOIN character_runs r USING (run_id)"
                                   " WHERE e.tool=? AND r.conversation_id=(SELECT conversation_id FROM character_runs WHERE run_id=?)"
                                   " ORDER BY e.at", (ACT, run_id)).fetchall()
        done = [n for n, row in enumerate(rows) if row[1] == "done"]
        first = done[-40] if len(done) >= 40 else 0
        return [(run, state, json.loads(act), at) for n, (run, state, act, at) in enumerate(rows) if n >= first or state != "done"]

    def acknowledge(self, run_id):
        """The tools whose effect in that run was never confirmed. The user's going on settles them: no later run is told again."""
        with self.lock, self.db:
            left = self.db.execute("SELECT effect_id,run_id,tool,state,at FROM character_effects WHERE run_id=? AND tool!=?"
                                   " AND state NOT IN ('committed','acknowledged') ORDER BY at", (run_id, ACT)).fetchall()
            if left:
                self.db.executemany("UPDATE character_effects SET state='acknowledged' WHERE effect_id=? AND run_id=?"
                                    " AND tool=? AND state=? AND at=?", left)
            return [row["tool"] for row in left]
