import os
from urllib.parse import parse_qs, urlparse

from voice.references import References, Refused
from voice.tuning import BREEZE_LANGUAGES


class VoiceRefsMixin:
    def _references(self, cid):
        """None for a character the library does not have."""
        try:
            self.server.bindings.voice(cid)
        except ValueError:
            return None
        return References(self.server.bindings.repository, self.server.voice_tuning)

    def _voice_references(self, cid):
        language = parse_qs(urlparse(self.path).query).get("language", [None])[0]
        if language not in BREEZE_LANGUAGES:
            return self.json(400, {"error": "invalid_payload"})
        references = self._references(cid)
        if references is None:
            return self.json(404, {"error": "unknown_character"})
        self.json(200, {"references": references.list(cid, language)})

    def _voice_references_add(self, cid, body):
        if not os.path.isabs(body["path"]) or not os.path.isfile(body["path"]):
            return self.json(400, {"error": "invalid_payload"})
        references = self._references(cid)
        if references is None:
            return self.json(404, {"error": "unknown_character"})
        try:
            entry = references.add(cid, body["path"], body["text"], body["language"])
        except Refused as error:
            return self.json(400, {"error": error.reason})
        if cid == self.server.character:  # her first clip lets her speak under Breeze
            self.server._follow_voice()
        self.json(201, entry)

    def _voice_references_delete(self, cid, ref_id):
        references = self._references(cid)
        if references is None:
            return self.json(404, {"error": "unknown_character"})
        try:
            references.remove(cid, ref_id)
        except KeyError:
            return self.json(404, {"error": "no_reference"})
        if cid == self.server.character:
            self.server._follow_voice()
        self.json(200, {"tuning": self.server.voice_tuning.breeze(cid)})
