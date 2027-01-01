"""An agent behind an OpenAI-compatible chat address drives her."""
import json
import socket
import threading

import httpx

from character_agent.harness.transport import HarnessError, failure_detail
from infra.urls import is_loopback
from piloting.pilot import Pilot, quoting

TIMEOUT = httpx.Timeout(10, read=600)  # seconds; an agent may work long before its first word


class ChatApi(Pilot):
    def __init__(self, bot, key, *, past):
        """past(topic) -> [(what the user said, what it answered)], oldest first."""
        super().__init__(bot["name"], bot)
        self._url, self._model, self._past = bot["url"].rstrip("/"), bot["model"], past
        self._headers = {"Authorization": f"Bearer {key}"} if key else {}
        self._key = key
        self._request = None  # (turn, its connection or None before there is one)

    def connect(self):
        """Why it cannot be used, or None. An address without a model takes the first it lists."""
        try:
            answer = httpx.get(self._url + "/models", headers=self._headers, timeout=10, trust_env=not is_loopback(self._url))
        except httpx.HTTPError:
            return "unreachable"
        if answer.status_code in (401, 403):
            return "refused"
        if not self._model:
            try:
                self._model = answer.json()["data"][0]["id"]
            except (ValueError, LookupError, TypeError):
                return "model_needed"
        return None

    def ask(self, turn, text, source, quote):
        with self._lock:
            self._request = turn, None
        threading.Thread(target=self._fetch, args=(turn, quoting(quote, text)), daemon=True).start()

    def cut(self, turn, heard):
        self._stop(turn)

    def left(self):
        super().left()
        self._stop()

    def _stop(self, turn=None):
        """Closes the connection, which is all this interface has to stop an answer. It does not wait."""
        with self._lock:
            if self._request is None or turn not in (None, self._request[0]):
                return
            (_, stream), self._request = self._request, None
        if stream is not None:
            try:
                stream.get_extra_info("socket").shutdown(socket.SHUT_RDWR)
            except OSError:
                pass  # closed already

    def _connected(self, turn):
        def trace(event, info):
            if event in ("connection.connect_tcp.complete", "connection.start_tls.complete"):
                with self._lock:
                    if self._request is None or self._request[0] != turn:
                        raise httpx.ConnectError("stopped")
                    self._request = turn, info["return_value"]
        return trace

    def _fetch(self, turn, text):
        try:
            messages = [{"role": role, "content": said} for pair in self._past(self.topic) for role, said in zip(("user", "assistant"), pair) if said]
            body = {"model": self._model, "messages": [*messages, {"role": "user", "content": text}], "stream": True}
            with httpx.Client(headers=self._headers, timeout=TIMEOUT, trust_env=not is_loopback(self._url)) as client, \
                    client.stream("POST", self._url + "/chat/completions", json=body, extensions={"trace": self._connected(turn)}) as answer:
                if not answer.is_success:
                    answer.read()
                    raise HarnessError("pilot_refused" if answer.status_code in (401, 403) else "pilot_failed",
                                       failure=self._detail(f"HTTP {answer.status_code}: {answer.text}"))
                said = False
                for line in answer.iter_lines():
                    if line.startswith("data:") and (piece := self._piece(line[5:].strip())):
                        said = self.reply(turn, piece)
            if not said:
                raise HarnessError("pilot_silent")
            self.reply(turn)
        except httpx.HTTPError as error:
            self.fail(turn, HarnessError("pilot_unreachable", failure=self._detail(f"{type(error).__name__}: {error}")))
        except Exception as error:  # also of the store the talk so far is read from: the user's turn would wait for ever
            self.fail(turn, error)

    def _detail(self, text):
        return {"detail": failure_detail(text, (self._key,))}

    def _piece(self, data):
        if data == "[DONE]":
            return None
        try:
            event = json.loads(data)
            failed, choices = event.get("error"), event.get("choices")
            piece = choices[0].get("delta", {}).get("content") if choices else None
        except (ValueError, LookupError, AttributeError):
            failed, piece = data, None
        if failed:
            raise HarnessError("pilot_failed", failure=self._detail(json.dumps(failed, ensure_ascii=False)))
        return piece
