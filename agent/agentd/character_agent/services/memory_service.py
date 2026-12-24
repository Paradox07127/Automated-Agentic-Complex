"""An added fact is the user's own only when evidence_quote is in the current user message."""
import hashlib
import uuid

from character_agent.services.interactions import REFUSED, approved
from character_agent.services.memory_pipeline import DENY_WRITE, current_name
from personal.memory import normalized_text
from tool_gateway.registry import ToolSource, tool_error
from brain.language import localized
from infra.canonical_json import dump

CHANGE_CARD = {'zh-Hans': {'correct': ('更正记忆', '原来', '改为'), 'forget': ('忘记记忆', '内容')},
               'en': {'correct': ('Correct memory', 'Now', 'New'), 'forget': ('Forget memory', 'Memory')},
               'ja': {'correct': ('記憶を訂正する', '現在', '変更後'), 'forget': ('記憶を忘れる', '内容')}}


class MemoryTurn(ToolSource):
    def __init__(self, memory, run_id, text, character_id, *, runs=None, knowledge=None, interactions=None, language=lambda: None,
                 allowed=True):
        """runs: the run store, which keeps the words behind a stored fact for a while. knowledge: the run's KnowledgeService,
        told of what is changed here."""
        self.memory, self.runs, self.knowledge = memory, runs, knowledge
        self.interactions, self.language = interactions, language
        self.run_id, self.text, self.character_id, self.allowed = run_id, text, character_id, allowed
        self.epoch, self.current, self.opened = None, lambda: False, False
        self.changed, self.receipts = [], {}
        self.stored, self.proposals = [], []

    @staticmethod
    def tool_definitions():
        return [{"name": "memory_propose", "description":
            "Save, correct or forget a lasting fact about the user; an add is stored at once. For correct and forget pass the fact_id "
            "and version knowledge_search gives. Say what happened only from the outcome returned.",
            "input_schema": {"type": "object", "properties": {
                "operation": {"type": "string", "enum": ["add", "correct", "forget"]},
                "text": {"type": "string", "maxLength": 2000, "description": "The fact as stored; for kind name only the title (小林)."},
                "scope": {"type": "string", "enum": ["shared", "character"], "description": "character: nicknames, promises, jokes between you two; shared (default): the rest."},
                "kind": {"type": "string", "enum": ["fact", "preference", "experience", "agreement", "birthday", "name"],
                         "description": "name: what everyone calls the user (叫我小林就行, not 叫我开会, a reminder); needs scope shared and evidence_quote."},
                "evidence_quote": {"type": "string", "maxLength": 2000, "description": "The user's own words in this message, verbatim. A forget always asks the user on a card; a correct asks unless the new text is part of these words."},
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
        with self.memory.lock:
            if not self._valid():
                return tool_error("memory_write_not_allowed")
            if call_id and call_id in self.receipts:
                old_hash, receipt = self.receipts[call_id]
                return receipt if old_hash == digest else tool_error("memory_call_conflict")
            card = self._card(args)
        if card is not None:
            language = self.language()
            title, *names = localized(CHANGE_CARD, language)[args['operation']]
            outcome = approved(self.interactions, self.run_id, title, dict(zip(names, card)),
                               valid=self.current, character_id=self.character_id, language=language)
            if outcome != 'allowed':
                return tool_error(REFUSED[outcome])
        with self.memory.forgetting(), self.memory.lock:
            if not self._valid():
                return tool_error("memory_write_not_allowed")
            revision, epoch, changed_count, stored_count = self.memory.revision, self.memory.content_epoch, len(self.changed), len(self.stored)
            db = self.memory.db
            changed = False
            try:
                with db:
                    # IMMEDIATE takes the write lock before the reads, against another connection to the file.
                    db.execute("BEGIN IMMEDIATE")
                    db.execute("SAVEPOINT role_memory_change")
                    try:
                        result = self._change(args, approved=card)
                        if not self._valid():
                            raise ValueError("memory_write_not_allowed")
                    except (ValueError, KeyError) as exc:
                        db.execute("ROLLBACK TO role_memory_change")
                        result = tool_error(str(exc).strip("'"))
                        self.memory.revision, self.memory.content_epoch = revision, epoch
                        self.epoch = epoch
                    db.execute("RELEASE role_memory_change")
                changed = not result.get("error")
                if changed:
                    self.proposals.append({"proposal": args, "receipt": result})
            finally:
                if not changed:
                    self.memory.revision, self.memory.content_epoch = revision, epoch
                    self.epoch = epoch
                    del self.changed[changed_count:]
                    del self.stored[stored_count:]
            if call_id:
                self.receipts[call_id] = digest, result
            return result

    def _is_explicit_change(self, args):
        quote = args.get("evidence_quote")
        return quote is not None and len(quote.strip()) >= 2 and quote in self.text

    def _is_explicit_correction(self, args):
        text = args.get("text", "")
        return self._is_explicit_change(args) and bool(text.strip()) \
            and normalized_text(text) in normalized_text(args["evidence_quote"])

    def _card(self, args):
        """Under lock: the texts the approval card shows (a correct: the fact, the new text; a forget: the fact and every
        fact its episodes take with it), then for a forget the (fact_id, version) of each, which the approval is bound to.
        None when no card is due: an add, an explicit correction, or a call the store refuses anyway."""
        op = args['operation']
        if op not in ('correct', 'forget') or self.interactions is None:
            return None
        db = self.memory.db
        row = db.execute("SELECT version,text FROM facts WHERE fact_id=? AND state='active' AND (owner IS NULL OR owner=?)",
                         (args.get('fact_id'), self.character_id)).fetchone()
        if row is None or args.get('expected_version') != row[0] or self.memory._locked(args['fact_id']):
            return None
        if op == 'correct':
            return None if self._is_explicit_correction(args) else (row[1], args.get('text', ''))
        cascade = self.memory._cascade(args['fact_id'])
        if any(self.memory._locked(ident) for ident in cascade):
            return None
        shown = [db.execute("SELECT text,version FROM facts WHERE fact_id=? AND state IN ('active','candidate')", (ident,)).fetchone()
                 for ident in cascade]
        return ('\n'.join([row[1], *(text for text, _ in shown)]),
                ((args['fact_id'], row[0]), *((ident, version) for ident, (_, version) in zip(cascade, shown))))

    def _change(self, args, approved=None):
        op, text, kind = args["operation"], args.get("text", ""), args.get("kind", "fact")
        if "evidence_quote" in args and len(args["evidence_quote"]) < 2:
            raise ValueError("unsupported_user_evidence")
        if op != "forget" and not text.strip():
            raise ValueError("memory_requires_verbatim_evidence")
        db = self.memory.db
        ident, version = args.get("fact_id"), args.get("expected_version")
        explicit_change = False
        if op != "add":
            row = db.execute("SELECT version,kind,text,owner FROM facts WHERE fact_id=? AND state='active' AND (owner IS NULL OR owner=?)", (ident,self.character_id)).fetchone()
            if row is None:
                raise ValueError("unknown_fact")
            if version != row[0]:
                raise ValueError("memory_version_changed")
            if self.memory._locked(ident) or op == "forget" and any(map(self.memory._locked, self.memory._cascade(ident))):
                raise ValueError("memory_locked")
            explicit_change = op == "correct" and self._is_explicit_correction(args)
            # The fact only now matches expected_version, or the forget would now take other facts than the card showed.
            if self.interactions is not None and not explicit_change and (not approved or op == "forget" and self._card(args) != approved):
                raise ValueError("memory_version_changed")
            kind = row[1]
        if op == "add":
            if ident is not None or version is not None:
                raise ValueError("invalid_arguments")
            explicit = self._is_explicit_change(args)
            if kind == "name":
                return self._name(args)
            source = "asserted_by_user" if explicit else "inferred_hypothesis"
            # Her own guess must not bring back words the user had erased; the user asking again may.
            if not explicit and self.memory._suppressed(text):
                raise ValueError('previously_rejected')
            owner = self.character_id if args.get("scope") == "character" else None
            old = db.execute("SELECT fact_id,version FROM facts WHERE text=? AND kind=? AND source=? AND state='active' AND owner IS ?",
                             (text, kind, source, owner)).fetchone()
            if old:
                return {"outcome": "unchanged", "fact_id": old[0], "version": old[1]}
            ident, version = str(uuid.uuid4()), 1
            self.memory._insert(ident, version, kind, text, source, dump(["role_run:" + self.run_id]), None, owner=owner,
                                by="character")
            outcome, authority = "stored", "current_user_message" if explicit else "model_proposed"
            self.stored.append(ident)
        elif op == "correct":
            self.memory._forget_words(ident)
            self.memory._supersede(ident)
            version += 1
            self.memory._insert(ident, version, kind, text, "asserted_by_user", dump(["role_run:" + self.run_id]), None, owner=row[3],
                                by="character")
            self.memory._forget_prompts()
            self.epoch = self.memory.content_epoch
            self.changed.append((ident, False))
            outcome = "corrected"
        else:
            self.memory._tombstone([ident])
            db.execute("UPDATE facts SET text=NULL,state='deleted' WHERE fact_id=?", (ident,))
            self.memory._forget_prompts()
            self.epoch = self.memory.content_epoch
            self.changed.append((ident, True))
            outcome = "forgotten"
        self.memory.revision += 1
        if op != "add":
            authority = "user_approved" if approved else "current_user_message" if explicit_change else "model_proposed"
        return {"outcome": outcome, "fact_id": ident, "version": version, "source": authority}

    def _name(self, args):
        if args.get("scope") == "character" or not self._is_explicit_correction(args) or DENY_WRITE.search(self.text):
            raise ValueError("unsupported_user_evidence")
        title, old = args["text"].strip(), current_name(self.memory.db)
        if old and old[2] == title:
            return {"outcome": "unchanged", "fact_id": old[0], "version": old[1]}
        if old and self.memory._locked(old[0]):
            raise ValueError("memory_locked")
        if old:
            self.memory._supersede(old[0])
        ident, version = (old[0], old[1] + 1) if old else (str(uuid.uuid4()), 1)
        self.memory._insert(ident, version, "name", title, "confirmed_by_user", dump(["role_run:" + self.run_id]),
                            self.memory.clock(), by="character")
        self.stored.append(ident)
        self.memory.revision += 1
        return {"outcome": "stored", "fact_id": ident, "version": version, "source": "current_user_message"}

    def finish(self):
        if self.runs is not None and self.proposals:
            self.runs.keep_detail(self.run_id, {"user_input": self.text, "proposals": self.proposals},
                                  lambda: self.epoch == self.memory.content_epoch and not self.changed)
