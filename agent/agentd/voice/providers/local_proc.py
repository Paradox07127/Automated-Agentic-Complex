"""What the supervisors of the local engines' processes share: their states, how a run ends, a free loopback port, a
process's output since it started, the cause it logged, and ending its process group."""
import logging
import os
import socket
import subprocess

from infra.platform import release_group, signal_group

STARTING, READY, FAILED, STOPPED = "starting", "ready", "failed", "stopped"
HOST = "127.0.0.1"
OUT_CAP = 1 << 20  # a process's stdout log is emptied at a start once it is larger


class _Ended(Exception):
    """The run is over: final says whether to fail instead of restarting."""

    def __init__(self, reason, final=False):
        super().__init__(reason)
        self.reason = reason
        self.final = final


class _Stopped(Exception):
    pass


def _free_port():
    with socket.socket() as sock:
        sock.bind((HOST, 0))
        return sock.getsockname()[1]


def _output(proc):
    """The lines proc wrote since it started, at most the last OUT_CAP bytes of them."""
    try:
        with open(proc.out_path, "rb") as file:
            file.seek(max(proc.out_start, file.seek(0, os.SEEK_END) - OUT_CAP))
            return file.read().decode("utf-8", "replace").splitlines()
    except OSError:
        return []


def _exception(lines):
    """The exception line ('ModuleNotFoundError: No module named ...') of the last traceback in lines, None without
    one: the first unindented line after its 'Traceback (most recent call last):'."""
    starts = [i for i, line in enumerate(lines) if line.startswith("Traceback (most recent call last):")]
    if not starts:
        return None
    return next((line.strip() for line in lines[starts[-1] + 1:] if line.strip() and not line[0].isspace()), None)


def _cause(lines):
    """': <the exception line of the last traceback in lines, else their last line>', or '' when they are empty."""
    last = _exception(lines) or next((line.strip() for line in reversed(lines) if line.strip()), "")
    return f": {last[:200]}" if last else ""


def _terminate(proc, wait_s):
    try:
        try:
            signal_group(proc)
        except (ProcessLookupError, PermissionError):
            pass
        try:
            proc.wait(timeout=wait_s)
        except subprocess.TimeoutExpired:
            try:
                signal_group(proc, force=True)
            except (ProcessLookupError, PermissionError):
                pass
            try:
                proc.wait(timeout=wait_s)
            except subprocess.TimeoutExpired:
                logging.getLogger(__name__).warning("local engine process %s outlived SIGKILL", proc.pid)
    finally:
        release_group(proc)
