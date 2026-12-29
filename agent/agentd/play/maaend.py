"""Endfield's daily tasks, done by the user's own MaaEnd: agentd opens it with one configuration of the user's and follows it
over the HTTP interface that MXU, the program MaaEnd is built on, serves on this machine.

Of its files and answers only the names of configurations and tasks and how each task ended are kept: a configuration can
hold the user's phone number, and so can the log rows of the history."""
import http.client
import json
import re
import subprocess
import time

from infra.platform import connect_tcp
from infra.platform.launch import mxu_data, open_program, program_in
from play.dailies import Game, Run

NAME = "MaaEnd"
PORT, PORTS = 12701, 10  # MXU's own: its default port, and how many it tries one after another
POLL = 1.0  # seconds
# Seconds until its interface answers: the user may first have to say yes to the administrator prompt of Windows.
OPEN_LIMIT = 300.0
# Seconds after an error row in its log: it connects 3 times and loads its resources for up to 60 s before it gives up.
REFUSED_LIMIT = 90.0
# Seconds without a task after it took a stop before the first one: its wait for the window of the game does not end on a stop.
QUIET_LIMIT = 330.0
LOST_LIMIT = 30.0  # seconds without an answer, its record of the run not written either
RECORD_LIMIT = 10.0  # seconds its record of the run may take
LANGUAGES = {"zh-Hans": "zh_cn", "en": "en_us", "ja": "ja_jp"}


def call(port, method, path, body=None):
    """The JSON answer of the program at port, or None when there is none."""
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn._create_connection = connect_tcp
    try:
        conn.request(method, path, None if body is None else json.dumps(body), {"Content-Type": "application/json"})
        reply = conn.getresponse()
        raw = reply.read()
        return json.loads(raw) if reply.status == 200 else None
    except (OSError, http.client.HTTPException, ValueError):
        return None
    finally:
        conn.close()


def plain(name):
    """A task's name without the picture characters MaaEnd puts before it, which she would read out."""
    return re.sub(r"^[^\w「（(]+", "", name) or name


def find(base):
    """(port, its interface) of a MaaEnd that is open, or None. Other programs built on MXU use the same ports."""
    for port in range(base, base + PORTS):
        if call(port, "GET", "/api/heartbeat"):
            about = call(port, "GET", "/api/interface")
            if about and about["interface"]["name"] == NAME:
                return port, about
    return None


class MaaEnd(Game):
    name, program, left_as = "endfield", NAME, "lost"
    chosen = {"folder": None, "config": None}

    def __init__(self, *args, launch=open_program):
        super().__init__(*args)
        self.launch = launch
        self._unsent = False  # a stop MaaEnd has not taken yet

    def _shown(self, row):
        configs, chosen, problem = [], row["config"], None
        try:
            _, _, instances, base = self._saved(row)
            configs = list(dict.fromkeys(instance["name"] for instance in instances))
            self._pick(instances, chosen)
            if base is None:
                problem = "web_off"
        except ValueError as error:
            problem = str(error)
        return {"problem": problem, "folder": row["folder"], "configs": configs,
                "config": chosen or (configs[0] if len(configs) == 1 else None)}

    def _begin(self, row):
        program, data, instances, base = self._saved(row)
        instance = self._pick(instances, row["config"])
        if base is None:
            raise ValueError("web_off")
        if find(base) is not None:
            raise ValueError("already_open")
        run, ident = Run(self, instance["name"]), instance["id"]
        history = data / "history" / f"{ident}.json"
        try:
            seen = {record["id"] for record in self._records(history)}
        except (OSError, ValueError) as error:  # an old success could later pass for this run's
            raise ValueError("unreadable") from error
        try:
            self.launch(program, ["--autostart", "--instance", run.config, "--quit-after-run"])
        except (OSError, subprocess.SubprocessError) as error:
            raise ValueError("open_failed") from error
        self._unsent = False
        return run, lambda: self._watch(run, ident, base, history, seen, instance["tasks"])

    def stop(self):
        run = self.current()
        if run is None:
            raise ValueError("not_running")
        run.stop = self._unsent = True
        self.changed()
        return run

    def _leave(self):
        """MaaEnd goes on with the run: it is the user's own window."""

    def _saved(self, row):
        """(the program, its data folder, the names in its configurations, its first port or None with its interface off)"""
        folder = row["folder"]
        if folder is None:
            raise ValueError("no_folder")
        program, data = program_in(folder, NAME), mxu_data(folder)
        if program is None:
            raise ValueError("not_found")
        try:
            saved = json.loads((data / "config" / f"mxu-{NAME}.json").read_text(encoding="utf-8"))
            settings = saved["settings"]
            base = None if settings.get("webServerEnabled") is False else settings.get("webServerPort") or PORT
            instances = [{"id": instance["id"], "name": instance["name"],
                          "tasks": [{key: task.get(key) for key in ("id", "taskName", "customName")} for task in instance["tasks"]]}
                         for instance in saved["instances"]]
        except FileNotFoundError:
            raise ValueError("no_configs") from None
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            raise ValueError("unreadable") from None
        if not instances:
            raise ValueError("no_configs")
        return program, data, instances, base

    @staticmethod
    def _pick(instances, chosen):
        """MaaEnd runs another configuration when it has none of the name it is given."""
        if chosen is None and len({instance["name"] for instance in instances}) == 1:
            return instances[0]
        found = next((instance for instance in instances if instance["name"] == chosen), None)
        if found is None:
            raise ValueError("no_config" if chosen is None else "config_gone")
        return found

    @staticmethod
    def _records(path):
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return []

    def _watch(self, run, ident, base, history, seen, tasks):
        """How the run ended; None once it is left."""
        began = time.monotonic()
        while (found := find(base)) is None:
            if time.monotonic() - began >= OPEN_LIMIT:
                return "not_opened"
            if run.left.wait(POLL):
                return None
        port, about = found
        words = about["translations"].get(LANGUAGES[self.language()], {})
        labels = {task["name"]: task.get("label", task["name"]) for task in about["interface"]["task"]}
        names = {}
        for task in tasks:
            label = labels.get(task["taskName"], task["taskName"])
            names[task["id"]] = plain(task["customName"] or words.get(label.removeprefix("$"), task["taskName"]))
        path = f"/api/maa/instances/{ident}"
        run.state = "preparing"
        self.changed()
        stamp, told = None, False
        lost = idle = refused = quiet = None
        while True:
            now = time.monotonic()
            # The file, not /api/history: MaaEnd quits as soon as the run is over, and its interface with it.
            written = history.stat().st_mtime_ns if history.exists() else None
            if written != stamp:
                try:
                    fresh, stamp = [record for record in self._records(history) if record["id"] not in seen], written
                except (OSError, ValueError):  # MaaEnd is writing it
                    fresh = []
                # One with a task under way is written ahead, before MaaEnd turns the computer off.
                if fresh and all(task["status"] != "running" for task in fresh[0]["tasks"]):
                    run.items = [{"name": plain(task["name"]), "state": task["status"]} for task in fresh[0]["tasks"]]
                    return fresh[0]["result"]
            answer = call(port, "GET", "/api/maa/state")
            if answer is None:
                lost = lost or now
                if now - lost >= LOST_LIMIT:
                    return "unknown"
            else:
                lost, instance = None, answer["instances"].get(ident)
                running = instance is not None and instance["is_running"]
                if running or run.state == "running":
                    statuses = instance["task_run_state"]["statuses"] if instance else {}
                    items = [{"name": name, "state": statuses[key]} for key, name in names.items() if key in statuses]
                    if (run.state, run.items) != ("running", items or run.items):
                        run.state, run.items = "running", items or run.items
                        self.changed()
                if running:
                    idle = None
                    if self._unsent and call(port, "POST", path + "/tasks/stop") is not None:
                        self._unsent, told = False, True
                elif run.state == "running":
                    idle = idle or now
                    if now - idle >= RECORD_LIMIT:
                        states = {item["state"] for item in run.items}
                        return "succeeded" if states == {"succeeded"} else "stopped" if told or "cancelled" in states else "failed"
                else:
                    if run.stop and call(port, "POST", path + "/pretask/stop", {"stop": True}) is not None:
                        quiet = quiet or now
                    if quiet is not None and now - quiet >= QUIET_LIMIT:
                        return "stopped"
                    rows = (call(port, "GET", "/api/logs") or {}).get(ident, ())
                    if refused is None and any(row["type"] == "error" for row in rows):
                        refused = now
                    if refused is not None and now - refused >= REFUSED_LIMIT:
                        return "not_begun"
            if run.left.wait(POLL):
                return None
