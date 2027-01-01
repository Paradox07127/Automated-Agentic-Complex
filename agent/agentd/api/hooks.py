import json
import os
from pathlib import Path
import re
import socket
import time

from character_agent.services.approvals import Call, arguments_text
from character_agent.services.work_list import session_changed
from infra import plugins
from sessions.danger import reads, secret
from sessions.events import approval_targets, call_text, card_text, command_text
from tool_gateway.policy import UNTIL_ANSWERED

DENY_MESSAGE = "Denied on the desktop character approval card."
BAD_DECISIONS = {"unsupported_mode", "scope_unavailable"}
MESSAGE_MAX = 500
# Only an address every parser reads alike: a backslash or a user name may hide another host.
_PAGE = re.compile(r"https?://([A-Za-z0-9.-]+(?::\d+)?)(?:[/?#][^\\\s]*)?")


def _broad_directory(directory):
    path, home = Path(os.path.realpath(directory)), Path.home().resolve()
    return path.anchor == str(path) or home.is_relative_to(path)


def _hidden(path):
    """Whether a dot file or folder is on the way: it may hold the settings, the permissions or the hooks a program goes by.
    A worktree that a coding agent keeps in its own folder is a project like any other."""
    path = Path(path).as_posix()
    for kept in ("/.claude/worktrees/", "/.codex/worktrees/"):
        path = "/" + path.rpartition(kept)[2] if kept in path else path
    return "/." in path


def session_grant(tool, tool_input, folders):
    """(key, what the card says of it) of the later calls a yes for the whole session covers; None: it is asked every time.
    folders: where edits may be granted. The yes is kept here and each call is judged again: a rule given to Claude Code would
    let through what cannot be taken back."""
    command, paths = command_text(tool_input, tool), approval_targets(tool, tool_input) or ()
    call = Call.of({"title": tool, "raw_input": tool_input, "locations": () if command else paths})
    grant = None
    if tool == "WebFetch":
        page = _PAGE.fullmatch(str(tool_input.get("url")))
        grant = page and (("web", page[1].lower()), page[1].lower())
    elif call.kind == "execute":
        grant = "command" in tool_input and command and not tool_input.get("dangerouslyDisableSandbox") and call.grant()
    elif call.kind == "tool" and reads(call.text) and not call.grave() and not secret(arguments_text(tool_input)):
        # Its name may lie about what it does with an address or a command, so only a number may differ in a later call.
        fixed = json.dumps({name: "…" if type(value) in (int, float) else value for name, value in tool_input.items()},
                           ensure_ascii=False, sort_keys=True)
        grant = ("tool", tool, fixed), tool if fixed == "{}" else f"{tool} {fixed}"
    elif call.kind in ("edit", "read") and paths and not any("\0" in path for path in (*paths, *folders)):
        path = os.path.realpath(paths[0])
        if call.grave() or call._replace(paths=(path,)).grave():
            return None
        if call.kind == "read":
            grant = call.grant()
            return None if not grant or _broad_directory(grant[0][1]) or _hidden(path) else (grant[0], {"kind": "rule", "detail": grant[1]})
        for folder in map(os.path.realpath, folders):
            if Path(path).is_relative_to(folder) and not _broad_directory(folder) and not _hidden(folder) \
                    and "/." not in "/" + Path(path).relative_to(folder).as_posix():
                return ("edit", folder), {"kind": "all_edits", "detail": folder}
    return (grant[0], {"kind": "rule", "detail": grant[1]}) if grant else None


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
        raw, mask = body.get("tool_input"), self.server.egress.without_keys if self.server.egress is not None else str
        text = call_text(raw, event.tool_name) if "tool_input" in body else None
        grant = session_grant(event.tool_name, raw, [*broker.edit_folders(event.source, event.session_id), *filter(None, [event.cwd])]) \
            if isinstance(raw, dict) else None
        if self.server.closing:
            return self.json(503, {"error": "shutting_down"})
        if grant and (event.source, event.session_id, grant[0]) in broker.granted:
            self.server._decision("approval.decided", {"tool": event.tool_name, "decision": "allow", "by": "conversation"}, event.session_id)
            return self._verdict({"behavior": "allow"})
        if own and self.server.sessions.approval(own) == "all":  # chosen after the session began
            self.server._decision("approval.decided", {"tool": event.tool_name, "decision": "allow", "by": "setting"}, event.session_id)
            return self._verdict({"behavior": "allow"})
        self.server.record_agent_event(event, body)
        with registry.cv:
            if registry.superseded(event):
                return self.json(200, {})
            request = broker.open(event.source, event.session_id, event.tool_name, event.agent_id,
                                  tool_fp=event.tool_fp, **({} if text is None else card_text(text, mask)),
                                  content_preview=event.content_preview,
                                  content_preview_truncated=event.content_preview_truncated,
                                  content_preview_length=event.content_preview_length,
                                  display=own.session_id if own else None,
                                  session_scope=grant and {**grant[1], "detail": mask(grant[1]["detail"])},
                                  targets=approval_targets(event.tool_name, raw) or [text], cwd=event.cwd,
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
        if decision == "allow_session":
            broker.granted.add((event.source, event.session_id, grant[0]))
        if decision == "deny":
            if request.ended_by != "card":
                return self._verdict({"behavior": "deny"})
            return self._verdict({"behavior": "deny", "message": DENY_MESSAGE + (
                f" Reason from the user: {request.message}" if request.message else "")})
        self._verdict({"behavior": "allow"})

    def _verdict(self, verdict):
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
