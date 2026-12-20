"""The mouth: the current character's persona, lorebook and chat history; the character kernel writes its lines."""
import json

from brain.persona import render_persona
from character.binding import bound
from brain.lorebook import Lorebook


class Mouth:
    """No tools: the mouth can only talk. History keeps the last max_turns finished turns."""

    def __init__(self, persona, lore, max_turns=8, motion_phrases=None):
        """motion_phrases: the character's game gestures render_persona lists for [motion:] (motion.catalog.phrases).
        persona / lore: the card and lore documents, Traversables (a package entry or a pathlib.Path); lore False:
        no lorebook."""
        self.card = json.loads(persona.read_text(encoding="utf-8"))
        self.motion_phrases = motion_phrases
        self.refresh_system()
        self.lore = Lorebook(lore) if lore else None
        self.max_turns = max_turns
        self.history = []  # finished turns: [user, assistant]; live context never enters it

    def refresh_system(self, binding=None, *, service_available=True):
        """Renders the card's system text so a card or binding that cannot render fails here, not in a turn.
        binding: the character's effective binding (character.binding.effective); None: the card alone."""
        render_persona(*bound(self.card, binding, service_available=service_available), self.motion_phrases)

    def pick_lore(self, text):
        """This turn's lorebook entries with their hit reasons; selecting twice would advance the sticky and
        cooldown counters twice."""
        return self.lore.select(text) if self.lore is not None else []
