"""The mouth: the current character's persona, lorebook and chat history; the character kernel writes its lines."""
import json

from brain.persona import render_persona
from character.binding import bound
from brain.lorebook import Lorebook


class Mouth:
    def __init__(self, persona, lore, max_turns=8, motion_phrases=None):
        """persona, lore: Traversables; lore False: no lorebook. motion_phrases: her game gestures for [motion:]."""
        self.card = json.loads(persona.read_text(encoding="utf-8"))
        self.motion_phrases = motion_phrases
        self.refresh_system()
        self.lore = Lorebook(lore) if lore else None
        self.max_turns = max_turns
        self.history = []  # finished turns: [user, assistant]; live context never enters it

    def refresh_system(self, binding=None, *, service_available=True):
        """Renders the system text, so a card or binding that cannot render fails here, not in a turn."""
        render_persona(*bound(self.card, binding, service_available=service_available), self.motion_phrases)

    def pick_lore(self, text):
        """Once per turn: selecting twice would advance the sticky and cooldown counters twice."""
        return self.lore.select(text) if self.lore is not None else []
