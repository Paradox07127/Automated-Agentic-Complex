"""Rows and permissions are read again on every call."""
import base64
import bisect
import datetime
import hashlib
import json
import re
import threading
import time

from brain.egress import EgressPolicy
from personal.history import SOURCES as HISTORY_SOURCES, terms
from personal.memory import _CJK_FUNCTION_CHARS, _CJK_STOP_BIGRAMS, _LATIN_STOP, TRUSTED
from tool_gateway.registry import tool, tool_error
from character_agent.services.observation import ObservationService
from character_agent.services.workspace import _validate_arguments


SOURCES = ("memory", "history", "episodes", "commitments", "behavior", "task_context", "briefs", "observations", "tasks", "days")
DERIVED = frozenset(("episodes", "behavior", "task_context", "briefs", "observations", "tasks", "days"))
# What a search without sources reads; the others are searched by name.
REMEMBERED = ("memory", "history", "episodes", "commitments")
CURRENT = ("behavior", "task_context")  # one item each, of now: it matches any query and expires within minutes
DAYS_BACK = 31  # local dates whose day and week summaries the days source scans, today included
MAX_SCAN = 1000
MAX_LIMIT = 20
MAX_CHARS = 16000
MAX_DEPENDENCIES = 2048
PROFILE_KINDS = frozenset(("name", "birthday", "preference", "agreement"))
NOTED = "noted by you, not said by the user"
QUIET = "The user asked you not to bring this up yourself; use it only when they ask about it."
PREFERENCE_WORDS = ("偏好", "习惯", "平时", "风格", "沟通方式", "回答方式", "呈现方式", "usual", "prefer", "style", "format")
ALIASES = (
    ("简短", "简洁", "精简", "简要", "concise", "brief"),
    ("安静", "清静", "quiet"),
    ("结论", "总结", "conclusion", "summary"),
    ("价格", "费用", "成本", "预算", "price", "cost", "budget"),
    ("报告", "文档", "资料", "report", "document"),
    ("表格", "比较表", "对比表", "table", "comparison"),
)
THREAD_FIELDS = ("subject", "goal", "constraints", "decisions", "outcome", "unresolved", "next_steps")
MIN_WORD_CHARS = 3
MAX_WORDS = 6  # of a query, each looked for in the captured texts
_HIRAGANA = re.compile(r"[぀-ゟ]+")
RECALL = re.compile(r"上次|之前|那天|还记得|记不记得|前几天|昨天|last time|remember|the other day|yesterday|この前|前に|覚えて|昨日", re.I)


# Compact, unlike infra.canonical_json: budgets count its characters.
def _json(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def _digest(value):
    return hashlib.sha256(_json(value).encode()).hexdigest()


def _local(at):
    return time.strftime("%Y-%m-%d %H:%M", time.localtime(at))


def _tokens(text):
    tokens = set(terms(text))
    lower = text.lower()
    for n, group in enumerate(ALIASES):
        if any(word in lower for word in group):
            tokens.add(f"concept:{n}")
    return tokens


def _content(term):
    if term.isascii():
        return len(term) >= MIN_WORD_CHARS and term not in _LATIN_STOP
    return len(term) == 2 and not _CJK_FUNCTION_CHARS & set(term) and term not in _CJK_STOP_BIGRAMS \
        and not _HIRAGANA.fullmatch(term)


def _relevant(query, text):
    return any(_content(term) for term in set(terms(query)) & set(terms(text)))


def _related(query, row):
    query_words = _tokens(query)
    score = len(query_words & _tokens(f"{row['text']} {row['shown'].get('window', '')}")) / max(1, len(query_words))
    if any(word in query.lower() for word in PREFERENCE_WORDS) and row["source"] == "memory" \
            and row["kind"] in ("preference", "agreement"):
        score += 1.0
    return score


def _definitions():
    max_chars = {"type": "integer", "minimum": 1024, "maximum": MAX_CHARS, "description": "Upper bound on returned text."}
    return {definition["name"]: definition for definition in [
        tool("knowledge_search", "Search what you may recall about the user and past work. Without sources it searches memory (facts, preferences and agreements), "
             "conversation history, episodes and reminders (commitments); name the others to search them: observations (what was on their screen), "
             "task_context and behavior (guesses about what they are doing now), briefs (daily and weekly reports), tasks and days (their coding work). "
             "Use it when the user refers to something earlier or an answer depends on past context, not for what is already in this conversation. "
             "Returns excerpts with source and id; open one in full with knowledge_read. "
             "It does not search the user's selected files. Next steps in a brief are suggestions, never authorization, and finding nothing does not prove nothing happened.",
             {"query": {"type": "string", "maxLength": 2000, "description": "A few concrete words likely to appear in the record (person, project, topic, date); matching is by shared words. Empty lists the most recent items."},
              "sources": {"type": "array", "items": {"type": "string", "enum": list(SOURCES)}, "minItems": 1, "maxItems": len(SOURCES),
                          "description": "Search these sources instead of memory, history, episodes and commitments."},
              "limit": {"type": "integer", "minimum": 1, "maximum": MAX_LIMIT, "description": "Items per page."},
              "max_chars": max_chars,
              "cursor": {"type": "string", "maxLength": 1024, "description": "next_cursor from the previous page of the same request."}}),
        tool("knowledge_read", "Read one item in full by the source and id of a search result, or an observation by the id in the turn's material (source observations); never guess an id. "
             "Use it when an excerpt is cut off or you need the exact wording before quoting it, correcting a memory or continuing past work; "
             "next_offset is the offset that reads on when the text is longer than max_chars. "
             "Deleted, corrected or revoked material is not returned, so a missing item may have been removed by the user.",
             {"source": {"type": "string", "enum": list(SOURCES), "description": "The source field of the search result."},
              "id": {"type": "string", "minLength": 1, "maxLength": 256, "description": "The id field of the search result."},
              "offset": {"type": "integer", "minimum": 0, "description": "The character of the text to start at."},
              "max_chars": max_chars}, ("source", "id")),
        tool("lore_read", "Read one note of your own background lore (your past and world) by its topic, "
             "copied exactly from the topic list in your instructions. It is your own setting, not the user's; never recite it unasked.",
             {"topic": {"type": "string", "minLength": 1, "maxLength": 200, "description": "A topic exactly as the topic list names it."}}, ("topic",)),
        *ObservationService.tools()]}


DEFINITIONS = _definitions()
CHAT_TOOLS = ("knowledge_search", "knowledge_read", "lore_read", "observation_changes", "observation_image", "observation_refresh")


class KnowledgeService:
    """Without permitted, only the user's own facts, conversation history and reminders are exposed."""

    def __init__(self, memory=None, history=None, episodes=None, commitments=None,
                 egress=None, permitted=None, character_id=None, behavior_context=None, clock=time.time, task_understanding=None, observation_briefs=None, observations=None, worklog=None):
        self.memory, self.history = memory, history
        self.episodes, self.commitments = episodes, commitments
        self.egress = egress if egress is not None else EgressPolicy()
        self.permitted, self.character_id = permitted, character_id
        self.behavior_context, self.clock = behavior_context, clock
        self.task_understanding = task_understanding
        self.observation_briefs = observation_briefs
        self.observations = observations
        self.worklog = worklog
        self.lore = None
        self.observation_images = set()
        self._dependencies, self._overflow = {}, False
        self._unmasked = set()  # keys of _dependencies read while the redaction was off
        self._lock = threading.RLock()

    def tool_definitions(self):
        readable = self.observations is not None and self.observations.consented()
        return [DEFINITIONS[name] for name in CHAT_TOOLS if readable or not name.startswith("observation_")]

    def _allowed(self, source, row=None):
        if source not in SOURCES:
            return False
        if source == "episodes" and row is not None and row["owner"] not in (None, self.character_id):
            return False
        if source == "history" and row is not None and self.character_id is not None and row["character_id"] != self.character_id:
            return False
        if self.permitted is not None:
            return self.permitted(source, row) is True
        return source not in DERIVED

    def sanitize(self, value, part="knowledge", depth=0, *, complete=False):
        if isinstance(value,dict) and value.get('source')=='observations': complete=True
        if depth > 12 and not complete:
            return "[nested content omitted]"
        if isinstance(value, str):
            return self.egress.observed(value)
        if isinstance(value, list):
            return [self.sanitize(item,part,depth+1,complete=complete) for item in (value if complete else value[:100])]
        if isinstance(value, dict):
            identifiers={'id','source_id','observation_id','previous_id','version','revision','hash','source_sha256','image_sha256','content_hash'}
            def clean(key,item):
                if part == 'orchestration' and isinstance(item, str):
                    if key == 'job_id' and re.fullmatch(r'[a-f0-9]{32}', item): return item
                    if key == 'run_id' and re.fullmatch(r'bg-[a-f0-9]{32}', item): return item
                if key in identifiers and isinstance(item,str) and re.fullmatch(r'(?:[a-z_]+:)?(?:(?:obs|work|brief|analysis|semantic|seg)-)?(?:[a-f0-9]{32}|[a-f0-9]{64}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})',item): return item
                return self.sanitize(item,part,depth+1,complete=complete)
            items=list(value.items())
            return {self.sanitize(str(key),part,depth+1,complete=complete):clean(key,item)
                    for key,item in (items if complete else items[:100])}
        return value if value is None or isinstance(value, (bool, int, float)) else str(type(value).__name__)

    @staticmethod
    def _record(source, ident, text, *, version, at, **shown):
        """shown: the fields the model gets besides source, id, the local time of at and text; one that is None is left out."""
        return {"source": source, "id": str(ident), "version": version, "at": at, "text": text,
                "shown": {key: value for key, value in shown.items() if value is not None}}

    def _fact(self, row):
        return {**self._record("memory", row["fact_id"], row["text"], version=row["version"], at=row["recorded_at"],
                               kind=row["kind"],
                               note=None if row["source"] in TRUSTED else NOTED, quiet=QUIET if row["quiet"] else None),
                "kind": row["kind"], "authority": row["source"]}

    def _history(self, row):
        if row["source"] not in HISTORY_SOURCES or row["state"] not in ("completed", "interrupted"):
            return None
        return self._record("history", row["turn_id"], f"User: {row['user_text']}\nCharacter ({row['character_id']}): {row['reply']}",
                            version=row["id"], at=row["started_at"])

    def _episode(self, row):
        threads = [{key: thread[key] for key in THREAD_FIELDS if thread.get(key)} for thread in row["threads"]]
        return self._record("episodes", row["id"], f"{row['title']}\n{row['description']}", version=row["version"],
                            at=row["start"], threads=[thread for thread in threads if thread] or None)

    def _commitment(self, row):
        return self._record("commitments", row["id"], row["text"], version=row["updated_at"], at=row["created_at"],
                            state=row["state"], due=None if row["due_at"] is None else _local(row["due_at"]))

    def _behavior(self):
        value = self.behavior_context() if self.behavior_context is not None else {"available": False}
        if not value["available"] or not value["observed_at"] - 5 <= self.clock() < value["expires_at"]:
            return None
        cues = [f"{key}: {value[key] if isinstance(value[key], str) else _json(value[key])}"
                for key in ("mode", "stuck", "thread", "on_mind", "blocker", "activity") if value.get(key)]
        return self._record("behavior", "current", "\n".join(["What the user seems to be doing (a guess):", *cues]),
                            version=value["observed_at"], at=value["observed_at"])

    def _task_context(self):
        rows = self.task_understanding().get("hypotheses") if self.task_understanding is not None else None
        if not rows: return None
        return self._record("task_context", "current", "\n".join(["What the user seems to be working on (guesses):", *(
            f"{row['task']} [{row['status']}]" + (f" goal: {row['goal']}" if row["goal"] else "") +
            (f"; next: {row['next_step']}" if row["next_step"] else "") for row in rows)]),
            version=max(row["created_at"] for row in rows), at=max(row["created_at"] for row in rows))

    def _memory_fts_scores(self, query):
        if not query.strip() or self.memory is None:
            return {}
        return dict(self.memory.search(query, character_id=self.character_id, states=("active",), k=MAX_SCAN))

    def _visible_fact(self, row):
        """The record of a Memory.visible row that may be read here; None for no row or one that may not."""
        if row is not None and self._allowed("memory", row) and (row["source"] in TRUSTED or self.permitted is not None):
            return self._fact(row)
        return None

    def _raw_rows(self, source, query="", profile=False, visible=None, fts_scores=None):
        if not self._allowed(source):
            return
        if source == "memory" and self.memory is not None:
            if visible is None:
                visible = self.memory.visible(self.character_id)
                fts_scores = {} if profile else self._memory_fts_scores(query)
            candidates = []
            for row in reversed(visible):
                item = self._visible_fact(row)
                if item is None:
                    continue
                if profile and (row["kind"] not in PROFILE_KINDS or row["source"] not in TRUSTED or row["quiet"]):
                    continue
                if query.strip() and item["id"] not in fts_scores and _related(query, item) == 0:
                    continue
                candidates.append(item)
            yield from candidates[:MAX_SCAN]
        elif source == "history" and self.history is not None:
            if query.strip():
                for match in self.history.search(query, self.character_id, MAX_SCAN):
                    row = self._raw_read(source, match["turn_id"])
                    if row is not None:
                        yield row
                return
            before, seen = None, 0
            while seen < MAX_SCAN:
                rows, before = self.history.page(before=before, limit=min(200, MAX_SCAN - seen), model=True)
                seen += len(rows)
                for row in rows:
                    if self._allowed(source, row):
                        item = self._history(row)
                        if item is not None:
                            yield item
                if before is None:
                    break
        elif source == "episodes" and self.episodes is not None:
            if query.strip():
                ids = [row["id"] for row in self.episodes.search(query, k=MAX_SCAN, character_id=self.character_id)]
            else:
                with self.episodes.lock:
                    ids = [row[0] for row in self.episodes.db.execute("SELECT id FROM episodes WHERE owner IS NULL OR owner IS ? ORDER BY start DESC, id DESC LIMIT ?", (self.character_id, MAX_SCAN))]
            for ident in ids:
                row = self.episodes.get(ident)
                if row is not None and self._allowed(source, row):
                    yield self._episode(row)
        elif source == "commitments" and self.commitments is not None:
            for row in self.commitments.list()[:MAX_SCAN]:
                if self._allowed(source, row):
                    yield self._commitment(row)
        elif source == "task_context":
            item = self._task_context()
            if item is not None and self._allowed(source, item): yield item
        elif source == "behavior":
            item = self._behavior()
            if item is not None and self._allowed(source, item):
                yield item
        elif source == 'briefs' and self.observation_briefs is not None:
            for row in self.observation_briefs.list():
                yield self._brief(row)
        elif source == 'observations' and self.observations is not None:
            words = [term for term in dict.fromkeys(terms(query)) if _content(term)][:MAX_WORDS]
            found = {}
            for word in words or [query]:
                for item in self.observations.search(word)["items"]:
                    found.setdefault(item["id"], item["excerpt"])
            for ident, excerpt in found.items():
                row = self.observations.get(ident)
                if row is not None:
                    item = self._observation(row)
                    yield item if len(item["text"]) <= len(excerpt) else \
                        {**item, "text": excerpt, "shown": {**item["shown"], "truncated": True}}
        elif source == 'tasks' and self.worklog is not None:
            for row in self.worklog.tasks()[:MAX_SCAN]:
                if self._allowed(source, row):
                    yield self._task(row)
        elif source == 'days' and self.worklog is not None:
            today = datetime.date.fromtimestamp(self.clock())
            for back in range(DAYS_BACK):
                for period in ('day', 'week'):
                    row = self.worklog.day((today - datetime.timedelta(days=back)).isoformat(), period)
                    if row is not None and row['state'] == 'completed' and self._allowed(source, row):
                        yield self._day(row)

    def _task(self, row):
        return self._record("tasks", row["id"], "\n".join(filter(None, (row["title"], row["goal"], row["progress"], row["next_step"]))),
                            version=row["revision"], at=row["last_at"], project=row["project"], status=row["status"],
                            blockers=row["blockers"] or None)

    def _day(self, row):
        body = row["body"]
        return self._record("days", row["id"], "\n".join([row["headline"], *(f"{p.get('project')}：{p.get('summary')}" for p in body.get("projects", []))]),
                            version=row["generated_at"], at=row["generated_at"], day=row["date"], period=row["period"],
                            open_loops=body.get("open_loops") or None)

    def _observation(self, row):
        meta = row["metadata"]
        return self._record("observations", row["id"], row["text"], version=row["revision"], at=row["at"],
                            window=" — ".join(filter(None, (meta.get("app"), meta.get("title") or meta.get("window")))) or None
                            if row["origin"] != "work_event" else None,
                            image=True if row["origin"] == "screen_keyframe" else None)

    def _brief(self, row):
        lines = [f"{row['period']} brief {row['date']}", *(item["detail"] for item in row["observed_details"]),
                 *(f"{item['problem']}: {item['optimization']}" for item in row["recurring_problems"]),
                 *(f"Next: {item['action']} ({item['reason']})" for item in row["next_steps"])]
        return self._record("briefs", row["id"], "\n".join(lines), version=row["generated_at"], at=row["generated_at"])

    def _raw_read(self, source, ident):
        if not self._allowed(source):
            return None
        if source=='observations' and self.observations is not None:
            row=self.observations.get(ident)
            return self._observation(row) if row is not None else None
        if source == 'briefs' and self.observation_briefs is not None:
            row = self.observation_briefs.get(ident)
            return self._brief(row) if row is not None else None
        if source == "history" and self.history is not None:
            from personal.history import SELECT, COLUMNS
            with self.history.lock:
                raw = self.history.db.execute(SELECT + " WHERE turn_id = ? ORDER BY id DESC LIMIT 1", (ident,)).fetchone()
            row = dict(zip(COLUMNS, raw)) if raw is not None else None
            return self._history(row) if row is not None and self._allowed(source, row) else None
        if source == "episodes" and self.episodes is not None:
            row = self.episodes.get(ident)
            return self._episode(row) if row is not None and self._allowed(source, row) else None
        if source == "memory" and self.memory is not None:
            return self._visible_fact(next((row for row in self.memory.visible(self.character_id) if row["fact_id"] == ident), None))
        return next((row for row in self._raw_rows(source) if row["id"] == ident), None)

    def _remember(self, row):
        with self._lock:
            key = (row["source"], row["id"])
            if key not in self._dependencies and len(self._dependencies) >= MAX_DEPENDENCIES:
                self._overflow = True
                return
            self._dependencies[key] = {"source": row["source"], "id": row["id"], "version": row["version"]}
            (self._unmasked.discard if self.egress.masks else self._unmasked.add)(key)

    def dependencies(self):
        with self._lock:
            deps = [dict(d) for d in self._dependencies.values()]
            return deps + ([{"source": "overflow", "id": "context", "version": None}] if self._overflow else [])

    def record_prompt_uses(self, run_id):
        if self.memory is not None:
            self.memory.record_uses([(d['id'], d['version']) for d in self.dependencies()
                                     if d['source'] == 'memory'], run_id, 'injected')

    def own_memory_change(self, fact_id):
        """Only an acknowledged mutation by this run can replace its old fact dependency."""
        with self._lock:
            self._dependencies.pop(("memory", fact_id), None)
            self._unmasked.discard(("memory", fact_id))

    def readable(self, dependencies=None):
        """False once something read may no longer be read or should have been masked."""
        return not (self._unmasked and self.egress.masks) and all(
            self._allowed(dep["source"]) for dep in (self.dependencies() if dependencies is None else dependencies))

    def valid(self, dependencies=None):
        """readable, and nothing read is gone; a newer version is no reason."""
        dependencies = self.dependencies() if dependencies is None else dependencies
        if not self.readable(dependencies):
            return False
        facts = None
        for dep in dependencies:
            source = dep["source"]
            if source in CURRENT:
                continue
            if source == "memory" and self.memory is not None:
                if facts is None:
                    facts = {fact["fact_id"]: fact for fact in self.memory.visible(self.character_id)}
                row = self._visible_fact(facts.get(dep["id"]))
            else:
                row = self._raw_read(source, dep["id"])
            if row is None:
                return False
        return True

    def _render(self, row, budget, offset=0):
        """What the model reads of row in at most budget characters; None when not even its fields fit."""
        item = self.sanitize({"source": row["source"], "id": row["id"], "text": row["text"], **row["shown"]})
        text = item["text"][offset:]
        # After the egress, which may take a time for a phone number.
        item = {"source": item.pop("source"), "id": item.pop("id"), "date": _local(row["at"]), **item, "text": text}
        if row["source"] == "memory":
            item["version"] = row["version"]
        if "due" in item:
            item["due"] = row["shown"]["due"]
        if len(_json(item)) <= budget:
            return item
        item = {**{key: value for key, value in item.items() if not isinstance(value, list)}, "truncated": True}
        size = bisect.bisect_right(range(len(text) + 1), budget, key=lambda n: len(_json({**item, "text": text[:n]}))) - 1
        return None if size < 0 else {**item, "text": text[:size]}

    def _page(self, rows, args, query_key):
        limit, budget, offset = args.get("limit", 8), args.get("max_chars", 6000), 0
        if "cursor" in args:
            try:
                key, offset = json.loads(base64.urlsafe_b64decode(args["cursor"]))
            except (ValueError, TypeError):
                return tool_error("invalid_cursor")
            if key != query_key or type(offset) is not int or offset < 0:
                return tool_error("invalid_cursor")
        items = []
        for row in rows[offset:offset + limit]:
            item = self._render(row, budget) if budget >= 256 else None
            if item is None:
                break
            # The egress above may have taken long enough for a switch to go off.
            if not self._allowed(row["source"]):
                return tool_error("source_changed")
            items.append(item)
            self._remember(row)
            budget -= len(_json(item))
        end = offset + len(items)
        return {"items": items, **({"next_cursor": base64.urlsafe_b64encode(_json([query_key, end]).encode()).decode()}
                                   if items and end < len(rows) else {})}

    def call(self, name, args):
        try:
            return self._call(name, args)
        except (ValueError, TypeError, KeyError):
            return tool_error("invalid_arguments")

    def _use_observation(self, ident):
        row=self.observations.get(ident)
        if row is not None: self._remember(self._observation(row))
        return row is not None

    def _call(self, name, args):
        if name not in DEFINITIONS:
            return tool_error("unknown_tool")
        _validate_arguments(args, DEFINITIONS[name]["input_schema"])
        if name.startswith('observation_'):
            if self.observations is None or not self._allowed('observations'): return tool_error('source_not_permitted')
            source_id=args.get('observation_id')
            if source_id and not self._use_observation(source_id): return tool_error('source_unavailable')
            if name=='observation_image':
                result=self.observations.image(source_id)
                if 'content' in result: self.observation_images.add(source_id)
                return result
            if name=='observation_refresh': return self.observations.refresh(**args)
            if name=='observation_read': return self.sanitize(self.observations.read(**args),part='observations')
            result=self.observations.changes(**args)
            if result.get('previous_available') and not self._use_observation(result['previous_id']): return tool_error('source_changed')
            return self.sanitize(result,part='observations')
        if name == "lore_read":
            entries = self.lore.entries if self.lore is not None else []
            entry = next((e for e in entries if e["keys"][0] == args["topic"]), None)
            return {"text": entry["text"]} if entry else {"error": "unknown_topic", "topics": [e["keys"][0] for e in entries]}
        if name == "knowledge_read":
            source, ident = args["source"], args["id"]
            if not self._allowed(source):
                return tool_error("source_not_permitted")
            row = self._raw_read(source, ident)
            if row is None:
                return tool_error("source_unavailable")
            offset = args.get("offset", 0)
            item = self._render(row, args.get("max_chars", 6000), offset)
            if item is None:
                return tool_error("max_chars_too_small")
            if not self._allowed(source):
                return tool_error("source_changed")
            self._remember(row)
            if item.pop("truncated", False):
                item["next_offset"] = offset + len(item["text"])
            return item
        query, sources = args.get("query", ""), list(dict.fromkeys(args.get("sources", REMEMBERED)))
        return self._page(self._ranked(query, sources), args, _digest([query, sources]))

    def profile(self, *, limit, max_chars):
        """The preferences, agreements and personal facts the user stated or confirmed, newest first."""
        return self._page(list(self._raw_rows("memory", profile=True)), {"limit": limit, "max_chars": max_chars}, "").get("items", [])

    def _ranked(self, query, sources):
        visible = self.memory.visible(self.character_id) if "memory" in sources and self.memory is not None else None
        fts_scores = self._memory_fts_scores(query) if visible is not None else {}
        evidence = {f["fact_id"]: f["score"] for f in visible or ()}
        ranked = []
        for source in sources:
            for row in self._raw_rows(source, query=query, visible=visible, fts_scores=fts_scores):
                score = _related(query, row)
                if source == "memory":
                    bm25 = fts_scores.get(row["id"], 0.0)
                    if bm25 > 0:
                        score += bm25 / (1.0 + bm25)
                    score *= 1 + evidence.get(row["id"], 0.0)
                if query.strip() and score == 0 and source not in CURRENT:
                    continue
                ranked.append((score, row))
        ranked.sort(key=lambda item: (-item[0], -item[1]["at"], item[1]["source"], item[1]["id"]))
        return [row for _, row in ranked]

    def related_facts(self, query, exclude, *, limit, max_chars):
        if not query.strip():
            return []
        rows = [row for row in self._ranked(query, ["memory"]) if row["authority"] in TRUSTED and row["id"] not in exclude
                and "quiet" not in row["shown"] and _relevant(query, row["text"])]
        return self._page(rows, {"limit": limit, "max_chars": max_chars}, "").get("items", [])

    def recalled_episode(self, query, *, max_chars):
        """The episode most related to a query that recalls an earlier time, with the local date it started; else None."""
        if not RECALL.search(query):
            return None
        words = RECALL.sub(" ", query)
        rows = [row for row in self._ranked(words, ["episodes"]) if _relevant(words, row["text"])] if words.strip() else []
        items = self._page(rows[:1], {"limit": 1, "max_chars": max_chars}, "").get("items", [])
        return {**items[0], "date": items[0]["date"][:10]} if items else None
