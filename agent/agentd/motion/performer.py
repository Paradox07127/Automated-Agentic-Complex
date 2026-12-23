"""A reply's [motion:...] marker as a C1 `perform` behavior: the character's game action when the text names one
(motion.catalog), else her library's motion of the same prompt key, else generate, retarget for the current character,
store, keep in her library and offer it to Spatial. Late, failed
or refused, nothing is published: the line's clause_intent already drives the pack's gesture.

A host's POST /motions/generate runs in a slot of its own and always answers with one C1 `motion` event."""
from collections import OrderedDict
from functools import cached_property
import collections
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
from brain.egress import redact
from infra import plugins, service_ensure
from infra.platform import new_group_options, plain_text
from infra.localtime import ms_between
from motion import catalog, stage as stages
from motion.provider import HttpMotionProvider, ServiceError
from character.director import ONE_SHOT_WAIT
from observation.spatial import POLL  # still() is asked as often as Spatial's ticks would ask it
from traces.trace_store import new_trace_id

LOG = logging.getLogger(__name__)
PERFORM_BUDGET = 4.0  # s from a reply's marker to the publish; the clause's authored gesture plays meanwhile
REQUEST_BUDGET = 2.5  # s: the host plays the pack's clip once a requested motion is this late
RETARGET_RESERVE = 0.3  # s kept for retarget and store after generate: a 3 m walk's retarget takes ~0.2 s
MIN_TOE_CM = -3.0  # a perform whose source toes sink deeper than this below Kimodo's ground: not published
MIN_PELVIS_M = 0.45  # a walk, turn or lean whose target pelvis drops below this is collapsed/fallen: not published
LOW_END = 0.85  # of her standing pelvis height: a perform that ends lower gets RISE after it, since nothing else stands her up
RISE = ("A person stands up straight.", 2.0)
TRIES = 3  # generates of one perform at most, the budget allowing
# deg per frame: 1800°/s at 30 fps, faster than any bone turns in the game's own clips; a motion past it twitches
MAX_SKIN_STEP_DEG = 60.0
PRIORITY = 1
HOST_WAIT = 6.0  # s an offered library row's files stay: the host waits up to 5 s for them before it plays
RECEIPT_WAIT = 1.0  # s the user's play of a library motion waits for the renderer's first receipt of it
TRY_BUDGET = 30.0  # s for a try's generate: the motion service's own timeout
WARM_EVERY = 60.0  # s between two warms; the service keeps its text encoder 15 idle minutes by default
WARM_ENSURE = 30.0  # s a warm waits for the service to start
WARM_TIMEOUT = 5.0  # s for POST /v1/warm, which answers before the encoder loads
TRIED_DIR = "motion-tried"
MOTION_TOOL_SCRIPT = Path(__file__).resolve().parents[1] / "motion_tool.py"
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

MOVES = ("left", "right", "center", "closer", "farther", "back")
MOVE_TOOL = {"name": "avatar_move", "description":
    "Walk to another place on the user's screen and stay there: left or right side, center (front middle), closer to the "
    "user, farther away, or back (far behind). Use it when you are to be somewhere else on the screen. To act out a way of "
    "walking, write the [motion:...] marker instead, and never use both for the same move in one reply. A [motion:...] marker "
    "in the same reply plays when you get there. It may be refused (already_there: you stand there or cannot go nearer, no_stage, busy, typing, stage and so on); accepted only means it was sent, so do not describe it as done when refused.",
    "input_schema": {"type": "object", "properties": {
        "where": {"type": "string", "enum": list(MOVES), "description": "Left and right are the user's, as seen on the screen."},
        "reason": {"type": "string", "minLength": 1, "maxLength": 200,
                   "description": "Short note on why, for the log; not spoken."}},
        "required": ["where", "reason"], "additionalProperties": False}}
MOVE_LIFETIME = 60.0  # s a walk of avatar_move lasts at most


def request_trace(request_id):
    """The trace_id of a geometry request's steps: a stable UUID, since trace events refuse other ids."""
    return str(uuid.uuid5(uuid.NAMESPACE_URL, "agentic-complex-motion-request:" + request_id))


def live_retarget(package, cache_dir):
    """LiveRetarget from the app's runtime/content when it is there, else the dev checkout's agentic_complex_build."""
    from motion_tool import content_module
    return content_module("live_motion").LiveRetarget(package, cache_dir)


class Performer:
    def __init__(self, settings, publish, package, cache_dir, *, offer,
                 trace=lambda kind, trace_id, **fields: None, client: HttpMotionProvider | None = None, store=None, retarget=live_retarget,
                 clock=time.monotonic, perform_budget=PERFORM_BUDGET, request_budget=REQUEST_BUDGET,
                 service_url=None, ensurer=None, stage=lambda: None, generation=None):
        """settings: MotionSettings; publish(event, data): the /events publish, for `motion` answers; offer(spec) ->
        (admitted, reason): Spatial.offer, which sends each perform behavior; package() -> the current character's
        installed Package; trace(kind, trace_id, attrs=...): the trace step sink;
        retarget(package, cache_dir) -> a LiveRetarget; service_url: --motion-url, None when the service is off;
        ensurer: the ServiceEnsurer that starts the service before each use, or None; stage() -> motion.stage's stage she
        stands on, None while the renderer reports none, which keeps her motions in place; generation() -> the current
        turn_generation, which a motion of another turn is not made for, or None, which leaves that to offer."""
        self.stage, self.generation = stage, generation
        self.settings, self.publish, self.package, self.cache_dir = settings, publish, package, cache_dir
        self.service_url, self.ensurer = service_url, ensurer
        self.offer = offer
        self.trace, self.clock = trace, clock
        self.perform_budget, self.request_budget = perform_budget, request_budget
        if client is not None:
            self.client = client
        self.store = store or MotionStore()
        self.tried = TriedStore(Path(cache_dir).parent / TRIED_DIR, clock)  # beside motion-cache in agentd's state dir
        self._ran = set()  # motion ids the renderer ran before _perform put their library row
        self._retarget = retarget
        self._retargets = {}  # (Package.key, service URL) -> its LiveRetarget, fed that service's skeleton; the last one only
        self._catalog = (None, {}, [])  # (Package.key, its game gestures as catalog.load, motions() of it)
        self._pending = None  # the next motion to run: (parts, generation, trace_id, began, trace texts, asked)
        self._busy = False  # the worker thread runs
        self._acting = False  # it makes an act the user asked for
        self._varying = False  # a library variant is generated in the background
        self._recent = collections.deque(maxlen=RECENT)  # the last remembered markers' prompts, oldest first
        self._requests = {}  # behavior_id -> its waiting geometry job (request, began), oldest first
        self._requesting = False  # the geometry worker thread runs
        self._warmed = None  # clock() of the last warm
        self._cleared = 0  # clear_library calls: a motion begun before one puts no library row
        self._lock = threading.Lock()
        self._fit_lock = threading.Lock()  # the worker and prewarm both build LiveRetargets; a fit takes ~10 s
        self._sending = 0  # generate calls at the service other than a library variant's
        self._background = False  # a library variant's generate call is at the service
        self._service = threading.Condition(self._lock)  # notified when any of _busy, _requesting and the two above changes

    @cached_property
    def client(self):
        return HttpMotionProvider()

    def start(self, parts, generation, trace_id, remember=True, asked=False):
        """parts: a marker's [(prompt, seconds)], done in a row as one motion. Publishes the character's game gesture whose
        phrase a single part's prompt is at once, else her library's motion of the parts' key; any other motion runs on the
        worker thread, one at a time, a newer one replacing one still waiting.
        remember False (「这一轮不记」): its traces leave the prompt out and the library keeps nothing of it.
        asked: the user began the turn, which its spec tells Spatial."""
        prompt = written(parts)
        texts = {"prompt": prompt} if remember else {}
        if remember:
            self._recent.append(prompt)
        hit = catalog.named(*parts[0], self._gestures()) if len(parts) == 1 else None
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
        """The game driver's start: publishes the character's game gesture whose phrase the first part's prompt is; any other
        prompt is dropped. Returns _play's (behavior_id, reason), or None for a dropped prompt."""
        prompt, seconds = parts[0]
        hit = catalog.named(prompt, seconds, self._gestures())
        if hit is not None:
            return self._play(*hit, seconds, generation, trace_id, {"prompt": prompt} if remember else {}, asked=asked)

    def phrases(self):
        """The phrases gesture() plays for the current character, in table order."""
        return catalog.phrases(self._gestures())

    def _catalogued(self):
        """(gestures, motions) of the current character's catalog.playable, read again only when her Package.key
        changes; ({}, []) without a loadable package, which leaves every motion to generation."""
        package = self._current()
        if package is None:
            return {}, []
        with self._lock:
            if self._catalog[0] != package.key:
                playable = catalog.playable(package.root)
                self._catalog = (package.key, catalog.gestures(playable), [
                    {"id": row["id"], "name": row.get("name"), "description": row.get("description"),
                     "section": row["section"], "tags": row.get("tags") or [], "length_s": length}
                    for row, length in playable])
            return self._catalog[1:]

    def _gestures(self):
        """The current character's game gestures as catalog.load reads them; {} without a loadable package."""
        return self._catalogued()[0]

    def motions(self):
        """avatar_motions_list's rows of the current character, [{id, name, description, section, tags, length_s}] of
        catalog.playable; [] without a loadable package."""
        return self._catalogued()[1]

    def play_action(self, action_id, *, generation, trace_id, trace_turn_id=None, trace_epoch=None, group="tool",
                    asked=False):
        """avatar_motion: offers the motions() row action_id at its own length, never generated. Returns
        {accepted, behavior_id, length_s}, or {accepted: False, reason}: unknown_action or Spatial.offer's refusal.
        trace_turn_id, trace_epoch: the turn that records its behavior.dispatched, as Spatial.request_facing takes them.
        group: motion.matched's group, the caller that asked. asked: as start takes it."""
        row = next((r for r in self.motions() if r["id"] == action_id), None)
        if row is None:
            return {"accepted": False, "reason": "unknown_action"}
        linkage = {"trace_turn_id": trace_turn_id, "trace_epoch": trace_epoch} if trace_turn_id else {}
        behavior_id, reason = self._play(action_id, group, row["length_s"], row["length_s"], generation, trace_id, {},
                                         linkage, asked)
        if behavior_id is None:
            return {"accepted": False, "reason": reason}
        return {"accepted": True, "behavior_id": behavior_id, "length_s": row["length_s"]}

    def _play(self, action_id, group, length_s, seconds, generation, trace_id, texts, linkage=None, asked=False):
        """(behavior_id, None) of the perform Spatial admitted, else (None, its reason)."""
        spec = _perform_spec("b-ga-" + secrets.token_hex(8), "action", {"id": action_id, "length_s": length_s},
                             generation, trace_id, linkage=linkage, asked=asked)

        def receipt(phase, reason):  # an offer that waited for her body may be refused once it may go out
            if phase == "rejected":
                self.trace("motion.fallback", trace_id, attrs={"reason": reason}, texts=texts)
        spec["receipt"] = receipt
        admitted, reason = self.offer(spec)
        if not admitted:
            self.trace("motion.fallback", trace_id, attrs={"reason": reason}, texts=texts)
            return None, reason
        attrs = {"action_id": action_id, "group": group, "length_s": length_s, "seconds": seconds}
        if "prompt" not in texts:  # avatar_motion and an unremembered turn have no marker words to keep
            attrs["prompt"] = None
        self.trace("motion.matched", trace_id, attrs=attrs, texts=texts)
        return spec["behavior_id"], None

    def _reuse(self, parts, generation, trace_id, texts, asked):
        """Offers the library's motion of the parts' key, topping the key up to VARIANTS in the background; False
        when the library has none and the parts go to generation."""
        began = self.clock()
        package = self._current()
        chosen = None if package is None else self.tried.choose((package.id, package.version), library_key(parts),
                                                                    self.fits)
        if chosen is None:
            return False
        row, variants = chosen
        spec = _perform_spec("b-ml-" + secrets.token_hex(8), "motion", _library_motion(package, row), generation, trace_id,
                             asked=asked)
        if "prompt" in texts:
            spec["receipt"] = self._count((package.id, package.version), row["id"])
        spec["fits"] = lambda: self.fits(row.get("path"))
        self.tried.offered(row["id"])
        admitted, refused = self.offer(spec)
        if not admitted:
            self.trace("motion.fallback", trace_id, attrs={"reason": refused, "cached": True,
                                                           "total_ms": ms_between(began, self.clock())}, texts=texts)
            return True
        self.trace("motion.published", trace_id, attrs={"motion_id": row["id"], "behavior_id": spec["behavior_id"],
                                                        "cached": True, "total_ms": ms_between(began, self.clock())},
                   texts=texts)
        if variants < VARIANTS and "prompt" in texts:
            self._vary(parts)
        return True

    def fits(self, path):
        """Whether a motion with that path (None: it stays in place) keeps to the stage from where she stands."""
        if path is None:
            return True
        stage = self.stage()
        return stage is not None and stages.fits(stage, path)

    def _count(self, library, motion_id):
        """A library motion's perform spec's receipt: its row's play counts once the renderer runs it; a run before
        _perform has put the row waits in _ran."""
        def receipt(phase, reason):
            if phase == "running":
                with self._lock:
                    if self.tried.played(library, motion_id)[0] is None:
                        self._ran.add(motion_id)
        return receipt

    def _vary(self, parts):
        """One more library motion of parts on a thread of its own, never played: only while the plug-in is on, the
        service has a URL and last answered ready, and no other motion generates."""
        ready = self.ensurer is None or self.ensurer.wait_ready(0)
        with self._lock:
            if not ready or self._busy or self._varying or self.service_url is None \
                    or not plugins.on("motion_generation"):
                return
            self._varying = True
        threading.Thread(target=self._variant, args=(parts,), name="motion-variant", daemon=True).start()

    def _variant(self, parts):
        try:
            self._library_variant(parts, "chat", lambda: plugins.on("motion_generation"))
        except Exception as error:  # the key's next reuse asks again
            LOG.info("motion variant failed: %s", error.reason if isinstance(error, ServiceError) else repr(error))
        finally:
            with self._lock:
                self._varying = False

    def _library_variant(self, parts, source, wanted):
        """One motion of parts with a new seed, checked as a perform is and put in her library with source, never
        played; its id. ServiceError quality for one that fails the checks, reset for one a reset cleared the library
        under, dropped once wanted(), asked before each generate, answers False."""
        cleared, url, token = self._cleared, self.service_url, self.settings.token()
        package = self.package()
        retarget, model = self._retarget_for(package, url, token)
        motion_id, meta, keys, tracks, length, checks, _ = self._made(
            parts, retarget, model, lambda sent, seed, constraints: self._background_generate(wanted, lambda: self.client.generate(
                url, token, sent, seed=seed, constraints=constraints, timeout=TRY_BUDGET, **self.settings.parameters)),
            lambda: TRY_BUDGET)
        if checks:
            raise ServiceError("quality")
        if not self._put_row(cleared, package, motion_id, json.dumps(meta).encode(), keys, tracks, prompt=written(parts),
                             key=library_key(parts), source=source, length_s=length, checks=[]):
            raise ServiceError("reset")
        return motion_id

    def _made(self, parts, retarget, model, generate, left):
        """parts generated and retargeted until it passes, at most TRIES times and only while left() seconds allow another:
        (motion_id, meta, keys, tracks, length, checks, attempts), the last one's when none passed. generate(parts, seed,
        constraints) -> npz. A motion that leaves the stage is asked for again along its own way laid on it, one
        point a second, one that ends low with RISE after it, any other with a new seed."""
        sent, seed, constraints = asked(parts), secrets.randbelow(2**31 - 1), None
        for attempt in range(1, TRIES + 1):
            began = self.clock()
            motion_id, meta, keys, tracks, length = _retargeted(retarget, generate(sent, seed, constraints), model)
            took = self.clock() - began
            quality, stage = meta["curve_provenance"]["quality"], self.stage()
            checks = _failed_checks(quality, "perform")
            if tracks is not None and (stage is None or not stages.fits(stage, tracks["path"])):
                checks.append("stage")
            if quality["pelvis_end"] < LOW_END:
                checks.append("low_end")
            made = motion_id, meta, keys, tracks, length, checks, attempt
            if not checks or left() < 1.2 * took:
                return made
            if "stage" in checks:
                if constraints is not None:
                    seed = secrets.randbelow(2**31 - 1)
                    continue
                way = None if stage is None else stages.way_for(stage, tracks["path"], " ".join(p for p, _ in sent))
                if way is None:
                    return made
                total = sum(s for _, s in sent)
                constraints = {"root": [_root(0)]}
                for t in [*range(1, math.ceil(total)), total]:
                    x, _, z = retarget.to_soma([way[k := round(t / total * (len(way) - 1))][0], 0.0, way[k][1]])
                    constraints["root"].append({"t": t, "x": x, "z": z})
            elif "low_end" in checks and RISE not in sent and sum(s for _, s in sent) + RISE[1] <= catalog.MAX_LENGTH \
                    and len(sent) < self.client.capabilities(self.service_url).get("segments", 1):
                sent = [*sent, RISE]
            else:
                seed = secrets.randbelow(2**31 - 1)
        return made

    def _background_generate(self, wanted, call):
        """call() once no perform, host request or other generate is under way, waiting at most TRY_BUDGET (ServiceError
        busy), and while wanted() (ServiceError dropped): the service runs one generate at a time and admits one more, so
        a variant sent first would delay them or take the slot one of them needs."""
        with self._service:
            if not self._service.wait_for(lambda: not (self._busy or self._requesting or self._sending), TRY_BUDGET):
                raise ServiceError("busy")
            self._background = True
        try:
            if not wanted():
                raise ServiceError("dropped")
            return call()
        finally:
            with self._service:
                self._background = False
                self._service.notify_all()

    def _foreground_generate(self, timeout, call):
        """call(timeout()) once no library variant's generate is at the service, waiting at most timeout(): the service
        would only run it after the variant anyway, and two such calls then never meet a variant's in its two slots."""
        with self._service:
            self._service.wait_for(lambda: not self._background, timeout())
            self._sending += 1
        try:
            return call(timeout())
        finally:
            with self._service:
                self._sending -= 1
                self._service.notify_all()

    def _keep(self, cleared, motion_id, meta_bytes, keys_bytes, tracks):
        """store.put of a motion begun when _cleared was cleared; ServiceError reset, putting nothing, once clear_library
        ran since."""
        with self._lock:
            if self._cleared != cleared:
                raise ServiceError("reset")
            self.store.put(motion_id, meta_bytes, keys_bytes, _document(tracks))

    def _put_row(self, cleared, package, motion_id, meta_bytes, keys_bytes, tracks, **row):
        """tried.put of a motion begun when _cleared was cleared; False, putting nothing, once clear_library ran since."""
        with self._lock:
            if self._cleared != cleared:
                return False
            self.tried.put((package.id, package.version), motion_id, meta_bytes, keys_bytes, tracks, **row)
            return True

    def clear_library(self):
        """POST /reset: her library of every character and the motions kept in memory gone; the motion waiting for the
        worker is dropped, and one generating now is neither kept nor published."""
        with self._lock:
            self._cleared += 1
            self._pending = None
            self.store.clear()
            self._ran.clear()
            self._recent.clear()
            self.tried.clear()

    def generating(self):
        """Whether the worker thread or a library variant generates."""
        with self._lock:
            return self._busy or self._varying

    def generate_variant(self, prompt, seconds, source, done, still):
        """One library motion of prompt with source on a thread of its own, the service started first, never played;
        False, starting nothing, while anything else generates. done(motion_id, reason, ms) once it ends: the stored
        id and None, or None and why it failed; ms from the start. still() -> False while the service starts or once
        it is up ends it there with done(None, "dropped", ms)."""
        with self._lock:
            if self._busy or self._varying:
                return False
            self._varying = True
        threading.Thread(target=self._sourced_variant, args=(prompt, seconds, source, done, still),
                         name="motion-variant", daemon=True).start()
        return True

    def _sourced_variant(self, prompt, seconds, source, done, still):
        began, motion_id, reason = self.clock(), None, None
        try:
            self._ensure(service_ensure.TIMEOUT, still)
            if not still():
                reason = "dropped"
            else:
                motion_id = self._library_variant([(prompt, seconds)], source, still)
        except Exception as error:
            reason = error.reason if isinstance(error, ServiceError) else "failed"
        finally:
            with self._lock:
                self._varying = False
        done(motion_id, reason, ms_between(began, self.clock()))

    def _current(self):
        """The current character's Package, or None without one or when hers does not load."""
        try:
            return self.package()
        except ValueError:  # no current character, or a PackageError
            return None

    def _library(self):
        """(the current character's Package, its library key), or None without a loadable one."""
        package = self._current()
        return None if package is None else (package, (package.id, package.version))

    def _row(self, motion_id):
        """(_library(), the current package version's row of motion_id), the row None when it has none."""
        found = self._library()
        return found, None if found is None else next((r for r in self.tried.rows(found[1]) if r["id"] == motion_id), None)

    def library(self):
        """GET /motions/library: the current package version's rows, newest first."""
        return [{key: row[key] for key in LIBRARY_FIELDS}
                for row in sorted(self.library_rows(), key=lambda row: row["created"], reverse=True)]

    def library_rows(self):
        """The current package version's rows as TriedStore keeps them, oldest first; [] without a loadable package."""
        found = self._library()
        return [] if found is None else self.tried.rows(found[1])

    def recent_prompts(self):
        """The prompts of her last RECENT remembered markers, oldest first."""
        return list(self._recent)

    def library_prompts(self):
        """The prompts a generated turn names: of her library's rows that pass the checks, kept first, then the most
        played, one per key, leaving out the keys of recent_prompts."""
        seen, prompts = {prompt_key(prompt) for prompt in self._recent}, []  # the model reads no seconds: by the words alone
        for row in sorted(self.library_rows(), key=lambda row: (not row["kept"], -row["plays"])):
            if row["prompt"] and row["checks"] == [] and prompt_key(row["prompt"]) not in seen:
                seen.add(prompt_key(row["prompt"]))
                prompts.append(row["prompt"])
        return prompts[:REMINDED]

    def keep(self, motion_id, kept):
        """PUT /motions/library/<id>: (the changed row, None), or (None, unknown_motion or library_full)."""
        found = self._library()
        if found is None:
            return None, "unknown_motion"
        return self.tried.keep(found[1], motion_id, kept)

    def forget(self, motion_id):
        """DELETE /motions/library/<id>: True when the current package version had it, now gone from disk and memory."""
        found = self._library()
        if found is None or not self.tried.delete(found[1], motion_id):
            return False
        self.store.delete(motion_id)
        return True

    def add_to_table(self, motion_id, library):
        """POST /motions/library/<id>/table: motion_tool's import of the library motion into the current character's motion
        table in library, the character library's directory: its result line, its {ok: False, reason, detail}, or None for a
        motion the current package version lacks."""
        found, row = self._row(motion_id)
        clip = None if row is None else self.tried.get(found[1], motion_id)
        if clip is None:
            return None
        if row.get("path") is not None:  # the table plays a clip where she stands: this one would walk on the spot
            return {"ok": False, "reason": "travels", "detail": ""}
        from motion_tool import content_module
        pack = content_module("motion_import.generated").pack
        with tempfile.TemporaryDirectory() as work:
            # motion_tool keeps a copy under this name: the same motion added again is refused as already_imported.
            source = Path(work) / (motion_id + ".efgen")
            source.write_bytes(pack(clip[0], clip[1]))
            # With agentd's own interpreter flags: -I -B on packaged Windows, none where the app's Python needs its environment.
            done = subprocess.run([sys.executable, *subprocess._args_from_interpreter_flags(), str(MOTION_TOOL_SCRIPT), "import",
                                   "--library", str(library), "--character", found[0].id, "--source", str(source),
                                   "--title", row["prompt"]],
                                  stdin=subprocess.DEVNULL, capture_output=True, encoding="utf-8", **new_group_options())
        lines = (done.stdout if done.returncode == 0 else done.stderr).strip().splitlines()
        try:
            return json.loads(lines[-1])
        except (IndexError, ValueError):  # killed before its result line
            return {"ok": False, "reason": "internal",
                    "detail": redact(plain_text(done.stderr[-1000:]), contacts=False)[0][-500:]}

    def play_kept(self, motion_id, generation, source="user", offer=None):
        """POST /motions/library/<id>/play: the user's perform of a library motion; source tick: her own ambient one
        (motion.ambient), offered through offer, by default Spatial.offer. {accepted: True}, {accepted: False, reason}
        for no_room on the stage from where she stands, the offer's refusal or, for the user's, the renderer's rejection in its first receipt within RECEIPT_WAIT;
        None for a motion the current package version lacks. Her own never waits: it runs on the Director's thread."""
        found, row = self._row(motion_id)
        if row is None:
            return None
        if not self.fits(row.get("path")):
            return {"accepted": False, "reason": "no_room"}
        spec = _perform_spec("b-ml-" + secrets.token_hex(8), "motion", _library_motion(found[0], row), generation,
                             new_trace_id(), source=source)
        heard, answered, count = [], threading.Event(), self._count(found[1], motion_id)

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
        """A checked request this backend does not generate: its failed motion event at once."""
        self._answer(body, {"ok": False, "reason": reason})

    def _answer(self, body, fields):
        self.publish("motion", {"request_id": body["request_id"], "behavior_id": body["behavior_id"], **fields})

    def acting(self):
        """Whether an act the user asked for waits for the worker or is being made there."""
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

    def _generate_left(self, began, budget):
        """The service's share of the budget left: what remains less RETARGET_RESERVE."""
        return budget - (self.clock() - began) - RETARGET_RESERVE

    def _generate_timeout(self, began, budget):
        """_generate_left, ServiceError timeout when nothing is left."""
        left = self._generate_left(began, budget)
        if left <= 0:
            raise ServiceError("timeout")
        return left

    def _ensure(self, timeout, still=None):
        """Starts the service through the ensurer, waiting at most timeout; ServiceError ensure_failed when it is not
        ready, dropped once still(), asked every POLL while it waits, answers False, which also withdraws the start it
        asked for."""
        if self.ensurer is None:
            return
        self.ensurer.request(owner=still)
        if still is None:
            ready = self.ensurer.wait_ready(timeout)
        else:
            answer = []
            waiter = threading.Thread(target=lambda: answer.append(self.ensurer.wait_ready(timeout)),
                                      name="motion-ensure-wait", daemon=True)
            waiter.start()
            waiter.join(POLL)
            while waiter.is_alive():
                if not still():
                    self.ensurer.cancel(still)
                    raise ServiceError("dropped")
                waiter.join(POLL)
            ready = answer == [True]
        if not ready:
            raise ServiceError("ensure_failed")

    def _retarget_for(self, package, url, token):
        """(package's LiveRetarget fed url's skeleton, the model url's health names or None)."""
        key = (package.key, url)
        with self._fit_lock:
            if key not in self._retargets:
                retarget = self._retarget(package, self.cache_dir)
                retarget.skeleton(self.client.skeleton(url, token))
                # Only the current package's: each switch or overlay change is a new key.
                self._retargets = {key: (retarget, self.client.health(url, token).get("model"))}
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
                self._retarget_for(self.package(), url, self.settings.token())
            except Exception as error:
                LOG.warning("motion prewarm failed: %s", error.reason if isinstance(error, ServiceError) else repr(error))
        threading.Thread(target=run, name="motion-prewarm", daemon=True).start()

    def warm(self, driver):
        """With driver (the current character's effective motion driver) generated, the plug-in on and a service URL:
        on a thread, starts the service and asks it to load its text encoder, so a marker the model is about to write
        meets the perform budget; at most once per WARM_EVERY. A failure is only logged: the marker reports its own."""
        with self._lock:
            if driver != "generated" or self.service_url is None or not plugins.on("motion_generation") \
                    or self._warmed is not None and self.clock() - self._warmed < WARM_EVERY:
                return
            self._warmed = self.clock()
        threading.Thread(target=self._warm, name="motion-warm", daemon=True).start()

    def _warm(self):
        try:
            self._ensure(WARM_ENSURE)
            self.client.warm(self.service_url, self.settings.token(), WARM_TIMEOUT)
        except Exception as error:
            LOG.info("motion warm failed: %s", error.reason if isinstance(error, ServiceError) else repr(error))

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
            retarget, model = self._retarget_for(self.package(), url, token)
            stage = "generate"
            called = self.clock()
            npz = self._foreground_generate(lambda: self._generate_timeout(began, TRY_BUDGET), lambda timeout:
                                            self.client.generate(url, token, [(TEST_PROMPT, TEST_SECONDS)], seed=TEST_SEED,
                                                                 timeout=timeout, **self.settings.parameters))
            stage = "retarget"
            _retargeted(retarget, npz, model)
            self._in_time(began, TRY_BUDGET)
        except Exception as error:
            return {"ok": False, "reason": error.reason if isinstance(error, ServiceError) else f"{stage}_failed"}
        meta = {key: health[key] for key in ("model", "device") if key in health}
        return {"ok": True, "total_ms": ms_between(called, self.clock()), **meta}

    def ranges(self):
        """{name of provider.PARAMETERS: {min, max, default}} the service last declared; {} before it answered."""
        return {} if self.service_url is None else self.client.parameters(self.service_url)

    def clip(self, motion_id):
        """MotionStore.get of motion_id, else the current character's tried motion of that id; None when neither has it."""
        found = self.store.get(motion_id)
        if found is not None:
            return found
        found = self._library()
        return None if found is None else self.tried.get(found[1], motion_id)

    def try_motion(self, prompt, seconds):
        """POST /motions/try: the user's own words generated, retargeted for the current character and stored, also
        on disk for that package version, on the caller's thread; {id, package, length_s}.
        ServiceError with its reason, or generate_failed / retarget_failed."""
        stage, cleared = "generate", self._cleared
        try:
            url = self.service_url
            if url is None:
                raise ServiceError("no_service")
            token = self.settings.token()
            self._ensure(service_ensure.TIMEOUT)
            stage = "retarget"
            package = self.package()
            retarget, model = self._retarget_for(package, url, token)
            stage = "generate"
            began = self.clock()
            motion_id, meta, keys, tracks, length, checks, _ = self._made(
                [(prompt, seconds)], retarget, model, lambda sent, seed, constraints: self._foreground_generate(
                    lambda: TRY_BUDGET - (self.clock() - began), lambda timeout: self.client.generate(
                        url, token, sent, seed=seed, constraints=constraints, timeout=timeout, **self.settings.parameters)),
                lambda: TRY_BUDGET - (self.clock() - began))
            if "skin" in checks:  # a stretched or twitching motion is not shown even by hand
                raise ServiceError("retarget_failed")
        except Exception as error:
            if not isinstance(error, ServiceError):
                raise ServiceError(f"{stage}_failed") from error
            raise
        meta_bytes = json.dumps(meta).encode()
        # kept even when it fails the other checks: the user may play it by hand, chat and her ambient motions never do
        if not self._put_row(cleared, package, motion_id, meta_bytes, keys, tracks, prompt=prompt, source="try",
                             length_s=length, checks=checks):
            raise ServiceError("reset")
        self._keep(cleared, motion_id, meta_bytes, keys, tracks)
        return _motion(motion_id, retarget.rig_package, length, tracks is not None)

    def _perform(self, parts, generation, trace_id, began, texts, asked):
        stage, cleared = "retarget", self._cleared
        try:
            url = self.service_url
            if url is None:
                raise ServiceError("no_service")
            token = self.settings.token()
            self._this_turn(generation)
            self._ensure(self._generate_timeout(began, self.perform_budget))
            package = self.package()
            retarget, model = self._retarget_for(package, url, token)
            self._in_time(began, self.perform_budget)
            stage = "generate"
            called = self.clock()

            def generate(sent, seed, constraints):
                self._this_turn(generation)
                npz = self._foreground_generate(lambda: self._generate_timeout(began, self.perform_budget),
                                                lambda timeout: self.client.generate(
                                                    url, token, sent, seed=seed, constraints=constraints, timeout=timeout,
                                                    **self.settings.parameters))
                self._in_time(began, self.perform_budget)
                return npz
            motion_id, meta, keys, tracks, length, checks, tries = self._made(
                parts, retarget, model, generate, lambda: self._generate_left(began, self.perform_budget))
            self._in_time(began, self.perform_budget)
            quality = meta["curve_provenance"]["quality"]
            if checks:
                self.trace("motion.fallback", trace_id, texts=texts, attrs={
                    "reason": "quality", "checks": checks, "toe_min_cm": quality["toe_min_cm"],
                    "target_toe_min_cm": quality["target_toe_min_cm"], "pelvis_end": quality["pelvis_end"],
                    **_skin_attrs(quality), "total_ms": ms_between(began, self.clock())})
                return
            meta_bytes = json.dumps(meta).encode()
            spec = _perform_spec(f"b-{motion_id}", "motion",
                                 _motion(motion_id, retarget.rig_package, length, tracks is not None), generation, trace_id,
                                 asked=asked)
            if "prompt" in texts:
                spec["receipt"] = self._count((package.id, package.version), motion_id)
            spec["fits"] = lambda: self.fits(None if tracks is None else tracks["path"])
            self._keep(cleared, motion_id, meta_bytes, keys, tracks)
            # an offer that raises may have published already: its files stay until the store evicts them
            offered = self.clock()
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
        if "prompt" in texts:
            try:
                self._put_row(cleared, package, motion_id, meta_bytes, keys, tracks, prompt=written(parts), key=library_key(parts),
                              source="chat", length_s=length, checks=[])
                with self._lock:
                    if motion_id in self._ran:
                        self._ran.discard(motion_id)
                        self.tried.played((package.id, package.version), motion_id)
            except OSError as error:  # it went out: only its reuse is lost, and the worker thread must go on
                LOG.warning("motion library write failed: %r", error)
        pub_attrs = {"motion_id": motion_id, "behavior_id": spec["behavior_id"],
                     "made_ms": ms_between(called, offered), "tries": tries,
                     "skin_offset_ratio": quality["skin_offset_ratio"], "skin_step_deg": quality["skin_step_deg"],
                     "total_ms": ms_between(began, self.clock())}
        self.trace("motion.published", trace_id, attrs=pub_attrs, texts=texts)

    def _this_turn(self, generation):
        """ServiceError stale once the user began another turn: offer would refuse what is made for this one."""
        if self.generation is not None and self.generation() != generation:
            raise ServiceError("stale")

    def _generate(self, body, began):
        stage, trace_id, checked = "retarget", request_trace(body["request_id"]), {}
        try:
            self._in_time(began, self.request_budget)
            url = self.service_url
            if url is None:
                raise ServiceError("no_service")
            token = self.settings.token()
            self._ensure(self._generate_timeout(began, self.request_budget))
            retarget, model = self._retarget_for(self.package(), url, token)
            prompt, constraints = build(body["kind"], body["seconds"], body["geometry"], retarget.to_soma)
            stage = "generate"
            called = self.clock()
            npz = self._foreground_generate(lambda: self._generate_timeout(began, self.request_budget),
                                            lambda timeout: self.client.generate(url, token, [(prompt, body["seconds"])], timeout=timeout,
                                                                                 constraints=constraints, **self.settings.parameters))
            generated = self.clock()
            self._in_time(began, self.request_budget)
            headed = body["kind"] in HEADED
            problems = heading_problems(body["kind"], body["seconds"], constraints, retarget.heading(npz)) if headed else []
            checked = {"retried": False, "problems": problems} if headed else {}
            # Once, with the service's own seed, when the budget left fits another generate as slow as this one.
            if problems and self.request_budget - (self.clock() - began) - RETARGET_RESERVE >= 1.2 * (generated - called):
                checked["retried"] = True
                npz = self._foreground_generate(lambda: self._generate_timeout(began, self.request_budget),
                                                lambda timeout: self.client.generate(url, token, [(prompt, body["seconds"])], timeout=timeout,
                                                                                     constraints=constraints, **self.settings.parameters))
                generated = self.clock()
                self._in_time(began, self.request_budget)
                problems = heading_problems(body["kind"], body["seconds"], constraints, retarget.heading(npz))
                # The trace keeps the first try's problems when the second passes.
                checked["problems"] = problems or checked["problems"]
            if problems:
                raise ServiceError("off_heading")
            stage = "retarget"
            motion_id, meta, keys, tracks, length = _retargeted(retarget, npz, model, body["kind"], geometry=body["geometry"])
            retargeted = self.clock()
            self._in_time(began, self.request_budget)
            quality = meta["curve_provenance"]["quality"]
            checks = _failed_checks(quality, body["kind"])
            if checks:  # no second try: the host's budget has no room for one
                checked = {**checked, "checks": checks, **_skin_attrs(quality)}
                raise ServiceError("quality")
            meta_bytes, tracks_bytes = json.dumps(meta).encode(), json.dumps(tracks).encode()
            self.store.put(motion_id, meta_bytes, keys, tracks_bytes)
            self._answer(body, {"ok": True, "motion": {"id": motion_id, "package": retarget.rig_package, "length_s": length}})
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


LIBRARY_LOOSE = 10  # rows not kept by the user; the oldest made goes first
LIBRARY_KEPT = 200  # rows the user kept; one more is refused
VARIANTS = 3  # rows of one key a reuse tops up to in the background
REMINDED = 12  # library prompts a generated turn's tail names
RECENT = 3  # last markers a turn's tail names so the next reply picks another motion
_KEY_LEADS = ("a person ", "she ", "her ")
ROW_KEYS = {"id", "prompt", "key", "source", "length_s", "checks", "created", "played", "plays", "kept"}
LIBRARY_FIELDS = ("id", "prompt", "source", "length_s", "created", "plays", "kept")  # a row as the library routes show it


def prompt_key(prompt):
    """The prompt as the library matches it: lowercase words without punctuation or a leading 'a person'/'she'/'her'."""
    text = " ".join(re.sub(r"[^\w\s]", " ", prompt.lower()).split())
    lead = next((lead for lead in _KEY_LEADS if text.startswith(lead)), "")
    return text[len(lead):]


_ASKED = {prompt_key(written): act.get("ask", act["en"]) for act in catalog.ACTS for written in (act["en"], *act.get("also", ()))}


def asked(parts):
    """What the service is asked for parts: each in the tested wording of a listed act, else as written, as a sentence."""
    return [(catalog.sentence(_ASKED.get(prompt_key(prompt), prompt)), seconds) for prompt, seconds in parts]


def written(parts):
    """parts as one text, for the library, the traces and the user."""
    return " > ".join(prompt for prompt, _ in parts)


def library_key(parts):
    """The library's key of parts: a single one's prompt_key, else each one's with its seconds."""
    if len(parts) == 1:
        return prompt_key(parts[0][0])
    return " > ".join(f"{prompt_key(prompt)}|{seconds:g}" for prompt, seconds in parts)


def _last_played(row):
    return row["played"] if row["played"] is not None else row["created"]


def _hull(path):
    """The corners of path's convex hull, which a row keeps as its path: the stage stage.fits checks is convex, so the
    corners fit exactly when every point does."""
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


class TriedStore:
    """Her motion library on disk: root/<character id>/<package version>/<motion id>/{meta.json, keys.bin}, index.json
    listing that package version's rows {id, prompt, key, source (try, chat, ambient), length_s, checks (the quality
    checks it fails; chat and her ambient motions play only a row with none), created, played, plays, kept},
    oldest first. Another version sees none of them. package: (character id, version). Each write and the first read of
    a package version in this process keep LIBRARY_LOOSE rows not kept; clock() spares a row offered within HOST_WAIT.
    It is the index's only writer: each index is read from disk once."""

    def __init__(self, root, clock=time.monotonic):
        self.root, self.clock = Path(root), clock
        self._lock = threading.Lock()
        self._rows = {}  # package folder -> its index rows, read once in this process, then as this store wrote them
        self._offered = {}  # motion id -> clock() it was offered, for HOST_WAIT

    def _dir(self, package):
        return self.root / package[0] / package[1]

    def _index(self, folder):
        """A copy of folder's rows; [] while its index is missing. OSError for one it cannot read, not JSON, or not a
        list of rows with every field: no write may replace the rows it holds."""
        if folder not in self._rows:
            try:
                rows = fsutil.read_json(folder / "index.json")
            except FileNotFoundError:
                return []
            except ValueError as error:
                raise OSError(f"motion library index unreadable: {folder}") from error
            if not isinstance(rows, list) or any(not isinstance(row, dict) or not ROW_KEYS <= row.keys() for row in rows):
                raise OSError(f"motion library index unreadable: {folder}")
            self._rows[folder] = rows
            if dropped := self._excess(rows):
                self._drop(folder, rows, dropped)
        return [dict(row) for row in self._rows[folder]]

    def _excess(self, index):
        """The ids of the oldest made rows not kept past LIBRARY_LOOSE, but for one offered within HOST_WAIT: the host
        may still fetch its files."""
        now = self.clock()
        loose = sorted((row for row in index if not row["kept"]), key=lambda row: row["created"])
        old = [row for row in loose if now - self._offered.get(row["id"], -math.inf) > HOST_WAIT]
        return {row["id"] for row in old[:max(0, len(loose) - LIBRARY_LOOSE)]}

    def offered(self, motion_id):
        """motion_id goes out to the host now."""
        with self._lock:
            now = self.clock()
            self._offered = {key: at for key, at in self._offered.items() if now - at <= HOST_WAIT}
            self._offered[motion_id] = now

    def put(self, package, motion_id, meta_bytes, keys_bytes, tracks=None, *, prompt, source, length_s, checks, key=None):
        """checks: the quality checks it fails, as _failed_checks names them; key: None for prompt's own prompt_key."""
        folder = self._dir(package)
        with self._lock:
            index = self._index(folder)
            clip = folder / motion_id
            try:
                clip.mkdir(parents=True, exist_ok=True)
                (clip / "meta.json").write_bytes(meta_bytes)
                (clip / "keys.bin").write_bytes(keys_bytes)
                if tracks is not None:
                    (clip / "tracks.json").write_bytes(_document(tracks))
                index += [{
                    "id": motion_id, "prompt": prompt, "key": key or prompt_key(prompt), "source": source,
                    "length_s": length_s, "checks": checks, "created": time.time(), "played": None, "plays": 0,
                    "kept": False, "path": None if tracks is None else _hull(tracks["path"])}]
                self._drop(folder, index, self._excess(index))
            except OSError:  # a folder no index row names would stay for good
                shutil.rmtree(clip, ignore_errors=True)
                raise
            for other in folder.parent.iterdir():  # her other package versions' rows nothing plays any more
                if other != folder and other.is_dir():
                    try:
                        rows = self._index(other)
                    except OSError:  # its rows stay as they are on disk
                        continue
                    if dropped := {row["id"] for row in rows if not row["kept"]}:
                        self._drop(other, rows, dropped)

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
                row = next((r for r in self._index(folder) if r["id"] == motion_id), None)
                if row is None:
                    return None
                tracks = None if row.get("path") is None else (folder / motion_id / "tracks.json").read_bytes()
                return (folder / motion_id / "meta.json").read_bytes(), (folder / motion_id / "keys.bin").read_bytes(), \
                    tracks, row["created"]
            except OSError:
                return None

    def clear(self):
        """POST /reset: every character's rows and files gone."""
        with self._lock:
            if self.root.exists():
                shutil.rmtree(self.root)
            self._rows.clear()
            self._offered.clear()

    def rows(self, package):
        """The package version's rows, oldest first; [] while its index cannot be read."""
        with self._lock:
            try:
                return self._index(self._dir(package))
            except OSError:
                return []

    def choose(self, package, key, fits=lambda path: True):
        """(the row of key that passes the checks and whose path fits, the one played longest ago, a never played one first; how many such rows key
        has), or None."""
        rows = [row for row in self.rows(package) if row["key"] == key and key and row["checks"] == []
                and fits(row.get("path"))]
        if not rows:
            return None
        return min(rows, key=lambda row: (row["played"] is not None, _last_played(row))), len(rows)

    def played(self, package, motion_id):
        """_change's answer."""
        return self._change(package, motion_id, lambda row: {"played": time.time(), "plays": row["plays"] + 1})

    def keep(self, package, motion_id, kept):
        """(the changed row, None), or (None, unknown_motion or library_full)."""
        return self._change(package, motion_id, lambda row: {"kept": kept},
                            lambda index, row: kept and not row["kept"]
                            and sum(r["kept"] for r in index) >= LIBRARY_KEPT and "library_full")

    def delete(self, package, motion_id):
        """True when the row was there; its files go with it."""
        folder = self._dir(package)
        with self._lock:
            index = self._index(folder)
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
            index = self._index(folder)
            row = next((r for r in index if r["id"] == motion_id), None)
            if row is None:
                return None, "unknown_motion"
            problem = refused(index, row)
            if problem:
                return None, problem
            row.update(fields(row))
            self._drop(folder, index, self._excess(index))  # a row no longer kept may take the last loose slot
            return row, None


class MotionStore:
    def __init__(self, kept=KEPT):
        self.kept = kept
        self._motions = OrderedDict()  # id -> (meta_bytes, keys_bytes, tracks_bytes, created), oldest first
        self._lock = threading.Lock()

    def put(self, motion_id, meta_bytes, keys_bytes, tracks_bytes=None):
        """tracks_bytes: None for a perform that stays in place."""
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

    def clear(self):
        with self._lock:
            self._motions.clear()


# A host's motion request {kind, seconds, geometry} as the Kimodo prompt and constraints of POST /v1/generate.
#
# Geometry is in the rig root frame (Unity left-handed, metres, +z her forward, +x her right hand, yaw degrees toward
# +x). to_soma maps a point [x, y, z] to SOMA metres and a yaw in degrees to SOMA degrees (positive toward her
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


def _failed_checks(quality, kind):
    """The quality checks a retarget of kind fails; [] to publish it. Every kind checks skin (secondary bones past the
    character's own envelope, or a bone turning faster than MAX_SKIN_STEP_DEG a frame); a perform, walk, turn and lean also
    floor; the last three pelvis."""
    failures = [("skin", quality["skin_offset_ratio"] > 1 or quality["skin_step_deg"] > MAX_SKIN_STEP_DEG)]
    if kind in ("perform", "walk", "turn", "lean"):
        failures.append(("floor", min(quality["toe_min_cm"], quality["target_toe_min_cm"]) < MIN_TOE_CM))
    if kind in ("walk", "turn", "lean"):
        failures.append(("pelvis", quality["pelvis_min_m"] < MIN_PELVIS_M))
    return [name for name, failed in failures if failed]


def _document(tracks):
    return None if tracks is None else json.dumps(tracks).encode()


def _retargeted(retarget, npz, model, *args, **kwargs):
    """(motion_id, meta, keys, tracks, length) of retarget.clip of npz under a new gm- id; ServiceError retarget_failed
    for a length C1 does not play."""
    motion_id = "gm-" + secrets.token_hex(8)
    try:
        meta, keys, tracks = retarget.clip(npz, motion_id, *args, model=model, **kwargs)
    except Exception as error:
        raise ServiceError("retarget_failed") from error
    length = meta.get("length")
    if not _number(length) or not catalog.MIN_LENGTH <= length <= catalog.MAX_LENGTH:
        raise ServiceError("retarget_failed")
    return motion_id, meta, keys, tracks, length


def _skin_attrs(quality):
    """A failed motion's trace attrs naming how far its worst bone went."""
    return {key: quality[key] for key in ("skin_offset_ratio", "skin_step_deg", "skin_node")}


def _perform_spec(behavior_id, kind, payload, generation, trace_id, source="agent", linkage=None, asked=False):
    """The perform behavior Spatial.offer takes for payload: kind action, a game action {id, length_s}, or motion, a
    generated motion {id, package, length_s}. linkage: the turn that records it, as Spatial.request_facing takes it.
    asked: the user asked for it, so Spatial may stand her up first."""
    return {"behavior_id": behavior_id, "type": "perform", "target": None,
            "trigger": {"source": source, "event": None}, "display_session": None, "turn_id": None,
            "turn_generation": generation, "priority": PRIORITY,
            "expires_at_ms": int((time.time() + payload["length_s"] + ONE_SHOT_WAIT) * 1000), "intensity": 1.0,
            "channels": ["full_body"], "exit": [], "trace_id": trace_id, kind: payload, **({"asked": True} if asked else {}),
            **(linkage or {})}


def move_spec(where, stage, generation, trace_id, linkage, asked):
    """The short_walk Spatial.offer takes for avatar_move's where, one of MOVES, from where she stands on motion.stage's
    stage; None when she is there already, or nearer to it than her shortest walk. linkage, asked: as _perform_spec's."""
    target = {"left": {"across": -0.6}, "right": {"across": 0.6}, "center": {"across": 0, "depth": 0},
              "closer": {"depth": max(stage["depth"] - 1.2, stage["near"])},
              "farther": {"depth": min(stage["depth"] + 1.5, stage["far"])},
              "back": {"depth": min(3.0, stage["far"])}}[where]
    if stages.apart(stage, target) < stage["least"]:
        return None
    return {"behavior_id": "b-mv-" + secrets.token_hex(8), "type": "short_walk", "target": {"kind": "stage", **target},
            "trigger": {"source": "agent", "event": None}, "display_session": None, "turn_id": None,
            "turn_generation": generation, "priority": PRIORITY,
            "expires_at_ms": int((time.time() + MOVE_LIFETIME) * 1000), "intensity": 0.5,
            "channels": ["full_body"], "exit": ["user_drag"], "trace_id": trace_id,
            **({"asked": True} if asked else {}), **linkage}


def _library_motion(package, row):
    # LiveRetarget's rig_package is the package's <id>@<version>
    return _motion(row["id"], f"{package.id}@{package.version}", row["length_s"], row.get("path") is not None)


def _motion(motion_id, package, length_s, travels):
    """C1's motion of a perform; travels: it has tracks, which the renderer moves her along."""
    return {"id": motion_id, "package": package, "length_s": length_s, **({"travels": True} if travels else {})}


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


def build(kind, seconds, geometry, to_soma):
    """(prompt, constraints) for one checked request."""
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
        frames_limit = max(0, round(T * 30) - 1)
        seen_frames, times = set(), []
        for t in [float(t) for t in range(1, math.ceil(T))] + [T]:
            f = min(round(t * 30), frames_limit)
            if f not in seen_frames:
                seen_frames.add(f)
                times.append(t)
        return (f"a person leans against a wall with their {geometry['hand']} hand",
                {"root": [_root(0)], "effectors": [{"joint": hand, "t": t, "pos": grip} for t in times]})
    seat = to_soma(geometry["seat"])
    if kind == "sit_enter":
        return "a person sits down on a stool", {"root": [_root(0)], "effectors": _hips((min(SEAT_AT, T),), seat)}
    on_seat = [0, seat[1], 0]
    if kind == "sit_loop":
        return "a person sits on a stool, shifting slightly", {"effectors": _hips((0, T / 3, 2 * T / 3, T), on_seat)}
    return ("a person stands up from a stool",
            {"root": [_root(T, -seat[0], -seat[2])], "effectors": _hips((0,), on_seat)})


HEADED = ("walk", "turn")  # the kinds heading_problems checks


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
