"""Keyword lorebook: setting entries injected for the turns that mention them; ASCII keys match whole words only."""
import json
import re


def _pattern(key):
    pattern = re.escape(key)
    return re.compile(rf"(?<![a-z0-9]){pattern}(?![a-z0-9])" if re.search(r"[a-z0-9]", key) else pattern)


class Lorebook:
    def __init__(self, file):
        """file: the lore document, a Traversable."""
        data = json.loads(file.read_text(encoding="utf-8"))
        self.budget = data["budget_tokens"]
        for e in data["entries"]:
            if e.get("tier") not in ("official", "inferred", "fanon"):
                raise ValueError(f"lore entry {e['id']}: invalid or missing tier")
            if e.get("source_ref") not in ("voice", "story", "card", "product"):
                raise ValueError(f"lore entry {e['id']}: invalid or missing source_ref")
            if "game_version" not in e:
                raise ValueError(f"lore entry {e['id']}: missing game_version")
            for key in e["keys"] + e.get("aliases", []):
                if len(key) < 2:
                    raise ValueError(f"lore entry {e['id']}: key or alias shorter than 2 characters: {key!r}")
        # Stable sort keeps file order among equal priorities.
        self.entries = sorted(data["entries"], key=lambda e: -e.get("priority", 0))
        self._triggers = {e["id"]: [(f"{prefix}:{key}", _pattern(key.lower())) for field, prefix in
                                    (("keys", "key"), ("aliases", "alias")) for key in e.get(field, [])]
                          for e in self.entries}
        self.turn = -1
        self._active_until = {}  # id -> last turn a trigger keeps it in
        self._blocked_until = {}  # id -> first turn a match may start another sticky stay

    def select(self, text):
        """Entries with tiers and hit reasons, highest priority first, within the token budget; each call is a turn."""
        self.turn += 1
        text, chosen, used = text.lower(), [], 0
        for e in self.entries:
            reason = next((reason for reason, pattern in self._triggers[e["id"]] if pattern.search(text)), None)
            if reason is None and self.turn > self._active_until.get(e["id"], -1):
                continue
            cost = len(e["text"])  # one token per character over-counts Chinese, so the budget holds
            if used + cost > self.budget:
                continue
            used += cost
            chosen.append({"id": e["id"], "tier": e["tier"], "text": e["text"], "reason": reason or "sticky"})
            if reason is not None:
                sticky = e.get("sticky", 0)
                if sticky > 0 and self.turn >= self._blocked_until.get(e["id"], 0):
                    self._active_until[e["id"]] = self.turn + sticky
                    cooldown = e.get("cooldown", 0)
                    if cooldown > 0:
                        self._blocked_until[e["id"]] = self._active_until[e["id"]] + 1 + cooldown
        return chosen
