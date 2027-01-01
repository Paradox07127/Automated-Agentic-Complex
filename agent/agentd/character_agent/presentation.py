import threading
from character_agent.harness.transport import HarnessError


class PreparedReply:
    opening = False  # whether what stream() gave last is of the run's first step, before the model can read what the user said since

    def __init__(self, text, facts=None, error=None, *, failure=None, final_item_id=None, guide_actions=None):
        self._take(text, error, failure, facts, final_item_id, guide_actions)
        self.dispatch_allowed = lambda: True

    def _take(self, text, error, failure, facts, final_item_id, guide_actions):
        self.text, self.error, self.run_failure, self.final_item_id = text, error, failure, final_item_id
        self.facts = facts or []
        self.guide_actions = guide_actions or []

    def stream(self):
        if not self.dispatch_allowed():
            return
        if self.error:
            raise HarnessError(self.error, failure=self.run_failure)
        yield self.text


def _rest(said, final, leads, last):
    """What the answer `final` has beyond the streamed `said`; `leads` are its beginnings up to an item, `last` its last item."""
    if final.startswith(said) or said.startswith(final):
        return final[len(said):]
    # Cut only whole lines off the end: "ok" does not end "It is not ok".
    ends = lambda tail: ("\n" + final).endswith("\n" + tail.lstrip("\n"))  # noqa: E731
    if final.endswith(said) and ends(said):
        final, leads = final[:-len(said)].strip(), ()
    elif final.endswith(last) and ends(last):
        final = final[:-len(last)].rstrip("\n")
    lead = max((lead for lead in leads if lead and final.startswith(lead)), key=len, default="")
    final = final[len(lead):].lstrip("\n") if lead else final
    return "\n\n" + final if final.strip() else ""


class StreamedReply(PreparedReply):
    """The run calls delta() and ended(); the thread running prepare calls prepared()."""

    def __init__(self):
        self._take("", None, None, None, None, None)
        self.dispatch_allowed = lambda: True
        self.settled = lambda: None
        self.reply = self.failure = None
        self._parts = []
        self._first = None  # how many of the parts are of the first step; None: it goes on
        self._ended = self._done = False
        self._cv = threading.Condition()

    def delta(self, text, item_id=None, final=True):
        if not text:
            return
        with self._cv:
            if self._parts and item_id != self._parts[-1][1]:
                self._stepped()
            self._parts.append((text, item_id, final))
            self._cv.notify_all()

    def worked(self):
        """The run used a tool."""
        with self._cv:
            self._stepped()

    def _stepped(self):
        if self._first is None:
            self._first = len(self._parts)

    def pause(self):
        """The run works on and may add nothing: stream() gives an empty piece, after which what it gave is spoken whole."""
        with self._cv:
            self._stepped()
            if self._parts:
                self._parts.append((None, None, False))
                self._cv.notify_all()

    def ended(self, reply):
        with self._cv:
            if reply is not None:
                self._take(reply.text, reply.error, reply.failure, reply.facts, reply.final_item_id, reply.guide_actions)
            self._ended = reply is not None
            self._cv.notify_all()

    def prepared(self, reply=None, failure=None):
        with self._cv:
            if reply is not None and self._parts and not self._ended:
                self._take(reply.text, reply.error, reply.run_failure, reply.facts, reply.final_item_id, reply.guide_actions)
            self.reply, self.failure, self._done = reply, failure, True
            self._cv.notify_all()

    def begun(self):
        with self._cv:
            self._cv.wait_for(lambda: self._parts or self._done)
            return bool(self._parts)

    def stream(self):
        said, final_said, final_parts, leads, last_at, taken, item = [], [], [], [], 0, 0, None
        while True:
            with self._cv:
                ready = lambda: len(self._parts) > taken or self._done
                if not self._cv.wait_for(ready, 0.05):
                    parts, last = [], False
                else:
                    parts, last = self._parts[taken:], self._done
            if not self.dispatch_allowed():
                return
            for at, (part, part_item, final) in enumerate(parts, taken):
                self.opening = self._first is None or at < self._first
                if part is None:
                    yield ""
                if not part:
                    continue
                if final and final_said and part_item != item:
                    leads += ["".join(final_said), "".join(final_parts)]
                    last_at = len(final_parts)
                if said and part_item != item:
                    told = "".join(said[-2:])
                    gap = "\n" * max(0, 2 - (len(told) - len(told.rstrip("\n"))) - (len(part) - len(part.lstrip("\n"))))
                    if gap:
                        said.append(gap)
                        if final and final_said:
                            final_said.append(gap)
                        yield gap
                item = part_item
                said.append(part)
                if final:
                    final_said.append(part)
                    final_parts.append(part)
                yield part
            taken += len(parts)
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
            told = gapless
        rest = _rest(told, self.text, leads, "".join(final_parts[last_at:]))
        if rest and said and not final_said and not rest.startswith("\n\n"):
            rest = "\n\n" + rest
        if rest:
            self.opening = self._first is None
            yield rest
