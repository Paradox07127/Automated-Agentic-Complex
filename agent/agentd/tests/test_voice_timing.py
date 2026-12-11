"""A voice turn traces each segment end, from the release of the talk key to playback, in order."""
import datetime
from pathlib import Path
import sys
import time
import unittest
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from test_trace_server import TraceServerCase  # noqa: E402
from test_turn import relay_for, wait_for  # noqa: E402
from traces.trace_store import new_span_id  # noqa: E402

ORDER = ["input.received", "model.started", "model.first_token", "speech.requested", "speech.first_audio",
         "playback.started"]


def playback_started(trace_id, turn_id, generation, speech_id, seq=1, wall=None):
    """playback.started as the renderer forwards it through POST /trace/events."""
    wall = wall or datetime.datetime.now().astimezone().isoformat(timespec="milliseconds")
    return {"v": 1, "event_id": str(uuid.uuid4()), "trace_id": trace_id, "turn_id": turn_id,
            "turn_generation": generation, "span_id": new_span_id(), "parent_span_id": None, "causation_id": None,
            "producer": "avatar", "producer_epoch": 2, "seq": seq, "kind": "playback.started", "t_wall": wall,
            "t_mono_ms": 5, "status": "ok", "attrs": {"speech_id": speech_id, "clause_id": None}}


class VoiceTurnTraceTest(TraceServerCase):
    def test_a_voiced_turn_traces_each_segment_end_in_order(self):
        tts, relay = relay_for(self)
        relay.on_event = self.server.on_speech_event
        self.server.speech = relay
        prepare = self.server.character_agent.prepare

        def traced(line_id, text, cancel, generation, source, trace, **options):
            """The model span the character agent's prepare traces."""
            span = new_span_id()
            self.server._step(trace, "model.started", span, attrs={"model": "m", "call": "character_agent"})
            self.server._step(trace, "model.first_token", span)
            self.server._step(trace, "model.finished", span, status="ok", duration_ms=0, attrs={
                "model": "m", "input_tokens": 0, "output_tokens": 0, "stop_reason": "end_turn"})
            return prepare(line_id, text, cancel, generation, source, trace, **options)
        self.server.character_agent.prepare = traced
        released = int(time.time() * 1000) - 500
        timing = {"pressed_ms": released - 1000, "released_ms": released, "final_ms": released + 200}
        conn, response = self.open_feed()
        status, said = self.request("POST", "/say", {"text": "你好", "source": "voice", "voice_timing": timing})
        self.assertEqual(status, 202)
        self.lines_until_final(response)
        conn.close()
        self.assertTrue(wait_for(lambda: self.of(self.events(said["trace_id"]), "speech.first_audio")))
        [requested] = self.of(self.events(said["trace_id"]), "speech.requested")
        # The playback event sorts by its receive time; on one clock tick with first_audio it would sort first.
        [audio] = self.of(self.events(said["trace_id"]), "speech.first_audio")
        self.assertTrue(wait_for(lambda: datetime.datetime.now().astimezone()
                                 - datetime.datetime.fromisoformat(audio["t_wall"]) >= datetime.timedelta(milliseconds=2)))
        posted = playback_started(said["trace_id"], said["line_id"], said["generation"],
                                  requested["attrs"]["speech_id"])
        self.assertEqual(self.request("POST", "/trace/events", {"events": [posted]})[1]["accepted"], 1)
        events = self.events(said["trace_id"])
        self.assertEqual([e["kind"] for e in events if e["kind"] in ORDER], ORDER)
        self.assertEqual(self.server.trace_errors, 0)


if __name__ == "__main__":
    unittest.main()
