import json
import threading
import time
import uuid

from tool_gateway.policy import WINDOWS
from tool_gateway.registry import ToolSource
from brain.language import localized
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
APPROVAL_QUESTION = {'zh-Hans': '是否允许这一次操作？', 'en': 'Allow this operation this time?', 'ja': '今回のこの操作を許可しますか？'}
APPROVAL_OPTIONS = {
    'zh-Hans': {'allow': '允许', 'deny': '拒绝'},
    'en': {'allow': 'Allow', 'deny': 'Deny'},
    'ja': {'allow': '許可', 'deny': '拒否'},
}

GIVE_BACK = ("UPDATE character_interactions SET state='pending',answer=json_set(answer,'$.error',?),revision=revision+1,"
             "generation=generation+1 WHERE kind='question'")


class InteractionService:
    def __init__(self, store, emit=lambda value:None, clock=time.time, wait_seconds=WINDOWS['exact_call'], resume=None, waiting=None):
        self.store,self.db,self.lock,self.emit,self.clock=store,store.db,store.lock,emit,clock
        self.wait_seconds=wait_seconds
        self.resume,self.waiting=resume,waiting
        self.live={};self.stopped=threading.Event()
        with self.lock:
            self.db.execute("UPDATE character_interactions SET state='expired',data=NULL WHERE kind='approval' AND state='pending'")
            self.db.execute(GIVE_BACK + " AND state IN ('answered','resuming')", ('interrupted',))
            self.db.commit()

    def _get(self, ident):
        row=self.db.execute('SELECT * FROM character_interactions WHERE request_id=?',(ident,)).fetchone()
        if row is None:return None
        result=dict(row)
        for key in ('data','answer'):result[key]=json.loads(result[key]) if result[key] else None
        return result

    def get(self, ident):
        with self.lock:return self._get(ident)

    def list(self):
        with self.lock:
            now=self.clock()
            expired=[r[0] for r in self.db.execute("SELECT request_id FROM character_interactions WHERE kind='approval' AND expires_at<? AND state IN ('pending','answered')",(now,))]
            self.db.execute("UPDATE character_interactions SET state='expired',data=NULL WHERE kind='approval' AND expires_at<? AND state IN ('pending','answered')",(now,))
            self.db.execute("DELETE FROM character_interactions WHERE created_at<? AND state NOT IN ('pending','answered','resuming')",(self.clock()-48*3600,));self.db.commit()
            ids=[r[0] for r in self.db.execute("SELECT request_id FROM character_interactions "
                "WHERE state IN ('pending','answered','resuming') "
                "ORDER BY created_at DESC LIMIT 100")]
            rows = [self._get(ident) for ident in ids]
        for ident in expired:self.emit({'request_id':ident,'kind':'approval','state':'expired'})
        return rows

    def pending_questions(self, conversation_id):
        with self.lock:
            rows=self.db.execute("SELECT data FROM character_interactions WHERE kind='question' AND state='pending' "
                "AND answer IS NULL AND conversation_id=? "
                "ORDER BY created_at",(conversation_id,)).fetchall()
        return [q['question'] for row in rows for q in json.loads(row[0])['questions']]

    def pending_approvals(self, character_id=None):
        with self.lock:
            now=self.clock()
            rows=self.db.execute("SELECT run_id,data,created_at FROM character_interactions WHERE kind='approval' "
                "AND state='pending' AND expires_at>? "
                "AND (? IS NULL OR json_extract(data,'$.character_id')=?) ORDER BY created_at",
                (now,character_id,character_id)).fetchall()
        titles=[json.loads(row[1])['preview'].get('title') for row in rows]
        return [{'run_id':row[0],'title':title if isinstance(title,str) and title else 'a tool call','waited_s':int(now-row[2])}
                for row,title in zip(rows,titles)]

    def ask(self, run_id, questions, *, valid, character_id, scope_id=None, user_text='',job_id=None,
            kind='question',preview=None,dangerous=False,danger_rule=None):
        if len({q['id'] for q in questions})!=len(questions) or any(not q['id'] or not q['question'].strip() for q in questions):
            raise ValueError('invalid_questions')
        if not valid() or self.stopped.is_set():raise ValueError('interaction_cancelled')
        ident=uuid.uuid4().hex;wake=threading.Event();now=self.clock()
        data={'questions':questions,'preview':preview,'character_id':character_id,'scope_id':scope_id,
              'user_text':user_text,'job_id':job_id}
        if kind=='approval':
            data.update(dangerous=dangerous,danger_rule=danger_rule,approval_answers=['allow','deny'])
        raw=dump(data)
        if len(raw)>40000:raise ValueError('interaction_too_large')
        with self.lock:
            if not valid() or self.stopped.is_set(): raise ValueError("interaction_cancelled")
            run=self.store.get(run_id)
            # expires_at 0: a question does not expire.
            self.db.execute("INSERT INTO character_interactions(request_id,run_id,kind,state,revision,data,created_at,expires_at,conversation_id) "
                "VALUES(?,?,?,'pending',1,?,?,?,?)",
                (ident,run_id,kind,raw,now,now+self.wait_seconds if kind=='approval' else 0,run['conversation_id'] if run else None))
            self.db.commit()
            if kind=='approval':self.live[ident]=(wake,valid)
        if kind=='question' and self.waiting:self.waiting(run_id,job_id)
        self.emit({'request_id':ident,'kind':kind,'state':'pending'})
        if kind=='question':raise ValueError('interaction_pending')
        try:
            deadline=time.monotonic()+self.wait_seconds
            while not self.stopped.is_set() and valid():
                remaining=deadline-time.monotonic()
                if remaining<=0:break
                if not wake.wait(min(.5,remaining)):continue
                if self.stopped.is_set() or not valid():break
                row=self.get(ident)
                if not row or row['state']!='pending':
                    if row and row['state']=='answered':
                        with self.lock:
                            self.db.execute("UPDATE character_interactions SET state='delivered',data=NULL,answer=NULL WHERE request_id=? AND state='answered'",(ident,)); self.db.commit()
                        return {'request_id':ident,**row['answer']}
                    raise ValueError('interaction_cancelled')
            if self.stopped.is_set() or not valid():raise ValueError('interaction_cancelled')
            raise ValueError('approval_expired')
        finally:
            expired=0
            with self.lock:
                self.live.pop(ident,None)
                if kind=='approval':
                    expired=self.db.execute("UPDATE character_interactions SET state='expired',data=NULL,answer=NULL WHERE request_id=? AND state IN ('pending','answered')",(ident,)).rowcount;self.db.commit()
            if expired:self.emit({'request_id':ident,'kind':'approval','state':'expired'})

    def approve(self,run_id,preview,*,language=None,**context):
        labels=localized(APPROVAL_OPTIONS, language)
        result=self.ask(run_id,[{'id':'decision','question':localized(APPROVAL_QUESTION, language),
                                 'options':[{'label':labels['allow']},{'label':labels['deny']}]}],
            kind='approval',preview=preview,**context)
        if result['answers']['decision']!=['allow']:raise ValueError('approval_denied')
        if not context['valid']():raise ValueError('approval_expired')

    def record_answer(self,ident,revision,answers):
        row=self.get(ident)
        if not row or row['state']!='pending' or row['revision']!=revision:raise ValueError('interaction_version_changed')
        with self.lock:live=self.live.get(ident)
        if row['kind']=='approval' and (row['expires_at']<=self.clock() or not live or not live[1]()):
            raise ValueError('approval_expired')
        ids={q['id'] for q in row['data']['questions']}
        if not isinstance(answers,dict) or set(answers)!=ids or any(not isinstance(v,list) or not 1<=len(v)<=8 or
                any(not isinstance(s,str) or not 1<=len(s.strip())<=4000 for s in v) for v in answers.values()):
            raise ValueError('invalid_answers')
        if row['kind']=='approval':
            if len(answers['decision'])!=1 or answers['decision'][0] not in row['data']['approval_answers']:
                raise ValueError('invalid_approval')
        with self.lock:
            changed=self.db.execute("UPDATE character_interactions SET state='answered',revision=revision+1,generation=generation+1,answer=? WHERE request_id=? AND revision=? AND state='pending'",
                (dump({'answers':answers}),ident,revision)).rowcount
            self.db.commit()
            receipt = self._get(ident) if changed else None
        if not changed:raise ValueError('interaction_version_changed')
        if live:live[0].set()
        self.emit({'request_id':ident,'kind':row['kind'],'state':'answered'})
        return receipt

    def resume_answer(self, receipt):
        if receipt['kind']!='question' or not self.resume: return receipt
        self.resume(receipt['request_id'])
        return {**(self.get(receipt['request_id']) or receipt), 'answer':receipt['answer']}

    def claim(self, ident):
        """The answered question, for the one caller that goes on with it; None once it waits no more."""
        with self.lock:
            changed = self.db.execute("UPDATE character_interactions SET state='resuming' WHERE request_id=? "
                                      "AND kind='question' AND state='answered'", (ident,)).rowcount
            self.db.commit()
            return self._get(ident) if changed else None

    def settle(self, run_id):
        """She has begun on the answer to run_id's question."""
        with self.lock:
            row = self.db.execute("UPDATE character_interactions SET state='resumed',revision=revision+1,generation=generation+1 "
                                  "WHERE run_id=? AND kind='question' AND state='resuming' RETURNING request_id", (run_id,)).fetchone()
            self.db.commit()
        if row: self.emit({'request_id':row[0],'kind':'question','state':'resumed'})

    def hold(self, ident):
        """Gives a claim back: its answer waits until she is free."""
        with self.lock:
            self.db.execute("UPDATE character_interactions SET state='answered' WHERE request_id=? AND state='resuming'", (ident,))
            self.db.commit()

    def give_back(self, ident, state, error):
        """She could not go on with it, in `state`, for `error`: the user has the question again, with its answer. Nothing but
        the user goes on with it from here."""
        with self.lock:
            changed = self.db.execute(GIVE_BACK + " AND request_id=? AND state=?", (error, ident, state)).rowcount; self.db.commit()
        if changed: self.emit({'request_id':ident,'kind':'question','state':'pending'})

    def held(self, *, resuming=False):
        """The answers that wait until she is free, oldest question first; with resuming, also those she has not begun on."""
        with self.lock:
            return [self._get(row[0]) for row in self.db.execute("SELECT request_id FROM character_interactions "
                "WHERE kind='question' AND (state='answered' OR ? AND state='resuming') AND json_extract(data,'$.job_id') IS NULL "
                "ORDER BY created_at,rowid", (resuming,)).fetchall()]

    def dismiss(self,ident,revision):
        with self.lock:
            row=self.db.execute('SELECT kind FROM character_interactions WHERE request_id=?',(ident,)).fetchone()
            changed=self.db.execute("UPDATE character_interactions SET state='dismissed',revision=revision+1,generation=generation+1,data=NULL,answer=NULL WHERE request_id=? AND revision=? AND state IN ('pending','answered')",(ident,revision)).rowcount
            self.db.commit();live=self.live.get(ident)
        if not changed:raise ValueError('interaction_version_changed')
        if live:live[0].set()
        self.emit({'request_id':ident,'kind':row['kind'],'state':'dismissed'})

    def retire_questions(self, job_id, *, keep_run=None):
        with self.lock:
            ids=[r[0] for r in self.db.execute("SELECT request_id FROM character_interactions WHERE kind='question' "
                "AND state IN ('pending','answered') AND json_extract(data,'$.job_id')=? AND run_id IS NOT ?",(job_id,keep_run))]
            self.db.executemany("UPDATE character_interactions SET state='dismissed',revision=revision+1,generation=generation+1,"
                "data=NULL,answer=NULL WHERE request_id=?",[(ident,) for ident in ids])
            self.db.commit()
        for ident in ids:self.emit({'request_id':ident,'kind':'question','state':'dismissed'})

    def invalidate(self, *, run_ids=None):
        with self.lock:
            if run_ids is None:
                rows=list(self.db.execute('SELECT request_id,kind FROM character_interactions'))
                self.db.execute('DELETE FROM character_interactions')
            else:
                rows=[]
                for run_id in run_ids:
                    rows.extend(self.db.execute('SELECT request_id,kind FROM character_interactions WHERE run_id=?',(run_id,)))
                    self.db.execute('DELETE FROM character_interactions WHERE run_id=?',(run_id,))
            self.db.commit();events=[self.live[r[0]][0] for r in rows if r[0] in self.live]
        for event in events:event.set()
        for ident,kind in rows:self.emit({'request_id':ident,'kind':kind,'state':'invalidated'})

    def close(self):
        self.stopped.set()
        with self.lock:
            events=[e[0] for e in self.live.values()]
        for event in events:event.set()


REFUSED = {'denied': 'user_declined', 'expired': 'approval_expired', 'dismissed': 'user_dismissed'}


def approved(interactions, run_id, title, raw_input, **context):
    try:
        interactions.approve(run_id, {'source': 'agentd', 'title': title, 'kind': 'other', 'raw_input': raw_input},
                             **context)
    except ValueError as exc:
        outcome = {'approval_denied': 'denied', 'approval_expired': 'expired',
                   'interaction_cancelled': 'dismissed'}.get(str(exc))
        if outcome is None:
            raise
        return outcome
    return 'allowed'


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


def tool_answers(result):
    if result.get('isError'): raise ValueError('interaction_unavailable')
    for item in result.get('content', []):
        if item.get('type') == 'text':
            data = json.loads(item['text'])
            if isinstance(data, dict) and isinstance(data.get('answers'), dict): return data['answers']
    raise ValueError('interaction_unavailable')
