import json
import re

from personal import meaning

CLOSE = 0.25  # meaning.closeness of an entry to a question about her that names no key
CLOSEST = 2  # entries such a question gets
_HER = re.compile(r"[你您]|\b(?:you|your|yours)\b|あなた", re.I)
_USER = re.compile(r"[我咱俺私僕]|\b(?:i|me|my|mine)\b", re.I)


def _pattern(key):
    pattern = re.escape(key)
    return re.compile(rf"(?<![a-z0-9]){pattern}(?![a-z0-9])" if re.search(r"[a-z0-9]", key) else pattern)


class Lorebook:
    def __init__(self, file):
        data = json.loads(file.read_text(encoding="utf-8"))
        self.budget = data["budget_tokens"]
        entries = [e for e in data["entries"] if e["keys"]]
        for e in entries:
            if e.get("tier") not in ("official", "inferred", "fanon"):
                raise ValueError(f"lore entry {e['id']}: invalid or missing tier")
        self.entries = sorted(entries, key=lambda e: -e.get("priority", 0))
        self._triggers = {e["id"]: [(f"{prefix}:{key}", _pattern(key.lower())) for field, prefix in
                                    (("keys", "key"), ("aliases", "alias")) for key in e.get(field, [])]
                          for e in self.entries}

    def select(self, text, earlier="", asked=False):
        """The entries that text names, then those that earlier, the user's message before it, names: a follow-up such as
        "and then?" names none of its own. asked: the user said text; one about her that names no entry gets the closest in meaning."""
        chosen, used = {}, 0

        def take(e, reason):
            nonlocal used
            cost = len(e["text"])  # one token per character over-counts Chinese, so the budget holds
            if e["id"] not in chosen and used + cost <= self.budget:
                used += cost
                chosen[e["id"]] = {"id": e["id"], "tier": e["tier"], "text": e["text"], "reason": reason}

        def named(words, prefix=""):
            for e in self.entries:
                reason = next((reason for reason, pattern in self._triggers[e["id"]] if pattern.search(words)), None)
                if reason is not None:
                    take(e, prefix + reason)

        named(text.lower())
        if asked and not chosen and _HER.search(text) and not _USER.search(text) and meaning.encoder() is not None:
            own = [e for e in self.entries if e["tier"] != "fanon"]
            close = meaning.closeness(text, [" ".join(e["keys"][:3]) + "。" + e["text"] for e in own])
            for score, e in sorted(zip(close, own), key=lambda item: -item[0])[:CLOSEST]:
                if score >= CLOSE:
                    take(e, "meaning")
        named(earlier.lower(), "earlier:")
        return list(chosen.values())
