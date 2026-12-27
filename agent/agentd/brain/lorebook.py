import json
import re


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
            if e.get("source_ref") not in ("voice", "story", "card", "product"):
                raise ValueError(f"lore entry {e['id']}: invalid or missing source_ref")
            if "game_version" not in e:
                raise ValueError(f"lore entry {e['id']}: missing game_version")
            for key in e["keys"] + e.get("aliases", []):
                if len(key) < 2:
                    raise ValueError(f"lore entry {e['id']}: key or alias shorter than 2 characters: {key!r}")
        self.entries = sorted(entries, key=lambda e: -e.get("priority", 0))
        self._triggers = {e["id"]: [(f"{prefix}:{key}", _pattern(key.lower())) for field, prefix in
                                    (("keys", "key"), ("aliases", "alias")) for key in e.get(field, [])]
                          for e in self.entries}

    def select(self, text):
        text, chosen, used = text.lower(), [], 0
        for e in self.entries:
            reason = next((reason for reason, pattern in self._triggers[e["id"]] if pattern.search(text)), None)
            if reason is None:
                continue
            cost = len(e["text"])  # one token per character over-counts Chinese, so the budget holds
            if used + cost > self.budget:
                continue
            used += cost
            chosen.append({"id": e["id"], "tier": e["tier"], "text": e["text"], "reason": reason})
        return chosen
