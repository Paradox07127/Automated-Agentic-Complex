import os
from pathlib import Path
import re
import socket
import time

from character_agent.services.work_list import session_changed
from infra import plugins
from sessions.events import approval_targets
from sessions.own import CLAUDE_ASK
from tool_gateway.policy import UNTIL_ANSWERED

DENY_MESSAGE = "Denied on the desktop character approval card."
BAD_DECISIONS = {"unsupported_mode", "scope_unavailable"}
MESSAGE_MAX = 500


def _broad_rule(content):
    content = re.sub(r"(?:\*|:\*|/)+$", "", content.strip()).rstrip()
    return content in ("", ".", "~", "$HOME", "${HOME}", f"/{Path.home()}")


def _broad_directory(directory):
    path = Path(os.path.normcase(os.path.abspath(os.path.expandvars(os.path.expanduser(directory)))))
    home = Path(os.path.normcase(os.path.abspath(os.path.expanduser("~"))))
    return path.anchor == str(path) or home.is_relative_to(path)


def session_scope(suggestions):
    """A card's session scope from an event's session-only permission updates; None when there is none to offer."""
    if not suggestions:
        return None
    if any(not r["toolName"].strip() or _broad_rule(r.get("ruleContent", ""))
           for s in suggestions if s["type"] == "addRules" for r in s["rules"]):
        return None
    rules = [f"{r['toolName']}({r['ruleContent']})" if "ruleContent" in r else r["toolName"]
             for s in suggestions if s["type"] == "addRules" for r in s["rules"]]
    directories = [d for s in suggestions if s["type"] == "addDirectories" for d in s["directories"]]
    if any(_broad_directory(d) for d in directories):
        return None
    detail = "; ".join(rules + directories) or None
    kind = "all_edits" if any(s["type"] == "setMode" for s in suggestions) else "rule"
    return {"kind": kind, "detail": detail, "updates": suggestions}


class HooksMixin:
    def _hook(self, event, body):
        registry, broker = self.server.registry, self.server.broker
        if not plugins.on("coding_sessions") and not self.server.own_session(event):
            return self.json(200, {})
        self.server.hook_seen["claude"] = time.time()
        if registry.is_replay(event):
            return self.json(200, {})
        if event.kind != 'permission_request':
            if self.server.own_session(event):
                self.server.observe_agent_event(event, body)
                self.server.presence_feed.poke()
            else:
                with registry.cv:
                    if not registry.superseded(event):
                        for request_id in self.server.retire_cards(event):
                            registry.approval_resolved(event.key, request_id, "retired")
            return self.json(200, {})
        own = self.server.sessions.native_ids().get(event.session_id) if self.server.sessions else None
        if own and "agentd_origin" in body:
            # The user's own approval hook fired beside the session's http hook, which brings the same request.
            return self.json(200, {})
        self.server.record_agent_event(event, body)
        if self.server.closing:
            return self.json(503, {"error": "shutting_down"})
        with registry.cv:
            if registry.superseded(event):
                return self.json(200, {})
            request = broker.open(event.source, event.session_id, event.tool_name, event.agent_id,
                                  tool_fp=event.tool_fp, tool_summary=event.tool_summary,
                                  summary_truncated=event.summary_truncated, summary_length=event.summary_length,
                                  content_preview=event.content_preview,
                                  content_preview_truncated=event.content_preview_truncated,
                                  content_preview_length=event.content_preview_length,
                                  display=own.session_id if own else None,
                                  # an own session's ask rule outranks a session allow rule: that tool asks again
                                  session_scope=None if own and event.tool_name in CLAUDE_ASK[own.mode]
                                  else session_scope(event.suggestions),
                                  targets=approval_targets(event.tool_name, body.get("tool_input")), cwd=event.cwd,
                                  window=UNTIL_ANSWERED if own else None)
            event.request_id = request.request_id
            registry.ingest(event)
        self.server.presence_feed.poke()
        if own:
            session_changed(self.server, own)
        decision = broker.wait(request.request_id, abandoned=self._peer_closed)
        outcome = {"cancelled": "retired", "abandoned": "abandoned"}.get(
            request.status, "allow" if decision == "allow_session" else decision)
        registry.approval_resolved(event.key, request.request_id, outcome)
        self.server.presence_feed.poke()
        if own:
            session_changed(self.server, own)
        if request.status == "expired":
            self.server.approval_missed(request, "missed_approval")
        if decision is None:
            # No decision: Claude shows its native permission dialog.
            return self.json(200, {})
        verdict = {"behavior": decision}
        if decision == "allow_session":
            verdict = {"behavior": "allow", "updatedPermissions": request.session_scope["updates"]}
        elif decision == "deny":
            verdict["message"] = DENY_MESSAGE + (f" Reason from the user: {request.message}" if request.message else "")
        self.json(200, {"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": verdict}})

    def _peer_closed(self):
        # A non-blocking peek, not select(): select() raises on a descriptor past FD_SETSIZE (1024).
        timeout = self.connection.gettimeout()
        self.connection.settimeout(0)
        try:
            return self.connection.recv(1, socket.MSG_PEEK) == b""
        except BlockingIOError:
            return False
        except OSError:
            return True
        finally:
            self.connection.settimeout(timeout)

    def _decision(self, request_id, body):
        message = (body.get("message") or "").strip()[:MESSAGE_MAX] or None
        ok, reason = self.server.broker.decide(request_id, body["generation"], body["decision"],
                                               body.get("mode"), message)
        if ok:
            return self.json(200, {"ok": True})
        code = 404 if reason == "unknown_request" else 400 if reason in BAD_DECISIONS else 409
        self.json(code, {"ok": False, "error": reason})
