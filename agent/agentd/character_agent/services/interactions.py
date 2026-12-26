import json
import threading
import time
import uuid

from tool_gateway.registry import ToolSource
from infra.canonical_json import dump


ASK_TOOL = {'name':'ask_user','description':'Show the user a question card and end this turn; the answers arrive in a later turn. '
    'Use it when a tool call or task cannot go ahead without a fact only the user knows; in ordinary chat just ask in your reply. '
    'A tool with its own approval card needs no question first.',
    'input_schema':{'type':'object','properties':{'questions':{'type':'array','minItems':1,'maxItems':3,
        'items':{'type':'object','properties':{'id':{'type':'string','maxLength':100,'description':'Short key, e.g. "date".'},
            'question':{'type':'string','maxLength':2000,'description':'In your own voice.'},
            'options':{'type':'array','maxItems':8,'description':'Quick answers to tap; the user can still type.',
                'items':{'type':'object','properties':{'label':{'type':'string','maxLength':200},
                    'description':{'type':'string','maxLength':500}},'required':['label'],'additionalProperties':False}}},
            'required':['id','question'],'additionalProperties':False}}},'required':['questions'],'additionalProperties':False}}
ANSWER_MAX = 8000  # characters, as of any message


def answer_text(answers):
    """The user's words: what they picked and typed, one line for each question."""
    return '\n'.join(' '.join(value.strip() for value in values) for values in answers.values())


def question_text(row):
    """Each question with the options its card shows, numbered: an answer may name one by its place."""
    def shown(question):
        options = [f"{number}. {option['label']}" for number, option in enumerate(question.get('options', ()), 1)]
        return question['question'] + (f" ({', '.join(options)})" if options else '')
    return ' / '.join(map(shown, row['data']['questions']))


def asked_text(row):
    """What the words sent into a job answer, for its model."""
    return 'Their answer to your question: ' + question_text(row)


def said_before(row):
    """What the user had answered on the card of a question she could not go on with; '' without one."""
    return 'They had answered it: ' + answer_text(row['answer']['answers']) if row['answer'] else ''


GIVE_BACK = ("UPDATE character_interactions SET state='pending',answer=json_set(answer,'$.error',?),revision=revision+1,"
             "generation=generation+1 WHERE ")


class InteractionService:
    """Her question cards. A question waits until it is answered or dismissed, a restart included. States: pending, with the answer
    and the reason when she could not go on with one; answered, its answer waits until she is free; resuming, her turn took the
    answer and she has not begun; sent; dismissed."""

    def __init__(self, store, emit=lambda value: None, clock=time.time, waiting=None):
        self.store, self.db, self.lock, self.emit, self.clock = store, store.db, store.lock, emit, clock
        self.waiting = waiting
        self.stopped = threading.Event()
        with self.lock:
            # An earlier version kept approval cards here, with the commands they showed.
            self.db.execute("DELETE FROM character_interactions WHERE kind='approval'")
            self.db.execute(GIVE_BACK + "state IN ('answered','resuming')", ('interrupted',))
            self.db.commit()

    def _get(self, ident):
        row = self.db.execute('SELECT * FROM character_interactions WHERE request_id=?', (ident,)).fetchone()
        if row is None: return None
        result = dict(row)
        for key in ('data', 'answer'): result[key] = json.loads(result[key]) if result[key] else None
        return result

    def get(self, ident):
        with self.lock: return self._get(ident)

    def list(self):
        with self.lock:
            self.db.execute("DELETE FROM character_interactions WHERE created_at<? AND state NOT IN ('pending','answered','resuming')",
                            (self.clock() - 48 * 3600,)); self.db.commit()
            ids = [r[0] for r in self.db.execute("SELECT request_id FROM character_interactions WHERE state='pending' "
                                                 "ORDER BY created_at DESC LIMIT 100")]
            return [self._get(ident) for ident in ids]

    def ask(self, run_id, questions, *, valid, character_id, scope_id=None, user_text='', job_id=None, conversation_id=None):
        """conversation_id: where it is asked, for a run the run store does not hold."""
        if len({q['id'] for q in questions}) != len(questions) or any(not q['id'] or not q['question'].strip() for q in questions):
            raise ValueError('invalid_questions')
        ident = uuid.uuid4().hex
        raw = dump({'questions': questions, 'character_id': character_id, 'scope_id': scope_id, 'user_text': user_text, 'job_id': job_id})
        if len(raw) > 40000: raise ValueError('interaction_too_large')
        with self.lock:
            if not valid() or self.stopped.is_set(): raise ValueError('interaction_cancelled')
            run = self.store.get(run_id)
            self.db.execute("INSERT INTO character_interactions(request_id,run_id,kind,state,revision,data,created_at,expires_at,conversation_id) "
                            "VALUES(?,?,'question','pending',1,?,?,0,?)", (ident, run_id, raw, self.clock(), run['conversation_id'] if run else conversation_id))
            self.db.commit()
        if self.waiting: self.waiting(run_id, job_id)
        self.emit({'request_id': ident, 'kind': 'question', 'state': 'pending'})
        raise ValueError('interaction_pending')

    def record(self, ident, revision, answers):
        """Keeps the user's answer to a pending question; ValueError for one that is over or answers that do not fit."""
        row = self.get(ident)
        if not row or row['state'] != 'pending' or row['revision'] != revision: raise ValueError('interaction_version_changed')
        ids = [q['id'] for q in row['data']['questions']]
        if not isinstance(answers, dict) or set(answers) != set(ids) or any(
                not isinstance(v, list) or not 1 <= len(v) <= 8 or any(not isinstance(s, str) or not s.strip() for s in v)
                for v in answers.values()):
            raise ValueError('invalid_answers')
        answers = {key: answers[key] for key in ids}
        if len(answer_text(answers)) > ANSWER_MAX: raise ValueError('invalid_answers')
        with self.lock:
            changed = self.db.execute("UPDATE character_interactions SET state='answered',revision=revision+1,generation=generation+1,answer=? "
                                      "WHERE request_id=? AND revision=? AND state='pending'",
                                      (dump({'answers': answers}), ident, revision)).rowcount
            self.db.commit()
        if not changed: raise ValueError('interaction_version_changed')
        self.emit({'request_id': ident, 'kind': 'question', 'state': 'answered'})

    def claim(self, ident, state='answered'):
        """The question in `state`, for the one caller that goes on with it; None once it is in another."""
        with self.lock:
            changed = self.db.execute("UPDATE character_interactions SET state='resuming' WHERE request_id=? AND state=?",
                                      (ident, state)).rowcount
            self.db.commit()
            return self._get(ident) if changed else None

    def hold(self, ident):
        """Gives a claim back: its answer waits until she is free."""
        with self.lock:
            self.db.execute("UPDATE character_interactions SET state='answered' WHERE request_id=? AND state='resuming'", (ident,))
            self.db.commit()

    def settle(self, ident):
        """She has begun on the answer."""
        self._move(ident, "UPDATE character_interactions SET state='sent',answer=NULL,revision=revision+1,generation=generation+1 "
                          "WHERE request_id=? AND state='resuming'", (ident,), 'sent')

    def give_back(self, ident, state, error):
        """She could not go on with it, in `state`, for `error`: the user has the question again, with the answer they gave on the
        card. Nothing but the user goes on with it from here."""
        self._move(ident, GIVE_BACK + "request_id=? AND state=?", (error, ident, state), 'pending')

    def _move(self, ident, change, args, state):
        with self.lock:
            changed = self.db.execute(change, args).rowcount
            self.db.commit()
        if changed: self.emit({'request_id': ident, 'kind': 'question', 'state': state})

    def held(self, *, resuming=False):
        """The answers that wait until she is free, oldest question first; with resuming, also those she has not begun on."""
        with self.lock:
            return [self._get(row[0]) for row in self.db.execute("SELECT request_id FROM character_interactions "
                "WHERE (state='answered' OR ? AND state='resuming') AND json_extract(data,'$.job_id') IS NULL "
                "ORDER BY created_at,rowid", (resuming,)).fetchall()]

    def dismiss(self, ident, revision):
        with self.lock:
            changed = self.db.execute("UPDATE character_interactions SET state='dismissed',revision=revision+1,generation=generation+1,"
                                      "data=NULL,answer=NULL WHERE request_id=? AND revision=? AND state IN ('pending','answered')", (ident, revision)).rowcount
            self.db.commit()
        if not changed: raise ValueError('interaction_version_changed')
        self.emit({'request_id': ident, 'kind': 'question', 'state': 'dismissed'})

    def retire_questions(self, job_id, *, keep_run=None):
        with self.lock:
            ids = [r[0] for r in self.db.execute("SELECT request_id FROM character_interactions WHERE state IN ('pending','answered') "
                                                 "AND json_extract(data,'$.job_id')=? AND run_id IS NOT ?", (job_id, keep_run))]
            self.db.executemany("UPDATE character_interactions SET state='dismissed',revision=revision+1,generation=generation+1,"
                                "data=NULL,answer=NULL WHERE request_id=?", [(ident,) for ident in ids])
            self.db.commit()
        for ident in ids: self.emit({'request_id': ident, 'kind': 'question', 'state': 'dismissed'})

    def invalidate(self, *, run_ids=None):
        with self.lock:
            runs = "" if run_ids is None else f" WHERE run_id IN ({','.join('?' * len(run_ids))})"
            args = () if run_ids is None else tuple(run_ids)
            ids = [r[0] for r in self.db.execute('SELECT request_id FROM character_interactions' + runs, args)]
            self.db.execute('DELETE FROM character_interactions' + runs, args)
            self.db.commit()
        for ident in ids: self.emit({'request_id': ident, 'kind': 'question', 'state': 'invalidated'})

    def close(self):
        self.stopped.set()


class QuestionTurn(ToolSource):
    def __init__(self, interactions, interactive, run_id, character_id, text, scope_id, job_id=None):
        self.interactions, self.interactive, self.run_id = interactions, interactive, run_id
        self.context = dict(character_id=character_id, user_text=text, scope_id=scope_id, job_id=job_id)
        self.valid = lambda: False

    def open(self, valid):
        self.valid = valid

    def tool_definitions(self):
        return [ASK_TOOL] if self.interactive else []

    def call(self, name, args, call_id=None):
        from character_agent.services.workspace import WorkspaceError
        try:
            return self.interactions.ask(self.run_id, args['questions'], valid=self.valid, **self.context)
        except ValueError as error:
            raise WorkspaceError(str(error)) from None


def native_questions(questions):
    if not isinstance(questions, list) or not 1 <= len(questions) <= 3:
        raise ValueError('invalid_questions')
    normalized = []
    for index, q in enumerate(questions):
        if not isinstance(q, dict): raise ValueError('invalid_questions')
        options = q.get('options') or []
        normalized.append({'id': str(q.get('id', index)), 'question': q.get('question', ''),
            'options': [{'label': o['label'], **({'description': o['description']} if o.get('description') else {})} for o in options]})
    return normalized
