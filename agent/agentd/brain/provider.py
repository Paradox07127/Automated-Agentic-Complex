from brain.lorebook import Lorebook


class Mouth:
    def __init__(self, lore, max_turns=8, motion_phrases=None):
        self.motion_phrases = motion_phrases
        self.lore = Lorebook(lore) if lore else None
        self.max_turns = max_turns

    def pick_lore(self, text):
        return self.lore.select(text) if self.lore is not None else []
