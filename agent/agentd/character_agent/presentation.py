"""Feed a verified SDK reply through existing playback/history delivery, without another model."""
import threading
from types import SimpleNamespace
from character_agent.harness.transport import HarnessError


class PreparedReply:
    history_text = None  # what the mouth's history keeps of the turn's text, when not the text stream gets
    history_lock = None  # the lock guarding mouth.history mutations; the turn sets it before stream()
    turn = None  # the turn stream() put in the mouth's history, once it did

    def __init__(self, mouth, text, model, usage=None, facts=None, error=None, *, failure=None, final_item_id=None,
                 remember=True, guide_actions=None):
        """remember False: the line is delivered but its turn stays out of the mouth's history. failure: the failed
        run's classify_failure result."""
        self.history = mouth.history
        self.remember = remember
        self.max_turns = mouth.max_turns
        self.model = model
        self.usage = None
        self.result_usage = SimpleNamespace(**(usage or {}))
        self.text, self.error, self.run_failure = text, error, failure
        self.final_item_id = final_item_id
        self.facts = facts or {"trusted": [], "low_trust": []}
        self.guide_actions = list(guide_actions or ())
        self.dispatch_allowed = lambda: True

    def pick_facts(self, *_args, **_kwargs):
        return self.facts

    def stream(self, text, _context):
        if not self.dispatch_allowed():
            return
        if self.error:
            raise HarnessError(self.error, failure=self.run_failure)
        yield self.text
        if self.dispatch_allowed():
            self.usage = self.result_usage
            if self.remember:
                self.turn = [{"role": "user", "content": text if self.history_text is None else self.history_text},
                             {"role": "assistant", "content": self.text}]
                with self.history_lock:
                    self.history.append(self.turn)
                    del self.history[:-self.max_turns]


def _rest(said, final, leads=()):
    """What final adds to the text already said: its tail, or a prefix put after it; else what follows the longest of
    leads (the whole items said before the last one) final starts with, or all of final."""
    if final.startswith(said):
        return final[len(said):]
    if said and final.endswith(said):
        return "\n\n" + final[:-len(said)].strip()
    lead = max((lead for lead in leads if lead and final.startswith(lead)), key=len, default="")
    final = final[len(lead):].lstrip("\n") if lead else final
    return "\n\n" + final if final.strip() else ""


class StreamedReply(PreparedReply):
    """A PreparedReply whose run is still writing it. The run calls delta() with the text of its top-level
    commentary (the words before a tool call) and final answer, and ended() as it returns; the thread running
    prepare calls prepared(). stream() yields each delta as it comes, then only what the final text adds to
    the final answer's deltas."""

    history = property(lambda self: self._mouth.history)  # read only once an answer streams
    max_turns = property(lambda self: self._mouth.max_turns)

    def __init__(self, mouth):
        self._mouth, self.model, self.usage = mouth, None, None
        self.remember = True  # prepare's reply sets it
        self._take("", None, None, None, None, None)
        self.dispatch_allowed = lambda: True
        self.settled = lambda: None  # run in stream() once the final text, facts and final_item_id are known
        self.memory_changed = False  # the run changed memory: prepare needs the mouth lock its line holds
        self.reply = self.failure = None  # what prepare returned or raised
        self._parts = []
        self._ended = self._done = False
        self._cv = threading.Condition()

    def delta(self, text, item_id=None, final=True):
        with self._cv:
            self._parts.append((text, item_id, final))
            self._cv.notify_all()

    def ended(self, reply, memory_changed):
        with self._cv:
            if reply is not None:
                self._take(reply.text, reply.error, reply.failure, reply.usage, reply.facts, reply.final_item_id,
                           getattr(reply, "guide_actions", None))
            self._ended, self.memory_changed = reply is not None, memory_changed
            self._cv.notify_all()

    def prepared(self, reply=None, failure=None):
        with self._cv:
            if reply is not None and self._parts:  # with no delta yet, the line gets reply itself as before
                if not self._ended:
                    self._take(reply.text, reply.error, reply.run_failure, vars(reply.result_usage), reply.facts,
                               reply.final_item_id, getattr(reply, "guide_actions", None))
                self.model, self.remember = reply.model, reply.remember
            self.reply, self.failure, self._done = reply, failure, True
            self._cv.notify_all()

    def begun(self):
        """Waits for the first delta or prepare's end; True when there is a delta."""
        with self._cv:
            self._cv.wait_for(lambda: self._parts or self._done)
            return bool(self._parts)

    def _take(self, text, error, failure, usage, facts, final_item_id, guide_actions=None):
        self.text, self.error, self.run_failure, self.final_item_id = text, error, failure, final_item_id
        self.result_usage = SimpleNamespace(**(usage or {}))
        self.facts = facts or {"trusted": [], "low_trust": []}
        self.guide_actions = list(guide_actions or ())

    def stream(self, text, _context):
        said, final_said, final_parts, leads, taken, item = [], [], [], [], 0, None
        while True:
            with self._cv:
                ready = lambda: len(self._parts) > taken or self._done
                if not self._cv.wait_for(ready, 0.05):
                    parts, last = [], False
                else:
                    parts, last = self._parts[taken:], self._done
            if not self.dispatch_allowed():
                return
            taken += len(parts)
            for part, part_item, final in parts:
                if not part:
                    continue
                if final and final_said and part_item != item:
                    leads += ["".join(final_said), "".join(final_parts)]  # the final items so far, with and without gaps
                if said and part_item != item:
                    # one blank line between items, counting the newlines either side already has
                    told = "".join(said)
                    gap = "\n" * max(0, 2 - (len(told) - len(told.rstrip("\n"))) - (len(part) - len(part.lstrip("\n"))))
                    if gap:
                        said.append(gap)
                        if final and final_said:  # a final text may join its items with the same gap
                            final_said.append(gap)
                        yield gap
                item = part_item
                said.append(part)
                if final:
                    final_said.append(part)
                    final_parts.append(part)
                yield part
            if last and not parts:
                break
        if self.failure is not None:
            raise self.failure
        if self.error:
            raise HarnessError(self.error, failure=self.run_failure)
        self.settled()
        told, gapless = "".join(final_said), "".join(final_parts)
        if not (self.text.startswith(told) or self.text.endswith(told)) and (
                self.text.startswith(gapless) or self.text.endswith(gapless)):
            told = gapless  # the Claude and ACP runners and pi join the final items without the gap; a notice may lead
        rest = _rest(told, self.text, leads)
        if rest and said and not final_said and not rest.startswith("\n\n"):
            rest = "\n\n" + rest  # the final answer is a new paragraph after the commentary
        if rest:
            said.append(rest)
            yield rest
        if self.dispatch_allowed():
            self.usage = self.result_usage
            if self.remember:
                self.turn = [{"role": "user", "content": text if self.history_text is None else self.history_text},
                             {"role": "assistant", "content": "".join(said)}]
                with self.history_lock:
                    self.history.append(self.turn)
                    del self.history[:-self.max_turns]
