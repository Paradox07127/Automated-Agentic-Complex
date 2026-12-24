from collections import deque, namedtuple
import hashlib
import json
import logging
import math
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid

import fsutil
from character_library import read_json
from brain.egress import redact
from brain.markers import MOTION_TEXT
from infra import plugins
from infra.platform import new_group_options, plain_text
from infra.localtime import ms_between
from infra.service_http import ServiceError
from motion import catalog, stage as stages
from motion.catalog import prompt_key
from motion.provider import HttpMotionProvider
from character.director import ONE_SHOT_WAIT
from traces.trace_store import new_trace_id

LOG = logging.getLogger(__name__)
PERFORM_BUDGET = 4.0  # s from a reply's marker to the publish; the clause's authored gesture plays meanwhile
REQUEST_BUDGET = 2.5  # s: the host plays the pack's clip once a requested motion is this late
RETARGET_RESERVE = 0.3  # s kept for retarget and store after generate
MIN_TOE_CM = -3.0  # a perform whose source toes sink deeper than this below Kimodo's ground: not published
MIN_PELVIS_M = 0.45  # a walk, turn or lean whose target pelvis drops below this is collapsed/fallen: not published
LOW_END = 0.85  # of her standing pelvis height: a perform that ends lower gets RISE after it
RISE = ("A person stands up straight.", 2.0)
TRIES = 3
# deg per frame: 1800°/s at 30 fps, faster than any bone turns in the game's own clips; a motion past it twitches
MAX_SKIN_STEP_DEG = 60.0
PRIORITY = 1
HOST_WAIT = 6.0  # s an offered library row's files stay: the host waits up to 5 s for them before it plays
RECEIPT_WAIT = 1.0  # s the user's play of a library motion waits for the renderer's first receipt of it
TRY_BUDGET = 30.0  # s for a try's generate: the motion service's own timeout
WARM_EVERY = 60.0  # s between two warms; the service keeps its text encoder 15 idle minutes by default
WARM_TIMEOUT = 5.0  # s for POST /v1/warm, which answers before the encoder loads
OWED, OWED_POLL = 4, 1.0  # the most motions kept for when she no longer speaks; s between two looks
TRIED_DIR = "motion-tried"
MOTION_TOOL_SCRIPT = Path(__file__).resolve().parents[1] / "motion_tool.py"
TEST_PROMPT, TEST_SECONDS, TEST_SEED = "A person waves with the right hand.", 2.0, 0
EVENT_REASONS = {"timeout": "timeout", "no_service": "no_service", "http_503": "busy"}

MOVES = ("left", "right", "center", "closer", "farther", "back")
MOVE_TOOL = {"name": "avatar_move", "description":
    "Walk to another place on the user's screen and stay there: left or right side, center (front middle), closer to the "
    "user, farther away, or back (far behind). Nothing else moves you to another place. A [motion:...] marker in the same "
    "reply plays when you get there. It may be refused (already_there: you stand there or cannot go nearer, no_stage, busy, typing, stage and so on); accepted only means it was sent, so do not describe it as done when refused.",
    "input_schema": {"type": "object", "properties": {
        "where": {"type": "string", "enum": list(MOVES), "description": "Left and right are the user's, as seen on the screen."}},
        "required": ["where"], "additionalProperties": False}}
MOVE_LIFETIME = 60.0  # s a walk of avatar_move lasts at most


def request_trace(request_id):
    """The trace_id of a geometry request's steps: trace events take only a UUID."""
    return str(uuid.uuid5(uuid.NAMESPACE_URL, "agentic-complex-motion-request:" + request_id))


def live_retarget(package, cache_dir):
    from motion_tool import content_module
    return content_module("live_motion").LiveRetarget(package, cache_dir)


def _reason(error, other):
    return error.reason if isinstance(error, ServiceError) else other


Clip = namedtuple("Clip", "id quality meta keys tracks length_s")


class Performer:
    def __init__(self, settings, publish, package, cache_dir, *, offer, trace=lambda kind, trace_id, **fields: None,
                 client=None, retarget=live_retarget, clock=time.monotonic, service_url=None, stage=lambda: None,
                 installed=None, generation=None, titles=lambda: {}, off=set, durations=lambda: {}, tabled=lambda character: {}):
        """service_url: None when the service is off; installed: the motion.installed.Server that runs it, None for one that
        runs elsewhere; stage() None keeps her motions in place; titles(): the names the user
        gave her motions, by action id; off(): the ids of those the user switched off, which no marker of hers plays;
        durations(): the seconds of those whose chain the user changed; tabled(id): CharacterLibrary.tabled_motions."""
        self.titles, self.off, self.durations, self.tabled = titles, off, durations, tabled
        self.stage, self.generation = stage, generation
        self.settings, self.publish, self.package, self.cache_dir = settings, publish, package, cache_dir
        self.installed = installed
        self._service_url = service_url
        self.offer = offer
        self.trace, self.clock = trace, clock
        self.client = client or HttpMotionProvider()
        self.store = MotionStore()
        self.tried = TriedStore(Path(cache_dir).parent / TRIED_DIR, clock, tabled)
        self._retarget = retarget
        self._retargets = {}
        self._playable = (None, [])
        self._pending = None
        self._busy = False
        self._acting = False
        self._varying = False
        self._owed = {}
        self._owing = False
        self._ended = 0  # times the feature was switched off
        self._recent = deque(maxlen=RECENT)
        self._requests = {}
        self._requesting = False
        self._warmed = None
        self._lock = threading.Lock()
        self._fit_lock = threading.Lock()  # the worker and prewarm both build LiveRetargets
        self._sending = 0
        self._background = False
        self._service = threading.Condition(self._lock)

    @property
    def service_url(self):
        """None while the feature is off or its service is not installed."""
        return self._service_url if self.installed is None or self.installed.payload() is not None else None

    def serve(self, url):
        """The service to ask from now on; None, as the feature goes off, drops what was asked of it."""
        with self._lock:
            self._service_url = url
            if url is None:
                self._ended += 1
                self._pending = None
                self._owed.clear()

    def _still_asked(self, ended):
        if self._ended != ended:
            raise ServiceError("plugin_off")

    def start(self, parts, generation, trace_id, remember=True, asked=False):
        """parts: a marker's [(prompt, seconds)], done in a row as one motion; a newer one replaces one still waiting
        for the worker. remember False (「这一轮不记」): its traces leave the prompt out and the library keeps nothing.
        asked: the user began the turn, which its spec tells Spatial."""
        prompt = written(parts)
        texts = {"prompt": prompt} if remember else {}
        hit = catalog.named(*parts[0], self._hers()) if len(parts) == 1 else None
        if hit is None and not prompt.isascii():
            self.trace("motion.fallback", trace_id, attrs={"reason": "not_english"}, texts=texts)
            return
        if remember:
            self._recent.append(prompt)
        if hit is not None:
            self._play(*hit, parts[0][1], generation, trace_id, texts, asked=asked)
            return
        if self._reuse(parts, generation, trace_id, texts, asked):
            return
        with self._lock:
            replaced, self._pending = self._pending, (parts, generation, trace_id, self.clock(), texts, asked)
            busy, self._busy = self._busy, True
        if replaced is not None:
            self.trace("motion.fallback", replaced[2], attrs={"reason": "replaced"}, texts=replaced[4])
        if not busy:
            threading.Thread(target=self._work, name="motion", daemon=True).start()

    def gesture(self, parts, generation, trace_id, remember=True, asked=False):
        prompt, seconds = parts[0]
        hit = catalog.named(prompt, seconds, self._hers())
        if hit is not None:
            return self._play(*hit, seconds, generation, trace_id, {"prompt": prompt} if remember else {}, asked=asked)

    def phrases(self):
        """What a marker may name: the phrases her motions fit, then the names of those no phrase fits or the user named."""
        rows, titles = self._hers(), self.titles()
        return catalog.phrases(rows) + list(dict.fromkeys(
            row["name"] for row, _ in rows if (row["id"] in titles or not catalog.phrased(row))
            and MOTION_TEXT.fullmatch(row["name"] or "")))

    def _hers(self):
        off, titles = self.off(), self.titles()
        return [({**row, "name": titles.get(row["id"], row.get("name"))}, length) for row, length in self._rows()
                if row["id"] not in off]

    def _rows(self):
        package = self._current()
        if package is None:
            return []
        with self._lock:
            if self._playable[0] != package.key:
                self._playable = package.key, catalog.playable(package.root)
            now = self.durations()
            return [(action, now.get(action["id"], length)) for action, length in self._playable[1]]

    def play_action(self, action_id, *, generation, trace_id, group):
        length_s = next((length for row, length in self._rows() if row["id"] == action_id), None)
        if length_s is not None:
            self._play(action_id, group, length_s, length_s, generation, trace_id, {})

    def _play(self, action_id, group, length_s, seconds, generation, trace_id, texts, asked=False):
        """(behavior_id, None) of the perform Spatial admitted, else (None, its reason)."""
        package = self._current()
        made = next((motion_id for motion_id, entry in (self.tabled(package.id) if package else {}).items()
                     if entry["action"] == action_id), None)
        row = self._row(made)[1] if made else None
        walks = row is not None and row.get("path") is not None
        kind, payload = ("motion", _library_motion(package, row)) if walks else ("action", {"id": action_id, "length_s": length_s})
        spec = _perform_spec("b-ga-" + secrets.token_hex(8), kind, payload, generation, trace_id, asked=asked)

        def receipt(phase, reason):
            if phase == "rejected":
                self.trace("motion.fallback", trace_id, attrs={"reason": reason}, texts=texts)
        spec["receipt"] = receipt
        admitted, reason = self.offer(spec) if not walks or self.fits(row["path"]) else (False, "no_room")
        if not admitted:
            receipt("rejected", reason)
            return None, reason
        attrs = {"action_id": action_id, "group": group, "length_s": length_s, "seconds": seconds}
        if "prompt" not in texts:
            attrs["prompt"] = None
        self.trace("motion.matched", trace_id, attrs=attrs, texts=texts)
        return spec["behavior_id"], None

    def _reuse(self, parts, generation, trace_id, texts, asked):
        began, package = self.clock(), self._current()
        chosen = package and self.tried.choose(package, library_key(parts), self.fits)
        if chosen is None:
            return False
        row, variants = chosen
        spec = _perform_spec("b-ml-" + secrets.token_hex(8), "motion", _library_motion(package, row), generation, trace_id,
                             asked=asked)
        if "prompt" in texts:
            spec["receipt"] = self._count(package, row["id"])
        spec["fits"] = lambda: self.fits(row.get("path"))
        self.tried.offered(row["id"])
        admitted, refused = self.offer(spec)
        attrs = {"cached": True, "total_ms": ms_between(began, self.clock())}
        if not admitted:
            self.trace("motion.fallback", trace_id, attrs={"reason": refused, **attrs}, texts=texts)
            return True
        self.trace("motion.published", trace_id, texts=texts,
                   attrs={"motion_id": row["id"], "behavior_id": spec["behavior_id"], **attrs})
        if variants < VARIANTS and "prompt" in texts:
            self._vary(parts, generation)
        return True

    def fits(self, path):
        """Whether a motion with that path (None: it stays in place) keeps to the stage from where she stands."""
        if path is None:
            return True
        stage = self.stage()
        return stage is not None and stages.fits(stage, path)

    def _count(self, package, motion_id):
        def receipt(phase, reason):
            if phase == "running":
                self.tried.played(package, motion_id)
        return receipt

    def _vary(self, parts, generation):
        def done(motion_id, reason, ms):
            if reason == "busy":
                self._owe(parts, generation)
            elif reason:
                LOG.info("motion variant failed: %s", reason)
        wanted = lambda: plugins.on("motion_generation")  # noqa: E731
        if self.service_url is not None and wanted():
            self.generate_variant(parts, "chat", done, wanted)

    def _owe(self, parts, generation):
        """Keeps parts, refused because she speaks, to make them into the library once she no longer does."""
        with self._lock:
            if self.generation() != generation or len(self._owed) >= OWED:
                return
            self._owed.setdefault(library_key(parts), parts)
            owing, self._owing = self._owing, True
        if not owing:
            threading.Thread(target=self._work_owed, name="motion-owed", daemon=True).start()

    def forget_owed(self):
        with self._lock:
            self._owed.clear()

    def _work_owed(self):
        while True:
            time.sleep(OWED_POLL)
            with self._lock:
                if not self._owed:
                    self._owing = False
                    return
                key, parts = next(iter(self._owed.items()))

            def done(motion_id, reason, ms, key=key, parts=parts):
                with self._lock:
                    if reason != "busy" and self._owed.get(key) is parts:
                        del self._owed[key]
            self.generate_variant(parts, "chat", done, lambda key=key, parts=parts:
                                  self._owed.get(key) is parts and plugins.on("motion_generation"))

    def generate_variant(self, parts, source, done, wanted):
        with self._lock:
            if self._busy or self._varying:
                return False
            self._varying = True
        threading.Thread(target=self._variant, args=(parts, source, done, wanted), name="motion-variant", daemon=True).start()
        return True

    def _variant(self, parts, source, done, wanted):
        began, motion_id, reason = self.clock(), None, None
        try:
            if not wanted():
                raise ServiceError("dropped")
            motion_id = self._library_variant(parts, source, wanted)
        except Exception as error:
            reason = _reason(error, "failed")
        finally:
            with self._lock:
                self._varying = False
        done(motion_id, reason, ms_between(began, self.clock()))

    def _library_variant(self, parts, source, wanted):
        ended, token, package = self._ended, self.settings.token(), self.package()
        self._start_service(TRY_BUDGET)
        retarget, model = self._retarget_for(package, token)
        clip, checks, _ = self._made(parts, retarget, model, lambda sent, **options: self._background_generate(
            wanted, token, sent, **options), lambda: TRY_BUDGET)
        if checks:
            raise ServiceError("quality")
        self._still_asked(ended)
        self._put_row(package, clip, parts, source)
        return clip.id

    def _made(self, parts, retarget, model, generate, left):
        sent, seed, constraints = asked(parts), secrets.randbelow(2**31 - 1), None
        for attempt in range(1, TRIES + 1):
            began = self.clock()
            clip = _retargeted(retarget, generate(sent, seed=seed, constraints=constraints), model)
            took = self.clock() - began
            stage, tracks = self.stage(), clip.tracks
            checks = _failed_checks(clip.quality, "perform")
            if tracks is not None and (stage is None or not stages.fits(stage, tracks["path"])):
                checks.append("stage")
            if clip.quality["pelvis_end"] < LOW_END:
                checks.append("low_end")
            if not checks or left() < 1.2 * took:
                break
            if "stage" in checks and constraints is None:
                way = None if stage is None else stages.way_for(stage, tracks["path"], " ".join(p for p, _ in sent))
                if way is None:
                    break
                total = sum(s for _, s in sent)
                constraints = {"root": [_root(0)]}
                for t in [*range(1, math.ceil(total)), total]:
                    at = way[round(t / total * (len(way) - 1))]
                    x, _, z = retarget.to_soma([at[0], 0.0, at[1]])
                    constraints["root"].append({"t": t, "x": x, "z": z})
            elif "stage" not in checks and "low_end" in checks and RISE not in sent \
                    and sum(s for _, s in sent) + RISE[1] <= catalog.MAX_LENGTH \
                    and len(sent) < self.client.capabilities(self.service_url).get("segments", 1):
                sent = [*sent, RISE]
            else:
                seed = secrets.randbelow(2**31 - 1)
        return clip, checks, attempt

    def _background_generate(self, wanted, token, parts, **options):
        """The service runs one at a time and admits one more: a variant sent first could take a perform's slot."""
        with self._service:
            if not self._service.wait_for(lambda: not (self._busy or self._requesting or self._sending), TRY_BUDGET):
                raise ServiceError("busy")
            self._background = True
        try:
            if not wanted():
                raise ServiceError("dropped")
            return self._send(token, parts, TRY_BUDGET, **options)
        finally:
            with self._service:
                self._background = False
                self._service.notify_all()

    def _foreground_generate(self, left, token, parts, **options):
        with self._service:
            self._service.wait_for(lambda: not self._background, left())
            self._sending += 1
        try:
            return self._send(token, parts, left(), **options)
        finally:
            with self._service:
                self._sending -= 1
                self._service.notify_all()

    def _send(self, token, parts, timeout, **options):
        return self.client.generate(self.service_url, token, parts, timeout=timeout, **options,
                                    **self.settings.parameters)

    def add_captured(self, package, motion_id, meta, keys, title):
        """Puts a motion taken from the user's video among her motions; without a key no prompt of hers finds it by its title."""
        self.tried.put(package, motion_id, json.dumps(meta).encode(), keys, prompt=title, key="", source="capture",
                       length_s=meta["length"], checks=[])
        return _motion(motion_id, f"{package.id}@{package.version}", meta["length"], False)

    def _put_row(self, package, clip, parts, source, checks=(), trim=True):
        self.tried.put(package, clip.id, clip.meta, clip.keys, clip.tracks, prompt=written(parts),
                       key=library_key(parts), source=source, length_s=clip.length_s, checks=list(checks), trim=trim)

    def generating(self):
        with self._lock:
            return self._busy or self._varying

    def _current(self):
        """The current character's Package, or None without one or when hers does not load."""
        try:
            return self.package()
        except ValueError:
            return None

    def _row(self, motion_id):
        """(the current character's Package or None, its row of motion_id or None)."""
        package = self._current()
        return package, next((r for r in self.library_rows() if r["id"] == motion_id), None)

    def walks(self, package):
        """{clip in package's table: (whether it fits now, plays it through offer)} of her motions that take her across the
        stage: the table's own clip of one stays in place."""
        def walk(motion_id, path):
            return lambda: self.fits(path), \
                lambda offer: self.play_kept(motion_id, self.generation(), source="tick", offer=offer)
        rows = {row["id"]: row for row in self.tried.rows(package) if row["playable"] and row.get("path") is not None}
        return {entry["clip"]: walk(motion_id, rows[motion_id]["path"])
                for motion_id, entry in self.tabled(package.id).items() if motion_id in rows}

    def _listed(self, row, tabled):
        entry = tabled.get(row["id"])
        return {**{key: row[key] for key in LIBRARY_FIELDS}, "title": row.get("title") or row["prompt"],
                "travels": row.get("path") is not None, "action": entry and entry["action"]}

    def library(self):
        package = self._current()
        if package is None:
            return []
        tabled = self.tabled(package.id)
        return [self._listed(row, tabled) for row in sorted(self.tried.rows(package), key=lambda row: row["created"], reverse=True)]

    def library_rows(self):
        package = self._current()
        return [row for row in self.tried.rows(package) if row["playable"]] if package else []

    def recent_prompts(self):
        return list(self._recent)

    def library_prompts(self):
        seen, prompts = {prompt_key(prompt) for prompt in self._recent}, []
        for row in sorted(self.library_rows(), key=lambda row: (not row["kept"], -row["plays"])):
            if row["key"] and row["prompt"] and row["checks"] == [] and prompt_key(row["prompt"]) not in seen:
                seen.add(prompt_key(row["prompt"]))
                prompts.append(row["prompt"])
        return prompts[:REMINDED]

    def change(self, motion_id, body):
        """PUT /motions/library/<id>: (the changed row, None), or (None, unknown_motion or library_full)."""
        package = self._current()
        row, problem = (None, "unknown_motion") if package is None else self.tried.change(package, motion_id, body)
        return row and self._listed(row, self.tabled(package.id)), problem

    def forget(self, motion_id):
        package = self._current()
        return package is not None and self.tried.delete(package, motion_id)

    def add_to_table(self, motion_id, library):
        package, row = self._row(motion_id)
        clip = row and self.tried.get(package, motion_id)
        if clip is None:
            return None
        from motion_tool import content_module
        pack = content_module("motion_import.generated").pack
        with tempfile.TemporaryDirectory() as work:
            # motion_tool keeps a copy under this name: the same motion added again is refused as already_imported.
            source = Path(work) / (motion_id + ".efgen")
            source.write_bytes(pack(clip[0], clip[1]))
            # agentd's own interpreter flags: the packaged Python on macOS needs its environment, so no -I there.
            done = subprocess.run([sys.executable, *subprocess._args_from_interpreter_flags(), str(MOTION_TOOL_SCRIPT), "import",
                                   "--library", str(library), "--character", package.id, "--source", str(source),
                                   "--title", row.get("title") or row["prompt"]],
                                  stdin=subprocess.DEVNULL, capture_output=True, encoding="utf-8", **new_group_options())
        lines = (done.stdout if done.returncode == 0 else done.stderr).strip().splitlines()
        try:
            return json.loads(lines[-1])
        except (IndexError, ValueError):
            return {"ok": False, "reason": "internal",
                    "detail": redact(plain_text(done.stderr[-1000:]), contacts=False)[0][-500:]}

    def play_kept(self, motion_id, generation, source="user", offer=None):
        """POST /motions/library/<id>/play: the user's perform of a library motion; source tick: her own ambient one.
        None for a motion she lacks or that another body made, else {accepted, reason?}; the user's waits RECEIPT_WAIT
        for the renderer's rejection, her own never waits: it runs on the Director's thread."""
        package, row = self._row(motion_id)
        if row is None:
            return None
        if not self.fits(row.get("path")):
            return {"accepted": False, "reason": "no_room"}
        spec = _perform_spec("b-ml-" + secrets.token_hex(8), "motion", _library_motion(package, row), generation,
                             new_trace_id(), source=source)
        heard, answered, count = [], threading.Event(), self._count(package, motion_id)

        def receipt(phase, reason):
            heard.append((phase, reason))
            answered.set()
            count(phase, reason)
        spec["receipt"] = receipt
        self.tried.offered(motion_id)
        admitted, refused = (offer or self.offer)(spec)
        if not admitted:
            return {"accepted": False, "reason": refused}
        if source == "user" and answered.wait(RECEIPT_WAIT) and heard[0][0] == "rejected":
            return {"accepted": False, "reason": heard[0][1]}
        return {"accepted": True}

    def request(self, body):
        """Runs a checked POST /motions/generate body on the geometry thread; a newer request for the same
        behavior_id replaces one still waiting, which is answered busy."""
        with self._lock:
            replaced = self._requests.pop(body["behavior_id"], None)
            self._requests[body["behavior_id"]] = (body, self.clock())
            busy, self._requesting = self._requesting, True
        if replaced is not None:
            self.trace("motion.fallback", request_trace(replaced[0]["request_id"]), attrs={"reason": "replaced"})
            self._answer(replaced[0], {"ok": False, "reason": "busy"})
        if not busy:
            threading.Thread(target=self._work_requests, name="motion-requests", daemon=True).start()

    def _work_requests(self):
        while True:
            with self._lock:
                if not self._requests:
                    self._requesting = False
                    self._service.notify_all()
                    return
                job = self._requests.pop(next(iter(self._requests)))
            try:
                self._generate(*job)
            except Exception:
                LOG.exception("motion request failed")

    def refuse(self, body, reason):
        self._answer(body, {"ok": False, "reason": reason})

    def _answer(self, body, fields):
        self.publish("motion", {"request_id": body["request_id"], "behavior_id": body["behavior_id"], **fields})

    def acting(self):
        with self._lock:
            pending = self._pending
            return self._acting or pending is not None and pending[-1]

    def _work(self):
        while True:
            with self._lock:
                job, self._pending = self._pending, None
                self._acting = job is not None and job[-1]
                if job is None:
                    self._busy = False
                    self._service.notify_all()
                    return
            try:
                self._perform(*job)
            except Exception:
                LOG.exception("motion perform failed")

    def _in_time(self, began, budget):
        if self.clock() - began > budget:
            raise ServiceError("timeout")

    def _left(self, began, budget):
        return budget - (self.clock() - began) - RETARGET_RESERVE

    def _timeout(self, began, budget):
        left = self._left(began, budget)
        if left <= 0:
            raise ServiceError("timeout")
        return left

    def _start_service(self, seconds=None):
        """Waits for an installed service to run, which takes longer than a request to it may; seconds None: all a start gets.
        ServiceError when there is none or it does not run."""
        if self.service_url is None:
            raise ServiceError("no_service")
        if self.installed is not None:
            with self.installed.ready(seconds):
                pass

    def _retarget_for(self, package, token):
        """(package's LiveRetarget fed the service's skeleton, the model its health names or None)."""
        if self.service_url is None:
            raise ServiceError("no_service")
        with self._fit_lock:
            if package.build_key not in self._retargets:
                model = self.client.health(self.service_url, token).get("model")
                retarget = self._retarget(package, self.cache_dir)
                retarget.skeleton(self.client.skeleton(self.service_url, token))
                self._retargets = {package.build_key: (retarget, model)}
            return self._retargets[package.build_key]

    def prewarm(self, driver):
        if driver != "generated" or self.service_url is None:
            return

        def run():
            try:
                self._start_service()
                self._retarget_for(self.package(), self.settings.token())
            except Exception as error:
                LOG.warning("motion prewarm failed: %s", _reason(error, repr(error)))
        threading.Thread(target=run, name="motion-prewarm", daemon=True).start()

    def warm(self, driver):
        with self._lock:
            if driver != "generated" or self.service_url is None or not plugins.on("motion_generation") \
                    or self._warmed is not None and self.clock() - self._warmed < WARM_EVERY:
                return
            self._warmed = self.clock()
        threading.Thread(target=self._warm, name="motion-warm", daemon=True).start()

    def _warm(self):
        try:
            self._start_service()
            self.client.warm(self.service_url, self.settings.token(), WARM_TIMEOUT)
        except Exception as error:
            LOG.info("motion warm failed: %s", _reason(error, repr(error)))

    def test_service(self, token=None):
        """POST /motion/test, on the caller's thread, within TRY_BUDGET once an installed service runs: the service's
        health and skeleton, then one short clip generated and retargeted but not stored. token: the page's unsaved one,
        else the saved one."""
        stage = "generate"
        try:
            token = self.settings.token() if token is None else token
            self._start_service(TRY_BUDGET)
            began = self.clock()
            health = self.client.health(self.service_url, token)
            self.client.skeleton(self.service_url, token)
            stage = "retarget"
            retarget, model = self._retarget_for(self.package(), token)
            stage = "generate"
            called = self.clock()
            npz = self._foreground_generate(lambda: self._timeout(began, TRY_BUDGET), token,
                                            [(TEST_PROMPT, TEST_SECONDS)], seed=TEST_SEED)
            stage = "retarget"
            _retargeted(retarget, npz, model)
            self._in_time(began, TRY_BUDGET)
        except Exception as error:
            return {"ok": False, "reason": _reason(error, f"{stage}_failed")}
        return {"ok": True, "total_ms": ms_between(called, self.clock()), **health}

    def ranges(self):
        return {} if self.service_url is None else self.client.parameters(self.service_url)

    def clip(self, motion_id):
        """MotionStore.get of motion_id, else the current character's library motion of that id; None without either."""
        found = self.store.get(motion_id)
        package = None if found else self._current()
        return found or package and self.tried.get(package, motion_id)

    def files(self, motion_id):
        """The paths of a library motion's files, or None."""
        package = self._current()
        return package and self.tried.files(package, motion_id)

    def try_motion(self, prompt, seconds):
        """POST /motions/try: the user's own words generated, retargeted and stored, on the caller's thread;
        {id, package, length_s}. ServiceError with its reason, or generate_failed / retarget_failed."""
        parts, stage, ended = [(prompt, seconds)], "generate", self._ended
        try:
            token = self.settings.token()
            self._start_service(TRY_BUDGET)
            stage = "retarget"
            package = self.package()
            retarget, model = self._retarget_for(package, token)
            stage = "generate"
            began = self.clock()
            left = lambda: TRY_BUDGET - (self.clock() - began)  # noqa: E731
            clip, checks, _ = self._made(parts, retarget, model, lambda sent, **options:
                                         self._foreground_generate(left, token, sent, **options), left)
            if "skin" in checks:
                raise ServiceError("retarget_failed")
            self._still_asked(ended)
        except Exception as error:
            raise ServiceError(_reason(error, f"{stage}_failed")) from error
        self._put_row(package, clip, parts, "try", checks)
        return _motion(clip.id, retarget.rig_package, clip.length_s, clip.tracks is not None)

    def _perform(self, parts, generation, trace_id, began, texts, asked):
        stage, ended = "retarget", self._ended
        try:
            token = self.settings.token()
            self._this_turn(generation)
            package = self.package()
            retarget, model = self._retarget_for(package, token)
            self._in_time(began, PERFORM_BUDGET)
            stage = "generate"
            called = self.clock()

            def generate(sent, **options):
                self._this_turn(generation)
                npz = self._foreground_generate(lambda: self._timeout(began, PERFORM_BUDGET), token, sent, **options)
                self._in_time(began, PERFORM_BUDGET)
                return npz
            clip, checks, tries = self._made(parts, retarget, model, generate,
                                             lambda: self._left(began, PERFORM_BUDGET))
            self._in_time(began, PERFORM_BUDGET)
            quality = clip.quality
            if checks:
                self.trace("motion.fallback", trace_id, texts=texts, attrs={
                    "reason": "quality", "checks": checks, "toe_min_cm": quality["toe_min_cm"],
                    "target_toe_min_cm": quality["target_toe_min_cm"], "pelvis_end": quality["pelvis_end"],
                    **_skin_attrs(quality), "total_ms": ms_between(began, self.clock())})
                return
            self._still_asked(ended)
            travels = clip.tracks is not None
            motion = _motion(clip.id, retarget.rig_package, clip.length_s, travels)
            spec = _perform_spec(f"b-{clip.id}", "motion", motion, generation, trace_id, asked=asked)
            spec["fits"] = lambda: self.fits(clip.tracks["path"] if travels else None)
            offered, kept = self.clock(), "prompt" in texts
            if kept:
                try:
                    self._put_row(package, clip, parts, "chat", trim=False)
                    spec["receipt"] = self._count(package, clip.id)
                except OSError as error:  # she still does it: only its reuse is lost
                    LOG.warning("motion library write failed: %r", error)
                    kept = False
            if not kept:
                self.store.put(clip.id, clip.meta, clip.keys, _document(clip.tracks))
            admitted, reason = self.offer(spec)
            if kept:
                try:
                    if admitted:
                        self.tried.trim(package)
                    else:
                        self.tried.delete(package, clip.id)
                except OSError as error:
                    LOG.warning("motion library cleanup failed: %r", error)
        except Exception as error:
            admitted, reason = False, _reason(error, f"{stage}_failed")
            if reason == "busy" and "prompt" in texts:
                self._owe(parts, generation)
        if not admitted:
            self.trace("motion.fallback", trace_id, texts=texts,
                       attrs={"reason": reason, "total_ms": ms_between(began, self.clock())})
            return
        self.trace("motion.published", trace_id, texts=texts, attrs={
            "motion_id": clip.id, "behavior_id": spec["behavior_id"], "made_ms": ms_between(called, offered),
            "tries": tries, "skin_offset_ratio": quality["skin_offset_ratio"],
            "skin_step_deg": quality["skin_step_deg"], "total_ms": ms_between(began, self.clock())})

    def _this_turn(self, generation):
        if self.generation() != generation:
            raise ServiceError("stale")

    def _generate(self, body, began):
        stage, trace_id, checked = "retarget", request_trace(body["request_id"]), {}
        kind, seconds, ended = body["kind"], body["seconds"], self._ended
        try:
            self._in_time(began, REQUEST_BUDGET)
            token = self.settings.token()
            retarget, model = self._retarget_for(self.package(), token)
            prompt, constraints = build(kind, seconds, body["geometry"], retarget.to_soma)
            stage = "generate"
            called = self.clock()

            def generate():
                npz = self._foreground_generate(lambda: self._timeout(began, REQUEST_BUDGET), token,
                                                [(prompt, seconds)], constraints=constraints)
                done = self.clock()
                self._in_time(began, REQUEST_BUDGET)
                return npz, done, heading_problems(kind, seconds, constraints, retarget.heading(npz)) \
                    if kind in HEADED else []
            npz, generated, problems = generate()
            checked = {"retried": False, "problems": problems} if kind in HEADED else {}
            if problems and self._left(began, REQUEST_BUDGET) >= 1.2 * (generated - called):
                checked["retried"] = True
                npz, generated, problems = generate()
                checked["problems"] = problems or checked["problems"]
            if problems:
                raise ServiceError("off_heading")
            stage = "retarget"
            clip = _retargeted(retarget, npz, model, kind, geometry=body["geometry"])
            retargeted = self.clock()
            self._in_time(began, REQUEST_BUDGET)
            checks = _failed_checks(clip.quality, kind)
            if checks:
                checked = {**checked, "checks": checks, **_skin_attrs(clip.quality)}
                raise ServiceError("quality")
            self._still_asked(ended)
            self.store.put(clip.id, clip.meta, clip.keys, _document(clip.tracks))
            self._answer(body, {"ok": True, "motion": _motion(clip.id, retarget.rig_package, clip.length_s, False)})
        except Exception as error:
            reason = _reason(error, f"{stage}_failed")
            self._answer(body, {"ok": False, "reason": EVENT_REASONS.get(reason, "failed")})
            self.trace("motion.fallback", trace_id,
                       attrs={"reason": reason, **checked, "total_ms": ms_between(began, self.clock())})
            return
        self.trace("motion.published", trace_id,
                   attrs={"motion_id": clip.id, "behavior_id": body["behavior_id"], **checked,
                          "generate_ms": ms_between(called, generated), "retarget_ms": ms_between(generated, retargeted),
                          "total_ms": ms_between(began, self.clock())})


KEPT = 16
LIBRARY_LOOSE = 10
LIBRARY_KEPT = 200
VARIANTS = 3
REMINDED = 12
RECENT = 3
ROW_KEYS = {"id", "prompt", "key", "source", "length_s", "checks", "created", "played", "plays", "kept"}
LIBRARY_FIELDS = ("id", "prompt", "source", "length_s", "created", "plays", "kept", "playable")


_ASKED = {prompt_key(written): act.get("ask", act["en"]) for act in catalog.ACTS for written in (act["en"], *act.get("also", ()))}


def asked(parts):
    return [(catalog.sentence(_ASKED.get(prompt_key(prompt), prompt)), seconds) for prompt, seconds in parts]


def written(parts):
    return " > ".join(prompt for prompt, _ in parts)


def library_key(parts):
    if len(parts) == 1:
        return prompt_key(parts[0][0])
    return " > ".join(f"{prompt_key(prompt)}|{seconds:g}" for prompt, seconds in parts)


def longest_ago(row):
    return row["played"] is not None, row["played"] or row["created"]


def _hull(path):
    """The stage that stage.fits checks is convex, so the corners fit exactly when every point does."""
    points = sorted(map(tuple, path))
    if len(points) <= 2:
        return [list(point) for point in points]

    def chain(points):
        kept = []
        for x, z in points:
            while len(kept) >= 2 and ((kept[-1][0] - kept[-2][0]) * (z - kept[-2][1])
                                      - (kept[-1][1] - kept[-2][1]) * (x - kept[-2][0])) <= 0:
                kept.pop()
            kept.append((x, z))
        return kept[:-1]
    return [list(point) for point in chain(points) + chain(reversed(points))]


def _rig(package):
    archive = read_json(package.resolve(package.native_entry["actor_archive"]))
    paths = [node["path"] for node in read_json(package.resolve(archive["rig"]))["nodes"]]
    return hashlib.sha256(json.dumps(paths).encode()).hexdigest()


class TriedStore:
    """The index's only writer: each index is read from disk once."""

    def __init__(self, root, clock=time.monotonic, tabled=lambda character: {}):
        self.root, self.clock, self.tabled = Path(root), clock, tabled
        self._lock = threading.Lock()
        self._rows = {}
        self._offered = {}
        self._body = (None, None)  # the key of the latest package asked for, its _rig

    def _dir(self, package):
        return self.root / package.id

    def _rig_of(self, package):
        if self._body[0] != package.key:
            self._body = package.key, _rig(package)
        return self._body[1]

    def _index(self, package):
        """OSError for an index it cannot read or that lacks a field: no write may replace the rows it holds."""
        folder = self._dir(package)
        if folder not in self._rows:
            rows = self._read(folder)
            if not self._move_versions(package, folder, rows) and not rows:
                return []
            self._rows[folder] = rows
            if dropped := self._excess(folder, rows):
                self._drop(folder, rows, dropped)
        return [dict(row) for row in self._rows[folder]]

    def _read(self, folder):
        try:
            rows = fsutil.read_json(folder / "index.json")
        except FileNotFoundError:
            return []
        except ValueError as error:
            raise OSError(f"motion library index unreadable: {folder}") from error
        if not isinstance(rows, list) or any(not isinstance(row, dict) or not ROW_KEYS <= row.keys() for row in rows):
            raise OSError(f"motion library index unreadable: {folder}")
        return rows

    def _move_versions(self, package, folder, rows):
        """Adds to rows, and to folder, those of the older layout, which had a folder for each package version."""
        moved, known = [], {row["id"] for row in rows}
        for index in folder.glob("*/index.json"):
            old = index.parent
            try:
                found = self._read(old)
            except OSError:
                continue
            rig = self._rig_of(package) if old.name == package.version else None
            for row in found:
                if (old / row["id"]).is_dir():
                    (old / row["id"]).replace(folder / row["id"])
                if row["id"] not in known:
                    rows.append({**row, "rig": rig})
            moved.append(old)
        if moved:
            rows.sort(key=lambda row: row["created"])
            self._write(folder, rows)
        for old in moved:
            shutil.rmtree(old, ignore_errors=True)
        return moved

    def _seen(self, package, row):
        return {**row, "playable": row["rig"] == self._rig_of(package)}

    def _excess(self, folder, index):
        now, tabled = self.clock(), self.tabled(folder.name)
        loose = sorted((row for row in index if not row["kept"] and row["id"] not in tabled), key=lambda row: row["created"])
        old = [row for row in loose if now - self._offered.get(row["id"], -math.inf) > HOST_WAIT]
        return {row["id"] for row in old[:max(0, len(loose) - LIBRARY_LOOSE)]}

    def offered(self, motion_id):
        with self._lock:
            now = self.clock()
            self._offered = {key: at for key, at in self._offered.items() if now - at <= HOST_WAIT}
            self._offered[motion_id] = now

    def put(self, package, motion_id, meta_bytes, keys_bytes, tracks=None, *, prompt, key, source, length_s,
            checks, trim=True):
        """trim False: the caller deletes the row of a refused offer again, which must cost no other one, or calls trim."""
        folder = self._dir(package)
        with self._lock:
            index = self._index(package)
            clip = folder / motion_id
            try:
                clip.mkdir(parents=True, exist_ok=True)
                (clip / "meta.json").write_bytes(meta_bytes)
                (clip / "keys.bin").write_bytes(keys_bytes)
                if tracks is not None:
                    (clip / "tracks.json").write_bytes(_document(tracks))
                index += [{
                    "id": motion_id, "prompt": prompt, "key": key, "source": source,
                    "length_s": length_s, "checks": checks, "created": time.time(), "played": None, "plays": 0,
                    "kept": False, "path": None if tracks is None else _hull(tracks["path"]),
                    "rig": self._rig_of(package)}]
                self._drop(folder, index, self._excess(folder, index) if trim else ())
            except OSError:
                shutil.rmtree(clip, ignore_errors=True)
                raise

    def trim(self, package):
        with self._lock:
            index = self._index(package)
            folder = self._dir(package)
            self._drop(folder, index, self._excess(folder, index))

    def _write(self, folder, index):
        fsutil.atomic_write_json(folder / "index.json", index)
        self._rows[folder] = index

    def _drop(self, folder, index, dropped):
        self._write(folder, [row for row in index if row["id"] not in dropped])
        for motion in dropped:
            shutil.rmtree(folder / motion, ignore_errors=True)

    def get(self, package, motion_id):
        """(meta_bytes, keys_bytes, tracks_bytes, created) as MotionStore.get, or None."""
        folder = self._dir(package)
        with self._lock:
            try:
                row = next((r for r in self._index(package) if r["id"] == motion_id), None)
                if row is None:
                    return None
                tracks = None if row.get("path") is None else (folder / motion_id / "tracks.json").read_bytes()
                return (folder / motion_id / "meta.json").read_bytes(), (folder / motion_id / "keys.bin").read_bytes(), \
                    tracks, row["created"]
            except OSError:
                return None

    def files(self, package, motion_id):
        with self._lock:
            try:
                known = any(row["id"] == motion_id for row in self._index(package))
            except OSError:
                return None
            clip = self._dir(package).absolute() / motion_id
            return {"meta": str(clip / "meta.json"), "keys": str(clip / "keys.bin")} if known else None

    def rows(self, package):
        with self._lock:
            try:
                return [self._seen(package, row) for row in self._index(package)]
            except OSError:
                return []

    def choose(self, package, key, fits):
        rows = [row for row in self.rows(package) if key and row["key"] == key and row["checks"] == []
                and row["playable"] and fits(row.get("path"))]
        return (min(rows, key=longest_ago), len(rows)) if rows else None

    def played(self, package, motion_id):
        return self._change(package, motion_id, lambda row: {"played": time.time(), "plays": row["plays"] + 1})

    def change(self, package, motion_id, body):
        """body: kept, title or both; (the changed row, None), or (None, unknown_motion or library_full)."""
        return self._change(package, motion_id, lambda row: body,
                            lambda index, row: body.get("kept") and not row["kept"]
                            and sum(r["kept"] for r in index) >= LIBRARY_KEPT and "library_full")

    def delete(self, package, motion_id):
        folder = self._dir(package)
        with self._lock:
            index = self._index(package)
            left = [row for row in index if row["id"] != motion_id]
            if len(left) == len(index):
                return False
            self._write(folder, left)
            shutil.rmtree(folder / motion_id, ignore_errors=True)
            return True

    def _change(self, package, motion_id, fields, refused=lambda index, row: None):
        """(row updated with fields(row), None), or (None, unknown_motion or what refused(index, row) answers)."""
        folder = self._dir(package)
        with self._lock:
            index = self._index(package)
            row = next((r for r in index if r["id"] == motion_id), None)
            if row is None:
                return None, "unknown_motion"
            problem = refused(index, row)
            if problem:
                return None, problem
            row.update(fields(row))
            self._drop(folder, index, self._excess(folder, index))
            return self._seen(package, row), None


class MotionStore:
    def __init__(self):
        self._motions = {}  # id -> (meta_bytes, keys_bytes, tracks_bytes or None, created), oldest first
        self._lock = threading.Lock()

    def put(self, motion_id, meta_bytes, keys_bytes, tracks_bytes=None):
        with self._lock:
            self._motions[motion_id] = (meta_bytes, keys_bytes, tracks_bytes, time.time())
            while len(self._motions) > KEPT:
                del self._motions[next(iter(self._motions))]

    def get(self, motion_id):
        with self._lock:
            return self._motions.get(motion_id)


# Geometry: rig root frame, Unity left-handed, metres, +z her forward, +x her right hand, yaw degrees toward +x.
# SOMA yaw is positive toward her left, and the service takes radians.
# Kimodo moves frame 0's root to x=z=0, so sit_loop and sit_exit have the seat as origin; the retarget puts them back.
REQUEST_ID = re.compile(r"mr-[0-9a-f]{16}")
SECONDS = (1, 10)
BEHAVIOR_ID_MAX = 64  # bytes
GEOMETRY = {"turn": {"yaw"}, "walk": {"to", "end_yaw"}, "window_loop": {"hips"}, "sit_enter": {"seat"},
            "sit_loop": {"seat"}, "sit_exit": {"seat"}, "lean": {"hand", "grip"}}
SIDESTEP_MAX = 1.5  # m: longer walks turn, walk and turn back
SLIGHT_TURN = 45  # degrees
WINDOW_HIPS_Y = 1.10  # m in Kimodo: the feet hang 8-13 cm off its ground
SEAT_AT = 2.5  # s: sit_enter has the hips on the seat by then


def _number(value):
    return type(value) is int or type(value) is float and math.isfinite(value)


def _failed_checks(quality, kind):
    failures = [("skin", quality["skin_offset_ratio"] > 1 or quality["skin_step_deg"] > MAX_SKIN_STEP_DEG)]
    if kind in ("perform", "walk", "turn", "lean"):
        failures.append(("floor", min(quality["toe_min_cm"], quality["target_toe_min_cm"]) < MIN_TOE_CM))
    if kind in ("walk", "turn", "lean"):
        failures.append(("pelvis", quality["pelvis_min_m"] < MIN_PELVIS_M))
    return [name for name, failed in failures if failed]


def _document(tracks):
    return None if tracks is None else json.dumps(tracks).encode()


def _retargeted(retarget, npz, model, *args, **kwargs):
    motion_id = "gm-" + secrets.token_hex(8)
    try:
        meta, keys, tracks = retarget.clip(npz, motion_id, *args, model=model, **kwargs)
    except Exception as error:
        raise ServiceError("retarget_failed") from error
    if not catalog.MIN_LENGTH <= meta["length"] <= catalog.MAX_LENGTH:
        raise ServiceError("retarget_failed")
    return Clip(motion_id, meta["curve_provenance"]["quality"], json.dumps(meta).encode(), keys, tracks, meta["length"])


def _skin_attrs(quality):
    return {key: quality[key] for key in ("skin_offset_ratio", "skin_step_deg", "skin_node")}


def _perform_spec(behavior_id, kind, payload, generation, trace_id, source="agent", asked=False):
    return {"behavior_id": behavior_id, "type": "perform", "target": None,
            "trigger": {"source": source, "event": None}, "display_session": None, "turn_id": None,
            "turn_generation": generation, "priority": PRIORITY,
            "expires_at_ms": int((time.time() + payload["length_s"] + ONE_SHOT_WAIT) * 1000),
            "channels": ["full_body"], "exit": [], "trace_id": trace_id, kind: payload, **({"asked": True} if asked else {})}


def move_spec(where, stage, generation, trace_id, linkage, asked):
    target = {"left": {"across": -0.6}, "right": {"across": 0.6}, "center": {"across": 0, "depth": 0},
              "closer": {"depth": max(stage["depth"] - 1.2, stage["near"])},
              "farther": {"depth": min(stage["depth"] + 1.5, stage["far"])},
              "back": {"depth": min(3.0, stage["far"])}}[where]
    if stages.apart(stage, target) < stage["least"]:
        return None
    return {"behavior_id": "b-mv-" + secrets.token_hex(8), "type": "short_walk", "target": {"kind": "stage", **target},
            "trigger": {"source": "agent", "event": None}, "display_session": None, "turn_id": None,
            "turn_generation": generation, "priority": PRIORITY,
            "expires_at_ms": int((time.time() + MOVE_LIFETIME) * 1000),
            "channels": ["full_body"], "exit": ["user_drag"], "trace_id": trace_id,
            **({"asked": True} if asked else {}), **linkage}


def _library_motion(package, row):
    return _motion(row["id"], f"{package.id}@{package.version}", row["length_s"], row.get("path") is not None)


def _motion(motion_id, package, length_s, travels):
    return {"id": motion_id, "package": package, "length_s": length_s, **({"travels": True} if travels else {})}


def _point(value, size):
    return isinstance(value, list) and len(value) == size and all(_number(v) for v in value)


def _geometry(kind, geometry):
    if set(geometry) != GEOMETRY[kind]:
        return False
    if kind == "turn":
        return _number(geometry["yaw"]) and abs(geometry["yaw"]) <= 180
    if kind == "walk":
        return _point(geometry["to"], 2) and _number(geometry["end_yaw"]) and abs(geometry["end_yaw"]) <= 180
    if kind == "lean":
        return geometry["hand"] in ("left", "right") and _point(geometry["grip"], 3)
    return _point(next(iter(geometry.values())), 3)


def check(body):
    return REQUEST_ID.fullmatch(body["request_id"]) and 0 < len(body["behavior_id"].encode()) <= BEHAVIOR_ID_MAX \
        and SECONDS[0] <= body["seconds"] <= SECONDS[1] and _geometry(body["kind"], body["geometry"])


PROMPT_MAX = 300  # characters: the motion service's MAX_PROMPT
TRY_SECONDS = 4.0  # s when a try names none


def check_try(body):
    return body["prompt"].strip() and len(body["prompt"]) <= PROMPT_MAX \
        and SECONDS[0] <= body.get("seconds", TRY_SECONDS) <= SECONDS[1]


def _root(t, x=0, z=0, yaw=0):
    return {"t": t, "x": x, "z": z, "yaw": yaw}


def _side(value):
    return "left" if value > 0 else "right"


def _hips(times, pos):
    return [{"joint": "Hips", "t": t, "pos": pos} for t in times]


def _norm_deg(deg):
    d = ((deg + 180) % 360) - 180
    return 180.0 if d == -180.0 and deg > 0 else d


def _angle_diff(a, b):
    return ((a - b + 180) % 360) - 180


def build(kind, seconds, geometry, to_soma):
    T = seconds
    if kind == "turn":
        yaw = math.radians(to_soma(geometry["yaw"]))
        how = "turns slightly" if abs(geometry["yaw"]) <= SLIGHT_TURN else "turns around"
        return (f"a person {how} to their {_side(yaw)}",
                {"root": [_root(0), _root(0.8 * T, yaw=yaw), _root(T, yaw=yaw)]})
    if kind == "walk":
        x, z = geometry["to"]
        _, _, end_z = end = to_soma([x, 0, z])
        end_yaw = math.radians(_norm_deg(to_soma(geometry["end_yaw"])))
        side = _side(end[0])
        if math.hypot(x, z) <= SIDESTEP_MAX:
            return (f"a person side-steps to the {side} and stops", {"root": [_root(0), _root(T, end[0], end_z, end_yaw)]})
        back = "right" if side == "left" else "left"
        mid_yaw = math.pi / 2 if side == "left" else -math.pi / 2

        def u(f):
            """The share of the line walked by f of T: none during the first turn, all after the last."""
            return min(max((f - 0.1) / 0.8, 0), 1)
        return (f"a person turns to the {side}, walks four steps, then turns {back} to face the front again "
                "and stands still",
                {"root": [_root(0),
                          _root(0.25 * T, end[0] * u(0.25), end_z * u(0.25), mid_yaw),
                          _root(T / 2, end[0] / 2, end_z / 2, mid_yaw),
                          _root(0.75 * T, end[0] * u(0.75), end_z * u(0.75), mid_yaw),
                          _root(T, end[0], end_z, end_yaw)]})
    if kind == "window_loop":
        x, _, z = to_soma(geometry["hips"])
        return ("a person sits on the edge of a high table, swinging their legs",
                {"effectors": _hips((0, T / 3, 2 * T / 3, T), [x, WINDOW_HIPS_Y, z])})
    if kind == "lean":
        hand = "RightHand" if geometry["hand"] == "right" else "LeftHand"
        grip = to_soma(geometry["grip"])
        at = {}
        for t in [*map(float, range(1, math.ceil(T))), T]:
            at.setdefault(min(round(t * 30), round(T * 30) - 1), t)
        return (f"a person leans against a wall with their {geometry['hand']} hand",
                {"root": [_root(0)], "effectors": [{"joint": hand, "t": t, "pos": grip} for t in at.values()]})
    seat = to_soma(geometry["seat"])
    if kind == "sit_enter":
        return "a person sits down on a stool", {"root": [_root(0)], "effectors": _hips((min(SEAT_AT, T),), seat)}
    on_seat = [0, seat[1], 0]
    if kind == "sit_loop":
        return "a person sits on a stool, shifting slightly", {"effectors": _hips((0, T / 3, 2 * T / 3, T), on_seat)}
    return ("a person stands up from a stool",
            {"root": [_root(T, -seat[0], -seat[2])], "effectors": _hips((0,), on_seat)})


HEADED = ("walk", "turn")


def heading_problems(kind, seconds, constraints, heading):
    """What is wrong with a generated walk's or turn's heading (degrees per frame from frame 0, positive to her left, at
    30 fps) against the yaw of its constraints' root keys, kind in HEADED; [] when it passes."""
    if not heading:
        return []
    keys = sorted(constraints["root"], key=lambda k: k["t"])
    plan = [(k["t"], math.degrees(k["yaw"])) for k in keys]
    end_yaw, peak, problems = plan[-1][1], max(abs(h) for h in heading), []
    if kind == "walk":
        for t, yaw in plan:
            at = heading[min(round(t * 30), len(heading) - 1)]
            # Only the key at T/2: the thresholds were measured with that inner key alone.
            if abs(t - seconds / 2) <= 1e-6 and abs(_angle_diff(at, yaw)) > 60:
                problems.append(f"heading {at:.0f}° at {t:g} s is over 60° from {yaw:.0f}°")
        end_limit, peak_limit = 90, max(abs(yaw) for _, yaw in plan) + 110
    else:
        end_limit, peak_limit = 15, abs(end_yaw) + 45
    if abs(_angle_diff(heading[-1], end_yaw)) > end_limit:
        problems.append(f"the last heading {heading[-1]:.0f}° is over {end_limit}° from {end_yaw:.0f}°")
    if peak > peak_limit:
        problems.append(f"the heading reaches {peak:.0f}°, over {peak_limit:.0f}°")
    return problems
