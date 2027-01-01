import json
import threading
import time
import uuid
from brain.markers import unfelt, unmarked
from character_agent.services.jobs import WORD
from infra.store import open_private_db
from tool_gateway.ledger import ACT

RUN_STORE_SCHEMA = """
    CREATE TABLE IF NOT EXISTS character_runs (
      run_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, character_id TEXT NOT NULL,
      generation INTEGER NOT NULL, state TEXT NOT NULL, scope_id TEXT, task_id TEXT,
      dependencies TEXT NOT NULL DEFAULT '[]', result TEXT,
      started_at REAL NOT NULL, ended_at REAL, delivery_eligible INTEGER NOT NULL DEFAULT 0,
      delivery_revoked INTEGER NOT NULL DEFAULT 0, purpose TEXT, backend TEXT, model TEXT, usage TEXT,
      detail TEXT, redacted_reason TEXT);
    CREATE INDEX IF NOT EXISTS character_runs_by_task ON character_runs(task_id,started_at) WHERE task_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS character_runs_by_end ON character_runs(character_id,ended_at);
    CREATE TABLE IF NOT EXISTS character_run_events (
      run_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, metadata TEXT NOT NULL,
      at REAL NOT NULL, PRIMARY KEY(run_id,seq));
    CREATE TABLE IF NOT EXISTS character_run_items (
      run_id TEXT NOT NULL, item_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL,
      phase TEXT, status TEXT NOT NULL, name TEXT, summary TEXT, text TEXT NOT NULL,
      parent_item_id TEXT, created_at REAL NOT NULL, updated_at REAL NOT NULL, steps TEXT,
      PRIMARY KEY(run_id,item_id));
    CREATE TABLE IF NOT EXISTS character_effects (
      effect_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, tool TEXT NOT NULL,
      input_hash TEXT NOT NULL, state TEXT NOT NULL, receipt TEXT, at REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS character_metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS character_checkpoints (
      run_id TEXT PRIMARY KEY, task_id TEXT, data TEXT NOT NULL, at REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS character_interactions (
      request_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL,
      revision INTEGER NOT NULL, data TEXT, answer TEXT, created_at REAL NOT NULL, expires_at REAL NOT NULL,
      conversation_id TEXT, generation INTEGER NOT NULL DEFAULT 0);
"""

RUN_TABLES = ("character_run_items", "character_run_events", "character_effects", "character_checkpoints",
              "character_interactions", "character_runs")
ADDED = ("purpose", "backend", "model", "usage", "detail", "redacted_reason")  # columns a file from before them gets at open
DETAIL_KEEP = 48 * 3600
TERMINAL = frozenset(("completed", "failed", "cancelled", "interrupted"))
EVENT_METADATA = frozenset(("backend", "model", "tool", "tool_call_id", "task_id", "ok", "error", "outcome",
                            "revision", "source_run_id", "attempt", "tool_inventory_verified", "tool_count",
                            "queue_ms", "session_reused", "context_setup_ms", "adapter_ready_ms", "model_wait_ms",
                            "elapsed_ms", "duration_ms", "cli_version", "sdk_version", "work_kind",
                            "memory_open_ms",
                            "context_build_ms", "lock_wait_ms", "look_wait_ms", "effort", "reasoning_tokens",
                            "model_applied", "effort_applied", "request_id", "kernel", "decision", "by"))


def _run(row):
    value = dict(row)
    for key in ("dependencies", "result", "usage"):
        value[key] = json.loads(value[key]) if value[key] else None
    del value["detail"], value["redacted_reason"]
    value.pop("sdk_session_id", None)  # a column of older files
    return value


class RunStore:
    def __init__(self, path, retention=lambda: None, *, accepts_run=lambda _: True, forget_files=lambda run_ids, **_: None):
        """retention(): seconds a run item is kept after its last update, and a run after it ended; None keeps all.
        forget_files: WorkspaceService.forget_runs."""
        self.retention = retention
        self.accepts_run, self.forget_files = accepts_run, forget_files
        self.db = open_private_db(path, RUN_STORE_SCHEMA)
        self.lock = threading.RLock()  # never taken by who holds the user store's
        columns = {row[1] for row in self.db.execute("PRAGMA table_info(character_runs)")}
        for name in ADDED:
            if name not in columns:
                self.db.execute(f"ALTER TABLE character_runs ADD COLUMN {name} TEXT")
        self.db.execute("INSERT OR IGNORE INTO character_metadata VALUES('conversation_id',?)", (str(uuid.uuid4()),))
        cut_off = self.db.execute("UPDATE character_runs SET state='interrupted',ended_at=? WHERE state='running' RETURNING run_id,task_id",
                                  (time.time(),)).fetchall()
        self.cut_off = {task_id for run_id, task_id in cut_off if task_id and not run_id.startswith('bg-')}  # the work of chats, still to be told
        self.db.execute("UPDATE character_effects SET state='unknown' WHERE state='prepared'")
        self.db.commit()
        self._closed = False
        self._role_projection = None
        self._web_addresses = {}  # run id -> {page as the model reads it: its real address}; only in memory
        self._extracting = {}  # run id -> sources deleted before keep_detail, which follows finish
        self.redacted_sources = []  # the sources redact_extractions() was given, in order
        self._redacted_runs = {row[0] for row in self.db.execute('SELECT run_id FROM character_runs WHERE delivery_revoked=1')}
        self.expire()

    def expire(self):
        with self.lock:
            if self._closed:
                return
            expired = []
            with self.db:
                self.db.execute("UPDATE character_runs SET detail=NULL,redacted_reason='expired' WHERE detail IS NOT NULL"
                                " AND started_at<?", (time.time() - DETAIL_KEEP,))
                self.db.execute("DELETE FROM character_interactions WHERE created_at<? AND state NOT IN ('pending','answered','resuming')",
                                (time.time() - 48 * 3600,))
            with self.db:  # on its own: what fails here must not bring back what is older than 48 hours
                keep = self.retention()
                if keep is not None:
                    cutoff = time.time() - keep
                    self.db.execute("DELETE FROM character_run_items WHERE updated_at<?", (cutoff,))
                    ended = (f"SELECT run_id FROM character_runs WHERE state IN ({','.join('?' * len(TERMINAL))}) "
                             "AND ended_at<?")
                    expired = [row[0] for row in self.db.execute(ended, (*TERMINAL, cutoff))]
                    # A job outlives its runs, and shows and goes on with what it was given.
                    chats = [row[0] for row in self.db.execute(ended + " AND purpose<>'background_job'", (*TERMINAL, cutoff))]
                    if scopes := self._scopes_of_no_other(chats):
                        self.forget_files((), scope_ids=scopes)
                    for table in RUN_TABLES[1:]:
                        self.db.execute(f"DELETE FROM {table} WHERE run_id IN ({ended})", (*TERMINAL, cutoff))
            self._redacted_runs.difference_update(expired)
            self._drop_web_addresses(expired)
            self.db.truncate_wal()

    def item(self, value):
        with self.lock:
            if not self.db.execute("SELECT 1 FROM character_runs WHERE run_id=?", (value['run_id'],)).fetchone():
                return
            text = unfelt(value.get('text') or '') if value['kind'] == 'assistant_text' else ''
            summary = value.get('summary')
            steps = json.dumps(value['steps']) if value.get('steps') is not None else None
            if value['run_id'] in self._redacted_runs:
                text, summary, steps = '', None, None
            now = time.time()
            self.db.execute("INSERT INTO character_run_items(run_id,item_id,seq,kind,phase,status,name,summary,text,"
                "parent_item_id,created_at,updated_at,steps) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) "
                "ON CONFLICT(run_id,item_id) DO UPDATE SET phase=COALESCE(excluded.phase,phase),"
                "status=excluded.status,name=COALESCE(excluded.name,name),summary=COALESCE(excluded.summary,summary),"
                "text=excluded.text,parent_item_id=COALESCE(excluded.parent_item_id,parent_item_id),updated_at=excluded.updated_at,"
                "steps=COALESCE(excluded.steps,steps)",
                (value['run_id'], value['item_id'], value['seq'], value['kind'], value.get('phase'), value['status'],
                 value.get('name'), summary[:200] if summary is not None else None,
                 text, value.get('parent_item_id'), now, now, steps))
            self.db.commit()

    def keep_web_address(self, run_id, page, address):
        with self.lock:
            if run_id not in self._redacted_runs and self.db.execute("SELECT 1 FROM character_runs WHERE run_id=?", (run_id,)).fetchone():
                self._web_addresses.setdefault(run_id, {})[page] = address

    def web_address(self, run_id, page):
        """The address that a run of the same conversation was shown as page; None once the user took that run back."""
        with self.lock:
            rows = self.db.execute("SELECT run_id FROM character_runs WHERE conversation_id="
                                   "(SELECT conversation_id FROM character_runs WHERE run_id=?)", (run_id,)).fetchall()
            return next((shown[page] for ident, in rows if page in (shown := self._web_addresses.get(ident, {}))), None)

    def _drop_web_addresses(self, run_ids):
        for run_id in run_ids:
            self._web_addresses.pop(run_id, None)

    def redact_items(self, run_ids, *, checkpoints=True, screen=False):
        """checkpoints: theirs go too, so that no run goes on from them. screen: what every run kept of a window goes."""
        with self.lock:
            if run_ids: self.forget_files(run_ids, own=False)
            self._drop_web_addresses(run_ids)
            with self.db:
                for run_id in run_ids:
                    self._redacted_runs.add(run_id)
                    self.db.execute("UPDATE character_runs SET delivery_eligible=0,delivery_revoked=1,"
                                    "result=json_remove(result,'$.missing','$.own_turns') WHERE run_id=?", (run_id,))
                    self.db.execute("UPDATE character_run_items SET text='',summary=NULL,steps=NULL WHERE run_id=?", (run_id,))
                    if checkpoints: self.db.execute('DELETE FROM character_checkpoints WHERE run_id=?', (run_id,))
                # Of an act the user had to allow only what it did stays: what is like it still waits for their word.
                self.db.execute("UPDATE character_effects SET receipt=json_object('way','','effect',json_extract(receipt,'$.effect')) WHERE tool=? AND "
                                "(? OR run_id IN (SELECT run_id FROM character_runs WHERE delivery_revoked=1))", (ACT, screen))
            self.db.truncate_wal()

    def unsay(self, run_ids, *, goal=False):
        """Take the words added to a job, with goal also what it was to do, out of what a later run goes on from. The tasks of the runs."""
        with self.lock:
            tasks = {self.get(run_id)['task_id'] for run_id in run_ids if self.get(run_id)} - {None}
            with self.db:
                for run_id in run_ids:
                    for raw, in self.db.execute('SELECT data FROM character_checkpoints WHERE run_id=?', (run_id,)).fetchall():
                        data = json.loads(raw)
                        data['goal'] = '' if goal else data['goal'].split(WORD)[0]
                        self.db.execute('UPDATE character_checkpoints SET data=? WHERE run_id=?', (json.dumps(data, ensure_ascii=False), run_id))
        return tasks

    def readers(self, sources, ids=None, since=0, told=True):
        """The runs that read one of these sources, with ids one of these items of them. since: only those under way or ended later.
        told: also the jobs that had it only in their instructions."""
        with self.lock:
            rows = self.db.execute("SELECT run_id FROM character_runs WHERE (ended_at IS NULL OR ended_at>=?) AND EXISTS("
                "SELECT 1 FROM json_each(dependencies) d WHERE json_extract(d.value,'$.source') IN (SELECT value FROM json_each(?))"
                " AND (? IS NULL OR json_extract(d.value,'$.id') IN (SELECT value FROM json_each(?))) AND (? OR json_extract(d.value,'$.told') IS NULL))",
                (since, json.dumps(list(sources)), *[None if ids is None else json.dumps(list(ids))] * 2, told)).fetchall()
        return {run_id for run_id, in rows}

    def drop_facts(self, run_ids, fact_ids):
        """What goes on from these runs no longer needs these memories."""
        with self.lock:
            with self.db:
                for run_id in run_ids:
                    for raw, in self.db.execute('SELECT data FROM character_checkpoints WHERE run_id=?', (run_id,)).fetchall():
                        data = json.loads(raw)
                        data['dependencies'] = [d for d in data['dependencies'] if d['source'] != 'memory' or d['id'] not in fact_ids]
                        self.db.execute('UPDATE character_checkpoints SET data=? WHERE run_id=?', (json.dumps(data, ensure_ascii=False), run_id))

    def items(self, run_id):
        with self.lock:
            rows = [dict(row) for row in self.db.execute(
                "SELECT * FROM character_run_items WHERE run_id=? ORDER BY seq", (run_id,))]
            for row in rows:
                row['steps'] = json.loads(row['steps']) if row['steps'] is not None else None
            return rows

    def answer(self, run_id):
        """What the run said last, its notes on the way aside."""
        with self.lock:
            replies = self.db.execute("SELECT text FROM character_run_items WHERE run_id=? AND kind='assistant_text' "
                                      "AND phase IS NOT 'commentary' ORDER BY seq", (run_id,)).fetchall()
        return next((text for text, in reversed(replies) if unmarked(text)), '')

    def latest_step(self, run_id):
        """The last thing a run said or the last tool it called, None before either."""
        with self.lock:
            row = self.db.execute("SELECT CASE kind WHEN 'tool_call' THEN name||COALESCE(': '||summary,'') ELSE text END "
                                  "FROM character_run_items WHERE run_id=? AND (kind='tool_call' OR kind='assistant_text' AND text!='') "
                                  "ORDER BY seq DESC LIMIT 1", (run_id,)).fetchone()
        return row and row[0]

    def tool_events(self, run_id):
        with self.lock:
            rows = self.db.execute("SELECT kind,metadata FROM character_run_events WHERE run_id=? "
                                   "AND kind IN ('tool_started','tool_finished') ORDER BY seq", (run_id,)).fetchall()
        return [{'kind': kind, 'tool': value.get('tool'), 'tool_call_id': value.get('tool_call_id'),
                 'failed': value.get('ok') is False}
                for kind, metadata in rows for value in [json.loads(metadata)]]

    @property
    def conversation_id(self):
        with self.lock:
            return self.db.execute("SELECT value FROM character_metadata WHERE key='conversation_id'").fetchone()[0]

    def checkpoint(self, run_id, task_id, data):
        with self.lock:
            if run_id in self._redacted_runs: return False
            run = self.db.execute("SELECT task_id FROM character_runs WHERE run_id=?", (run_id,)).fetchone()
            if run is None:
                return False
            old = self.db.execute("SELECT task_id FROM character_checkpoints WHERE run_id=?", (run_id,)).fetchone()
            if run[0] not in (None, task_id) or old and old[0] not in (None, task_id):
                raise ValueError("checkpoint_task_conflict")
            encoded = json.dumps(data, ensure_ascii=False)
            with self.db:
                self.db.execute("UPDATE character_runs SET task_id=? WHERE run_id=?", (task_id, run_id))
                self.db.execute("INSERT OR REPLACE INTO character_checkpoints VALUES(?,?,?,?)",
                                (run_id, task_id, encoded, time.time()))
            return True

    def load_checkpoint(self, run_id=None, task_id=None):
        with self.lock:
            row = self.db.execute("SELECT run_id,data FROM character_checkpoints WHERE " +
                ("run_id=?" if run_id else "task_id=?") + " ORDER BY at DESC, rowid DESC LIMIT 1",
                (run_id or task_id,)).fetchone()
        return {"run_id": row[0], **json.loads(row[1])} if row else None

    def continuations(self, run_ids):
        """The runs that go on from one of run_ids, and those from them."""
        with self.lock:
            rows = self.db.execute("WITH RECURSIVE link(run_id,source) AS MATERIALIZED (SELECT run_id,json_extract(data,'$.source_run_id') "
                "FROM character_checkpoints), went(run_id) AS (SELECT value FROM json_each(?) UNION "
                "SELECT link.run_id FROM went JOIN link ON link.source=went.run_id) SELECT run_id FROM went",
                (json.dumps(list(run_ids)),)).fetchall()
        return {run_id for run_id, in rows} - set(run_ids)

    def continues_taken_back(self, run_id):
        """Whether the user took back the words of this run or of one it goes on from."""
        seen = set()
        with self.lock:
            while run_id and run_id not in seen:
                row = self.db.execute('SELECT delivery_revoked FROM character_runs WHERE run_id=?', (run_id,)).fetchone()
                if row is None: return False
                if row[0]: return True
                seen.add(run_id)
                run_id = (self.load_checkpoint(run_id=run_id) or {}).get('source_run_id')
        return False

    def begin(self, run_id, conversation_id, character_id, generation, scope_id=None, *, delivery_eligible=False,
              purpose="conversation", backend=None, model=None):
        with self.lock:
            if not self.accepts_run(conversation_id):
                raise ValueError('conversation_not_active')
            self.db.execute("INSERT INTO character_runs(run_id,conversation_id,character_id,generation,"
                            "state,scope_id,started_at,delivery_eligible,purpose,backend,model) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                            (run_id, conversation_id, character_id, generation, "running", scope_id, time.time(),
                             int(delivery_eligible is True), purpose, backend, model))
            self.db.commit()
            if purpose == "memory_extract":
                self._extracting[run_id] = set()

    def event(self, run_id, kind, metadata):
        """metadata: never model text, credentials or tool bodies."""
        if not isinstance(metadata, dict) or set(metadata) - EVENT_METADATA or any(
                not (v is None or isinstance(v, (str, int, float, bool))) or
                isinstance(v, str) and len(v) > 256 for v in metadata.values()):
            raise ValueError("invalid_event_metadata")
        with self.lock:
            if not self.db.execute("SELECT 1 FROM character_runs WHERE run_id=?", (run_id,)).fetchone():
                return None
            seq = self.db.execute("SELECT COALESCE(MAX(seq),0)+1 FROM character_run_events WHERE run_id=?",
                                  (run_id,)).fetchone()[0]
            self.db.execute("INSERT INTO character_run_events VALUES(?,?,?,?,?)",
                            (run_id, seq, kind, json.dumps(metadata, ensure_ascii=False), time.time()))
            self.db.commit()
            return seq

    def finish(self, run_id, state, *, task_id=None, dependencies=(), result=None, model=None, usage=None):
        if state not in TERMINAL | {"waiting_user"}:
            raise ValueError("invalid_run_state")
        with self.lock:
            old = self.db.execute("SELECT state,json_extract(result,'$.guide_actions'),json_extract(result,'$.own_turns'),"
                                  "json_extract(result,'$.own_told') FROM character_runs WHERE run_id=?", (run_id,)).fetchone()
            if old is None or old[0] in TERMINAL:
                return False
            if old[1]:
                result = {"guide_actions": json.loads(old[1]), **(result or {})}
            if old[2]:
                result = {**(result or {}), "own_turns": json.loads(old[2])}
            if old[3]:
                result = {**(result or {}), "own_told": old[3]}
            self.db.execute("UPDATE character_runs SET state=?,task_id=?,dependencies=?,"
                            "result=?,ended_at=?,model=COALESCE(?,model),usage=? WHERE run_id=?",
                            (state, task_id, json.dumps(list(dependencies)),
                             json.dumps(result, ensure_ascii=False), time.time(), model,
                             json.dumps(usage) if usage else None, run_id))
            self.db.commit()
            if state != "completed":
                self._extracting.pop(run_id, None)
            return True

    def given_scopes(self):
        """The scopes any run was given."""
        with self.lock:
            return {row[0] for row in self.db.execute('SELECT DISTINCT scope_id FROM character_runs')}

    def chat_scopes(self, conversation_id):
        """The scopes the chat runs of a conversation were given, the last one first."""
        with self.lock:
            return [row[0] for row in self.db.execute(
                "SELECT scope_id FROM character_runs WHERE conversation_id=? AND scope_id IS NOT NULL AND purpose='conversation' "
                "GROUP BY scope_id ORDER BY MAX(rowid) DESC", (conversation_id,))]

    def keep_detail(self, run_id, detail, current, *, outcome=None):
        """detail: what the run read and said. Nothing is kept once current() is False: the user took back what it read."""
        with self.lock:
            deleted = self._extracting.pop(run_id, None)
            kept = detail is not None and current()
            if kept and deleted:
                kept = deleted.isdisjoint(source["source_id"] for source in detail["sources"])
            self.db.execute("UPDATE character_runs SET detail=?,redacted_reason=?,result=CASE WHEN ? IS NULL THEN result"
                            " ELSE json_set(COALESCE(NULLIF(result,'null'),'{}'),'$.outcome',?) END WHERE run_id=?",
                            (json.dumps(detail, ensure_ascii=False) if kept else None,
                             None if kept or detail is None else "context_revoked", outcome, outcome, run_id))
            self.db.commit()

    def opened(self, run_id, artifact_id):
        """The user opened a file the run wrote."""
        with self.lock:
            self.db.execute("UPDATE character_runs SET result=json_insert(COALESCE(NULLIF(result,'null'),'{}'),'$.opened[#]',?1) WHERE run_id=?2 "
                            "AND NOT EXISTS(SELECT 1 FROM json_each(NULLIF(character_runs.result,'null'),'$.opened') WHERE value=?1)",
                            (artifact_id, run_id))
            self.db.commit()

    def keep_own_turns(self, run_id, turns):
        """turns: PersonalAgentRuntime.own_turns, of which the run keeps its own until they are told, through a restart too."""
        with self.lock:
            own = [{key: turn.get(key) for key in ("text", "written", "folder")} for turn in list(turns) if turn["run_id"] == run_id]
            self.db.execute("UPDATE character_runs SET result=CASE WHEN ?1='[]' THEN json_remove(result,'$.own_turns') "
                            "ELSE json_set(COALESCE(NULLIF(result,'null'),'{}'),'$.own_turns',json(?1)) END WHERE run_id=?2 AND NOT delivery_revoked",
                            (json.dumps(own, ensure_ascii=False), run_id))
            self.db.commit()

    def own_turns(self):
        with self.lock:
            rows = self.db.execute("SELECT run_id,json_extract(result,'$.own_turns') FROM character_runs "
                                   "WHERE instr(result,'\"own_turns\"') ORDER BY rowid").fetchall()
        return [{"run_id": run_id, **turn} for run_id, turns in rows for turn in json.loads(turns or "[]")]

    def redact_extractions(self, sources):
        with self.lock:
            self.redacted_sources += sources
            for deleted in self._extracting.values():
                deleted.update(sources)
            runs = [row[0] for row in self.db.execute(
                "SELECT run_id FROM character_runs WHERE purpose='memory_extract' AND detail IS NOT NULL AND EXISTS("
                "SELECT 1 FROM json_each(detail,'$.sources') s WHERE json_extract(s.value,'$.source_id')"
                " IN (SELECT value FROM json_each(?)))",
                (json.dumps(list(sources)),))]
            if runs:
                self.redact_details("conversation_deleted", runs)

    def redact_details(self, reason, run_ids=None):
        """run_ids None: of every run."""
        with self.lock:
            self.db.execute("UPDATE character_runs SET detail=NULL,redacted_reason=? WHERE detail IS NOT NULL"
                            " AND (? IS NULL OR run_id IN (SELECT value FROM json_each(?)))",
                            (reason, *[None if run_ids is None else json.dumps(list(run_ids))] * 2))
            self.db.commit()
            self.db.truncate_wal()

    def detail(self, run_id):
        """get(), with "detail" and, once it is gone, "redacted_reason"."""
        with self.lock:
            row = self.db.execute("SELECT * FROM character_runs WHERE run_id=?", (run_id,)).fetchone()
        return None if row is None else {**_run(row), "detail": json.loads(row["detail"] or "null"),
                                         "redacted_reason": row["redacted_reason"]}

    def get(self, run_id):
        with self.lock:
            row = self.db.execute("SELECT * FROM character_runs WHERE run_id=?", (run_id,)).fetchone()
        return None if row is None else _run(row)

    def list(self, limit=50, purposes=()):
        """purposes empty: all."""
        where = f"WHERE purpose IN ({','.join('?' * len(purposes))}) " if purposes else ""
        with self.lock:
            rows = self.db.execute(f"SELECT * FROM character_runs {where}ORDER BY started_at DESC,rowid DESC LIMIT ?",
                                   (*purposes, limit)).fetchall()
        return [_run(row) for row in rows]

    def _scopes_of_no_other(self, run_ids):
        """Under self.lock: the scopes that only these runs were given."""
        return [row[0] for row in self.db.execute(
            'SELECT scope_id FROM character_runs WHERE scope_id IS NOT NULL GROUP BY scope_id '
            'HAVING SUM(run_id NOT IN (SELECT value FROM json_each(?)))=0', (json.dumps(list(run_ids)),))]

    def forget_runs(self, run_ids, *, conversation_id):
        with self.lock:
            run_ids = set(run_ids)
            # Before the caller deletes the conversation in another database: a crash then leaves no run without one.
            synchronous = self.db.execute("PRAGMA synchronous").fetchone()[0]
            self.db.execute("PRAGMA synchronous=FULL")
            try:
                with self.db:
                    run_ids.update(r[0] for r in self.db.execute(
                        'SELECT run_id FROM character_runs WHERE conversation_id=?', (conversation_id,)))
                    self.db.execute('DELETE FROM character_interactions WHERE conversation_id=?', (conversation_id,))
                    self.forget_files(run_ids, scope_ids=self._scopes_of_no_other(run_ids))
                    if run_ids:
                        targets = (json.dumps(list(run_ids)),)
                        for table in RUN_TABLES:
                            self.db.execute(f'DELETE FROM {table} WHERE run_id IN (SELECT value FROM json_each(?))', targets)
            finally:
                self.db.execute(f"PRAGMA synchronous={synchronous}")
            self.db.truncate_wal()
            self._role_projection = None
            self._redacted_runs.difference_update(run_ids)
            self._drop_web_addresses(run_ids)

    def keep_guide_actions(self, run_id, actions):
        """At once, so that a run that is stopped, fails or never ends still has them; finish() leaves them in place."""
        with self.lock:
            self.db.execute("UPDATE character_runs SET result=json_set(COALESCE(result,'{}'),'$.guide_actions',json(?)) WHERE run_id=?",
                            (json.dumps(actions, ensure_ascii=False), run_id))
            self.db.commit()

    def guide_actions_for_runs(self, run_ids):
        ids = list(set(run_ids))
        with self.lock:
            if self._closed:
                return {}
            rows = self.db.execute("SELECT run_id,json_extract(result,'$.guide_actions') FROM character_runs WHERE run_id IN "
                                   f"({','.join('?' * len(ids))})", ids).fetchall()
        return {run_id: json.loads(actions) for run_id, actions in rows if actions not in (None, "[]")}

    def began(self, run_ids):
        """When the first of these runs started."""
        with self.lock:
            return self.db.execute("SELECT COALESCE(MIN(started_at),0) FROM character_runs WHERE run_id IN (SELECT value FROM json_each(?))",
                                   (json.dumps(run_ids),)).fetchone()[0]

    def results_of_runs(self, run_ids):
        """{run id: (state, result)}"""
        ids = list(run_ids)
        with self.lock:
            if self._closed:
                return {}
            rows = self.db.execute("SELECT run_id,state,result FROM character_runs WHERE run_id IN "
                                   f"({','.join('?' * len(ids))})", ids).fetchall()
        return {run_id: (state, json.loads(result) if result else {}) for run_id, state, result in rows}

    def forget(self):
        with self.lock:
            with self.db:
                for table in RUN_TABLES: self.db.execute(f"DELETE FROM {table}")
            self._redacted_runs.clear()
            self._extracting.clear()
            self._web_addresses.clear()
            self.db.truncate_wal()

    def close(self):
        with self.lock:
            if self._closed:
                return
            self._closed = True
            self._role_projection = None
            self.db.close()
