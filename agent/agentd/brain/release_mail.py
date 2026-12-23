"""Release mail: the app's GitHub releases, fetched on demand, and the ids of what the user has read."""
from http.client import HTTPException
import json
from pathlib import Path
import threading
import time

from brain.codex_sync import http_fetch
from fsutil import atomic_write_json, read_json
from infra.localtime import wall

REPO_URL = "https://github.com/Paradox07127/Automated-Agentic-Complex"  # protocol/ids.json urls.update_repo
MAIL_FILE = "release-mail.json"
COOLDOWN_S = 3600
RELEASES_MAX_BYTES = 2 * 1024 * 1024
MAX_READ = 500


def _releases(raw):
    """The releases of GitHub's answer without the drafts, newest first; ValueError on any other answer."""
    answer = json.loads(raw)
    if not isinstance(answer, list):
        raise ValueError("invalid_releases")
    try:
        found = [{"tag": r["tag_name"], "version": r["tag_name"].removeprefix("v"), "name": r["name"] or r["tag_name"],
                  "published_at": r["published_at"], "prerelease": r["prerelease"], "url": r["html_url"], "body": r["body"] or ""}
                 for r in answer if not r["draft"]]
        return sorted(found, key=lambda release: release["published_at"], reverse=True)
    except (KeyError, TypeError, AttributeError) as error:
        raise ValueError("invalid_releases") from error


def _with_read(read, ids):
    return list(dict.fromkeys([*read, *ids]))[-MAX_READ:]


class ReleaseMail:
    def __init__(self, state_dir, repo_url=REPO_URL, *, clock=time.time, fetcher=http_fetch):
        self._path = None if state_dir is None else Path(state_dir) / MAIL_FILE
        self._url = repo_url.replace("https://github.com/", "https://api.github.com/repos/") + "/releases?per_page=30"
        self._clock = clock
        self._fetcher = fetcher
        self._lock = threading.Lock()
        self._sync_lock = threading.Lock()

    def _load(self):
        """OSError or ValueError when the file is there but does not read, so nothing writes over it."""
        saved = {}
        if self._path is not None:
            try:
                saved = read_json(self._path)
            except FileNotFoundError:
                pass
            if not isinstance(saved, dict):
                raise ValueError("release_mail_unreadable")
        return {"releases": [], "read": [], "checked_at": None, **saved}

    def _save(self, state):
        if self._path is not None:
            atomic_write_json(self._path, state)

    def view(self):
        with self._lock:
            try:
                state = self._load()
            except (OSError, ValueError):
                state = {"releases": [], "read": [], "checked_at": None}
        checked_at = state["checked_at"]
        return {**state, "checked_at": None if checked_at is None else wall(checked_at)}

    def mark_read(self, ids):
        with self._lock:
            state = self._load()
            state["read"] = _with_read(state["read"], ids)
            self._save(state)
            return state["read"]

    def sync(self, force=False, timeout=5.0):
        """Fetches the releases, at most once an hour unless force; a failure keeps the saved ones and never raises."""
        # One sync at a time, so a slower earlier fetch never saves its list over a newer one.
        with self._sync_lock:
            with self._lock:
                try:
                    checked_at = self._load()["checked_at"]
                except (OSError, ValueError):
                    checked_at = None
            # A check time ahead of the clock does not count: the clock was set back.
            if not force and checked_at is not None and 0 <= self._clock() - checked_at < COOLDOWN_S:
                return self._answer(ok=True)
            # outside _lock, so readers never wait for the network
            try:
                releases = _releases(self._fetcher(self._url, RELEASES_MAX_BYTES, timeout))
            except (OSError, HTTPException):
                return self._answer(ok=False, offline=True)
            except ValueError:  # not GitHub's releases, or over the size cap (FetchTooLargeError)
                return self._answer(ok=False)
            with self._lock:
                try:
                    state = self._load()
                    if state["checked_at"] is None:
                        newest = [next((r for r in releases if r["prerelease"] is kind), None) for kind in (False, True)]
                        state["read"] = _with_read(state["read"], [f"release:{r['tag']}" for r in reversed(releases)
                                                                   if r not in newest])
                    state.update(releases=releases, checked_at=self._clock())
                    self._save(state)
                    saved = True
                except (OSError, ValueError):
                    saved = False
            return self._answer(ok=saved)

    def _answer(self, ok, offline=False):
        return {"ok": ok, "offline": offline, **self.view()}


def get_release_mail(server):
    mail = getattr(server, "release_mail", None)
    if mail is None:
        # setdefault: two first requests at once must share one lock.
        mail = vars(server).setdefault("release_mail", ReleaseMail(getattr(server, "state_dir", None)))
    return mail
