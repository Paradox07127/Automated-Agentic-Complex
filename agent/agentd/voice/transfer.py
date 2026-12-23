"""One file downloaded over HTTP(S) into its <name>.partial, resumed with Range; and the Worker a download or copy runs
on. The caller checks the free space before and checks and renames the partial once it is whole."""
import http.client
import os
import re
import shutil
import stat
import threading
import urllib.error
import urllib.request

from infra.platform import open_private_file

PARTIAL = ".partial"
SPACE_MARGIN = 256 << 20  # bytes a download leaves free on its disk
RETRIES = 5  # failed attempts per file before the download fails
BACKOFF_S = 1.0  # the wait after the first failed attempt, doubled after each further one
TIMEOUT_S = 30
CHUNK = 1 << 20


class Cancelled(Exception):
    """The stop Event was set while a download or copy ran."""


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


def enough_space(directory, needed, free_space=lambda path: shutil.disk_usage(path).free):
    """Whether directory's disk, with free_space(directory) bytes free, takes needed more and keeps SPACE_MARGIN."""
    return free_space(directory) >= needed + SPACE_MARGIN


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
        if stop.is_set():
            raise Cancelled
        block = source.read(CHUNK if total is None else min(CHUNK, total - done))
        if not block:
            return
        out.write(block)
        done += len(block)
        progress(done)


class Worker:
    """Runs one download or copy at a time on a daemon thread; cancel() sets stop, which copy_blocks() checks. left: the
    file that names the download that runs, still there when agentd stopped in the middle of it."""

    def __init__(self, name, left):
        self.name, self._left = name, left
        self.stop = threading.Event()
        self._thread = None

    def running(self):
        return self._thread is not None and self._thread.is_alive()

    def start(self, work, end, resume=None):
        """Runs work() on a new thread, then end(its result, None): end(None, None) once it was cancelled,
        end(None, "error:<exception type>") once it raised. resume: what left() tells the next agentd to download."""
        self.stop.clear()
        if resume is not None:
            try:
                self._left.parent.mkdir(parents=True, exist_ok=True)
                self._left.write_text(resume, encoding="utf-8")
            except OSError:  # a full disk: the download itself says so
                pass
        self._thread = threading.Thread(target=self._run, args=(work, end), name=self.name, daemon=True)
        self._thread.start()

    def left(self):
        """What a download an earlier agentd left was started with, told once; None without one."""
        try:
            return self._left.read_text(encoding="utf-8")
        except OSError:
            return None
        finally:
            self._forget()

    def _forget(self):
        try:
            self._left.unlink(missing_ok=True)
        except OSError:  # held by another program on Windows: at worst the next start downloads again
            pass

    def cancel(self):
        if self.running():
            self.stop.set()
            self._forget()

    def _run(self, work, end):
        try:
            result, error = work(), None
        except Cancelled:
            result, error = None, None
        except Exception as e:
            result, error = None, f"error:{type(e).__name__}"
        self._forget()
        end(result, error)


def fetch(opener, url, partial, total, stop, on_bytes):
    """Brings the file at partial to total bytes from url; True once it has exactly total, False after RETRIES failed
    attempts. on_bytes(done): the partial's bytes after each block. Cancelled, the partial kept, once stop is set."""
    failures = 0
    while (have := size(partial)) != total:
        if have > total:
            partial.unlink()
            continue
        if failures == RETRIES:
            return False
        if failures and stop.wait(BACKOFF_S * 2 ** (failures - 1)):
            raise Cancelled
        request = urllib.request.Request(url, headers={"Range": f"bytes={have}-"} if have else {})
        try:
            with _open(opener, request, TIMEOUT_S) as response:
                # A server that ignores Range answers 200 with the whole file; a 206 that does not start at the
                # partial's end cannot be appended, so the partial starts over.
                resumed = response.status == 206
                if resumed and _range_start(response.headers.get("Content-Range")) != have:
                    partial.unlink(missing_ok=True)
                else:
                    if not resumed:
                        partial.unlink(missing_ok=True)
                    flags = os.O_WRONLY | os.O_CREAT | (os.O_APPEND if resumed else os.O_EXCL)
                    with os.fdopen(open_private_file(partial, flags), "ab" if resumed else "wb") as out:
                        copy_blocks(response, out, total, stop, on_bytes, have if resumed else 0)
        except urllib.error.HTTPError as e:
            e.close()
            if e.code == 416:
                partial.unlink(missing_ok=True)
            failures += 1
        except (OSError, http.client.HTTPException):
            failures += 1
        else:
            if size(partial) != total:
                failures += 1
    return True


HF_HOSTS = {"huggingface": "https://huggingface.co", "hf_mirror": "https://hf-mirror.com"}
HEAD_TIMEOUT_S = 5  # auto takes the mirror when Hugging Face does not answer a HEAD within it


def pick_hf_host(opener, choice, path):
    """The HF_HOSTS key for a file at path on Hugging Face: choice (the voice_model_source setting) when it names one;
    for auto, Hugging Face when it answers a HEAD of path in time, else the mirror."""
    if choice in HF_HOSTS:
        return choice
    try:
        with _open(opener, urllib.request.Request(f"{HF_HOSTS['huggingface']}/{path}", method="HEAD"), HEAD_TIMEOUT_S):
            pass
    except urllib.error.HTTPError as e:
        e.close()  # an answer all the same
    except (OSError, http.client.HTTPException):
        return "hf_mirror"
    return "huggingface"
