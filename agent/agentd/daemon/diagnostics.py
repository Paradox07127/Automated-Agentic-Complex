"""GET /diag/state and its blocks."""
import json
import os
import time

from character.behavior import category
from observation.attention import PAGE_FRESH, SELECTION_FRESH
from observation.capture import WINDOW_TEXT_FRESH
from daemon.constants import VIEW_FRESH
from character.proactive import DWELL
from sessions import approval_hooks
from tools import install_hooks
from infra.localtime import ms_between, wall
from traces.trace_format import HEAD_MAX
from voice.voice_provider import SERVICES

# trace event kind -> the turn phase it starts; other kinds keep the phase
PHASES = {"input.received": "received", "observation.requested": "waiting_observation",
          "observation.settled": "assembling", "context.assembled": "calling_model", "model.started": "calling_model",
          "model.first_token": "streaming", "speech.requested": "synthesizing", "speech.first_audio": "playing",
          "playback.started": "playing", "playback.ended": "ended", "playback.interrupted": "ended",
          "cancel.acked": "ended"}
# context item type -> seconds it stays current, from the module that drops it
FRESH = {"view": VIEW_FRESH, "page": PAGE_FRESH, "selection": SELECTION_FRESH, "window_text": WINDOW_TEXT_FRESH}
REJECTED = ("declined", "unavailable", "expired", "failed")  # observation states that gave nothing
# Fields that change with the clock alone: they do not move a block's updated_at.
DIAG_VOLATILE = {"phases_ms", "dwell_s", "waited_ms"}
NO_PERMISSION = {"secure_input", "blacklisted", "incognito", "permission_denied"}


def _shown(value, with_text):
    """A text value in /diag/state: {len, head}, plus the whole text only with with_text=1."""
    if value is None:
        return None
    shown = {"len": len(value), "head": value[:HEAD_MAX]}
    return {**shown, "text": value} if with_text else shown


def _stable(value):
    """value without DIAG_VOLATILE fields, to tell a real change from the clock moving."""
    if isinstance(value, dict):
        return {k: _stable(v) for k, v in value.items() if k not in DIAG_VOLATILE}
    if isinstance(value, list):
        return [_stable(v) for v in value]
    return value


def _settled_at(record):
    """When a capture observation ended; a cancelled one keeps no time, so its request time stands in."""
    return record["observed_at"] or (record["expires_at"] if record["status"] == "expired" else record["requested_at"])


def _why(state, detail):
    """no_permission,capture_failed, not_connected, expired or unavailable."""
    if state == "declined" or detail in NO_PERMISSION:
        return "no_permission"
    if state == "failed":
        return "capture_failed"
    if detail == "vision_off":
        return "not_connected"
    return "expired" if state == "expired" else "unavailable"


class DiagnosticsMixin:
    def diag_state(self, with_text=False):
        """GET /diag/state:the control panel's blocks, each with when its data last changed.
        Text values are {len, head}; with_text adds the whole text."""
        blocks = {"hooks": self._diag_hooks(), "turn": self._diag_turn(), "mouth_voice": self._diag_voice(), "gate": self.gate.diag(),
                  "proactive": self._diag_proactive(), "observation": self._diag_observation(),
                  "body": {"activity": self.registry.activity, "mood": self.registry.mood},
                  "sessions": {"sessions": [{"display_session": s["display_session"],
                                             "effective_state": s["effective_state"],
                                             "observed_at": wall(s["observed_at"]),
                                             "stale": s["effective_state"] == "stale"}
                                            for s in self.registry.snapshot()["sessions"]]},
                  "budget": self._diag_budget(), "connections": self._diag_connections(),
                  "context": self._diag_context(False), "behavior": self._diag_behavior(),
                  "character_state": self.character_state(), "interaction": self.interaction.describe(),
                  "rituals": self._diag_rituals(), "stages": self.stage_times.diag()}
        shown = {**blocks, "context": self._diag_context(True)} if with_text else dict(blocks)
        now = wall(time.time())
        with self._diag_lock:
            for name, block in blocks.items():
                data = json.dumps(_stable(block), sort_keys=True, ensure_ascii=False)
                seen = self._diag_seen.get(name)
                if seen is None or seen[0] != data:
                    seen = self._diag_seen[name] = (data, now)
                shown[name] = {**shown[name], "updated_at": seen[1]}
        return shown

    def _diag_check(self):
        """A state item on /diag/stream when some block's data changed since the last one."""
        state = self.diag_state()
        changed = tuple(block["updated_at"] for block in state.values())
        if changed != self._diag_sent:
            self._diag_sent = changed
            self.diag.publish("state", state)

    def _diag_turn(self):
        trace = self._turn_trace
        language = {"lines": self.language_lines, "mismatched": self.language_mismatched}
        if trace is None:
            return {"turn_id": None, "trace_id": None, "source": None, "generation": None, "phase": None,
                    "phases_ms": {}, "language": language}
        marks, phases, phase, since = list(trace["marks"]), {}, None, None
        for kind, at in marks:
            new = PHASES.get(kind, phase)
            if new != phase:
                if phase is not None:
                    phases[phase] = phases.get(phase, 0) + ms_between(since, at)
                phase, since = new, at
        ended = phase == "ended" or trace["done"] and not (self.speech is not None and self.speech.busy())
        if phase not in (None, "ended"):
            phases[phase] = phases.get(phase, 0) + ms_between(since, marks[-1][1] if ended else time.monotonic())
        return {"turn_id": trace["turn_id"], "trace_id": trace["trace_id"], "source": trace["source"],
                "generation": trace["generation"], "phase": "ended" if ended else phase, "phases_ms": phases,
                "language": language}

    def _diag_voice(self):
        relay, voice = self.speech, None
        if relay is not None:
            busy, played = relay.busy(), relay.played()
            if relay.interrupted() is not None:
                voice = "interrupted"
            elif played == "unknown":
                voice = "unknown"
            elif not busy:
                voice = "idle"
            elif played is not None:  # the renderer's receipts say it really plays
                voice = "buffering" if played == "buffering" else "playing"
            elif self._speaking not in self._audible:
                voice = "synthesizing"
            else:
                voice = "playing_estimated"
        return {"mouth": "busy" if self._mouth_lock.locked() or self._streaming_lines > 0 else "idle", "voice": voice, "muted": self.muted,
                "character_voice": self.character_voice_enabled, "avatar_visible": self.avatar["visible"],
                "speech_failed": self._speech_failed}

    def _diag_hooks(self):
        """Whether the Claude Code settings hold our approval hook for this agentd (None: no file to check, or one this
        tool cannot read), and when the last hook came in."""
        url = f"http://127.0.0.1:{self.server_port}"

        def installed(path):
            if path is None:
                return None
            try:
                stat = os.stat(path)
                key = (stat.st_mtime_ns, stat.st_size)
            except FileNotFoundError:
                key = None
            except OSError:
                return None
            cached = self._hook_installed.get(path)
            if cached is not None and cached[0] == key:
                return cached[1]
            try:
                value = approval_hooks.approval_installed(install_hooks.load(path), url)
            except (install_hooks.Refused, OSError):
                value = None
            self._hook_installed[path] = (key, value)
            return value
        return {"claude": {"installed": installed(self.hook_files.get("claude")),
                           "last_at": None if self.hook_seen.get("claude") is None else wall(self.hook_seen["claude"])}}

    def _diag_proactive(self):
        run = self.attention.dwell() if self.attention is not None else None
        proactive = self.proactive
        held = "companion_off" if self.gate.check("comment") == "companion_off" else None
        asks = run is not None and proactive is not None and proactive.judge is not None and proactive._asked != run[0]
        return {"focus": run and {"category": category(run[2]), "dwell_s": round(run[1], 1)},
                "next_judge_at": wall(run[0] + DWELL) if asks and held is None else None,
                "held": held, "last_judge": self._last_judge,
                "misses": proactive and proactive.misses, "factor": proactive and proactive.factor}

    def _diag_rituals(self):
        """The kinds a tap may say now, and the rituals said to the end today."""
        if self.rituals is None:
            return {"pending": [], "today": []}
        return {"pending": self.rituals.pending(),
                "today": [{**entry, "at": wall(entry["at"])} for entry in self.rituals.today()]}

    def _diag_observation(self):
        capture = self.capture
        if capture is None:
            return {"pending": [], "recent": [], "policy_epoch": None, **self.observation_state()}
        with capture._lock:  # the request threads change both dicts
            now, opened = capture.clock(), dict(capture.open)
            records = [r for r in map(capture.observation, list(capture.observations)) if r is not None]
            policy_epoch = capture.policy_epoch
        ended = sorted((r for r in records if r["status"] != "pending"), key=_settled_at, reverse=True)[:5]
        return {"policy_epoch": policy_epoch, "pending": [{"request_id": r["request_id"], "window_id": r["window_id"], "mode": r["mode"],
                             "reason": opened.get(r["request_id"], (None, None))[1],
                             "waited_ms": round((now - r["requested_at"]) * 1000)}
                            for r in records if r["status"] == "pending"],
                "recent": [{"request_id": r["request_id"], "mode": r["mode"], "state": r["status"],
                            "reason": r["reason"], "at": wall(_settled_at(r))} for r in ended],
                **self.observation_state()}

    def _diag_budget(self):
        # capture.budget.today() and usage.today(); a meter without today() shows null.
        screenshots = getattr(getattr(self.capture, "budget", None), "today", None)
        model = getattr(self.usage, "today", None)
        return {"screenshots": screenshots() if screenshots else None, "model": model() if model else None,
                "redactions": dict(self.egress.redactions) if self.egress is not None else None}

    def _diag_connections(self):
        # The local engine's GsvCppProcesses or BreezeCppProcesses; a pid is null while that process does not run.
        processes = getattr(self.voice, "processes", None)
        status = processes.status() if processes is not None else None
        credential = self.tts_credentials.get(SERVICES.get(self.voice_kind))  # the token of the interface in use
        models, handoff = getattr(self, "breeze_models", None), getattr(self, "vram_handoff", None)
        return {"agentd": {"started_at": wall(self._started_at), "epoch": self.registry.epoch},
                "tts": {"configured": self.speech is not None, **(self._tts_last or {"result": None, "at": None}),
                        **self.voice.state().wire(self.voice.clock()),
                        "token_set": credential is not None and credential.saved(),
                        "processes": {"server": status and status.server_pid,
                                      "sidecar": status and status.sidecar_pid},
                        # The current Breeze model's id under breeze_cpp, and whether local motion generation holds
                        # the graphics card with it unloaded.
                        "breeze_model": models.state()["current"]
                        if models is not None and self.voice_kind == "breeze_cpp" else None,
                        "unloaded": handoff is not None and handoff.unloaded()},
                "browser": {"last_message_at": wall(self._browser_at) if self._browser_at else None},
                "avatar": {"speech_readers": self.speech_readers, "heartbeat_at": None}}

    def _diag_behavior(self):
        state = self.spatial.diag()
        running, last = state["running"], state["last_receipt"]
        return {"running": [{**r, "since": wall(r["since"])} for r in running], "switches": state["switches"],
                "last_receipt": last and {**last, "at": wall(last["at"])},
                "capability_character": state["capability_character"], "capabilities": state["capabilities"],
                "unsupported": state["unsupported"], "body_state": self.body_state.diag()}

    def _diag_context(self, with_text):
        """What the mouth was given last and until when, what she can see now, the latest refusal and why."""
        attention, capture, now = self.attention, self.capture, time.time()
        assembled_at, items = self._assembled or (None, [])
        shown = []
        for item in items:
            seen = capture.observation(item["observation_id"]) \
                if capture is not None and item["type"] == "view" and item["observation_id"] else None
            expires = ((seen or {}).get("observed_at") or assembled_at) + FRESH[item["type"]] \
                if item["type"] in FRESH else None
            shown.append({**item, "expires_at": expires and wall(expires), "expired": bool(expires) and now > expires})
        text = lambda value: _shown(value, with_text)  # noqa: E731
        window = attention.focus() if attention is not None else None
        page = attention.current_page() if attention is not None else None
        selection = attention.latest_selection() if attention is not None else None
        scene = self.activity()
        until = (self.correction or {}).get("until") if scene and scene["corrected"] else None
        connected = lambda ok: "connected" if ok else "not_connected"  # noqa: E731
        return {"items": shown,
                "window": window and {"app": window.get("app"), "title": text(window.get("title"))},
                "page": page and {"url_host": page["url_host"], "title": text(page["title"]),
                                  "text": text(page["text"]), "at": wall(page["ts"]),
                                  "expires_at": wall(page["ts"] + PAGE_FRESH)},
                "selection": selection and {"url_host": selection["url_host"], "title": text(selection["title"]),
                                            "text": text(selection["text"]), "at": wall(selection["ts"]),
                                            "expires_at": wall(selection["ts"] + SELECTION_FRESH)},
                "activity": scene and {"activity": scene["activity"], "confidence": scene["confidence"],
                                       "corrected": scene["corrected"], "until": until and wall(until),
                                       "mode": scene["mode"], "state": scene["state"], "evidence": scene["evidence"]},
                "rejected": self._rejected(),
                "sources": {"screenshots": connected(capture is not None and capture.vision is not None),
                            "window_text": connected(capture is not None and capture.share_text),
                            "page_text": connected(self.page_text_allowed() and self._browser_at is not None)}}

    def _rejected(self):
        """The latest observation that gave nothing; reason says why."""
        found = [self._refused] if self._refused else []
        capture = self.capture
        if capture is not None:
            with capture._lock:  # the request threads change the dict
                records = [r for r in map(capture.observation, list(capture.observations)) if r is not None]
            for record in records:
                if record["status"] in REJECTED:
                    found.append({"request_id": record["request_id"], "state": record["status"],
                                  "detail": record["reason"], "at": _settled_at(record)})
            view = capture.view()
            if view is not None and time.time() - view["ts"] > VIEW_FRESH:
                found.append({"request_id": view["request_id"], "state": "expired", "detail": "view_stale",
                              "at": view["ts"] + VIEW_FRESH})
        if not found:
            return None
        last = max(found, key=lambda r: r["at"])
        return {**last, "at": wall(last["at"]), "reason": _why(last["state"], last["detail"])}
