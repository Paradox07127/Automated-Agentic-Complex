"""Everything agentd downloads for the user: files checked by sha256, each through its <name>.partial, which the next
download goes on with; a tar.gz unpacked beside itself; and the Worker a download or copy runs on."""
from dataclasses import dataclass, replace
import errno
import functools
import http.client
import logging
import os
import re
import shutil
import stat
import tarfile
import threading
import time
import urllib.error
import urllib.request

from infra.fault import fault
from infra.platform import open_private_file
from resource_store import digest

LOG = logging.getLogger(__name__)
# By the first word of a Failed: whose failure it is (protocol/errors/faults.json).
INSTALL_CAUSES = {"disk_space": "disk_full", "download": "offline", "sha256": "file_corrupt", "unpack": "file_corrupt",
                  "manifest": "file_corrupt", "tree": "file_corrupt", "setup": "internal"}
UNPACKING = ".unpacking"
PARTIAL = ".partial"
SPACE_MARGIN = 256 << 20  # bytes a download leaves free on its disk
RETRIES = 5  # attempts in a row that bring nothing new of a file before the download fails
BACKOFF_S = 1.0  # the wait after the first failed attempt, doubled after each further one
TIMEOUT_S = 30
TELL_S = 0.5  # between two on_job calls of one state
CHUNK = 1 << 20


@dataclass(frozen=True)
class File:
    name: str  # its path under the folder it is downloaded to, with "/"
    url: str
    sha256: str
    bytes: int
    unpack: str | None = None  # the path that becomes the tar.gz's one top directory


@dataclass(frozen=True)
class Job:
    id: str
    total: int  # bytes
    state: str = "downloading"  # | "importing" | "verifying" | "installing" | "done" | "failed"
    done: int = 0  # bytes on disk
    source: str | None = None  # an HF_HOSTS key once one is picked
    # failed: "disk_space" | "download" | "sha256" | "unpack" | "io" | "error:<exception type>", or its owner's own word
    reason: str | None = None

    @property
    def fraction(self):
        return self.done / self.total if self.total else 0.0

    def wire(self):
        return {"id": self.id, "state": self.state, "fraction": self.fraction, "bytes_done": self.done,
                "bytes_total": self.total, "reason": self.reason, "source": self.source}


class Cancelled(Exception):
    """The stop Event was set while a download or copy ran."""


def _check_cancelled(stop):
    if stop.is_set():
        raise Cancelled


class Failed(Exception):
    """The job fails: its reason, then what the log says besides."""

    def __str__(self):
        return " ".join(self.args)


class Missing(Failed):
    """The server has no such file."""


def size(path):
    """The size of the regular file at path, 0 when there is none; a symlink or reparse point is not followed."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return 0
    return info.st_size if stat.S_ISREG(info.st_mode) and not linked(info) else 0


def linked(info):
    """An lstat result is a symlink or, on Windows, another reparse point such as a junction."""
    return stat.S_ISLNK(info.st_mode) or bool(getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def real_dir(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    return stat.S_ISDIR(info.st_mode) and not linked(info)


def make_parents(root, name):
    """Creates the directories of name (a path under root) that are missing; OSError when one is a link or no directory."""
    path = root
    for part in name.split("/")[:-1]:
        path = path / part
        path.mkdir(exist_ok=True)
        if not real_dir(path):
            raise OSError(errno.ELOOP, "not a plain directory", str(path))


def remove_tree(path):
    """Removes what is at path; a link is removed itself, never what it points to. OSError when something stays."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return
    if linked(info) or not stat.S_ISDIR(info.st_mode):
        path.unlink()
    else:
        shutil.rmtree(path)


def unpack(root, f, stop):
    """Extracts f's archive beside f.unpack and renames its one top directory to it, replacing what an interrupted
    earlier unpack left there. Cancelled, f.unpack as it was, once stop is set."""
    def each(member, path):
        _check_cancelled(stop)
        return tarfile.data_filter(member, path)
    dest, temp = root / f.unpack, root / (f.unpack + UNPACKING)
    make_parents(root, f.unpack)
    remove_tree(temp)
    temp.mkdir()
    try:
        with tarfile.open(root / f.name, "r:gz") as archive:
            archive.extractall(temp, filter=each)
        tops = list(temp.iterdir())
        if len(tops) != 1 or not real_dir(tops[0]):
            raise Failed("unpack", f"{f.name} has no single top directory")
        _check_cancelled(stop)
        remove_tree(dest)
        os.replace(tops[0], dest)
    except tarfile.TarError as error:
        raise Failed("unpack", f"{f.name}: {error}") from None
    finally:
        remove_tree(temp)


def _open(opener, request, timeout):
    """opener None: one of this moment, as an opener keeps the proxies it was built with and they change while agentd
    runs."""
    return (opener or urllib.request.build_opener()).open(request, timeout=timeout)


def _range_start(content_range):
    """The first byte of a Content-Range "bytes <first>-<last>/<total>"; None when it is not one."""
    match = re.fullmatch(r"bytes (\d+)-\d+/(\d+|\*)", content_range or "")
    return int(match[1]) if match else None


def copy_blocks(source, out, total, stop, progress, done=0):
    """Copies the open source to out, which holds done bytes, a CHUNK at a time until it holds total (None: to the
    source's end); progress(done) after each block. Cancelled once stop is set."""
    while total is None or done < total:
        _check_cancelled(stop)
        block = source.read(CHUNK if total is None else min(CHUNK, total - done))
        if not block:
            return
        out.write(block)
        done += len(block)
        progress(done)


def _partial(root, f):
    return root / (f.name + PARTIAL)


def on_disk(root, f):
    """The bytes of f under root that a download need not bring."""
    partial = _partial(root, f)
    try:
        return min(size(partial), f.bytes) if os.path.lexists(partial) else f.bytes * (size(root / f.name) == f.bytes)
    except OSError:  # the download itself says so
        return 0


class Worker:
    """Runs one job at a time on a daemon thread; job: the last one, None once it was cancelled. left: the file that names
    the download that runs, still there when agentd stopped in the middle of it. hf_source(): the voice_model_source
    setting, which picks the host of files on Hugging Face; None keeps their urls. on_change(): job is another one."""
    on_job = None  # callable(job): each new state of it at once, its progress every TELL_S

    def __init__(self, name, left=None, opener=None, free_space=None, hf_source=None, on_change=lambda: None):
        self.name, self._left, self._opener = name, left, opener
        self._free_space = free_space or (lambda path: shutil.disk_usage(path).free)
        self._hf_source = hf_source
        self._on_change = on_change
        self.job = None
        self.stop = threading.Event()
        self._thread = None
        self._told = None, 0.0  # the state on_job was last called with, and when

    def running(self):
        return self._thread is not None and self._thread.is_alive()

    def start(self, job, work, resume=None, end=lambda: None):
        """Runs work() for job on a new thread, then end(). The caller has seen that none is running(). resume: what left()
        tells the next agentd to download."""
        self.job, self._told = job, (None, 0.0)
        self.stop.clear()
        self._tell()
        if resume is not None:
            try:
                self._left.parent.mkdir(parents=True, exist_ok=True)
                self._left.write_text(resume, encoding="utf-8")
            except OSError:  # a full disk: the download itself says so
                pass
        self._thread = threading.Thread(target=self._run, args=(work, end), name=self.name, daemon=True)
        self._thread.start()

    def left(self):
        """What a download an earlier agentd left was started with; None without one."""
        try:
            return self._left.read_text(encoding="utf-8")
        except OSError:
            return None

    def forget(self):
        """Nothing is left to download."""
        try:
            if self._left is not None:
                self._left.unlink(missing_ok=True)
        except OSError:  # held by another program on Windows: at worst the next start downloads again
            pass

    def cancel(self):
        """Partials stay for the next download."""
        if self.running():
            self.stop.set()
            self.forget()

    def update(self, **changes):
        self.job = replace(self.job, **changes)
        self._changed()

    def _changed(self):
        self._on_change()
        self._tell()

    def _tell(self):
        state, now = self.job and self.job.state, time.monotonic()
        if self.on_job is not None and (state != self._told[0] or now - self._told[1] >= TELL_S):
            self._told = state, now
            self.on_job(self.job)

    def _run(self, work, end):
        try:
            work()
            job = replace(self.job, state="done", done=self.job.total)
        except Cancelled:
            job = None
        except Exception as error:
            known = isinstance(error, (Failed, OSError))
            LOG.warning("%s: %s", self.name, error, exc_info=not known,
                        extra=fault(error, "install_failed",
                                    cause="file_missing" if isinstance(error, Missing) else
                                    INSTALL_CAUSES.get(error.args[0].split(":")[0]) if isinstance(error, Failed) else None))
            full = getattr(error, "errno", None) == errno.ENOSPC
            reason = error.args[0] if isinstance(error, Failed) else "disk_space" if full else "io" if known \
                else f"error:{type(error).__name__}"
            job = replace(self.job, state="failed", reason=reason)
        self.forget()
        self.job = job
        self._changed()
        end()

    def need_space(self, directory, needed):
        if self._free_space(directory) < needed + SPACE_MARGIN:
            raise Failed("disk_space")

    def bring(self, root, files, room=0, got=lambda f: None):
        """Downloads files under root, the job's last ones, and calls got(f) as each is in place. room: bytes that must be
        free besides."""
        if not files:
            return
        for f in files:
            _check_cancelled(self.stop)
            make_parents(root, f.name)
            if size(root / f.name) == f.bytes and not os.path.lexists(_partial(root, f)):  # in place but not known as whole
                os.replace(root / f.name, _partial(root, f))
        here = {f: on_disk(root, f) for f in files}
        self.need_space(root, sum(f.bytes - here[f] for f in files) + room)
        done, host, hub = self.job.total - sum(f.bytes - here[f] for f in files), None, HF_HOSTS["huggingface"] + "/"
        for f in files:
            self.update(state="downloading", done=done)
            _check_cancelled(self.stop)
            url = f.url
            if self._hf_source is not None and url.startswith(hub):
                path = url.removeprefix(hub)
                host = host or pick_hf_host(self._opener, self._hf_source(), path)
                url = f"{HF_HOSTS[host]}/{path}"
                self.update(source=host)
            fetch(self._opener, url, _partial(root, f), f.bytes, self.stop, functools.partial(self._progress, done - here[f]))
            self._place(root, f)
            done += f.bytes - here[f]
            got(f)

    def copy(self, root, f, path, done):
        """Copies path, of f's size, under root as f; False when its sha256 is another one. done: the job's bytes before it."""
        partial = _partial(root, f)
        _check_cancelled(self.stop)
        partial.unlink(missing_ok=True)
        with open(path, "rb") as source, \
                os.fdopen(open_private_file(partial, os.O_WRONLY | os.O_CREAT | os.O_EXCL), "wb") as out:
            copy_blocks(source, out, f.bytes, self.stop, functools.partial(self._progress, done))
        try:
            self._place(root, f)
        except Failed:
            return False
        return True

    def _progress(self, before, done):
        self.update(state="downloading", done=before + done)

    def _place(self, root, f):
        partial = _partial(root, f)
        self.update(state="verifying")
        _check_cancelled(self.stop)
        actual = digest(partial)
        _check_cancelled(self.stop)
        if actual != f.sha256:
            partial.unlink()
            raise Failed("sha256", f.name)
        os.replace(partial, root / f.name)


def fetch(opener, url, partial, total, stop, on_bytes):
    """Brings the file at partial to total bytes from url; Failed after RETRIES attempts in a row without a new byte, a full
    disk at once. on_bytes(done): the partial's bytes after each block. Cancelled, the partial kept, once stop is set."""
    failures, most, missing = 0, -1, False
    while (have := size(partial)) != total:
        _check_cancelled(stop)
        if have > total:
            partial.unlink()
            continue
        failures, most = (0, have) if have > most else (failures + 1, most)
        if failures == RETRIES:
            raise (Missing if missing else Failed)("download", partial.name)
        if failures and stop.wait(BACKOFF_S * 2 ** (failures - 1)):
            raise Cancelled
        missing = False
        request = urllib.request.Request(url, headers={"Range": f"bytes={have}-"} if have else {})
        try:
            with _open(opener, request, TIMEOUT_S) as response:
                _check_cancelled(stop)
                # A server that ignores Range answers 200 with the whole file: the partial stays as far as it is that
                # file's beginning. A 206 that does not start at the partial's end cannot be appended, so it starts over.
                resumed = response.status == 206
                if resumed and _range_start(response.headers.get("Content-Range")) != have:
                    partial.unlink(missing_ok=True)
                else:
                    if not have:
                        partial.unlink(missing_ok=True)  # a link there is replaced
                    with os.fdopen(open_private_file(partial, os.O_RDWR | (0 if have else os.O_CREAT | os.O_EXCL)), "r+b") as out:
                        done, same = out.seek(have if resumed else 0), True
                        while same and done < have and (block := response.read(min(CHUNK, have - done))):
                            _check_cancelled(stop)
                            same = out.read(len(block)) == block
                            if not same:
                                out.seek(done)
                                out.truncate()
                                out.write(block)
                            done += len(block)
                        copy_blocks(response, out, total, stop, on_bytes, done)
        except urllib.error.HTTPError as e:
            e.close()
            _check_cancelled(stop)
            if e.code == 416:
                partial.unlink(missing_ok=True)
            missing = e.code in (404, 410)
        except (OSError, http.client.HTTPException) as e:
            if getattr(e, "errno", None) == errno.ENOSPC:
                raise


HF_HOSTS = {"huggingface": "https://huggingface.co", "hf_mirror": "https://hf-mirror.com"}
HEAD_TIMEOUT_S = 5  # auto takes the mirror when Hugging Face does not answer a HEAD within it


def pick_hf_host(opener, choice, path):
    """The HF_HOSTS key for a file at path on Hugging Face: choice (the voice_model_source setting) when it names one;
    for auto, Hugging Face when it answers a HEAD of path in time and not with a 429 or a 5xx, else the mirror."""
    if choice in HF_HOSTS:
        return choice
    try:
        with _open(opener, urllib.request.Request(f"{HF_HOSTS['huggingface']}/{path}", method="HEAD"), HEAD_TIMEOUT_S):
            pass
    except urllib.error.HTTPError as e:
        e.close()
        if e.code == 429 or e.code >= 500:
            return "hf_mirror"
    except (OSError, http.client.HTTPException):
        return "hf_mirror"
    return "huggingface"
