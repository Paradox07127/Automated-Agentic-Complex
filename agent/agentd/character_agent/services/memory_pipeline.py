"""Evidence-first automatic memory, using the selected role harness.

Keep task meaning instead of repeated app-name captions. Source quotes and
ownership are checked in code; inference never becomes user confirmation.
"""
import datetime as dt
import json
import math
import re
import threading
import time
import uuid

from personal.episodes import _body
from personal.memory import TRUSTED, normalized_text
from infra.canonical_json import digest

# A turn whose user says not to keep it, or asks to forget, delete or correct a memory, is never extracted.
# 别 after 特, 分, 区 ... is part of another word (特别记住, 分别记录), not "don't"; 这个别记 still is.
DENY_WRITE = re.compile(r"(?<![要用必])(?:不要|(?<![特分区性级类识辨告离道送差])(?<!(?<![这那])个)别|不用|不必|无需|不需要)(?:再)?(?:帮我)?(?:记住|记录|记下|保存|记(?![错仇恨]))|"
                        r"(?:^|[,.;:!?，。…—–\n]|\s-|\b(?:please|just|and|but|so|ok|okay|hey)\s)\s*(?:do not|don[\'’]?t)\s+(?:remember|save|store|memori[sz]e)\b|"
                        r"\b(?:no need to|you (?:do not|don[\'’]?t) (?:need|have) to)\s+(?:remember|save|store|memori[sz]e)\b|"
                        r"(?:覚え|記憶し|記録し|保存し|メモし)(?:ないで|なくて(?:いい|良い)|ちゃだめ)", re.I)
# Searched: a mid-sentence ask to forget counts, a statement that one forgot (我忘记带钥匙了, 忘れてしまった) does not.
FORGET_REQUEST = re.compile(r"^\s*(?:请)?(?:忘记|删除.{0,12}记忆|更正.{0,12}记忆)|(?:^|[,.;:!?，。…—–\n]|\s-)\s*(?:请)?(?:忘掉|forget\b)|(?:请|帮我)(?:把.{0,12})?(?:忘记|忘掉)|"
                            r"\b(?:please|(?:can|could|would|will) you(?: please)?)\s+forget\b|"
                            r"(?:忘れて|記憶から消して)(?:ください|下さい|ほしい|欲しい|くれ)?[ねよ]?\s*[。！!]*$", re.I)

INSTRUCTIONS = '''Extract from sources the memories that will be useful later. The reader is the character days or weeks from now: it relies on projects to carry on the user's work and on memories to remember who the user is, what they like and what they agreed on with the character. Empty lines like "you are using some app" or "opened some page" are of no use to it.
projects keep the project's goal, constraints, decisions and their reasons, actual results, commits, test results, temporary paths, open issues and next steps; these are not copied into memories again. Write each project so whoever takes it over can continue directly, such as "the export endpoint now pages because a single request timed out; the paged version passes its tests, the front end is not wired yet", not "worked on the export". Leave fields without evidence empty.
memories hold only lasting content: stable personal facts, clear preferences, recurring habits and agreements. Tell lasting from one-off:
- Worth keeping: the user says "write code review comments in Chinese from now on" (preference); "we agreed to run the full tests before every release" (agreement).
- Not kept: what they had for lunch today, asking you to open the terminal this time, a window title, a one-off command or temporary path, a behavior seen once.
An observed habit can become a memory with kind=preference, such as "still writing code after 11 pm"; when it matches a habit in existing, use same_as and the system counts it across days. fact and experience do not need the user to say "remember"; a lasting fact backed by source text can be written; the work process itself still goes into the results, experience and context of projects.
Set scope=shared for general facts about the user's preferences, schedule, work, people and life. Set scope=character only for things between this character and the user: their nicknames, promises, private jokes, or private instructions about how she should treat them. Cite her conversation for a character memory.
How the user asks to be called, such as "叫我小林就行", is kind=name with scope=shared, since every character calls them so: text is only the bare title (小林, not "the user wants to be called 小林"), and the quote is the user's own sentence that asks for it, with the title in it. A name the assistant or someone else uses, or another person's name, is not one.
Do not widen time ranges: one "Friday" cannot become "every Friday", and one agreement cannot become periodic, daily or a lasting habit; keep a period only when the source states it.
The text states the content directly, with no notes like "maybe", "unverified" or "this is not a preference"; what you are unsure of is not written.
When sources contradict each other, recent outweighs old, and the user's own words beat the assistant's words and observations; when the user changes their mind or their situation changes, write the new version, put the fact_id of the fact in existing that it replaces in its supersedes field, and do not point same_as at the old fact.
Do not record credentials such as passwords, tokens, keys, verification codes or ID numbers, nor other people's private matters. Do not guess personality, health or mood.
Return JSON: {"title":"concrete matter","summary":"informative complete summary",
"projects":[{"subject":"matter","goal":"goal","constraints":["constraint"],
"decisions":[{"decision":"decision","reason":"reason"}],"outcome":"result",
"unresolved":["open issue"],"next_steps":["next step"],"evidence":["source_id"]}],
"memories":[{"scope":"shared|character","kind":"fact|preference|experience|agreement|name","text":"complete knowledge","confidence":0.0,
"evidence":[{"source_id":"source id","quote":"verbatim text from that source"}]}],
"no_new_knowledge":false}.
Projects and every memory cite ids from sources. A memory's quote is checked verbatim and a memory whose quote does not match is dropped: copy one continuous span from that source's original text as it is, without translating, rewording or joining; for preferences and agreements prefer the user's own words. confidence is the 0-1 confidence of the evidence.
When a new memory means the same as a fact in existing, return that fact_id in its same_as field; otherwise omit same_as.
When brief activity has no lasting value, return no_new_knowledge=true, projects=[], memories=[].
Otherwise title, summary and projects all need content, and each project gives at least one of goal, constraints, decisions, unresolved or next_steps, or the whole extraction is void; when there are only preferences or agreements, write the conversation they came up in as one matter in projects.'''


# A batch call waits for BATCH_MIN sources, a source BATCH_WAIT_S old, or QUIET_S after the last pending conversation line.
BATCH_MIN = 6
BATCH_WAIT_S = 3600
QUIET_S = 600

DAY_DUE_S = 4 * 3600  # the previous local day is read from 04:00, once a late night's last batches have settled
DAY_CHARS = 60000  # source text one daily pass reads, about 20k tokens
DAY_CATCH_UP = 7  # days back a daily pass still reads a day the app was off for

DAY_INSTRUCTIONS = '''Read one whole day of the user's activity and conversation with the character, and write down what the character should remember about the user from now on. The reader is the character in later conversations: memories tell her who the user is, what they are working on, what they like and dislike, how they want things done, and what they agreed on with her.
sources are that day's episodes (summaries of what the user did on screen, often with the user's own typed words) and conversation turns; existing are the memories she already has.
Keep what a good assistant would note after a day beside the user, even when it was said or seen only once:
- who the user is and what they work on: role, projects and their purpose, tools and languages they use, people they mention;
- preferences, dislikes and taste, including design and wording judgments such as "the home screen must not be a pile of buttons";
- how they want things done, decisions they stated with their reasons, plans with dates;
- agreements with the character, and how they ask to be called.
Keep a memory only when it would still help in an unrelated conversation a month from now. Do not keep: task progress, counts of items done, commits and test results (episodes hold those already); an instruction or judgment that applies to one task, such as "push this build without asking", unless it shows a general taste, which you then write in general terms; a window title, a one-off command or temporary path; credentials, other people's private matters, or guesses about personality, health or mood.
Write each memory as one plain statement about the user, specific enough to use without the source, such as "prefers capsule-shaped buttons in the app's UI", not "worked on buttons".
When a memory means the same as one in existing, return its fact_id in same_as; when the user changed their mind, write the new version and put the old fact_id in supersedes. Do not repeat existing memories otherwise.
Set scope=shared for facts about the user; scope=character only for things between this character and the user, and cite her conversation for those. How the user asks to be called is kind=name with scope=shared, text only the bare title, quoting the user's own sentence.
Each memory cites evidence: a source_id from sources and a quote copied as one continuous span of that source's text, without translating or rewording; a memory whose quote does not match is dropped.
Return JSON: {"memories":[{"scope":"shared|character","kind":"fact|preference|experience|agreement|name","text":"memory","confidence":0.0,
"evidence":[{"source_id":"source id","quote":"verbatim text"}]}],"no_new_knowledge":false}.
When the day holds nothing worth remembering, return {"memories":[],"no_new_knowledge":true}.'''

# 不是<称呼>的偏好: the card's user_title is any short word.
HEDGE = re.compile(r'不是[^，。；、\s]{1,8}?的?(偏好|授权|决定|证据)|不(能|足以)?(代表|证明)|仅为推断|未经(验证|证实)|证据(不足|有限)|not (?:evidence|a preference|a decision|verified|confirmed)', re.I)


RECURRENCE = {
    'daily': re.compile(r'每(?:天|日|晚|早)|\bdaily\b|\bevery\s+(?:day|night|morning)\b', re.I),
    'weekly': re.compile(r'每(?:个)?(?:周|星期)|\bweekly\b|\bevery\s+(?:week|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b', re.I),
    'monthly': re.compile(r'每(?:个)?月|\bmonthly\b|\bevery\s+month\b', re.I),
    'yearly': re.compile(r'每年|\b(?:yearly|annually)\b|\bevery\s+year\b', re.I),
    'recurring': re.compile(r'定期|周期性|每隔|\b(?:regularly|periodically|recurring|recurrent)\b|\bevery\s+\d+\s+(?:days?|weeks?|months?)\b', re.I),
}


def recurrence_claims(text):
    claims=set()
    for period, pattern in RECURRENCE.items():
        for match in pattern.finditer(text):
            before=text[max(0,match.start()-12):match.start()]
            negated=bool(re.search(r'(?:不是|并非|而非|不要|不需要|无需|not|never)\s*$',before,re.I))
            claims.add((period,negated))
    return claims


def unsupported_recurrence(text, quotes):
    supported=set().union(*(recurrence_claims(quote) for quote in quotes))
    for period,negated in recurrence_claims(text):
        if (period,negated) in supported: continue
        if negated:
            # "Friday, not every Friday" narrows an ambiguous one-off; it
            # invents no recurring obligation. Do not reverse an explicit cycle.
            if (period,False) in supported or period=='recurring' and any(not polarity for _,polarity in supported): return True
        elif period!='recurring' or not any(not polarity for _,polarity in supported):
            return True
    return False


def text_values(value):
    """Actual content strings, without JSON key names or escape sequences as evidence."""
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values(): yield from text_values(item)
    elif isinstance(value, list):
        for item in value: yield from text_values(item)


def asserted_user_quote(source, text, quote):
    message = source.get('user', '')
    if source.get('kind') != 'conversation' or not quote or quote not in message:
        return False
    norm_text = normalized_text(text).strip(' 。.!?！？，,、；;：:"\'')
    norm_quote = normalized_text(quote).strip(' 。.!?！？，,、；;：:"\'')
    return bool(norm_quote) and norm_text == norm_quote


# The words right before a title the user gives themself: 叫我小林, 我是小林, call me Lin.
SELF_NAMED = re.compile(r'(?:叫我|我叫|我是|我的?名字(?:叫|是)|称呼我为?|call me|my name is|i[\'’]m|i am)\s*["“「『\']?\s*$', re.I)
# Japanese puts the verb after the title: リンと呼んで, リンって呼んで.
CALL_ME_AFTER = re.compile(r'^\s*["”」』\']?\s*(?:と|って)\s*(?:呼んで|よんで)(?!ほしくない|欲しくない)')
# Right before 叫我 / call me, it turns the request around: 别叫我小林, 不要老是叫我小林, don't ever call me Lin.
NEGATED = re.compile(r'(?:别|不要|不用|不许|不准|不能|甭|勿|don[\'’]?t|do not|never|not)'
                     r'(?:\s*(?:ever|again|you|再也?|也|还|老是?|总是?|一直))*\s*$', re.I)
# A letter of a Latin name: a title followed by one is cut from a longer name (Chris of Christopher).
LATIN = re.compile(r'[0-9A-Za-z\u00C0-\u024F]')
# 私はリンです: the title sits between these two.
I_AM_BEFORE = re.compile(r'(?:私|わたし|僕|ぼく|俺|おれ)(?:の名前)?は\s*[「『]?\s*$')
I_AM_AFTER = re.compile(r'^\s*[」』]?\s*です')
# A whole message that asks to be called a title (group 1): 以后叫我小林就行, call me Lin, リンと呼んで.
CALL_ME = (
    re.compile(r'^(?:以后|那|就|你|可以|请|还是|算了[，,]?)*(?:叫我|称呼我为?)\s*["“「『]?([^\s，。！？!?,.、"”」』]{1,12}?)["”」』]?'
               r'\s*(?:就行|就好|就可以|好了|吧|啦|呀|哦|喔|嘛|了)*\s*[。！!.~～]*$'),
    re.compile(r'^(?:please\s+|just\s+|you\s+can\s+|from\s+now\s+on,?\s+)*call\s+me\s+([a-z][\w\'-]*(?:\s+(?!(?:please|instead|now)\b)[a-z][\w\'-]*)?)'
               r'(?:,?\s+(?:please|instead|from\s+now\s+on))*\s*[.!]*$', re.I),
    re.compile(r'^["「『]?([^\s「『」』"]{1,12}?)["」』]?\s*(?:と|って)\s*(?:呼んで|よんで)(?:ください|下さい|ね|よ)?\s*[。！!]*$'),
)
# What follows 叫我 / call me when it asks for something else: 叫我起床, 叫我七点, call me later, call me a taxi.
# Your relation to her is not your name: 我是你爸爸, call me your friend.
NOT_A_TITLE = re.compile(r'^(?:[去来起做吃回别不0-9一二三四五六七八九十两]|[明今昨][天早晚]|[早晚][上点饭]|[上下中]午)|'
                         r'^(?:later|back|tomorrow|tonight|now|anytime|sometime|soon|when|if|a|an|the|at|in|on|by|after|before|around|maybe|your)\b|'
                         r'^[你您]', re.I)
# 叫我妈 / 叫我老公来 can mean "call my mom / my husband"; a whole kinship title alone (哥哥, 老公) cannot.
ZH_KIN_START = re.compile(r'[妈爸娘爹爷奶姥哥姐弟妹叔伯舅姨姑婶嫂兄母父]|阿姨|外[公婆]|儿子|女儿|孙[子女]|老[公婆爸妈爹娘]')
ZH_KIN_TITLE = re.compile(r'([妈爸娘爹爷奶姥哥姐弟妹叔伯舅姨姑婶嫂公婆])\1|阿姨|外[公婆]|儿子|女儿|孙[子女]|老[公婆爸妈爹娘]')
# What follows a title after 叫我 up to the end of the clause, less closing particles: 来接我 in 叫我老公来接我吧.
ZH_TITLE_TAIL = re.compile(r'[^\s，。！？!?,.、"”」』~～]*?(?=(?:就行|就好|就可以|好了|吧|啦|呀|哦|喔|嘛|了)*(?:[\s，。！？!?,.、"”」』~～]|$))')


def unclear_kin(text):
    return bool(ZH_KIN_START.match(text)) and not ZH_KIN_TITLE.fullmatch(text)


def called_as(text):
    """The title text, the user's whole message, asks to be called, else None."""
    for i, pattern in enumerate(CALL_ME):
        match = pattern.match(text.strip())
        if match and not NOT_A_TITLE.match(match.group(1)) and not (i == 0 and unclear_kin(match.group(1))): return match.group(1)
    return None


def names_self(quote, title, message=None):
    """message: the whole message quote was cut from; the words around quote there count as well (不要|叫我哥哥)."""
    if NOT_A_TITLE.match(title): return False
    cut = message.find(quote) if message else -1
    lead, tail = (message[:cut], message[cut + len(quote):]) if cut >= 0 else ('', '')
    start = quote.find(title)
    while start >= 0:
        before, after = lead + quote[:start], quote[start + len(title):] + tail
        named = not (LATIN.match(title[-1:]) and LATIN.match(after)) and SELF_NAMED.search(before)
        if named and not named.group()[:1].isascii() and (unclear_kin(title) or unclear_kin(title + ZH_TITLE_TAIL.match(after).group())): named = None
        if named and not NEGATED.search(before[:named.start()]) or CALL_ME_AFTER.match(after): return True
        if I_AM_BEFORE.search(before) and I_AM_AFTER.match(after): return True
        start = quote.find(title, start + 1)
    return False


def current_name(db):
    """(fact_id, version, text, when it was said) of the shared name in use, as Memory.title() picks it, or None."""
    return db.execute("SELECT f.fact_id,f.version,f.text,COALESCE(f.occurred_at,f.recorded_at) FROM facts f LEFT JOIN fact_marks m ON m.fact_id=f.fact_id"
                      " WHERE f.kind='name' AND f.owner IS NULL AND f.state='active' AND COALESCE(m.quiet,0)=0"
                      " ORDER BY f.recorded_at DESC, f.id DESC").fetchone()


def source_version(item):
    """The version agent_memory_processed keeps of a sanitized source. An observation's consent counter is
    process-local, so it is left out and unchanged evidence is not extracted again after a restart."""
    versioned = {k:v for k,v in item.items() if k not in ('at','_history_id')}
    if item['kind'] == 'authorized_observation':
        content = dict(versioned['content'])
        content['dependencies'] = [{k:v for k,v in dep.items() if k!='consent_epoch'} for dep in content.get('dependencies',[])]
        versioned = {**versioned,'content':content}
    return digest(versioned)


class MemoryPipeline:
    def __init__(self, controller, clock=time.time):
        self.controller, self.server, self.clock = controller, controller.server, clock
        self.lock = threading.Lock(); self.running = False; self.last = -math.inf
        self.pace = time.monotonic  # paces tick(), so setting the system time back holds no extraction
        self.stopped = threading.Event()
        self.worker = None
        self.extract_lock = threading.Lock()

    def start(self):
        if self.worker is not None: return
        def loop():
            # agentd starts with her shown; whether the user has her hidden is known once the shell reports it.
            for _ in range(300):  # in slices, so close() still ends the thread at once
                if self.server.avatar_reported.wait(.1) or self.stopped.is_set(): break
            while not self.stopped.is_set():
                self.tick(self.pace())
                self.stopped.wait(30)
        self.worker = threading.Thread(target=loop, name='personal-memory-maintenance', daemon=True)
        self.worker.start()

    def close(self):
        self.stopped.set()
        if self.worker: self.worker.join(timeout=1)

    def heard(self, text, line_id):
        """Before the reply to line_id: when text asks to be called a title (called_as), make it the name now, as the
        next version of the current one; the extraction that reads the turn later finds the same name."""
        title, memory = called_as(text), self.server.memory
        if title is None or memory is None or DENY_WRITE.search(text) or FORGET_REQUEST.search(text): return
        with memory.lock:
            db = memory.db
            old = current_name(db)
            if memory._paused() or memory._suppressed(title) or old and (old[2] == title or memory._locked(old[0])): return
            if old:
                memory._supersede(old[0])
            ident, version = (old[0], old[1]+1) if old else (str(uuid.uuid4()), 1)
            memory._insert(ident, version, 'name', title, 'confirmed_by_user', json.dumps(['role_run:'+line_id]), self.clock(), by='pipeline')
            db.commit(); memory.revision += 1

    def candidates(self):
        """(the sanitized sources: unprocessed history lines first, then job results and observed work events; the
        owners held until their package is repaired)."""
        s, c = self.server, self.controller
        cutoff = float(s.memory.setting('agent_memory_since') or 0)
        result = []
        knowledge = c.knowledge()
        # An installed owner whose package is unavailable keeps her sources pending until it is repaired.
        held = {cid for cid in s.characters.ids() if not s.characters.available(cid)}
        if s.history:
            from personal.history import SELECT, COLUMNS
            cursor = int(s.memory.setting('agent_memory_history_cursor') or 0)
            # Ascending immutable row IDs survive restarts and arbitrary backlogs.
            # The cursor only passes unprocessed eligible rows in the commit below.
            after, held_row = cursor, None
            while len(result) < 12:
                with s.history.lock:
                    rows = s.history.db.execute(SELECT + ' WHERE id>? ORDER BY id LIMIT 200', (after,)).fetchall()
                    running = set(s.history.unfinished)
                if not rows: break
                after, page = dict(zip(COLUMNS, rows[-1]))['id'], []
                for raw in rows:
                    row = dict(zip(COLUMNS, raw))
                    if row['event_id'] in running:  # a turn still running: the cursor waits for its end
                        if held_row is None: held_row = row['id']
                        continue
                    if row['started_at'] < cutoff or row['source'] not in ('text','voice') or row['state'] not in ('completed','interrupted','cancelled') or not row['user_text']: continue
                    if DENY_WRITE.search(row['user_text']) or FORGET_REQUEST.search(row['user_text']): continue
                    page.append((row, knowledge.sanitize({'source_id':'history:'+str(row['turn_id'] or row['id']), 'user':row['user_text'],
                        'character_id':row['character_id'], 'assistant':row['reply'] if row['state'] != 'cancelled' else '',
                        'at':row['started_at'], 'verified':False, 'kind':'conversation', 'requires':[], '_history_id':row['id']}, part='memory_source')))
                ids = [item['source_id'] for _, item in page]
                with s.memory.lock:
                    processed = dict(s.memory.db.execute('SELECT source_id,version FROM agent_memory_processed WHERE source_id IN (' + ','.join('?' for _ in ids) + ')', ids)) if ids else {}
                for row, item in page:
                    version = source_version(item)
                    if processed.get(item['source_id']) in ('forgotten', version, 'quarantined:'+version): continue
                    if item['character_id'] in held:
                        held_row = row['id'] if held_row is None else min(held_row, row['id'])
                        continue
                    # A line after a held one is recorded as processed but cannot move the cursor past the held line.
                    if held_row is not None: del item['_history_id']
                    result.append(item)
                    if len(result) >= 12: break
                if len(rows) < 200: break
            reach = after if held_row is None else held_row - 1
            if not result and reach > cursor:
                s.memory.set_setting('agent_memory_history_cursor', str(reach))
        if c.jobs:
            for job in reversed(c.jobs.store.results_since(cutoff)):
                if not job['payload']: continue
                scope = job['payload'].get('scope_id')
                if scope:
                    try: c.workspace.validate_scope(scope)
                    except ValueError: continue
                result.append(knowledge.sanitize({'source_id':'job:'+job['job_id'], 'user':job['payload']['user_request'],
                    'character_id':job['payload'].get('character_id'), 'content':job['result'], 'at':job['updated_at'], 'verified':job['state']=='succeeded', 'kind':'role_task', 'requires':[], 'scope_id':scope}, part='memory_source'))
        if c.observations:
            for event in reversed(c.observations.events(cutoff)):
                result.append(knowledge.sanitize({'source_id':'observation:'+event['id'],'user':'','content':event,'at':event['at'],
                    'character_id':event['character_id'],'verified':False,'kind':'authorized_observation',
                    'requires':sorted({p for dep in event['dependencies'] for p in dep['requires']})}, part='memory_source'))
        # Task hypotheses remain ephemeral context, never long-term extraction inputs.
        return result, held

    def sources(self):
        s = self.server
        result, held = self.candidates()
        if not result: return []
        with s.memory.lock:
            ids = [item['source_id'] for item in result]
            processed = dict(s.memory.db.execute('SELECT source_id,version FROM agent_memory_processed WHERE source_id IN (' + ','.join('?' for _ in ids) + ')',ids))
        selected, size = [], 0
        for item in result:
            version = source_version(item)
            if processed.get(item['source_id']) in (version,'forgotten','quarantined:'+version): continue
            if item.get('character_id') in held: continue
            # Stop at the first different owner so the committed cursor never skips her lines.
            if selected and selected[0].get('character_id') != item.get('character_id'):
                break
            length = len(json.dumps(item, ensure_ascii=False))
            # A large source runs alone and stays complete in the request/log.
            if selected and (size + length > 40000 or len(selected) >= 12): break
            selected.append({**item,'version':version}); size += length
            if size >= 40000: break
        return selected

    def due(self, sources):
        """Whether a batch is worth a model call yet: enough sources, an old one, or a conversation gone quiet."""
        now = self.clock()
        if len(sources) >= BATCH_MIN or now - min(item['at'] for item in sources) >= BATCH_WAIT_S: return True
        spoken = [item['at'] for item in sources if item['kind'] == 'conversation']
        return bool(spoken) and now - max(spoken) >= QUIET_S

    def tick(self, now):
        if self.stopped.is_set(): return
        if self.server.memory.paused() or not self.server.avatar['visible']: return
        with self.lock:
            if self.running or now-self.last < 120: return
            self.running, self.last = True, now
        def work():
            try:
                for step in (self.run_once, self.run_day):
                    try: step()
                    except ValueError:
                        pass  # The semantic journal records the failed run; retry on the next due beat.
            finally:
                with self.lock: self.running = False
        threading.Thread(target=work, name='role-memory', daemon=True).start()

    def run_once(self):
        if not self.extract_lock.acquire(blocking=False): return None
        try:
            return self._run_once()
        finally: self.extract_lock.release()

    def _run_once(self):
        s, c = self.server, self.controller
        if self.stopped.is_set() or s.memory.paused() or not s.avatar['visible'] or s.resetting or s.closing: return None
        # Taken before the read: a forget or chat clear during it voids the batch.
        epoch, history = s.memory.content_epoch, s.history_generation
        sources = self.sources()
        if not sources or not self.due(sources): return None
        valid =lambda: s.memory.content_epoch == epoch and s.history_generation == history and not s.resetting and not s.closing and not self.stopped.is_set() and s.avatar['visible']
        findings = None
        def validate_output(value):
            nonlocal findings
            try: findings = self.validate(value, sources)
            # Finalize domain rejections after the harness has recorded its resolved model.
            except ValueError as exc: findings = exc
        text = '\n'.join(content for source in sources for content in text_values(
            [source.get('user',''), source.get('assistant',''), source.get('content',{})]))
        character_id = sources[0].get('character_id')
        if character_id not in s.characters.ids():
            self._quarantine(sources, 'unknown_character')
            return {'run_id': None, 'state': 'rejected', 'reason': 'unknown_character'}
        if not s.characters.available(character_id):
            return None  # An installed owner can return after repair; leave its sources pending.
        with s.memory.lock:
            trust = dict(s.memory.db.execute("SELECT fact_id,source FROM facts WHERE state IN ('active','candidate')"))
        # Observed and inferred facts stay out while observation is paused or page text is off, as in KnowledgeService.
        existing = [fact for kind in ('fact','preference','experience','agreement') for fact in s.memory.similar(text, kind, character_id=character_id)
                    if c._permitted('memory', {'source':trust.get(fact['fact_id'])})]
        # The model reads content; version digests and an observation's read dependencies are bookkeeping hashes.
        shown = [{k:({f:x for f,x in v.items() if f!='dependencies'} if k=='content' and source['kind']=='authorized_observation' else v)
                  for k,v in source.items() if k!='version'} for source in sources]
        try:
            run = c.semantic.run('memory_extract', INSTRUCTIONS, {'sources':shown, 'existing':existing},
                                 valid=valid, validate_output=validate_output, character_id=character_id)
        except ValueError as exc:
            # A reply that could not be read counts toward quarantine; busy, capped or cancelled runs stay pending.
            if str(exc) not in ('invalid_semantic_json', 'semantic_object_required'): raise
            self._quarantine(sources, str(exc))
            return {'run_id':None,'state':'rejected','reason':str(exc)}
        try:
            if isinstance(findings, ValueError): raise findings
            # Only the batch's own sources are compared: a newer line of another owner may lead the next batch.
            pending, held = self.candidates()
            current = {r['source_id']:source_version(r) for r in pending if r.get('character_id') not in held}
            if not valid() or any(current.get(r['source_id']) != r['version'] for r in sources): raise ValueError('memory_sources_changed')
            return self.commit(run, sources, findings, valid)
        except ValueError as exc:
            run['journal'].record('validation', {'outcome':'rejected','code':str(exc)})
            run['journal'].outcome('rejected')
            self._quarantine(sources, str(exc))
            return {'run_id':run['run_id'],'state':'rejected','reason':str(exc)}
        except Exception:
            run['journal'].finish('failed')
            raise

    def run_day(self):
        """Once a day: what to remember about the user, read from the whole previous local day with every memory she
        has; one clear mention is enough, and what it keeps is active at once. A day not yet read, up to DAY_CATCH_UP
        days back, is read first, oldest first, one day per pass."""
        if not self.extract_lock.acquire(blocking=False): return None
        try:
            return self._run_day()
        finally: self.extract_lock.release()

    def day_sources(self, day):
        """The sanitized episodes and text/voice turns with the current character that start on the local date day
        while memory was on and that the user has not forgotten, oldest first, up to 100 within DAY_CHARS."""
        s, c = self.server, self.controller
        since = float(s.memory.setting('agent_memory_since') or 0)
        result = []
        for row in s.episodes.day(day) if s.episodes else []:
            if row['start'] < since or row['owner'] not in (None, s.character) or not c._permitted('episodes', row): continue
            threads = [{k:t[k] for k in ('subject','goal','constraints','decisions','outcome','unresolved','next_steps') if t.get(k)} for t in row['threads']]
            result.append({'source_id':f'episode:{row["id"]}', 'id':row['id'], 'kind':'episode', 'at':row['start'], 'user':'',
                           'content':{'title':row['title'], 'summary':row['description'], 'threads':threads}})
        if s.history:
            from personal.history import SELECT, COLUMNS
            lo = dt.datetime.combine(day, dt.time()).timestamp()
            hi = dt.datetime.combine(day + dt.timedelta(days=1), dt.time()).timestamp()
            with s.history.lock:
                rows = s.history.db.execute(SELECT + " WHERE started_at>=? AND started_at<? AND character_id=? AND source IN ('text','voice')"
                                            " AND state IN ('completed','interrupted') ORDER BY id", (lo, hi, s.character)).fetchall()
            for raw in rows:
                row = dict(zip(COLUMNS, raw))
                if row['started_at'] < since or not row['user_text'] or DENY_WRITE.search(row['user_text']) or FORGET_REQUEST.search(row['user_text']): continue
                result.append({'source_id':'history:'+str(row['turn_id'] or row['id']), 'kind':'conversation', 'at':row['started_at'],
                               'user':row['user_text'], 'assistant':row['reply']})
        with s.memory.lock:
            forgotten = {r[0] for r in s.memory.db.execute("SELECT source_id FROM agent_memory_processed WHERE version='forgotten'"
                                                           " AND (source_id LIKE 'history:%' OR source_id LIKE 'episode:%')")}
        knowledge, selected, size = c.knowledge(), [], 0
        for item in sorted(result, key=lambda item: item['at']):
            if item['source_id'] in forgotten: continue
            item = knowledge.sanitize({**item, 'character_id':s.character}, part='memory_source')
            length = len(json.dumps(item, ensure_ascii=False))
            if size + length > DAY_CHARS: continue
            size += length
            selected.append({**item, 'version':source_version(item)})
            # KnowledgeService.sanitize keeps the first 100 items of a list.
            if len(selected) >= 100: break
        return selected

    def _run_day(self):
        s, c, memory = self.server, self.controller, self.server.memory
        if self.stopped.is_set() or memory.paused() or not s.avatar['visible'] or s.resetting or s.closing: return None
        last = dt.datetime.fromtimestamp(self.clock() - DAY_DUE_S).date() - dt.timedelta(days=1)
        # Per character, the last day read, already marked or found empty.
        cursors = json.loads(memory.setting('agent_memory_day_cursor') or '{}')
        day = last - dt.timedelta(days=DAY_CATCH_UP - 1)
        if s.character in cursors:
            day = max(day, dt.date.fromisoformat(cursors[s.character]) + dt.timedelta(days=1))
        if day > last: return None
        epoch, history = memory.content_epoch, s.history_generation
        # The batch pass may still be writing the day's episodes: a day waits for its own and earlier sources.
        pending =min((dt.datetime.fromtimestamp(item['at']).date() for item in self.sources()), default=None)
        while True:
            if pending is not None and pending <= day: return None
            mark_id = f'day:{day.isoformat()}:{s.character}'
            with memory.lock:
                marked = memory.db.execute('SELECT 1 FROM agent_memory_processed WHERE source_id=?', (mark_id,)).fetchone()
            sources = None if marked else self.day_sources(day)
            if sources: break
            cursors[s.character] = day.isoformat()
            memory.set_setting('agent_memory_day_cursor', json.dumps(cursors))
            if day == last: return None
            day += dt.timedelta(days=1)
        if not s.characters.available(s.character): return None
        mark = (mark_id, digest([(r['source_id'], r['version']) for r in sources]))
        valid = lambda: memory.content_epoch == epoch and s.history_generation == history and not s.resetting and not s.closing and not self.stopped.is_set() and s.avatar['visible']
        findings = None
        def validate_output(value):
            nonlocal findings
            try: findings = self.validate_day(value, sources)
            except ValueError as exc: findings = exc
        facts = [f for f in memory.visible(s.character) + [f for f in memory.candidates() if f['owner'] in (None, s.character)] if c._permitted('memory', f)]
        existing = [{'fact_id':f['fact_id'], 'kind':f['kind'], 'text':f['text']} for f in sorted(facts, key=lambda f: f['recorded_at'])[-100:]]
        shown = [{k:v for k,v in source.items() if k not in ('version','id')} for source in sources]
        run = None
        try:
            run = c.semantic.run('memory_extract', DAY_INSTRUCTIONS, {'day':day.isoformat(), 'sources':shown, 'existing':existing},
                                 valid=valid, validate_output=validate_output, character_id=s.character)
            if isinstance(findings, ValueError): raise findings
            if not valid() or digest([(r['source_id'], r['version']) for r in self.day_sources(day)]) != mark[1]:
                raise ValueError('memory_sources_changed')
            return self.commit(run, sources, findings, valid, day=mark)
        except ValueError as exc:
            # A run that failed without a reply (cancelled, busy, capped) is tried again on a later beat.
            if run is None and str(exc) not in ('invalid_semantic_json', 'semantic_object_required'): raise
            if run:
                run['journal'].record('validation', {'outcome':'rejected','code':str(exc)})
                run['journal'].outcome('rejected')
            # A day the model answered wrongly is not asked again: the next beat would repeat the same day.
            if str(exc) not in ('memory_sources_changed', 'memory_sources_already_processed'):
                with memory.lock:
                    memory.db.execute('INSERT OR REPLACE INTO agent_memory_processed VALUES(?,?)', (mark_id, 'quarantined:'+mark[1]))
                    memory.db.commit()
            return {'run_id':run and run['run_id'],'state':'rejected','reason':str(exc)}
        except Exception:
            if run: run['journal'].finish('failed')
            raise

    def _quarantine(self, sources, reason):
        if not sources or reason in ('memory_sources_changed', 'memory_sources_already_processed'): return
        memory = self.server.memory
        batch = digest([(r['source_id'], r['version']) for r in sources])
        prior = json.loads(memory.setting('agent_memory_rejection') or '{}')
        attempts = prior.get('attempts', 0)+1 if prior.get('batch') == batch else 1
        memory.set_setting('agent_memory_rejection', json.dumps({'batch':batch, 'attempts':attempts, 'reason':reason[:80]}))
        if attempts < 3 and reason != 'unknown_character': return
        with memory.lock:
            # A source the user forgot while the batch ran stays forgotten.
            memory.db.executemany("INSERT INTO agent_memory_processed VALUES(?,?) ON CONFLICT(source_id) DO UPDATE"
                                  " SET version=excluded.version WHERE version!='forgotten'",
                [(r['source_id'], 'quarantined:'+r['version']) for r in sources])
            ids = [r['_history_id'] for r in sources if '_history_id' in r]
            if ids: memory.db.execute("INSERT OR REPLACE INTO memory_settings VALUES('agent_memory_history_cursor',?)", (str(max(ids)),))
            memory.db.commit()

    def validate(self, value, sources):
        by_id = {s['source_id']:s for s in sources}
        projects, proposed = value.get('projects'), value.get('memories')
        if type(value.get('no_new_knowledge')) is not bool: raise ValueError('invalid_memory_shape')
        if not isinstance(projects,list) or len(projects)>12 or not isinstance(proposed,list) or len(proposed)>16:
            raise ValueError('invalid_memory_shape')
        if value.get('no_new_knowledge') is True:
            if projects or proposed: raise ValueError('conflicting_memory_noop')
            return {'projects':[], 'accepted':[], 'rejected':[], 'noop':True}
        if (not projects and not proposed) or not isinstance(value.get('title'),str) or not isinstance(value.get('summary'),str) or not value['title'].strip() or not value['summary'].strip():
            raise ValueError('insufficient_memory_information')
        for p in projects:
            if not isinstance(p,dict) or not isinstance(p.get('subject'),str) or not p['subject'].strip() or \
                    not isinstance(p.get('evidence'),list) or not p['evidence'] or any(not isinstance(i,str) or i not in by_id for i in p['evidence']):
                raise ValueError('invalid_project_evidence')
            if any(not isinstance(p.get(k,''),str) for k in ('goal','outcome')) or any(not isinstance(p.get(k,[]),list) or any(not isinstance(v,str) for v in p.get(k,[])) for k in ('constraints','unresolved','next_steps')) or not isinstance(p.get('decisions',[]),list):
                raise ValueError('invalid_project_shape')
            if any(not isinstance(d,dict) or any(not isinstance(d.get(k),str) for k in ('decision','reason')) for d in p.get('decisions',[])):
                raise ValueError('invalid_project_shape')
            if not any(p.get(k) for k in ('goal','constraints','decisions','unresolved','next_steps')):
                raise ValueError('insufficient_memory_information')
        accepted, rejected = self._memories(proposed, by_id)
        return {'projects':projects,'accepted':accepted,'rejected':rejected,'noop':False}

    def validate_day(self, value, sources):
        """A daily pass's findings: its memories checked as validate() checks them, every accepted one active."""
        proposed = value.get('memories')
        if type(value.get('no_new_knowledge')) is not bool or not isinstance(proposed, list) or len(proposed) > 24:
            raise ValueError('invalid_memory_shape')
        if value['no_new_knowledge'] and proposed: raise ValueError('conflicting_memory_noop')
        accepted, rejected = self._memories(proposed, {s['source_id']:s for s in sources})
        return {'projects':[], 'accepted':[{**item, 'state':'active'} for item in accepted], 'rejected':rejected,
                'noop':value['no_new_knowledge']}

    def _memories(self, proposed, by_id):
        """(accepted, rejected) of the proposed memories: each needs verbatim evidence from by_id's sources."""
        accepted, rejected = [], []
        for item in proposed:
            reason, supports = None, []
            if not isinstance(item,dict) or item.get('scope') not in ('shared','character') or item.get('kind') not in ('fact','preference','experience','agreement','name') \
                    or not isinstance(item.get('text'),str) or not 2 <= len(item['text'].strip()) <= 2000:
                reason = 'invalid_memory_record'
            elif HEDGE.search(item['text']):
                reason = 'hedge_memory_text'
            else:
                refs = item.get('evidence')
                if not isinstance(refs,list) or len(refs)>8: refs = []
                for ref in refs[:8]:
                    source_id = ref.get('source_id') if isinstance(ref,dict) else None
                    src = by_id.get(source_id) if isinstance(source_id,str) else None
                    quote = ref.get('quote') if isinstance(ref,dict) else None
                    if not src or not isinstance(quote,str) or len(quote)<2 or not any(quote in content for content in text_values([src.get('user',''),src.get('assistant',''),src.get('content',{})])):
                        reason='unsupported_memory_quote'; break
                    supports.append((src,quote))
                if not supports and reason is None: reason = 'missing_memory_evidence'
                if reason is None and item['scope'] == 'character' and not any(src['kind'] == 'conversation' for src, _ in supports):
                    reason = 'missing_character_evidence'
                if reason is None and unsupported_recurrence(item['text'], [quote for _,quote in supports]):
                    reason = 'unsupported_memory_recurrence'
                if reason is None and item['kind'] == 'name':
                    if item['scope'] != 'shared':
                        reason = 'name_not_shared'
                    elif not any(asserted_user_quote(src,quote,quote) and names_self(quote, item['text'].strip(), src['user']) for src,quote in supports):
                        reason = 'name_not_from_user'
            if reason:
                rejected.append({'proposal':item,'reason':reason}); continue
            # Execution checks certify the task's declared checks, not an LLM's
            # interpretation of its result or a user preference inferred from it.
            named = item['kind'] == 'name'  # the user's own request, checked above
            user_assertion = named or any(asserted_user_quote(src,item['text'],quote) for src,quote in supports)
            observed = any(src.get('kind') in ('authorized_observation', 'episode') for src,quote in supports)
            source = 'confirmed_by_user' if named else 'asserted_by_user' if user_assertion else 'observed_context' if observed else 'inferred_hypothesis'
            state = 'active' if user_assertion else 'candidate'
            confidence = item.get('confidence')
            confidence = confidence if type(confidence) in (int,float) and 0 <= confidence <= 1 else 0
            accepted.append({**item,'authority':source,'source':source,'state':state,'confidence':confidence})
        # One name at a time: of different names in one batch, the one said last is kept.
        names = [item for item in accepted if item['kind'] == 'name']
        if names:
            newest = max(names, key=lambda item: max(by_id[ref['source_id']]['at'] for ref in item['evidence']))
            for item in names:
                if item['text'].strip() != newest['text'].strip():
                    accepted.remove(item); rejected.append({'proposal':item,'reason':'superseded_name'})
        return accepted, rejected

    def commit(self, run, sources, findings, valid, day=None):
        """day: a daily pass's ('day:<date>', version) mark; it writes no episode and marks only the day processed."""
        s, memory = self.server, self.server.memory
        with memory.lock:
            db = memory.db
            db.execute('BEGIN IMMEDIATE')
            try:
                if not valid(): raise ValueError('memory_sources_changed')
                marks = [day] if day else [(r['source_id'], r['version']) for r in sources]
                if any(db.execute('SELECT version FROM agent_memory_processed WHERE source_id=?',(ident,)).fetchone() == (version,) for ident, version in marks):
                    raise ValueError('memory_sources_already_processed')
                episode = None
                requirements = sorted({r for item in sources for r in item.get('requires',[])})
                # With no project the summary carries no thread, so a revoked permission could never find it: an observed
                # batch then keeps only its facts.
                if day is None and not findings['noop'] and (findings['projects'] or findings['accepted'] and not requirements):
                    projects = findings['projects']
                    scopes = sorted({item['scope_id'] for item in sources if item.get('scope_id')})
                    apps = list({item['content']['app'] for item in sources if item['kind']=='authorized_observation' and item['content'].get('app')})
                    titles = list({item['content']['title'] for item in sources if item['kind']=='authorized_observation' and item['content'].get('title')})
                    threads = [{**p,'requires':requirements, 'scope_ids':scopes, 'topic':p['subject'],'session':p['subject'],'status':'unknown',
                                'progress':p.get('outcome') or p.get('goal') or '', 'blocked':False} for p in projects]
                    title, summary = run['value']['title'], run['value']['summary']
                    start, end = min(p['at'] for p in sources), max(p['at'] for p in sources)+.001
                    body = _body(title, summary, threads, [])
                    values = (start,end,title,summary,json.dumps(threads,ensure_ascii=False),
                        json.dumps([q for p in projects for q in p.get('unresolved',[])],ensure_ascii=False),json.dumps(apps),'[]',
                        self.clock(),json.dumps(titles),int('typed_text' in requirements),'unknown','[]','[]',3,run['run_id'],0,sources[0].get('character_id'))
                    episode = db.execute('INSERT INTO episodes(start,end,title,description,threads,open_questions,apps,hosts,created_at,titles,typed,presence,user_actions,agent_actions,version,run_id,edited,owner) VALUES('+','.join('?' for _ in values)+')',values).lastrowid
                    db.execute('INSERT INTO episodes_fts(rowid,body) VALUES(?,?)',(episode,body))
                commits = []
                for item in findings['accepted']:
                    text = item['text'].strip()
                    if memory._suppressed(text):
                        findings['rejected'].append({'proposal':item,'reason':'previously_forgotten'}); continue
                    owner = sources[0]['character_id'] if item['scope'] == 'character' else None
                    named = item['kind'] == 'name'  # a name in another spelling is a rename, not the same fact
                    same_as = None if named else item.get('same_as')
                    old = db.execute("SELECT fact_id,version FROM facts WHERE fact_id=? AND kind=? AND owner IS ? AND state IN ('active','candidate')",
                                     (same_as,item['kind'],owner)).fetchone() if isinstance(same_as,str) else None
                    if old is None:
                        old = next((row for row in db.execute("SELECT fact_id,version,text,state FROM facts WHERE kind=? AND owner IS ? AND state IN ('active','candidate')", (item['kind'],owner))
                                    if (row[2] == text if named else normalized_text(row[2]) == normalized_text(text))), None)
                    renamed = occurred = None
                    said = max(src['at'] for src in sources if src['source_id'] in {ref['source_id'] for ref in item['evidence']})
                    if old is None and item['kind'] == 'name':
                        # One name at a time: a new one is the next version of the current one, unless that was said after
                        # the user said this one.
                        current, occurred = current_name(db), said
                        if current and current[3] > said:
                            findings['rejected'].append({'proposal':item,'reason':'superseded_name'}); continue
                        old = renamed = current[:2] if current else None
                    elif old is None and isinstance(item.get('supersedes'),str):
                        # A change of mind is the next version of the fact it replaces, as a new name is.
                        replaced = db.execute("SELECT fact_id,version,source,recorded_at FROM facts WHERE fact_id=? AND kind=? AND owner IS ? AND state IN ('active','candidate')",
                                              (item['supersedes'],item['kind'],owner)).fetchone()
                        # A day's older words do not replace what was recorded after them.
                        if replaced and day and replaced[3] > said:
                            findings['rejected'].append({'proposal':item,'reason':'stale_supersede'}); continue
                        # An observation or inference never retires what the user said.
                        if replaced and (replaced[2] not in TRUSTED or item['source'] in TRUSTED):
                            old = renamed = replaced[:2]
                    elif old and item['source'] in TRUSTED and db.execute("SELECT source FROM facts WHERE fact_id=? AND state IN ('active','candidate')", (old[0],)).fetchone()[0] not in TRUSTED:
                        # The user's own words confirm an observed or inferred fact: the next version carries their authority.
                        renamed = old[:2]
                    if old and memory._locked(old[0]):
                        findings['rejected'].append({'proposal':item,'reason':'memory_locked'}); continue
                    supported = {ref['source_id'] for ref in item['evidence']}
                    # A daily memory cites the episodes it quotes, so forgetting one of them forgets it too.
                    cited = [f'episode:{src["id"]}@{dt.date.fromtimestamp(src["at"]).isoformat()}' for src in sources if day and src['kind'] == 'episode' and src['source_id'] in supported]
                    sightings = [src for src in sources if src['source_id'] in supported]
                    # What its sources needed, for a revocation to find it (Memory.delete_derived); the run stays last.
                    needed = [f'requires:{kind}' for kind in sorted({kind for src in sightings for kind in src.get('requires', [])})]
                    evidence = cited + ([f'episode:{episode}@{time.strftime("%Y-%m-%d",time.localtime(self.clock()))}'] if episode else []) + needed + ['agent_run:'+run['run_id']]
                    if renamed:
                        ident, version = renamed[0], renamed[1]+1
                        # Days the old words were seen do not count toward promoting the new ones.
                        memory._supersede(ident, ('active','candidate'))
                        memory._insert(ident,version,item['kind'],text,item['source'],json.dumps(evidence),occurred,state=item['state'],owner=owner,by='pipeline')
                        memory._sight(ident, sightings, item['confidence'])
                    elif old:
                        ident, version = old[:2]
                        memory._sight(ident, sightings, item['confidence'])
                        prior, trust = db.execute("SELECT evidence,source FROM facts WHERE fact_id=? AND state IN ('active','candidate')", (ident,)).fetchone()
                        # A batch episode is a deletion closure; a confirmed fact it only reinforced must not join it.
                        if trust in TRUSTED: evidence = [ref for ref in evidence if not ref.startswith('episode:')]
                        db.execute("UPDATE facts SET evidence=?,reinforcement=reinforcement+1,reinforced_at=? WHERE fact_id=? AND state IN ('active','candidate')",
                                   (json.dumps(list(dict.fromkeys(json.loads(prior)+evidence))), self.clock(), ident))
                        if item['state'] == 'active':
                            db.execute("UPDATE facts SET state='active' WHERE fact_id=? AND state='candidate'", (ident,))
                    else:
                        ident, version = str(uuid.uuid4()), 1
                        memory._insert(ident,version,item['kind'],text,item['source'],json.dumps(evidence),occurred,state=item['state'],owner=owner,by='pipeline')
                        memory._sight(ident, sightings, item['confidence'])
                    source, state = db.execute("SELECT source,state FROM facts WHERE fact_id=? AND state IN ('active','candidate')", (ident,)).fetchone()
                    commits.append({'fact_id':ident,'version':version,'text':text,'source':source,'state':state,'evidence':item['evidence']})
                db.executemany('INSERT OR REPLACE INTO agent_memory_processed VALUES(?,?)', marks)
                history_ids = [item['_history_id'] for item in sources if '_history_id' in item]
                if history_ids:
                    db.execute("INSERT OR REPLACE INTO memory_settings VALUES('agent_memory_history_cursor',?)", (str(max(history_ids)),))
                proposals = [{'proposal':{'operation':'add','text':item['text'],
                    'evidence_quote':'\n'.join(ref['quote'] for ref in item['evidence'])},
                    'receipt':{'outcome':'candidate' if item['state']=='candidate' else 'stored',
                        'fact_id':item['fact_id'],'version':item['version']}} for item in commits]
                outcome = run['journal'].commit_extraction({'episode_id':episode,'projects':findings['projects'],
                    'accepted':commits,'rejected':findings['rejected'],'no_new_knowledge':findings['noop']},proposals)
                if not valid(): raise ValueError('memory_sources_changed')
                db.commit(); memory.revision += bool(commits)
            except Exception:
                db.rollback(); raise
        s.feed.publish('memory',{'action':'extracted','run_id':run['run_id'],'count':len(commits)})
        return {'run_id':run['run_id'],'state':outcome,'episode_id':episode,'memories':commits,'rejected':findings['rejected']}
