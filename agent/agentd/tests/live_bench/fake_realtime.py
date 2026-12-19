"""A local Realtime peer that plays a scripted timetable for every response.create. Loopback only."""
import json
import threading
import time

from websockets.sync.server import serve

# Client events the live client may send. Anything else is a protocol change and gets an error back.
_SILENT = frozenset(("input_audio_buffer.append", "input_audio_buffer.clear", "conversation.item.delete"))


class FakeRealtime:
    """replies: one timetable per response.create, used in order and then repeated from the start.
    A timetable is {"deltas": [{"at_ms", "text"}], "done_ms", "usage"}; times count from the request."""

    def __init__(self, replies):
        self.replies = replies
        self.received = []  # (event type, wall time) of every client event
        self.responses = 0
        self.created = 0  # every response's id is new, also after restart
        self._lock = threading.Lock()
        self._server = serve(self._peer, "127.0.0.1", 0, compression=None)
        self._thread = threading.Thread(target=self._server.serve_forever, name="fake-realtime", daemon=True)

    @property
    def url(self):
        return f"ws://127.0.0.1:{self._server.socket.getsockname()[1]}/"

    def __enter__(self):
        self._thread.start()
        return self

    def __exit__(self, *_):
        self._server.shutdown()
        self._thread.join(3)

    def restart(self):
        """The next response.create plays the first timetable again."""
        with self._lock:
            self.responses = 0

    def _peer(self, sock):
        sending = threading.Lock()
        cancelled = set()

        def send(kind, **fields):
            with sending:
                sock.send(json.dumps({"type": kind, **fields}))

        send("session.created", session={})
        try:
            for raw in sock:
                event = json.loads(raw)
                kind = event["type"]
                with self._lock:
                    self.received.append((kind, time.time()))
                if kind == "session.update":
                    send("session.updated", session={})
                elif kind == "conversation.item.create":
                    send("conversation.item.created", item=event.get("item", {}))
                elif kind == "input_audio_buffer.commit":
                    send("input_audio_buffer.committed", item_id="audio-" + str(len(self.received)))
                elif kind == "response.create":
                    with self._lock:
                        index, self.responses = self.responses, self.responses + 1
                        self.created += 1
                        ident = f"resp_{self.created}"
                    reply = self.replies[index % len(self.replies)]
                    threading.Thread(target=self._play, args=(send, cancelled, ident, event["response"],
                                                              reply, time.monotonic()), daemon=True).start()
                elif kind == "response.cancel":
                    cancelled.add(event.get("response_id"))
                elif kind not in _SILENT:
                    send("error", error={"code": "unknown_event", "message": kind})
        except Exception:
            # The client closes without a handshake when a session stops.
            pass

    def _play(self, send, cancelled, ident, request, reply, start):
        def at(ms):
            delay = start + ms / 1000 - time.monotonic()
            if delay > 0:
                time.sleep(delay)

        try:
            send("response.created", response={"id": ident, "status": "in_progress",
                                               "metadata": request.get("metadata")})
            for number, delta in enumerate(reply["deltas"]):
                at(delta["at_ms"])
                if ident in cancelled:
                    break
                send("response.output_text.delta", response_id=ident, event_id=f"{ident}-{number}", delta=delta["text"])
            at(reply.get("done_ms", 0))
            status = "cancelled" if ident in cancelled else "completed"
            send("response.done", response={"id": ident, "status": status, "usage": reply.get("usage", {})})
        except Exception:
            pass
