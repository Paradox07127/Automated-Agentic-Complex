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
        if self.bot["key_ref"] and not self._key:
            return "refused"
        try:
            answer = httpx.get(self._url + "/models", headers=self._headers, timeout=10, trust_env=not is_loopback(self._url))
        except httpx.HTTPError:
            return "unreachable"
        if answer.status_code in (401, 403):
            return "refused"
        if answer.is_redirect:
            return "wrong_address"
        if answer.is_server_error and answer.status_code != 501:  # 501, like 404, only says that it lists no models
            return "unreachable"
        if not self._model:
            try:
                model = answer.json()["data"][0]["id"]
            except (ValueError, LookupError, TypeError):
                model = None
            if not isinstance(model, str) or not model:
                return "model_needed"
            self._model = model
        return None

    def ask(self, turn, text, source, quote):
        self._stop()  # the cut of the turn before can come after this one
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
                    if self._request is None or self._request[0] != turn or not self.wanted(turn):
                        # The pool has not taken ownership yet. Raising here leaves the new stream open.
                        info["return_value"].close()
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
                said = ended = False
                for line in answer.iter_lines():
                    if not line.startswith("data:"):
                        continue
                    if (data := line[5:].strip()) == "[DONE]":
                        ended = True
                        break
                    piece, finished = self._piece(data)
                    ended = ended or finished
                    if piece:
                        said = True
                        if not self.reply(turn, piece):
                            return
            if not said:
                raise HarnessError("pilot_silent")
            if not ended:
                raise HarnessError("pilot_failed", failure=self._detail("The answer ended without finish_reason or [DONE]"))
            self.reply(turn)
        except httpx.HTTPError as error:
            self.fail(turn, HarnessError("pilot_unreachable", failure=self._detail(f"{type(error).__name__}: {error}")))
        except Exception as error:  # also of the store the talk so far is read from: the user's turn would wait for ever
            self.fail(turn, error)

    def _detail(self, text):
        return {"detail": failure_detail(text, (self._key,))}

    def _piece(self, data):
        """(the text in it, whether it is marked as the last)"""
        try:
            event = json.loads(data)
            failed, choices = event.get("error"), event.get("choices")
            choice = choices[0] if choices else {}
            piece, finished = choice.get("delta", {}).get("content"), choice.get("finish_reason") is not None
        except (ValueError, LookupError, AttributeError, TypeError):
            failed, piece, finished = data, None, False
        if failed:
            raise HarnessError("pilot_failed", failure=self._detail(json.dumps(failed, ensure_ascii=False)))
        return piece, finished
