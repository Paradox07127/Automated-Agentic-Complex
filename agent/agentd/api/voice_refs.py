import base64

from voice.providers.base import ENGINE_INFO
from voice.references import References, Refused


class VoiceRefsMixin:
    def _references(self, cid):
        """None for a character the library does not have."""
        try:
            self.server.bindings.voice(cid)
        except ValueError:
            return None
        return References(self.server.bindings.repository, self.server.voice_tuning)

    def _voice_references(self, cid):
        language = self.arg("language")
        if language not in ENGINE_INFO["breeze_cpp"].languages:
            return self.json(400, {"error": "invalid_payload"})
        references = self._references(cid)
        if references is None:
            return self.json(404, {"error": "unknown_character"})
        self.json(200, {"references": references.list(cid, language)})

    def _voice_references_add(self, cid, body):
        try:
            pcm = base64.b64decode(body["pcm_base64"], validate=True)
        except ValueError:
            return self.json(400, {"error": "invalid_payload"})
        references = self._references(cid)
        if references is None:
            return self.json(404, {"error": "unknown_character"})
        try:
            entry = references.add(cid, pcm, body["name"], body["text"], body["language"],
                                   body["base"], body["emotions"])
        except Refused as error:
            return self.json(400, {"error": error.reason})
        if cid == self.server.character:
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
