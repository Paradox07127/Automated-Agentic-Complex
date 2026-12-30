"""A fact is the user's own only when evidence_quote is in the current user message."""
import hashlib
import uuid

from character_agent.services.memory_pipeline import current_name
from personal.memory import TRUSTED, normalized_text
from personal.quotes import quoted
from tool_gateway.registry import ToolSource, tool_error
from brain.egress import contacts
from infra.canonical_json import dump


class MemoryTurn(ToolSource):
    def __init__(self, memory, run_id, text, character_id, *, knowledge=None, allowed=True):
        """knowledge: the run's KnowledgeService, told of what is changed here."""
        self.memory, self.knowledge = memory, knowledge
        self.run_id, self.text, self.character_id, self.allowed = run_id, text, character_id, allowed
        self.epoch, self.current, self.opened = None, lambda: False, False
        self.changed, self.stored, self.receipts = [], [], {}

    @staticmethod
    def tool_definitions():
        return [{"name": "memory_propose", "description":
            "Save, correct or forget a lasting fact about the user, at once; a forgotten one cannot be brought back. Correct or forget when "
            "the user asks, and say it in one line afterwards; do not delete what they did not mention. Save nothing they asked you not to "
            "remember. For correct and forget pass the fact_id and version knowledge_search gives. Say what happened only from the outcome returned.",
            "input_schema": {"type": "object", "properties": {
                "operation": {"type": "string", "enum": ["add", "correct", "forget"]},
                "text": {"type": "string", "maxLength": 2000, "description": "The fact as stored; for kind name only the title (小林)."},
                "scope": {"type": "string", "enum": ["shared", "character"], "description": "character: nicknames, promises, jokes between you two; shared (default): the rest."},
                "kind": {"type": "string", "enum": ["fact", "preference", "experience", "agreement", "birthday", "name"],
                         "description": "name: what everyone calls the user (叫我小林就行, not 叫我开会, a reminder); needs scope shared and evidence_quote."},
                "evidence_quote": {"type": "string", "maxLength": 2000, "description": "The user's own words in this message, verbatim, with each number and address that text adds; without them the fact counts as your guess."},
                "fact_id": {"type": "string", "maxLength": 128},
                "expected_version": {"type": "integer", "minimum": 1},
                "target_quote": {"type": "string", "maxLength": 2000}},
                "required": ["operation"], "additionalProperties": False}}]

    def open(self, current):
        self.current = current
        with self.memory.lock:
            self.opened = self.allowed and not self.memory._paused() and current()
            self.epoch = self.memory.content_epoch

    def _valid(self):
        return self.opened and self.allowed and self.current() and not self.memory._paused() and self.epoch == self.memory.content_epoch

    def call(self, name, args, call_id=None):
        result = self._propose(args, call_id)
        if self.knowledge is not None and not result.get("error"):
            if result["outcome"] in ("corrected", "forgotten"):
                self.knowledge.own_memory_change(result["fact_id"])
            if result["outcome"] != "forgotten":
                self.knowledge.call("knowledge_read", {"source": "memory", "id": result["fact_id"]})
                self.knowledge.record_prompt_uses(self.run_id)
        return result

    def _propose(self, args, call_id):
        digest = hashlib.sha256(dump(args).encode()).hexdigest()
        with self.memory.forgetting(), self.memory.lock:
            if not self._valid():
                return tool_error("memory_write_not_allowed")
            if call_id and call_id in self.receipts:
                old_hash, receipt = self.receipts[call_id]
                return receipt if old_hash == digest else tool_error("memory_call_conflict")
            revision, changed_count, stored_count = self.memory.revision, len(self.changed), len(self.stored)
            db = self.memory.db
            changed = False
            try:
                with db:
                    # IMMEDIATE takes the write lock before the reads, against another connection to the file.
                    db.execute("BEGIN IMMEDIATE")
                    db.execute("SAVEPOINT role_memory_change")
                    try:
                        result = self._change(args)
                        if not self._valid():
                            raise ValueError("memory_write_not_allowed")
                    except (ValueError, KeyError) as exc:
                        db.execute("ROLLBACK TO role_memory_change")
                        result = tool_error(str(exc).strip("'"))
                        self.memory.revision = revision
                    db.execute("RELEASE role_memory_change")
                changed = not result.get("error")
            finally:
                if not changed:
                    self.memory.revision = revision
                    del self.changed[changed_count:]
                    del self.stored[stored_count:]
            if call_id:
                self.receipts[call_id] = digest, result
            return result

    def _is_explicit_change(self, args):
        quote = args.get("evidence_quote")
        return quote is not None and len(quote.strip()) >= 2 and quote in self.text

    def _is_users_own(self, args, stated):
        """stated: the user's own fact this corrects, or "". False too for a text with a number or address neither it nor the quote has:
        that may come from the screen, and only a guess stays masked."""
        return self._is_explicit_change(args) and contacts(args.get("text", "")) <= contacts(args["evidence_quote"]) | contacts(stated)

    def _evidence(self, args):
        """The words of the user it was taken from, or their date alone when the message does not hold the quote."""
        words = args["evidence_quote"] if self._is_explicit_change(args) else ""
        if self.knowledge is not None:
            words = self.knowledge.egress.kept(words)
        return ["role_run:" + self.run_id, quoted(words, self.memory.clock())]

    def _change(self, args):
        op, text, kind = args["operation"], args.get("text", ""), args.get("kind", "fact")
        if "evidence_quote" in args and len(args["evidence_quote"]) < 2:
            raise ValueError("unsupported_user_evidence")
        if op != "forget" and not text.strip():
            raise ValueError("memory_requires_verbatim_evidence")
        db = self.memory.db
        ident, version, stated = args.get("fact_id"), args.get("expected_version"), ""
        if op != "add":
            row = db.execute("SELECT version,kind,text,owner,source FROM facts WHERE fact_id=? AND state='active' AND (owner IS NULL OR owner=?)", (ident,self.character_id)).fetchone()
            if row is None:
                raise ValueError("unknown_fact")
            if version != row[0]:
                raise ValueError("memory_version_changed")
            if self.memory._locked(ident):
                raise ValueError("memory_locked")
            kind, stated = row[1], row[2] if row[4] in TRUSTED else ""
        explicit = self._is_users_own(args, stated)
        source = "asserted_by_user" if explicit else "inferred_hypothesis"
        if op == "correct" and kind == "name":
            source = row[4]  # a name of any other source calls the user nothing
        if op == "add":
            if ident is not None or version is not None:
                raise ValueError("invalid_arguments")
            if kind == "name":
                return self._name(args)
        # Her own guess must not bring back words the user had erased; the user asking again may.
        if op != "forget" and not explicit and self.memory._suppressed(text):
            raise ValueError('previously_rejected')
        if op == "add":
            owner = self.character_id if args.get("scope") == "character" else None
            old = db.execute("SELECT fact_id,version FROM facts WHERE text=? AND kind!='name' AND (kind='birthday')=? AND source=? AND state='active' AND owner IS ?",
                             (text, kind == 'birthday', source, owner)).fetchone()
            if old:
                return {"outcome": "unchanged", "fact_id": old[0], "version": old[1]}
            ident, version = str(uuid.uuid4()), 1
            self.memory._insert(ident, version, kind, text, source, dump(self._evidence(args)), None, owner=owner,
                                by="character")
            outcome = "stored"
            self.stored.append(ident)
        elif op == "correct":
            self.memory._correct(ident, version, kind, text, source, row[3], self._evidence(args), by="character")
            version += 1
            self.changed.append((ident, False))
            outcome = "corrected"
        else:
            self.memory._retire(ident)
            self.epoch = self.memory.content_epoch
            self.changed.append((ident, True))
            outcome = "forgotten"
        self.memory.revision += 1
        return {"outcome": outcome, "fact_id": ident, "version": version, "source": "current_user_message" if explicit else "model_proposed"}

    def _name(self, args):
        if args.get("scope") == "character" or not self._is_explicit_change(args) \
                or normalized_text(args["text"]) not in normalized_text(args["evidence_quote"]):
            raise ValueError("unsupported_user_evidence")
        title, old = args["text"].strip(), current_name(self.memory.db)
        if old and old[2] == title:
            return {"outcome": "unchanged", "fact_id": old[0], "version": old[1]}
        if old and self.memory._locked(old[0]):
            raise ValueError("memory_locked")
        if old:
            self.memory._supersede(old[0])
        ident, version = (old[0], old[1] + 1) if old else (str(uuid.uuid4()), 1)
        self.memory._insert(ident, version, "name", title, "confirmed_by_user", dump(self._evidence(args)),
                            self.memory.clock(), by="character")
        self.stored.append(ident)
        self.memory.revision += 1
        return {"outcome": "stored", "fact_id": ident, "version": version, "source": "current_user_message"}
