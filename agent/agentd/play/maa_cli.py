"""Arknights' daily tasks, done by the user's own maa-cli: agentd runs it with a task list and reads its output.

Of the output only the names of the tasks, how each ended and that there was no connection are kept: the other lines can hold
the user's phone number or the address of the game."""
from contextlib import suppress
import os
from pathlib import Path
import re
import shutil
import subprocess
import threading

from brain.language import localized
from fsutil import atomic_write_json
from infra.platform import agent_cli_dirs, end_group, release_group, run_tree, start_group, track_group
from infra.platform.launch import MAA_NAMES, MAA_PRESETS
from play.dailies import Game, Refused, Run

OWN = "maa_cli"  # the connection of the user's own profile of maa-cli
WITH_ADDRESS = ("PlayCover", "ADB")
ASK_LIMIT = 15.0  # seconds a question that runs nothing may take
LOOK_LIMIT = 40.0  # seconds: maa-cli can first update its resources over the network; Electron waits 60 for the whole start
STOP_GRACE = 10.0  # seconds: MaaCore ends the step under way first
CLOSE_GRACE = 1.5
ENDS = {"Completed": "succeeded", "Error": "failed", "Stopped": "cancelled", "Unfinished": "cancelled", "Unstarted": "pending"}
STEP = re.compile(r"[A-Za-z]+ (Start|Completed|Error|Stopped)")
SUMMED = re.compile(r"\[(.*)\](?: \d\d:\d\d:\d\d -(?: \d\d:\d\d:\d\d \([\dhms ]+\))?)? (Completed|Stopped|Error|Unfinished|Unstarted)")
NO_GAME = "Failed to connect"

STANDARD = {"zh-Hans": "标准日常", "en": "Standard dailies", "ja": "標準デイリー"}
# By MAA's task types; a list of the user's own that names no task shows the type.
NAMES = {
    "zh-Hans": {"StartUp": "开始游戏", "Recruit": "公开招募", "Infrast": "基建换班", "Mall": "信用商店", "Fight": "刷理智", "Award": "领取奖励",
                "CloseDown": "关闭游戏"},
    "en": {"StartUp": "Start the game", "Recruit": "Recruitment", "Infrast": "Base shifts", "Mall": "Credit store", "Fight": "Spend sanity",
           "Award": "Collect rewards", "CloseDown": "Close the game"},
    "ja": {"StartUp": "ゲームを起動", "Recruit": "公開求人", "Infrast": "基地の配置換え", "Mall": "FP 交換所", "Fight": "理性を消費", "Award": "報酬を受け取る",
           "CloseDown": "ゲームを終了"}}
# In the order they run, with the defaults of MAA's own window (MaaWpfGui/Configuration/Single/MaaTask) where they differ from MaaCore's.
TASKS = {
    # 6 stars are neither selected nor confirmed, which leaves that slot to the user.
    "Recruit": {"refresh": True, "select": [4, 5], "confirm": [3, 4, 5], "times": 4, "expedite": False, "preserve_tags": [],
                "recruitment_time": {"3": 540, "4": 540, "5": 540}},
    "Infrast": {"mode": 0, "facility": ["Mfg", "Trade", "Control", "Power", "Reception", "Office", "Recycle", "Dorm", "Processing", "Training",
                                        "AssistantChange"],
                "drones": "Money", "threshold": 0.3, "replenish": True, "dorm_notstationed_enabled": True, "dorm_trust_enabled": True},
    "Mall": {},
    "Fight": {"medicine": 0, "stone": 0, "series": 0},
    "Award": {}}
ABOUT = {
    "StartUp": "Always first; it cannot be left out.",
    "Recruit": "Up to 4 recruitments of 9 hours, confirming 3 to 5 stars; a 6-star tag is left to the user. No expedited plans.",
    "Infrast": "Changes the shifts of every facility when morale is under 30%; drones go to LMD.",
    "Mall": "Visits friends, collects credits and spends them, recruitment permits first.",
    "Fight": "Spends sanity on one stage. No sanity potions and no originium.",
    "Award": "Collects the rewards of the daily and weekly missions, not the mail."}
CN = (["招聘许可"], ["碳", "家具", "加急许可", "讯使", "嘉维尔", "坚雷"])
# What the credit store buys first and never, in the language of each server's game.
GOODS = {
    "Official": CN, "Bilibili": CN,
    "txwy": (["招聘許可"], ["碳", "傢俱", "加急許可", "訊使", "嘉維爾", "堅雷"]),
    "YoStarEN": (["Recruitment Permit"], ["Carbon", "Furniture Part", "Expedited Plan", "Courier", "Gavial", "Dur-nar"]),
    "YoStarJP": (["求人票"], ["炭素材", "家具", "緊急招集票", "クーリエ", "ガヴィル", "ジュナー"]),
    "YoStarKR": (["모집 허가증"], ["카본", "가구 부품", "즉시 완료 허가증", "쿠리어", "가비알", "듀나"])}


def environment():
    native, managers = agent_cli_dirs()
    found = os.pathsep.join([os.environ.get("PATH", ""), *(str(folder) for folder, _ in native + managers)])
    return {**os.environ, "PATH": found, "MAA_LOG": "info", "MAA_LOG_PREFIX": "Never"}


def ask(program, *args, limit=ASK_LIMIT):
    """What maa-cli printed, or None when it failed."""
    try:
        done = run_tree([str(program), *args], limit, env=environment(), stdin=subprocess.DEVNULL, text=True, encoding="utf-8",
                        errors="replace")
    except (OSError, subprocess.SubprocessError):
        return None
    return done.stdout if done.returncode == 0 else None


def summed(lines, words):
    """The tasks of a summary, in order."""
    return [{"name": words.get(row[1], row[1]), "state": ENDS[row[2]]} for row in map(SUMMED.fullmatch, lines) if row]


class MaaCli(Game):
    name, program, left_as, in_front = "arknights", "maa-cli", "closed", False
    # program: a file the user picked; config: a list of theirs, None for the standard one, which alone uses tasks, stage and server.
    chosen = {"program": None, "config": None, "tasks": list(TASKS), "stage": "", "server": "Official", "connection": None, "address": ""}

    def __init__(self, *args, folder):
        """folder: where the task list and the connection for maa-cli are written."""
        super().__init__(*args)
        self.folder = folder
        self._looked = None  # (the picked program, _look() at it): the one before a start serves until the run is over

    @staticmethod
    def _look(picked):
        """What maa-cli is started for: (its file, the user's lists, whether they have a profile, why it cannot run)"""
        places = environment()["PATH"]
        found = next(filter(None, (shutil.which(name, path=places) for name in (MAA_NAMES if picked is None else (picked,)))), None)
        if found is None:
            return None, [], False, "no_program" if picked is None else "not_found"
        if not (config := ask(found, "dir", "config")):
            return found, [], False, "not_maa"
        own = any(Path(config.strip(), "profiles", "default" + kind).exists() for kind in (".json", ".yaml", ".yml", ".toml"))
        # macOS keeps a .DS_Store beside the lists.
        configs = sorted({name for name in (ask(found, "list") or "").splitlines() if name and not name.startswith(".")})
        return found, configs, own, "no_core" if ask(found, "dir", "library") is None else None

    def _shown(self, row):
        picked = row["program"]
        if self.current() is None or (looked := self._looked)[0] != picked:
            looked = self._looked = picked, self._look(picked)
        found, configs, own, problem = looked[1]
        if problem is None and row["config"] is not None and row["config"] not in configs:
            problem = "config_gone"
        connection = row["connection"] or (OWN if own else MAA_PRESETS[0])
        # maa-cli knows no PlayCover app of this server; a list of the user's own names its server itself.
        if problem is None and row["config"] is None and (row["server"], connection) == ("Bilibili", "PlayCover"):
            problem = "no_playcover"
        return {**{key: row[key] for key in self.chosen}, "problem": problem, "program": found or picked, "picked": picked is not None,
                "configs": configs, "connection": connection, "connections": [OWN, *MAA_PRESETS]}

    def setup(self, task=None):
        row = self._row()
        words = localized(NAMES, self.language())
        if row["config"] is not None:
            if task is not None:
                raise ValueError("own_list")
            return {"config": row["config"], "tasks": [{"name": item["name"], "on": True} for item in self._planned(row, words)[2]]}
        tasks = [{"task": kind, "name": words[kind], "on": kind == "StartUp" or kind in row["tasks"]} for kind in ("StartUp", *TASKS)]
        if task is None:
            return {"config": localized(STANDARD, self.language()), "tasks": tasks}
        found = next((item for item in tasks if item["task"] == task), None)
        if found is None:
            raise Refused("no_task", tasks=tasks)
        stage = {"option": "stage", "name": "Stage", "about": "Its code as the game writes it, such as CE-6 or 1-7; empty for the one played last.",
                 "values": [row["stage"]]}
        return {"config": localized(STANDARD, self.language()), **found, "about": ABOUT[task], "options": [stage] if task == "Fight" else []}

    def change(self, task, on=None, options=()):
        with self._lock:
            if self.current() is not None:  # maa-cli has read its list already
                raise ValueError("running")
            row, was, changed, changes = self._row(), self.setup(task), [], {}
            if on is not None:
                if task == "StartUp":
                    raise ValueError("always_on")
                changes["tasks"] = [kind for kind in TASKS if (on if kind == task else kind in row["tasks"])]
                changed.append({"task": task, "name": was["name"], "before": was["on"], "now": on})
            for wanted in options:
                if wanted["option"] != "stage" or task != "Fight":
                    raise Refused("no_option", option=wanted["option"], now=was)
                if len(wanted["values"]) != 1:
                    raise Refused("bad_value", option="stage", allowed="one stage code")
                before, changes["stage"] = changes.get("stage", row["stage"]), wanted["values"][0].strip()
                changed.append({"option": "stage", "name": "Stage", "before": [before], "now": [changes["stage"]]})
            self.choose(**changes)
        return {"config": was["config"], "changed": changed}

    def _planned(self, row, words):
        """(what is chosen, the command that runs it, its tasks, none begun)"""
        shown = self._shown(row)
        if shown["problem"] is not None:
            raise ValueError(shown["problem"])
        name, args = shown["config"], []
        if name is None:
            name = self._write("tasks", {"client_type": shown["server"], "tasks": [
                {"type": kind, "name": words[kind], "params": params} for kind, params in self._standard(shown)]})
        if shown["connection"] != OWN:
            connection = {"preset": shown["connection"]}
            if shown["address"] and shown["connection"] in WITH_ADDRESS:
                connection["address"] = shown["address"]
            args = ["-p", self._write("profile", {"connection": connection})]
        command = [shown["program"], "run", name, *args, "--batch"]
        listed = ask(*command, "--dry-run", limit=LOOK_LIMIT)
        if listed is None:
            raise ValueError("list_refused")
        return shown, command, summed(listed.splitlines(), words)

    def _begin(self, row):
        words = localized(NAMES, self.language())
        shown, command, items = self._planned(row, words)
        run = Run(self, shown["config"] or localized(STANDARD, self.language()))
        run.items = items
        if not run.items:  # the conditions in a list of the user's can leave none for today
            raise ValueError("nothing_today")
        try:
            # stderr into stdout: the summary comes after the lines of the last task.
            proc = start_group(command, env=environment(), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                               text=True, encoding="utf-8", errors="replace")
        except OSError as error:
            raise ValueError("open_failed") from error
        track_group(proc)  # macOS's start_group leaves out that it ends with agentd
        run.proc = proc
        return run, lambda: self._watch(run, proc, words)

    @staticmethod
    def _standard(shown):
        yield "StartUp", {"start_game_enabled": True}
        first, never = GOODS[shown["server"]]
        more = {"Mall": {"buy_first": first, "blacklist": never}, "Fight": {"stage": shown["stage"]}}
        for kind, params in TASKS.items():
            if kind in shown["tasks"]:
                yield kind, {**params, **more.get(kind, {})}

    def _write(self, name, value):
        """The file's path as maa-cli takes it: without the .json."""
        self.folder.mkdir(exist_ok=True)
        path = self.folder / f"arknights-{name}"
        atomic_write_json(path.with_suffix(".json"), value, ensure_ascii=False)
        return str(path)

    def stop(self):
        run = self._running()
        if not run.stop:
            run.stop = True
            self.changed()
            threading.Thread(target=self._end, args=(run.proc, STOP_GRACE), name="dailies-stop", daemon=True).start()
        return run

    def _leave(self, run):
        self._end(run.proc)

    @staticmethod
    def _end(proc, grace=CLOSE_GRACE):
        with suppress(ProcessLookupError):  # it ended by itself
            end_group(proc, grace)

    def _watch(self, run, proc, words):
        """How the run ended, once its process is gone; None when it was left."""
        run.state, refused, summary = "preparing", False, None
        self.changed()
        try:
            with proc:
                for line in map(str.rstrip, proc.stdout):
                    if summary is not None:
                        summary.append(line)
                    elif line == "Summary":
                        summary = []
                    elif line.startswith(NO_GAME) and not refused:
                        # It would go on for minutes, failing each task in turn.
                        refused = True
                        self._end(proc)
                    elif step := STEP.fullmatch(line):
                        self._step(run, step[1])
        finally:
            release_group(proc)
        if run.left.is_set():
            return None
        told = summed(summary or (), words)
        if len(told) >= len(run.items):
            run.items = told
        else:  # a part of it is missing
            for item in run.items:
                if told and told[0]["name"] == item["name"]:
                    item["state"] = told.pop(0)["state"]
                elif item["state"] == "running":
                    # maa-cli that comes to its summary fails when a task did.
                    item["state"] = "succeeded" if summary is not None and proc.returncode == 0 else "cancelled"
        states = {item["state"] for item in run.items}
        if run.stop:
            return "stopped"
        if refused or states == {"pending"}:
            for item in run.items:
                item["state"] = "pending"
            return "not_begun"
        return "succeeded" if summary is not None and states == {"succeeded"} else "failed"

    def _step(self, run, act):
        """MaaCore tells of every task, in the order of the list, one after another."""
        was, state = ("pending", "running") if act == "Start" else ("running", ENDS[act])
        found = [at for at, item in enumerate(run.items) if item["state"] == was]
        if found:
            at = found[0 if act == "Start" else -1]  # the end of a task can be left out: one that ends is the last that began
            self._move(run, [{**item, "state": state} if at == i else item for i, item in enumerate(run.items)])
