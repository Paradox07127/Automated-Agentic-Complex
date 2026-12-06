"""A reply's [motion:...] marker as a C1 `perform` behavior: the character's game action when the text names one
(motion.catalog), else generate, retarget for the current character, store, and offer it to Spatial. Late, failed
or refused, nothing is published: the line's clause_intent already drives the pack's gesture.

A host's POST /motions/generate runs in a slot of its own and always answers with one C1 `motion` event."""
from collections import OrderedDict
from functools import cached_property
import hashlib
import importlib
import inspect
import json
import logging
import math
from pathlib import Path
import re
import secrets
import shutil
import threading
import time
import uuid

import fsutil
from infra import service_ensure
from infra.localtime import ms_between
from motion import catalog
from motion.provider import HttpMotionProvider, ServiceError

LOG = logging.getLogger(__name__)
PERFORM_BUDGET = 4.0  # s from a reply's marker to the publish; the clause's authored gesture plays meanwhile
REQUEST_BUDGET = 2.5  # s: the host plays the pack's clip once a requested motion is this late
RETARGET_RESERVE = 0.3  # s kept for retarget and store after generate: a 3 m walk's retarget takes ~0.2 s
MAX_TRAVEL_M = 0.25  # a perform whose hips end farther than this from where they began was a walk: not published
MIN_TOE_CM = -3.0  # a perform whose source toes sink deeper than this below Kimodo's ground: not published
MIN_PELVIS_M = 0.45  # a standing perform whose target pelvis drops below this is collapsed/fallen: not published
_LOW_POSE_RE = re.compile(r"\b(?:sit(?:s|ting)?|kneel(?:s|ing)?|crouch(?:es|ing)?|squat(?:s|ting)?|lie(?:s)?|lying|floor|ground|crawl(?:s|ing)?)\b", re.IGNORECASE)
PRIORITY = 1
HOST_WAIT = 6.0  # s the behavior outlives its clip: the host waits up to 5 s for the files before it plays
TRY_BUDGET = 30.0  # s for a try's generate: the motion service's own timeout
TRIED_DIR = "motion-tried"
TEST_PROMPT, TEST_SECONDS, TEST_SEED = "A person waves with the right hand.", 2.0, 0  # POST /motion/test's clip
EVENT_REASONS = {"timeout": "timeout", "no_service": "no_service", "http_503": "busy"}  # others are "failed"

MOTIONS_LIST_TOOL = {"name": "avatar_motions_list", "description":
    "List the body motions of your current character you can play with avatar_motion: id, name, description, section, "
    "tags and length_s (seconds) of each. Read it before avatar_motion and pick a motion by its id.",
    "input_schema": {"type": "object", "properties": {}, "additionalProperties": False}}

MOTION_TOOL = {"name": "avatar_motion", "description":
    "Play one of your own body motions on purpose, once, at its own length: action_id is an id from avatar_motions_list. "
    "For a quick gesture inside a spoken line the [motion:...] marker still works. "
    "A motion plays only while your body is free, and it may be refused (busy, stale, user_play, stage, unknown_action, "
    "switched_off and so on); accepted only means it was sent, so do not describe it as done when refused.",
    "input_schema": {"type": "object", "properties": {
        "action_id": {"type": "string", "minLength": 1, "maxLength": 64, "description": "An id from avatar_motions_list."},
        "reason": {"type": "string", "minLength": 1, "maxLength": 200,
                   "description": "Short note on why, for the log; not spoken."}},
        "required": ["action_id", "reason"], "additionalProperties": False}}


def request_trace(request_id):
    """The trace_id of a geometry request's steps: a stable UUID, since trace events refuse other ids."""
    return str(uuid.uuid5(uuid.NAMESPACE_URL, "endfield-motion-request:" + request_id))


def live_retarget(package_root, cache_dir):
    """LiveRetarget from the app's runtime/content when it is there, else the dev checkout's agentic_complex_build."""
    from motion_tool import importer
    return importlib.import_module(importer() + ".live_motion").LiveRetarget(package_root, cache_dir)


class Performer:
    def __init__(self, settings, publish, package_root, cache_dir, *, offer,
                 trace=lambda kind, trace_id, **fields: None, client: HttpMotionProvider | None = None, store=None, retarget=live_retarget,
                 clock=time.monotonic, perform_budget=PERFORM_BUDGET, request_budget=REQUEST_BUDGET,
                 service_url=None, ensurer=None):
        """settings: MotionSettings; publish(event, data): the /events publish, for `motion` answers; offer(spec) ->
        (admitted, reason): Spatial.offer, which sends each perform behavior; package_root() -> the current
        character's installed package root; trace(kind, trace_id, attrs=...): the trace step sink;
        retarget(package_root, cache_dir) -> a LiveRetarget; service_url: --motion-url, None when the service is off;
        ensurer: the ServiceEnsurer that starts the service before each use, or None."""
        self.settings, self.publish, self.package_root, self.cache_dir = settings, publish, package_root, cache_dir
        self.service_url, self.ensurer = service_url, ensurer
        self.offer = offer
        self.trace, self.clock = trace, clock
        self.perform_budget, self.request_budget = perform_budget, request_budget
        if client is not None:
            self.client = client
        self.store = store or MotionStore()
        self.tried = TriedStore(Path(cache_dir).parent / TRIED_DIR)  # beside motion-cache in agentd's state dir
        self._retarget = retarget
        self._retargets = {}  # (package root, service URL) -> its LiveRetarget, fed that service's skeleton
        self._gesture_cache = (None, None, {})  # (package root, mtimes, catalog.load of it): current character's game gestures
        self._motion_cache = (None, None, [])  # (package root, mtimes, motions() of it)
        self._pending = None  # the next motion to run: (prompt, seconds, generation, trace_id, began, trace texts)
        self._busy = False  # the worker thread runs
        self._requests = {}  # behavior_id -> its waiting geometry job (request, began), oldest first
        self._requesting = False  # the geometry worker thread runs
        self._lock = threading.Lock()
        self._fit_lock = threading.Lock()  # the worker and prewarm both build LiveRetargets; a fit takes ~10 s

    @cached_property
    def client(self):
        return HttpMotionProvider()

    def start(self, prompt, seconds, generation, trace_id, remember=True):
        """Publishes the character's game gesture the prompt names at once; any other motion runs on the worker
        thread, one at a time, a newer one replacing one still waiting. remember False (「这一轮不记」): its traces
        leave the prompt out."""
        texts = {"prompt": prompt} if remember else {}
        hit = catalog.match(prompt, seconds, self._gestures())
        if hit is not None:
            self._play(*hit, seconds, generation, trace_id, texts)
            return
        with self._lock:
            replaced, self._pending = self._pending, (prompt, seconds, generation, trace_id, self.clock(), texts)
            busy, self._busy = self._busy, True
        if replaced is not None:
            self.trace("motion.fallback", replaced[3], attrs={"reason": "replaced"}, texts=replaced[5])
        if not busy:
            threading.Thread(target=self._work, name="motion", daemon=True).start()

    def gesture(self, prompt, seconds, generation, trace_id, remember=True):
        """The game driver's start: publishes the character's game gesture whose phrase the prompt is; any other prompt
        is dropped."""
        hit = catalog.named(prompt, seconds, self._gestures())
        if hit is not None:
            self._play(*hit, seconds, generation, trace_id, {"prompt": prompt} if remember else {})

    def _gestures(self):
        """The current character's catalog, read again only when the package root or its mtimes change; {} when unreadable."""
        try:
            root = Path(self.package_root())
            mtimes = catalog.package_mtimes(root)
            with self._lock:
                if self._gesture_cache[0] != root or self._gesture_cache[1] != mtimes:
                    self._gesture_cache = (root, mtimes, catalog.load(root))
                return self._gesture_cache[2]
        except Exception:  # this runs on the turn's thread: an unreadable package leaves every motion to generation
            return {}

    def motions(self):
        """avatar_motions_list's rows of the current character, [{id, name, description, section, tags, length_s}] of
        catalog.playable, read again only when the package root or its mtimes change; [] when unreadable."""
        try:
            root = Path(self.package_root())
            mtimes = catalog.package_mtimes(root)
            with self._lock:
                if self._motion_cache[0] != root or self._motion_cache[1] != mtimes:
                    self._motion_cache = (root, mtimes, [
                        {"id": row["id"], "name": row.get("name"), "description": row.get("description"),
                         "section": row["section"], "tags": row.get("tags") or [], "length_s": length}
                        for row, length in catalog.playable(root)])
                return self._motion_cache[2]
        except Exception:  # this runs on the turn's thread, like _gestures
            return []

    def play_action(self, action_id, *, generation, trace_id, trace_turn_id=None, trace_epoch=None):
        """avatar_motion: offers the motions() row action_id at its own length, never generated. Returns
        {accepted, behavior_id, length_s}, or {accepted: False, reason}: unknown_action or Spatial.offer's refusal.
        trace_turn_id, trace_epoch: the turn that records its behavior.dispatched, as Spatial.request_facing takes them."""
        row = next((r for r in self.motions() if r["id"] == action_id), None)
        if row is None:
            return {"accepted": False, "reason": "unknown_action"}
        linkage = {"trace_turn_id": trace_turn_id, "trace_epoch": trace_epoch} if trace_turn_id else {}
        behavior_id, reason = self._play(action_id, "tool", row["length_s"], row["length_s"], generation, trace_id, {},
                                         linkage)
        if behavior_id is None:
            return {"accepted": False, "reason": reason}
        return {"accepted": True, "behavior_id": behavior_id, "length_s": row["length_s"]}

    def _play(self, action_id, group, length_s, seconds, generation, trace_id, texts, linkage=None):
        """(behavior_id, None) of the perform Spatial admitted, else (None, its reason)."""
        spec = {"behavior_id": "b-ga-" + secrets.token_hex(8), "type": "perform", "target": None,
                "trigger": {"source": "agent", "event": None}, "display_session": None, "turn_id": None,
                "turn_generation": generation, "priority": PRIORITY,
                "expires_at_ms": int((time.time() + length_s + HOST_WAIT) * 1000), "intensity": 1.0,
                "channels": ["full_body"], "exit": [], "trace_id": trace_id,
                "action": {"id": action_id, "length_s": length_s}, **(linkage or {})}
        admitted, reason = self.offer(spec)
        if not admitted:
            self.trace("motion.fallback", trace_id, attrs={"reason": reason}, texts=texts)
            return None, reason
        attrs = {"action_id": action_id, "group": group, "length_s": length_s, "seconds": seconds}
        if "prompt" not in texts:  # avatar_motion and an unremembered turn have no marker words to keep
            attrs["prompt"] = None
        self.trace("motion.matched", trace_id, attrs=attrs, texts=texts)
        return spec["behavior_id"], None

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
                    return
                job = self._requests.pop(next(iter(self._requests)))
            self._generate(*job)

    def refuse(self, body, reason):
        """A checked request this backend does not generate: its failed motion event at once."""
        self._answer(body, {"ok": False, "reason": reason})

    def _answer(self, body, fields):
        self.publish("motion", {"request_id": body["request_id"], "behavior_id": body["behavior_id"], **fields})

    def _work(self):
        while True:
            with self._lock:
                job, self._pending = self._pending, None
                if job is None:
                    self._busy = False
                    return
            self._perform(*job)

    def _in_time(self, began, budget):
        if self.clock() - began > budget:
            raise ServiceError("timeout")

    def _generate_timeout(self, began, budget):
        """The service's share of the budget left: what remains less RETARGET_RESERVE."""
        left = budget - (self.clock() - began) - RETARGET_RESERVE
        if left <= 0:
            raise ServiceError("timeout")
        return left

    def _ensure(self, timeout):
        """Starts the service through the ensurer, waiting at most timeout; ServiceError ensure_failed when it is not
        ready."""
        if self.ensurer is None:
            return
        self.ensurer.request()
        if not self.ensurer.wait_ready(timeout):
            raise ServiceError("ensure_failed")

    def _retarget_for(self, root, url, token):
        key = (root, url)
        with self._fit_lock:
            if key not in self._retargets:
                retarget = self._retarget(root, self.cache_dir)
                retarget.skeleton(self.client.skeleton(url, token))
                self._retargets[key] = retarget
            return self._retargets[key]

    def prewarm(self, driver):
        """With driver (the current character's effective motion driver) generated, builds the current character's
        LiveRetarget on a thread so the first motion meets the budget. A failure only costs the first motion's latency."""
        url = self.service_url
        if driver != "generated" or url is None:
            return
        def run():
            try:
                self._ensure(service_ensure.TIMEOUT)
                self._retarget_for(Path(self.package_root()), url, self.settings.token())
            except Exception as error:
                LOG.warning("motion prewarm failed: %s", error.reason if isinstance(error, ServiceError) else repr(error))
        threading.Thread(target=run, name="motion-prewarm", daemon=True).start()

    def test_service(self, token=None):
        """POST /motion/test, on the caller's thread within TRY_BUDGET: the service's health and skeleton, then one
        short clip generated and retargeted for the current character but not stored. {ok: True, total_ms (generate
        and retarget), model?, device?} or {ok: False, reason}. token: the page's unsaved one, else the saved one."""
        url = self.service_url
        if url is None:
            return {"ok": False, "reason": "no_service"}
        began, stage = self.clock(), "generate"
        try:
            token = self.settings.token() if token is None else token
            self._ensure(self._generate_timeout(began, TRY_BUDGET))
            health = self.client.health(url, token)
            stage = "retarget"
            retarget = self._retarget_for(Path(self.package_root()), url, token)
            stage = "generate"
            called = self.clock()
            npz = self.client.generate(url, token, TEST_PROMPT, TEST_SECONDS, seed=TEST_SEED,
                                       timeout=self._generate_timeout(began, TRY_BUDGET))
            stage = "retarget"
            meta, _, _ = retarget.clip(npz, "gm-" + secrets.token_hex(8))
            length = meta.get("length")
            if not _number(length) or not catalog.MIN_LENGTH <= length <= catalog.MAX_LENGTH:
                raise ServiceError("retarget_failed")
            self._in_time(began, TRY_BUDGET)
        except Exception as error:
            return {"ok": False, "reason": error.reason if isinstance(error, ServiceError) else f"{stage}_failed"}
        meta = {key: health[key] for key in ("model", "device") if key in health}
        return {"ok": True, "total_ms": ms_between(called, self.clock()), **meta}

    def clip(self, motion_id):
        """MotionStore.get of motion_id, else the current character's tried motion of that id; None when neither has it."""
        found = self.store.get(motion_id)
        if found is not None:
            return found
        try:
            package = package_key(self.package_root())
        except Exception:  # no current character, or her package does not load: an unknown motion as before
            return None
        return None if package is None else self.tried.get(package, motion_id)

    def try_motion(self, prompt, seconds):
        """POST /motions/try: the user's own words generated, retargeted for the current character and stored, also
        on disk for that package version, on the caller's thread; {id, meta_sha256, keys_sha256, rig_sha256, length_s}.
        ServiceError with its reason, or generate_failed / retarget_failed."""
        stage = "generate"
        try:
            url = self.service_url
            if url is None:
                raise ServiceError("no_service")
            token = self.settings.token()
            self._ensure(service_ensure.TIMEOUT)
            npz = self.client.generate(url, token, prompt, seconds, timeout=TRY_BUDGET)
            stage = "retarget"
            root = Path(self.package_root())
            retarget = self._retarget_for(root, url, token)
            motion_id = "gm-" + secrets.token_hex(8)
            meta, keys, _ = retarget.clip(npz, motion_id)
            length = meta.get("length")
            if not _number(length) or not catalog.MIN_LENGTH <= length <= catalog.MAX_LENGTH:
                raise ServiceError("retarget_failed")
        except ServiceError:
            raise
        except Exception as error:
            raise ServiceError(f"{stage}_failed") from error
        meta_bytes = json.dumps(meta).encode()
        self.store.put(motion_id, meta_bytes, keys)
        package = package_key(root)
        if package is not None:  # a dev package root without character.json keeps it in memory only
            self.tried.put(package, motion_id, meta_bytes, keys)
        return {"id": motion_id, "meta_sha256": hashlib.sha256(meta_bytes).hexdigest(),
                "keys_sha256": hashlib.sha256(keys).hexdigest(), "rig_sha256": retarget.rig_sha256, "length_s": length}

    def _perform(self, prompt, seconds, generation, trace_id, began, texts):
        stage = "retarget"
        try:
            url = self.service_url
            if url is None:
                raise ServiceError("no_service")
            token = self.settings.token()
            self._ensure(self._generate_timeout(began, self.perform_budget))
            retarget = self._retarget_for(Path(self.package_root()), url, token)
            self._in_time(began, self.perform_budget)
            stage = "generate"
            caps = self.client.capabilities(url) if hasattr(self.client, "capabilities") else {}
            constraints = None
            if caps.get("keyframes") is True and hasattr(retarget, "stand_keyframe"):
                kfs = [kf for kf in (retarget.stand_keyframe(0.0), retarget.stand_keyframe(float(seconds)))
                       if kf is not None]
                if kfs:
                    constraints = {"keyframes": kfs}
            gen_params = inspect.signature(self.client.generate).parameters
            accepts_seed = "seed" in gen_params or any(p.kind == inspect.Parameter.VAR_KEYWORD for p in gen_params.values())
            accepts_constraints = ("constraints" in gen_params
                                   or any(p.kind == inspect.Parameter.VAR_KEYWORD for p in gen_params.values()))
            kwargs = {"constraints": constraints} if constraints is not None and accepts_constraints else {}
            attempt = 0
            while True:
                stage = "generate"
                called = self.clock()
                call_kwargs = dict(kwargs)
                if attempt > 0:
                    call_kwargs["seed"] = secrets.randbelow(2**31 - 1)
                npz = self.client.generate(url, token, prompt, seconds,
                                           timeout=self._generate_timeout(began, self.perform_budget), **call_kwargs)
                generated = self.clock()
                self._in_time(began, self.perform_budget)
                stage = "retarget"
                motion_id = "gm-" + secrets.token_hex(8)
                meta, keys, _ = retarget.clip(npz, motion_id)
                retargeted = self.clock()
                self._in_time(began, self.perform_budget)
                length = meta.get("length")
                if not _number(length) or not catalog.MIN_LENGTH <= length <= catalog.MAX_LENGTH:
                    raise ServiceError("retarget_failed")
                quality = meta["curve_provenance"]["quality"]
                toe_min = quality["toe_min_cm"]
                if "target_toe_min_cm" in quality:
                    toe_min = min(toe_min, quality["target_toe_min_cm"])
                failures = [("travel", quality["removed_travel_m"] > MAX_TRAVEL_M),
                            ("floor", toe_min < MIN_TOE_CM)]
                if "pelvis_min_m" in quality:
                    failures.append(("pelvis", quality["pelvis_min_m"] < MIN_PELVIS_M and not _LOW_POSE_RE.search(prompt)))
                checks = [name for name, failed in failures if failed]
                if not checks:
                    break
                if attempt == 0 and accepts_seed and (began + self.perform_budget - self.clock()) > RETARGET_RESERVE + 0.5:
                    attempt += 1
                    continue
                attrs = {"reason": "quality", "checks": checks, "removed_travel_m": quality["removed_travel_m"],
                         "toe_min_cm": quality["toe_min_cm"], "total_ms": ms_between(began, self.clock())}
                if "target_toe_min_cm" in quality:
                    attrs["target_toe_min_cm"] = quality["target_toe_min_cm"]
                if "pelvis_min_m" in quality:
                    attrs["pelvis_min_m"] = quality["pelvis_min_m"]
                self.trace("motion.fallback", trace_id, attrs=attrs, texts=texts)
                return
            meta_bytes = json.dumps(meta).encode()
            spec = {"behavior_id": f"b-{motion_id}", "type": "perform", "target": None,
                    "trigger": {"source": "agent", "event": None}, "display_session": None, "turn_id": None,
                    "turn_generation": generation, "priority": PRIORITY,
                    "expires_at_ms": int((time.time() + length + HOST_WAIT) * 1000), "intensity": 1.0,
                    "channels": ["full_body"], "exit": [], "trace_id": trace_id,
                    "motion": {"id": motion_id, "meta_sha256": hashlib.sha256(meta_bytes).hexdigest(),
                               "keys_sha256": hashlib.sha256(keys).hexdigest(),
                               "rig_sha256": retarget.rig_sha256, "length_s": length}}
            self.store.put(motion_id, meta_bytes, keys)
            # an offer that raises may have published already: its files stay until the store evicts them
            admitted, refused = self.offer(spec)  # stale when the turn moved while it generated
            if not admitted:
                self.store.delete(motion_id)
        except Exception as error:  # the pack's gesture stands in for any failure
            reason = error.reason if isinstance(error, ServiceError) else f"{stage}_failed"
            self.trace("motion.fallback", trace_id, attrs={"reason": reason, "total_ms": ms_between(began, self.clock())},
                       texts=texts)
            return
        if not admitted:
            self.trace("motion.fallback", trace_id, attrs={"reason": refused, "total_ms": ms_between(began, self.clock())},
                       texts=texts)
            return
        pub_attrs = {"motion_id": motion_id, "behavior_id": spec["behavior_id"],
                     "generate_ms": ms_between(called, generated), "retarget_ms": ms_between(generated, retargeted),
                     "total_ms": ms_between(began, self.clock())}
        if attempt > 0:
            pub_attrs["retried"] = True
        self.trace("motion.published", trace_id, attrs=pub_attrs, texts=texts)

    def _generate(self, body, began):
        stage, trace_id, checked = "retarget", request_trace(body["request_id"]), {}
        try:
            self._in_time(began, self.request_budget)
            url = self.service_url
            if url is None:
                raise ServiceError("no_service")
            token = self.settings.token()
            self._ensure(self._generate_timeout(began, self.request_budget))
            retarget = self._retarget_for(Path(self.package_root()), url, token)
            prompt, constraints = build(body["kind"], body["seconds"], body["geometry"], retarget.to_kimodo)
            stage = "generate"
            called = self.clock()
            npz = self.client.generate(url, token, prompt, body["seconds"], constraints=constraints,
                                       timeout=self._generate_timeout(began, self.request_budget))
            generated = self.clock()
            self._in_time(began, self.request_budget)
            headed = body["kind"] in HEADED
            problems = heading_problems(body["kind"], body["seconds"], constraints, retarget.heading(npz)) if headed else []
            checked = {"retried": False, "problems": problems} if headed else {}
            # Once, with the service's own seed, when the budget left fits another generate as slow as this one.
            if problems and self.request_budget - (self.clock() - began) - RETARGET_RESERVE >= 1.2 * (generated - called):
                checked["retried"] = True
                npz = self.client.generate(url, token, prompt, body["seconds"], constraints=constraints,
                                           timeout=self._generate_timeout(began, self.request_budget))
                generated = self.clock()
                self._in_time(began, self.request_budget)
                problems = heading_problems(body["kind"], body["seconds"], constraints, retarget.heading(npz))
                # The trace keeps the first try's problems when the second passes.
                checked["problems"] = problems or checked["problems"]
            if problems:
                raise ServiceError("off_heading")
            stage = "retarget"
            motion_id = "gm-" + secrets.token_hex(8)
            meta, keys, tracks = retarget.clip(npz, motion_id, body["kind"], geometry=body["geometry"])
            retargeted = self.clock()
            self._in_time(began, self.request_budget)
            length = meta.get("length")
            if not _number(length) or not catalog.MIN_LENGTH <= length <= catalog.MAX_LENGTH:
                raise ServiceError("retarget_failed")
            meta_bytes, tracks_bytes = json.dumps(meta).encode(), json.dumps(tracks).encode()
            self.store.put(motion_id, meta_bytes, keys, tracks_bytes)
            self._answer(body, {"ok": True, "motion": {
                "id": motion_id, "meta_sha256": hashlib.sha256(meta_bytes).hexdigest(),
                "keys_sha256": hashlib.sha256(keys).hexdigest(), "rig_sha256": retarget.rig_sha256,
                "length_s": length, "tracks_sha256": hashlib.sha256(tracks_bytes).hexdigest()}})
        except Exception as error:  # the host plays the pack's clips for any failure
            reason = error.reason if isinstance(error, ServiceError) else f"{stage}_failed"
            self._answer(body, {"ok": False, "reason": EVENT_REASONS.get(reason, "failed")})
            self.trace("motion.fallback", trace_id,
                       attrs={"reason": reason, **checked, "total_ms": ms_between(began, self.clock())})
            return
        self.trace("motion.published", trace_id,
                   attrs={"motion_id": motion_id, "behavior_id": body["behavior_id"], **checked,
                          "generate_ms": ms_between(called, generated), "retarget_ms": ms_between(generated, retargeted),
                          "total_ms": ms_between(began, self.clock())})


# The last generated motions in memory, for GET /motions/<id>/meta, /keys and /tracks.
KEPT = 16
CHARACTER_ID = re.compile(r"[a-z0-9_]{1,64}")


def package_key(root):
    """(character id, SHA-256 of character.json) of the package at root, or None when it is unreadable."""
    try:
        raw = (Path(root) / "character.json").read_bytes()
        character = json.loads(raw)["id"]
    except (OSError, ValueError, KeyError, TypeError):
        return None
    if not isinstance(character, str) or not CHARACTER_ID.fullmatch(character):
        return None
    return character, hashlib.sha256(raw).hexdigest()


class TriedStore:
    """The user's tried motions on disk: root/<character id>/<character.json sha256>/<motion id>/{meta.json, keys.bin},
    index.json listing the last `kept` of that package version, oldest first. Another version sees none of them."""

    def __init__(self, root, kept=KEPT):
        self.root, self.kept = Path(root), kept
        self._lock = threading.Lock()

    def _dir(self, package):
        return self.root / package[0] / package[1]

    def _index(self, folder):
        try:
            return fsutil.read_json(folder / "index.json")
        except (OSError, ValueError):
            return []

    def put(self, package, motion_id, meta_bytes, keys_bytes):
        folder = self._dir(package)
        with self._lock:
            clip = folder / motion_id
            clip.mkdir(parents=True, exist_ok=True)
            (clip / "meta.json").write_bytes(meta_bytes)
            (clip / "keys.bin").write_bytes(keys_bytes)
            index = self._index(folder) + [{"id": motion_id, "created": time.time()}]
            dropped, index = index[:-self.kept], index[-self.kept:]
            fsutil.atomic_write_json(folder / "index.json", index)
            for row in dropped:
                shutil.rmtree(folder / row["id"], ignore_errors=True)

    def get(self, package, motion_id):
        """(meta_bytes, keys_bytes, None, created) as MotionStore.get, or None."""
        folder = self._dir(package)
        with self._lock:
            row = next((r for r in self._index(folder) if r["id"] == motion_id), None)
            if row is None:
                return None
            try:
                return (folder / motion_id / "meta.json").read_bytes(), (folder / motion_id / "keys.bin").read_bytes(), \
                    None, row["created"]
            except OSError:
                return None


class MotionStore:
    def __init__(self, kept=KEPT):
        self.kept = kept
        self._motions = OrderedDict()  # id -> (meta_bytes, keys_bytes, tracks_bytes, created), oldest first
        self._lock = threading.Lock()

    def put(self, motion_id, meta_bytes, keys_bytes, tracks_bytes=None):
        """tracks_bytes: None for a perform."""
        with self._lock:
            self._motions[motion_id] = (meta_bytes, keys_bytes, tracks_bytes, time.time())
            while len(self._motions) > self.kept:
                self._motions.popitem(last=False)

    def get(self, motion_id):
        """(meta_bytes, keys_bytes, tracks_bytes, created), or None for an unknown or dropped id."""
        with self._lock:
            return self._motions.get(motion_id)

    def delete(self, motion_id):
        """Drop a stored motion (e.g. after offer refusal)."""
        with self._lock:
            self._motions.pop(motion_id, None)


# A host's motion request {kind, seconds, geometry} as the Kimodo prompt and constraints of POST /v1/generate.
#
# Geometry is in the rig root frame (Unity left-handed, metres, +z her forward, +x her right hand, yaw degrees toward
# +x). to_kimodo maps a point [x, y, z] to Kimodo metres and a yaw in degrees to Kimodo degrees (positive toward her
# left); the service takes radians.
#
# sit_loop and sit_exit are asked with the seat as origin: Kimodo moves frame 0's root to x=z=0, so their t=0 Hips sit at
# [0, seat height, 0] and sit_exit's root ends at the actor root, minus the seat in Kimodo. The retarget puts them back
# on the seat.
REQUEST_ID = re.compile(r"mr-[0-9a-f]{16}")
KEYS = {"request_id", "behavior_id", "kind", "seconds", "geometry"}
SECONDS = (1, 10)
BEHAVIOR_ID_MAX = 64  # bytes
GEOMETRY = {"turn": {"yaw"}, "walk": {"to", "end_yaw"}, "window_loop": {"hips"}, "sit_enter": {"seat"},
            "sit_loop": {"seat"}, "sit_exit": {"seat"}, "lean": {"hand", "grip"}}
SIDESTEP_MAX = 1.5  # m: longer walks turn, walk and turn back
SLIGHT_TURN = 45  # degrees
WINDOW_HIPS_Y = 1.10  # m in Kimodo: the feet hang 8-13 cm off its ground
SEAT_AT = 2.5  # s: sit_enter has the hips on the seat by then


def _number(value):
    # an int never goes through float: one past its range would raise
    return isinstance(value, int) and not isinstance(value, bool) or isinstance(value, float) and math.isfinite(value)


def _point(value, size):
    return isinstance(value, list) and len(value) == size and all(_number(v) for v in value)


def _geometry(kind, geometry):
    if not isinstance(geometry, dict) or set(geometry) != GEOMETRY[kind]:
        return False
    if kind == "turn":
        return _number(geometry["yaw"]) and abs(geometry["yaw"]) <= 180
    if kind == "walk":
        return _point(geometry["to"], 2) and _number(geometry["end_yaw"]) and abs(geometry["end_yaw"]) <= 180
    if kind == "lean":
        return geometry["hand"] in ("left", "right") and _point(geometry["grip"], 3)
    return _point(next(iter(geometry.values())), 3)


def check(body):
    """Problems with a POST /motions/generate body, [] when it follows the contract."""
    if not isinstance(body, dict) or set(body) != KEYS:
        return [f"the body is exactly {sorted(KEYS)}"]
    problems = []
    if not isinstance(body["request_id"], str) or not REQUEST_ID.fullmatch(body["request_id"]):
        problems.append("request_id is mr- and 16 lowercase hex characters")
    behavior_id = body["behavior_id"]
    if not isinstance(behavior_id, str) or not behavior_id or len(behavior_id.encode()) > BEHAVIOR_ID_MAX:
        problems.append(f"behavior_id is a string of 1-{BEHAVIOR_ID_MAX} bytes")
    if not _number(body["seconds"]) or not SECONDS[0] <= body["seconds"] <= SECONDS[1]:
        problems.append(f"seconds is a number in {SECONDS[0]}-{SECONDS[1]}")
    if body["kind"] not in GEOMETRY:
        problems.append(f"kind is one of {tuple(GEOMETRY)}")
    elif not _geometry(body["kind"], body["geometry"]):
        problems.append(f"{body['kind']} geometry is {sorted(GEOMETRY[body['kind']])} within its limits")
    return problems


TRY_KEYS = {"prompt", "seconds"}
PROMPT_MAX = 300  # characters: the motion service's MAX_PROMPT
TRY_SECONDS = 4.0  # s when a try names none


def check_try(body):
    """Problems with a POST /motions/try body {prompt, seconds?}, [] when it follows the contract."""
    if not isinstance(body, dict) or "prompt" not in body or set(body) - TRY_KEYS:
        return ["the body is {prompt, seconds?}"]
    problems = []
    prompt = body["prompt"]
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > PROMPT_MAX:
        problems.append(f"prompt is a string of 1-{PROMPT_MAX} characters, not only spaces")
    if "seconds" in body and (not _number(body["seconds"]) or not SECONDS[0] <= body["seconds"] <= SECONDS[1]):
        problems.append(f"seconds is a number in {SECONDS[0]}-{SECONDS[1]}")
    return problems


def _root(t, x=0, z=0, yaw=0):
    return {"t": t, "x": x, "z": z, "yaw": yaw}


def _side(value):
    """Her side of a Kimodo x or yaw: positive is her left."""
    return "left" if value > 0 else "right"


def _hips(times, pos):
    return [{"joint": "Hips", "t": t, "pos": pos} for t in times]


def _norm_deg(deg):
    d = ((deg + 180) % 360) - 180
    return 180.0 if d == -180.0 and deg > 0 else d


def _angle_diff(a, b):
    return ((a - b + 180) % 360) - 180


def build(kind, seconds, geometry, to_kimodo):
    """(prompt, constraints) for one checked request."""
    T = seconds
    if kind == "turn":
        yaw = math.radians(to_kimodo(geometry["yaw"]))
        how = "turns slightly" if abs(geometry["yaw"]) <= SLIGHT_TURN else "turns around"
        return (f"a person {how} to their {_side(yaw)}",
                {"root": [_root(0), _root(0.8 * T, yaw=yaw), _root(T, yaw=yaw)]})
    if kind == "walk":
        x, z = geometry["to"]
        _, _, end_z = end = to_kimodo([x, 0, z])
        end_yaw = math.radians(_norm_deg(to_kimodo(geometry["end_yaw"])))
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
        x, _, z = to_kimodo(geometry["hips"])
        return ("a person sits on the edge of a high table, swinging their legs",
                {"effectors": _hips((0, T / 3, 2 * T / 3, T), [x, WINDOW_HIPS_Y, z])})
    if kind == "lean":
        hand = "RightHand" if geometry["hand"] == "right" else "LeftHand"
        grip = to_kimodo(geometry["grip"])
        frames_limit = max(0, round(T * 30) - 1)
        seen_frames, times = set(), []
        for t in [float(t) for t in range(1, math.ceil(T))] + [T]:
            f = min(round(t * 30), frames_limit)
            if f not in seen_frames:
                seen_frames.add(f)
                times.append(t)
        return (f"a person leans against a wall with their {geometry['hand']} hand",
                {"root": [_root(0)], "effectors": [{"joint": hand, "t": t, "pos": grip} for t in times]})
    seat = to_kimodo(geometry["seat"])
    if kind == "sit_enter":
        return "a person sits down on a stool", {"root": [_root(0)], "effectors": _hips((min(SEAT_AT, T),), seat)}
    on_seat = [0, seat[1], 0]
    if kind == "sit_loop":
        return "a person sits on a stool, shifting slightly", {"effectors": _hips((0, T / 3, 2 * T / 3, T), on_seat)}
    return ("a person stands up from a stool",
            {"root": [_root(T, -seat[0], -seat[2])], "effectors": _hips((0,), on_seat)})


HEADED = ("walk", "turn")  # the kinds heading_problems checks


def heading_problems(kind, seconds, constraints, heading, fps=30):
    """What is wrong with a generated walk's or turn's heading (degrees per frame from frame 0, positive to her left)
    against the yaw of its constraints' root keys; [] when it passes or kind is not in HEADED."""
    if kind not in HEADED or not heading:
        return []
    keys = sorted(constraints["root"], key=lambda k: k["t"])
    plan = [(k["t"], math.degrees(k["yaw"])) for k in keys]
    end_yaw, peak, problems = plan[-1][1], max(abs(h) for h in heading), []
    if kind == "walk":
        for t, yaw in plan:
            at = heading[min(round(t * fps), len(heading) - 1)]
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
