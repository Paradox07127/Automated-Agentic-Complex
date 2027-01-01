"""What joins 一起看 (character.viewer) to the daemon: whose model looks, who she is, her face and her voice."""
import secrets

from brain.language import SUPPORTED
from brain.persona import called, localized
from character.binding import bound, effective
from character.viewer import Viewer
from character_agent.services.semantic import thought_persona
from character_agent.services.watch_talk import PURPOSE, WatchTalk
from infra.localtime import wall


def viewer(server, changed):
    said = {}  # her remarks that end() has not taken back: {line id: text}

    def persona():
        card, _ = bound(server.characters.load_card(server.character), effective(server, server.character))
        return thought_persona(called(localized(card, server.word_language()), server.memory.title()))

    def say(text, emotion, still):
        """Whether she says it."""
        if not server.gate.pick(PURPOSE) or server._talking() or not still():
            return False
        if reason := server.gate.check(PURPOSE):
            server.gate.refuse(PURPOSE, reason)
            return False
        ident = secrets.token_hex(6)
        server.gate.report(PURPOSE, "P2", None, ident)
        server._proactive_publish("thought", {"id": ident, "text": text, "offer": None, "reply": None, "emotion": emotion, "reason": PURPOSE,
                                              "session_id": None, "at": wall(server.clock())})
        said[ident] = text
        return True

    def end():
        server.proactive_log.forget_trigger(PURPOSE)
        gone = dict(said)
        server.inbox.drop_unread(*gone)
        texts = set(gone.values())
        server.feed.redact(lambda item: None if item["data"].get("line_id") in gone or item["event"] == "inbox"
                           and (item["data"]["unread"] or {}).get("text") in texts else item)
        for ident in gone:
            said.pop(ident, None)

    return Viewer(talk=lambda: WatchTalk(server.character_agent.engine, server.usage), persona=persona, user=server.user_title,
                  language=lambda: SUPPORTED.get(server.word_language()), masked=lambda text: server.egress.kept(text),
                  react=server.first_face, say=say, alone=lambda: server.gate.enabled and server.character is not None and not server.spatial.at_table(),
                  changed=changed, ended=end)
