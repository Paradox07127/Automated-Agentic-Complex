from brain.lorebook import Lorebook


class Mouth:
    def __init__(self, lore, max_turns=8):
        self.lore = Lorebook(lore) if lore else None
        self.max_turns = max_turns

    def pick_lore(self, text, earlier="", asked=False):
        return self.lore.select(text, earlier, asked) if self.lore is not None else []
