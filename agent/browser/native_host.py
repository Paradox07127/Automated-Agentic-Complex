#!/usr/bin/env python3
"""Chrome Native Messaging host for the Agentic Complex extension: frames on stdio -> POST /context/browser.

On connect it sends the read mode and the domains so the extension extracts no text where it may not; it drops matches
again before forwarding. It reads only hook.token and the agentd base_url, never the ui token."""
import argparse
import json
import os
from pathlib import Path
import re
import stat
import struct
import sys
import urllib.error
import urllib.request
from urllib.parse import urlsplit

HIDDEN = {"app": "<hidden>"}
MAX_MESSAGE = 1024 * 1024  # Chrome's limit for messages from the extension
BASE_URL = re.compile(r"http://127\.0\.0\.1:([1-9][0-9]{0,4})")  # the only agentd address the bearer goes to


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


# Chrome starts the host without the app's NO_PROXY, so the bearer and page text skip every proxy explicitly.
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect)


class Blacklist:
    """Read only the C10 mode and the domain and title rules; None means nothing may be forwarded."""
    def __init__(self, path):
        self.path = path
        self.data = None
        self._stamp = None

    def _load(self):
        """Read the file again only when it changed."""
        try:
            info = self.path.stat()
            # Size and inode too: a write within one Windows clock tick keeps the mtime.
            stamp = (info.st_ino, info.st_size, info.st_mtime_ns)
        except OSError:
            stamp = None
        if stamp is not None and stamp == self._stamp:
            return
        self._stamp = stamp
        self.mode, self.domains, self.allow_domains = "allow", [], []
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
            # A string or object here would be read as characters or keys and exclude the wrong things.
            for value in (data.get("title_patterns", []), data.get("domains", []),
                          data.get("allow", {}).get("domains", [])):
                if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
                    raise TypeError("a rule list is not a list of strings")
            self.titles = [re.compile(p) for p in data.get("title_patterns", [])]
            domains = [d.casefold() for d in data.get("domains", [])]
            allow_domains = [d.casefold() for d in data.get("allow", {}).get("domains", [])]
        except (OSError, ValueError, AttributeError, TypeError, re.error):
            self.data = None
            return
        self.data = data
        self.mode = "deny" if data.get("mode") == "deny" else "allow"
        self.domains, self.allow_domains = domains, allow_domains

    def hides(self, window):
        host = (window.get("url_host") or "").casefold().removesuffix(".")  # agentd's normal_host
        # The deny entries win in both modes, as in agentd's Blacklist.
        if host and any(host == d or host.endswith("." + d) for d in self.domains):
            return True
        title = window.get("title") or ""
        if any(p.search(title) for p in self.titles):
            return True
        # allow mode: only allowed hosts; a message without a host is hidden
        return self.mode == "allow" and not (host and any(host == d or host.endswith("." + d)
                                                          for d in self.allow_domains))


def read_token(path):
    # NONBLOCK lets the regular-file check reject a FIFO without waiting for a writer.
    flags = os.O_RDONLY
    if os.name == "posix":
        flags |= os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
    else:
        # Windows has no O_NOFOLLOW: refuse a link or other reparse point here, and below a file swapped in after this.
        seen = os.lstat(path)
        if stat.S_ISLNK(seen.st_mode) or seen.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise ValueError(f"{path} must not be a link")
    fd = os.open(path, flags)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError(f"{path} must be a regular file with one link")
        if os.name == "posix":
            if info.st_uid != os.getuid():
                raise ValueError(f"{path} must be owned by the current user")
            if info.st_mode & 0o077:
                raise ValueError(f"{path} must be mode 0600")
        elif (info.st_ino, info.st_dev) != (seen.st_ino, seen.st_dev):
            raise ValueError(f"{path} changed while it was opened")
    except BaseException:
        os.close(fd)
        raise
    with os.fdopen(fd, "r", encoding="utf-8") as stream:
        return stream.read().strip()


def live_base(runtime_path):
    try:
        record = json.loads(runtime_path.read_text(encoding="utf-8"))
        base = record["base_url"]
        match = BASE_URL.fullmatch(base)
        if match is None or int(match[1]) > 65535:
            return None
        if "pid" in record:
            pid = record["pid"]
            if type(pid) is not int or pid <= 0:
                return None
            if os.name == "nt":
                import _winapi
                process = _winapi.OpenProcess(_winapi.SYNCHRONIZE, False, pid)
                try:
                    if _winapi.WaitForSingleObject(process, 0) != _winapi.WAIT_TIMEOUT:
                        return None
                finally:
                    _winapi.CloseHandle(process)
            else:
                os.kill(pid, 0)
        return base
    except (OSError, ValueError, KeyError, TypeError, OverflowError):
        return None


def read_message(stream):
    header = stream.read(4)
    if len(header) < 4:
        return None
    (size,) = struct.unpack("=I", header)
    if size > MAX_MESSAGE:
        return None
    return json.loads(stream.read(size))


def write_message(stream, obj):
    raw = json.dumps(obj, ensure_ascii=False).encode()
    stream.write(struct.pack("=I", len(raw)) + raw)
    stream.flush()


def result_origins(links, blacklist):
    """Repeat page consent's data minimization at the native boundary."""
    if not isinstance(links, list):
        return []
    allowed = []
    for row in links[:8]:
        if not isinstance(row, dict) or not isinstance(row.get("url"), str) or not isinstance(row.get("title"), str):
            continue
        try:
            parsed = urlsplit(row["url"])
            host = parsed.hostname
        except ValueError:
            continue
        title = row["title"][:140]
        if not host or parsed.scheme != "https" or parsed.netloc.lower() != host or \
                blacklist.hides({"url_host": host, "title": title}):
            continue
        allowed.append({"url": f"https://{host}/", "title": title})
    return allowed


def scrub(message, blacklist):
    """The message to forward, or None to drop it."""
    blacklist._load()
    if blacklist.data is None:
        return None
    host = message.get("url_host")
    if not blacklist.hides({"url_host": host, "title": message.get("title")}):
        if message.get("type") == "live" and "links" in message:
            return {**message, "links": result_origins(message["links"], blacklist)}
        return message
    if message.get("type") != "heartbeat":
        return None
    return {**message, "url_host": HIDDEN["app"], "title": None}


def serve(state_dir, stdin, stdout, timeout=3.0):
    blacklist = Blacklist(state_dir / "blacklist.json")
    runtime = state_dir / "ui-runtime.json"
    base = token = None
    def config():
        nonlocal base, token
        policy = {"enabled": False, "text_enabled": False}
        base = live_base(runtime)
        if base is not None:
            try:
                token = read_token(state_dir / "hook.token")
            except (OSError, ValueError):
                base = None
        if base is None:
            print("agentd is not running", file=sys.stderr)
        else:
            try:
                request = urllib.request.Request(base + "/context/browser/policy",
                                                 headers={"Authorization": f"Bearer {token}"})
                with OPENER.open(request, timeout=timeout) as response:
                    policy = json.load(response)
            except (urllib.error.URLError, OSError, ValueError):
                pass
        blacklist._load()
        data = blacklist.data or {}
        write_message(stdout, {"type": "config", **policy, "domains": data.get("domains", []),
                               "title_patterns": data.get("title_patterns", []), "mode": blacklist.mode,
                               "allow_domains": blacklist.allow_domains})
        return policy
    policy = config()
    while True:
        message = read_message(stdin)
        if message is None:
            return
        if isinstance(message, dict) and message.get("type") == "policy":
            policy = config()
            continue
        if not policy.get("enabled") or (isinstance(message, dict) and message.get("type") in ("page", "selection")
                                          and not policy.get("text_enabled")):
            continue
        message = scrub(message, blacklist) if isinstance(message, dict) else None
        if message and message.get("type") == "live" and not policy.get("text_enabled"):
            message.pop("links", None)
        if message is None or live_base(runtime) != base:
            continue
        request = urllib.request.Request(
            base + "/context/browser", data=json.dumps(message).encode(), method="POST",
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"})
        try:
            with OPENER.open(request, timeout=timeout) as response:
                if message.get("type") == "live":
                    data = json.load(response)
                    write_message(stdout, {"type": "navigate", **data,
                                           **{k: message.get(k) for k in ("browser_session", "tab_id", "document_id", "revision", "url_host")}})
                else:
                    response.read()
        except (urllib.error.URLError, OSError):
            pass  # agentd down or busy: drop this one; the next heartbeat comes within a minute


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--state-dir", required=True)
    parser.add_argument("origin")
    parser.add_argument("--parent-window")  # Chrome on Windows also supplies the window handle.
    args = parser.parse_args()
    origin = Path(__file__).with_name("extension-origin").read_text(encoding="utf-8").strip()
    if args.origin != origin:
        parser.error("unrecognized extension origin")
    serve(Path(args.state_dir), sys.stdin.buffer, sys.stdout.buffer)


if __name__ == "__main__":
    main()
