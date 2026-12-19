"""Second-level motion selection, the only place that chooses her clips (the renderers choose none): which clip the
character starts, when, and why, from the presentation tables of a character package (its root: a PackagePath, or a
directory of the same files). It models the playhead from the manifest's clip lengths instead of sampling animation; a
chain goes on from a clip where the renderers' chain perform does (Pack.goes_on_at).

    chooser = MotionChooser(package.root)
    chooser.send({"kind": "intent", "intent": "think", "state": "thinking"})   # the scenario input kinds
    chooser.tick(1 / 60)                                       # -> [{t_s, clip, why, id, kind, plan, ...}, ...]

Clip times and lengths are 32-bit floats, as in the renderers' clip players, so frame-edge decisions fall on the same
frames; the clock that times draws and waits is a Python float, which a long run does not stall."""
import copy
from dataclasses import dataclass, field
import json
import logging
import math
import re
import struct

from character import pack_rows
from character.routine import BUSY

LOG = logging.getLogger(__name__)
_F32 = struct.Struct("<f")


def f32(x):
    return _F32.unpack(_F32.pack(x))[0]


EPS = f32(0.00001)
POSTURES = frozenset(["stand", "sit", "floor", "lie", "air", "boss"])
LIFTED = frozenset(["air", "boss"])
INTENTS = frozenset(["idle", "listen", "think", "speak", "greet", "acknowledge", "explain", "offer", "uncertain",
                     "reassure", "celebrate", "apologize"])
SESSION_EVENTS = {"thinking": "session.thinking", "compacting": "session.thinking", "running_tool": "session.tool",
                  "subagent": "session.subagent", "awaiting_approval": "session.approval",
                  "awaiting_input": "session.input", "error": "session.error", "done": "session.done",
                  "stale": "session.stale", "background": "session.background"}
ONE_SHOT_SESSIONS = frozenset(["session.done", "session.error"])
URGENT_EVENTS = frozenset(["session.approval", "session.input", "session.error"])
BUSY_EVENTS = frozenset(["session.thinking", "session.tool"])
# The user's attention on her: a reaction plays when its target (the hover's region, the look's side) changes.
ATTENTION_EVENTS = frozenset(["user.hover", "look.left", "look.right"])
CLICK_RUN_GAP = f32(4)  # seconds without a repeat click that end a click run: the renderers' repeat window
ONE_SHOT_ACTIVITIES = ("idle", "relax", "fidget", "think", "wait", "react", "yawn", "sleep")
# the Director's activity -> the event whose seated pool she sits in
SEATED_ACTIVITIES = {"think": "session.thinking", "sleep": "rest.sleep"}
REGION_KEYS = {"cheek_l": ["click.cheek", "click.face"], "cheek_r": ["click.cheek", "click.face"],
               "head_top": ["click.head"], "hand_l": ["click.hand"], "hand_r": ["click.hand"]}
# Every event key agentd knows -> its play rules, as a pack row without its pool; a pack row keeps its own.
EVENT_RULES = {
    "character.enter": {"interrupt": "mid"}, "user.greet": {"interrupt": "mid"},
    "user.hover": {"interrupt": "low"},
    "look.left": {"interrupt": "mid"}, "look.right": {"interrupt": "mid"},
    "present.snap": {"interrupt": "user"},
    "click.single": {"interrupt": "user"}, "click.repeat": {"interrupt": "user"},
    "click.head": {"interrupt": "user"}, "click.face": {"interrupt": "user"}, "click.cheek": {"interrupt": "user"},
    "click.chest": {"interrupt": "user"}, "click.waist": {"interrupt": "user"}, "click.hand": {"interrupt": "user"},
    "pat.head": {"interrupt": "user"}, "pinch.cheek": {"interrupt": "user"}, "pinch.annoyed": {"interrupt": "user"},
    "drag.lift": {"interrupt": "user"}, "drag.land": {"interrupt": "user"},
    "session.thinking": {"interrupt": "mid", "no_repeat": 3}, "session.tool": {"interrupt": "mid", "no_repeat": 3},
    "session.subagent": {"interrupt": "mid"}, "session.approval": {"interrupt": "mid"},
    "session.input": {"interrupt": "mid"}, "session.done": {"interrupt": "high"}, "session.error": {"interrupt": "high"},
    "session.stale": {"interrupt": "low"}, "session.background": {"interrupt": "mid"},
    "session.thinking@sit": {"interrupt": "mid"}, "session.tool@sit": {"interrupt": "mid"},
    "session.subagent@sit": {"interrupt": "mid"}, "session.done@sit": {"interrupt": "mid"},
    "rest.sleep@sit": {"interrupt": "low"}}
# Blend seconds over a pose gap in centimetres: linear between the points, flat outside.
BLEND_CURVE = [(f32(cm), f32(s)) for cm, s in [(8, 0.25), (25, 0.6), (40, 0.9), (55, 0.9), (75, 1.2)]]
SEAMLESS_CM = BLEND_CURVE[0][0]
# The monster form, which only its own take-off reaches; a clip of family other is reached by a path, else a blend.
EXCLUDED_FAMILIES = frozenset(["boss"])
ANNOTATE_STROKES = frozenset(["ink"])  # the annotate strokes the shell draws
# The five random streams and their seeds; one step is the 32-bit LCG x = 1664525 x + 1013904223.
SEEDS = {"activity": 1018, "event": 2110, "tier": 1021, "fidget": 20261018, "gesture": 2026}
HISTORY = 16
SEAT_BLEND = f32(0.25)
SEAT_RETURN = f32(0.8)  # the least blend from a seated detour back to the seat's loop: HostSeat's offLoopReturnBlend
SEAT_HOLD_S = f32(8)
RESTART_AGAIN_S = 10.0  # a held request the renderer leaves again this soon after its restart is over, not restarted
# What a plan undoes when its choice is refused: the streams, draw history, the targets reacted to, tier climb, the
# request, the event a held posture's detour waits to play and what the draw moved. A dict is undone key by key, an
# APPENDED list entry by entry, anything else whole. The tier clocks are not: a refused pick waits out its interval
# rather than being proposed again each frame while what refused it lasts.
PLANNED = ("_rand", "drawn", "drawn_at", "reacted", "tier_last", "activity", "activity_start",
           "activity_mood", "last_intent_key", "last_intent_start", "departed_base", "posture_base",
           "session_key", "session_intent", "bridging", "deferred", "detour_loop", "requested", "pending",
           "exact_event", "climbed", "posture_event", "fidget_due", "fidget_clip")
APPENDED = frozenset(["drawn"])
PLANS_KEPT = 64
_UNSET = object()
# motion-graph edge kinds the pack's chains or its source author: across stances only these are a way to go, whatever
# their gap; the builder's other kinds stand for the runtime's own blends and seat moves
AUTHORED = frozenset(["auto_return", "exit", "next"])
OTHER_FAMILY = "other"  # pose_family.OTHER: far from every base, so no place a leg ends at
CHAINED_STEPS = ("next", "exit", "return")  # a chain choice's steps that play on after the clip it names
ONE_SHOT_HOLD_S = f32(6)  # an event waits for a one-shot with at most this many seconds left; a longer one is cut


def lcg(x):
    return (1664525 * x + 1013904223) & 0xFFFFFFFF


def blend_seconds(gap):
    p = BLEND_CURVE
    if gap <= p[0][0]:
        return p[0][1]
    for (ac, as_), (bc, bs) in zip(p, p[1:]):
        if gap <= bc:
            return f32(as_ + f32(f32(f32(bs - as_) * f32(gap - ac)) / f32(bc - ac)))
    return p[-1][1]


def _floats(x):
    return None if x is None else [f32(v) for v in x]


def _read(path):
    return json.loads(path.read_text(encoding="utf-8"))


@dataclass
class Entry:
    intents: list = field(default_factory=list)
    next: str = None
    exit: str = None
    hold_seconds: float = None
    interruptible: bool = None
    hold_policy: str = None
    exit_condition: str = None
    idle_variants: list = None
    idle_interval_s: list = None
    complete_on_enter: bool = None
    stroke_s: float = None

    @classmethod
    def load(cls, row):
        return cls(intents=row.get("intents") or [], next=row.get("next"), exit=row.get("exit"),
                   hold_seconds=None if row.get("hold_seconds") is None else f32(row["hold_seconds"]),
                   interruptible=row.get("interruptible"),
                   hold_policy=row.get("hold_policy"), exit_condition=row.get("exit_condition"),
                   idle_variants=row.get("idle_variants"), idle_interval_s=_floats(row.get("idle_interval_s")),
                   complete_on_enter=row.get("complete_on_enter"), stroke_s=row.get("stroke_s"))

    @property
    def held(self):
        return self.hold_policy == "while_requested"

    @property
    def exits_at_once(self):
        """Its safe exit is any frame, not its cycle or clip end."""
        return self.exit_condition == "immediate" or self.exit_condition is None and self.interruptible is True


@dataclass
class Rule:
    loop: bool
    return_clip: str = None
    return_at: float = None
    return_blend: float = None
    return_fixed: bool = False


@dataclass
class Event:
    pool: list
    interrupt: str
    no_repeat: int


@dataclass
class Tier:
    pool: list
    after_s: list
    interval_s: list
    min_gap_s: dict
    no_repeat: int
    stance: str


class PoseFamilies:
    """animation/pose-families.json: base loops, bridges between them, each clip's start and end family."""

    def __init__(self, doc):
        self.bases = doc["bases"]
        self.base_clips = set(self.bases.values())
        self.hub = doc["hub"]
        self.bridges = doc["bridges"]
        self.gaps = {a: {b: f32(v) for b, v in row.items()} for a, row in doc["family_gaps_cm"].items()}
        self.clips = {c: (r["start"], r["end"], f32(r["start_cm"]), f32(r["end_cm"])) for c, r in doc["clips"].items()}
        self._base_family = {clip: family for family, clip in self.bases.items()}

    def family(self, clip):
        return self._base_family.get(clip) or (self.clips[clip][1] if clip in self.clips else None)

    def start_family(self, clip):
        return self._base_family.get(clip) or (self.clips[clip][0] if clip in self.clips else None)

    def gap_cm(self, a_clip, b_clip):
        a, b = self.family(a_clip), self.start_family(b_clip)
        if a is None or b is None:
            return None
        end = 0.0 if a_clip in self.base_clips else (self.clips[a_clip][3] if a_clip in self.clips else 0.0)
        start = 0.0 if b_clip in self.base_clips else (self.clips[b_clip][2] if b_clip in self.clips else 0.0)
        if a == b:
            return f32(end + start) if a in self.bases else None
        gap = self.gaps.get(a, {}).get(b)
        if gap is None:
            gap = self.gaps.get(b, {}).get(a)
        if gap is not None:
            return gap
        sides = [v for v in [end if a not in self.bases else None, start if b not in self.bases else None]
                 if v is not None]
        return max(sides) if sides else None

    def redraw_gap_cm(self, loop, clip):
        gaps = [g for g in (self.gap_cm(loop, clip), self.gap_cm(clip, loop)) if g is not None]
        return max(gaps) if gaps else None


def _outside_bust(row):
    stances = (row["stance_start"], row["stance_end"])
    if any(stance in ("air", "sit", "floor", "lie") for stance in stances):
        return True
    if "move" not in stances:
        return False
    # A turn with only root yaw is still at the same desktop position.
    root = row.get("root_motion")
    if not isinstance(root, dict):
        return True

    def excursion(axis, limit):
        values = root.get(axis)
        return isinstance(values, list) and any(isinstance(x, (int, float)) and abs(x) > limit for x in values)

    return not excursion("yaw", 1) or excursion("x", 0.01) or excursion("z", 0.01)


def _locomotion(root, pack):
    """Also exclude walk cycles whose translation is supplied by the spatial executor."""
    for file in ("locomotion.json", "directional-locomotion.json"):
        try:
            path = pack_rows.find(root, pack, "interaction", file)
            doc = _read(path) if path is not None else None
        except (OSError, ValueError):
            continue
        if not isinstance(doc, dict):
            continue
        roles, profiles = doc.get("clips"), doc.get("profiles")
        if isinstance(roles, dict):
            yield from (c for key, c in roles.items() if key.startswith("walk") and isinstance(c, str))
        if isinstance(profiles, list):
            yield from (r["clip"] for r in profiles if isinstance(r, dict) and isinstance(r.get("clip"), str))


class Pack:
    """The policy tables of one character package; root: its root, a Traversable."""

    def __init__(self, root):
        pack = _read(root / "presentation.json")
        self.id = pack["id"]
        animation = set(pack_rows.names(pack, "animation"))
        manifest = {c["name"]: c for c in _read(root / "actor" / "manifest.json")["clips"]}
        self.lengths = {name: f32(c["length"]) for name, c in manifest.items()}
        rows = _read(pack_rows.resolve(root, pack_rows.single(pack, "animation", "palette_contract")))["clips"]
        if "animation/supplemental-clips.json" in animation:
            rows = rows + _read(root / "animation" / "supplemental-clips.json")["clips"]
        self.rules = {r["name"]: Rule(loop=r["loop"], return_clip=r.get("auto_return_clip"),
                                      return_at=None if r.get("auto_return_exit_normalized") is None
                                      else f32(r["auto_return_exit_normalized"]),
                                      return_blend=None if r.get("auto_return_blend") is None
                                      else f32(r["auto_return_blend"]),
                                      return_fixed=r.get("auto_return_fixed_seconds") is True)
                      for r in rows if r["name"] in manifest}
        self.returns = {name: r.return_clip for name, r in self.rules.items() if r.return_clip}
        m = _read(root / "animation" / "intent-motion-map.json")
        named = self._named_clips(m)
        absent = sorted(named - set(manifest))
        if absent:
            LOG.warning("motion: %s: %d clips the presentation tables name are not in actor/manifest.json: %s", self.id,
                        len(absent), ", ".join(absent[:5]))
        self.absent = set(absent)
        keep = lambda c: c in manifest  # noqa: E731
        self.crossfade = f32(m["crossfade_seconds"])
        self.ordered = [c for c in m["clips"] if keep(c)]
        self.entries = {c: Entry.load(m["clips"][c]) for c in self.ordered}
        metadata = _read(root / "interaction" / "motion-metadata.json")["clips"]
        self.stances = {c: (r["stance_start"], r["stance_end"]) for c, r in metadata.items()}
        self.outside_bust = {c for c, row in metadata.items() if _outside_bust(row)}
        self.outside_bust.update(_locomotion(root, pack))
        # A stationary intro must not take us into a walk or strand us before a flying exit.
        previous = {}
        for clip, entry in self.entries.items():
            for dest in (self.next_clip(clip), entry.exit):
                if dest:
                    previous.setdefault(dest, []).append(clip)
        pending = list(self.outside_bust)
        while pending:
            for source in previous.get(pending.pop(), ()):
                if source not in self.outside_bust:
                    self.outside_bust.add(source)
                    pending.append(source)
        # Optional directed moves. The destination is the move's normal next clip,
        # so a manual preview and a draw use the same chain.
        self.moves = {}
        self.landings = {}
        for via, row in metadata.items():
            source = row.get("transition_from")
            if not source or via not in self.entries or self.loop(via):
                continue
            dest = self.entries[via].next
            if (source in self.rules and dest in self.rules and via not in (source, dest)
                    and self.posture(source) == self.start_posture(via) and self.posture(via) == self.start_posture(dest)):
                self.moves[source, dest] = via
                self.landings[via] = dest
        blends = _read(root / "interaction" / "blend-times.json")["clips"]
        self.pack_blend_in = {c: f32(r["blend_in_s"]) for c, r in blends.items()}
        self.blend_in = dict(self.pack_blend_in)
        self.blend_override = {}  # the user's blend_in seconds, which win over a graph edge's
        self.blend_out = {c: f32(r["blend_out_s"]) for c, r in blends.items() if r.get("blend_out_s") is not None}
        bindings = _read(root / "animation" / "motion-bindings.json")
        self.overview, self.relax, self.from_overview = bindings["overview"], bindings["relax"], bindings["from_overview"]
        roles = bindings.get("roles") or {}
        # The pick-up's start and end clips; None: the drag.lift and drag.land pools.
        self.lift = (roles["lift_start"], roles["lift_end"]) if "lift_start" in roles and "lift_end" in roles else None
        # The clip a lift lands with, cutting the lift's list; None: that list plays on.
        self.land = roles.get("land_start")
        self.families = None
        if "animation/pose-families.json" in animation:
            self.families = PoseFamilies(_read(root / "animation" / "pose-families.json"))
            self.normal = self.families.bases[self.families.hub]
            self.idle_bases = {self.normal, self.relax}
            # The hub rests like the relax base: a terminal idle loop, not a timed chain clip.
            if self.normal in self.entries:
                self.entries[self.normal] = Entry(intents=self.entries[self.normal].intents, interruptible=True,
                                                  complete_on_enter=True)
        else:
            self.normal = self.overview
            self.idle_bases = set(bindings.get("idle_bases") or [self.overview])
        self.library = m.get("motion_library") or {}
        self.contexts = {}
        for clip, row in self.library.items():
            if row.get("reviewed") is True and keep(clip):
                for context in dict.fromkeys(row.get("contexts") or []):
                    self.contexts.setdefault(context, []).append(clip)
        pool = lambda rows: [(r["clip"], 1 if r.get("weight") is None else r["weight"])  # noqa: E731
                             for r in rows if keep(r["clip"])]
        events = m.get("events") or {}
        unknown = sorted(set(events) - set(EVENT_RULES))
        if unknown:
            LOG.warning("motion: %s: intent-motion-map.json events agentd does not know, ignored: %s", self.id,
                        ", ".join(unknown))
            events = {k: e for k, e in events.items() if k in EVENT_RULES}
        event = lambda e, rows: Event(pool(rows), e["interrupt"], e.get("no_repeat"))  # noqa: E731
        self.pack_events = {k: event(e, e["pool"]) for k, e in events.items()}
        # A known key the pack lacks: its rules with an empty pool, which an override may fill.
        self.empty_events = {k: event(e, []) for k, e in EVENT_RULES.items() if k not in events}
        self.fill_events(())
        self.tiers = None if m.get("idle_tiers") is None else [
            Tier(pool(t["pool"]), _floats(t["after_s"]), _floats(t.get("interval_s")),
                 {c: f32(s) for c, s in (t.get("min_gap_s") or {}).items()}, t.get("no_repeat"), t.get("stance"))
            for t in m["idle_tiers"]]
        self.activities = None if m.get("activities") is None else {
            name: {mood: [c for c in clips if keep(c)] for mood, clips in lists.items()}
            for name, lists in m["activities"].items()}
        gestures = m.get("speech_gestures")
        self.gestures = None if gestures is None else ([c for c in gestures["clips"] if keep(c)],
                                                       _floats(gestures["interval_seconds"]))
        self.fidget = ([c for c in m["idle_fidget"]["clips"] if keep(c)], _floats(m["idle_fidget"]["interval_seconds"]))
        self.click_reactions = None if m.get("click_reactions") is None else [
            c for c in m["click_reactions"] if keep(c)]
        # the clip the pack declares her point starts with; None when it declares none it has
        self.point_clip = m.get("point_clip") if keep(m.get("point_clip")) else None
        # the clip her ink chain starts with, played while her ink marks hold; None when it declares none it has
        self.ink_clip = m.get("ink_clip") if keep(m.get("ink_clip")) else None
        self.excluded = self._excluded(m)
        self.actions, self.missing = self._actions(root)
        # motion-graph.json's chain keys (without it any clip of the archive starts a chain) and its edges, from -> to ->
        # edge row.
        graph = _read(root / "animation" / "motion-graph.json") if "animation/motion-graph.json" in animation else None
        self.chain_starts = None if graph is None else set(graph["chains"])
        self.edges = {}
        for e in (graph or {}).get("edges") or []:
            self.edges.setdefault(e["from"], {})[e["to"]] = e
        # the game's clips, which keep the game's blend in
        self.game_clips = {c["name"] for c in (graph or {}).get("clips") or [] if c.get("origin") == "game"}
        self.tier_postures = [t.stance or self._held_posture(t) for t in self.tiers or []]
        self.root = root
        try:
            uses = _read(root / "interaction" / "affordance-uses.json").get("uses", [])
        except FileNotFoundError:
            uses = []
        self.seat_use = next((u for u in uses if u.get("surface") == "seat" and u.get("enter")), None)
        # whether composites.json declares a floating unit, which a dispatch_unit flies; one unread or malformed is none
        try:
            composites = pack_rows.find(root, pack, "interaction", "composites.json")
            doc = _read(composites) if composites is not None else None
        except (OSError, ValueError):
            doc = None
        unit = doc.get("unit") if isinstance(doc, dict) else None
        self.unit = isinstance(unit, dict) and isinstance(unit.get("entity"), str) and unit["entity"] != ""
        # the style her annotations on other windows are drawn in, {"stroke", "color"}; None: the shell's plain lines
        annotate = doc.get("annotate") if isinstance(doc, dict) else None
        self.annotate = {"stroke": annotate["stroke"], "color": annotate["color"]} if isinstance(annotate, dict) \
            and annotate.get("stroke") in ANNOTATE_STROKES and isinstance(annotate.get("color"), str) \
            and re.fullmatch(r"#[0-9A-Fa-f]{6}", annotate["color"]) else None

    def fill_events(self, keys):
        """The event pools the chooser draws from: the pack's, and those of the empty keys among `keys`."""
        self.events = {**self.pack_events, **{k: self.empty_events[k] for k in keys if k in self.empty_events}}
        self.event_names = {k.split("@", 1)[0] for k in self.events}

    def tier_chain_clips(self, overrides):
        """The clips of every chain an idle tier draws, its pool override's too, and of each held loop's exit chain."""
        clips = set()
        for i, t in enumerate(self.tiers or []):
            key = "idle.t%d" % (i + 1)
            for c in [c for c, _ in t.pool] + self.contexts.get(key, []) + [c for c, _ in overrides.get(key, [])]:
                clips |= self.played_clips(c)
        return clips

    def played_clips(self, start):
        """start, its chain and each held loop's exit chain."""
        clips = set()
        for x in self.chain(start):
            clips.add(x)
            if x in self.entries and self.entries[x].exit:
                clips.update(self.chain(self.entries[x].exit))
        return clips

    @staticmethod
    def _named_clips(m):
        named = set(m["clips"]) | set(m.get("motion_library") or {}) | set(m["idle_fidget"]["clips"])
        named |= {r["clip"] for e in (m.get("events") or {}).values() for r in e["pool"]}
        named |= {r["clip"] for t in m.get("idle_tiers") or [] for r in t["pool"]}
        named |= {c for lists in (m.get("activities") or {}).values() for clips in lists.values() for c in clips}
        named |= set((m.get("speech_gestures") or {}).get("clips") or []) | set(m.get("click_reactions") or [])
        return named

    def _held_posture(self, tier):
        held = {p for c, _ in tier.pool for p in (self.start_posture(c), self.posture(c))}
        return next(iter(held)) if len(held) == 1 and next(iter(held)) in POSTURES else "stand"

    def _excluded(self, m):
        """Standing pool clips that start, or whose chain comes to rest, in a family no desktop pool draws from."""
        f = self.families
        if f is None:
            return {}
        pooled = {c for clips in self.contexts.values() for c in clips}
        pooled |= {c for e in self.events.values() for c, _ in e.pool} | {c for t in self.tiers or [] for c, _ in t.pool}
        pooled |= set(self.fidget[0]) | set(self.gestures[0] if self.gestures else []) | set(self.click_reactions or [])
        pooled |= {c for lists in (self.activities or {}).values() for clips in lists.values() for c in clips}
        raw = m["clips"]

        def last(c):
            seen = set()
            while c not in seen:
                seen.add(c)
                n = self.returns.get(c) or (raw.get(c) or {}).get("next") or (raw.get(c) or {}).get("exit")
                if not n:
                    break
                c = n
            return c
        excluded = {}
        for c in sorted(pooled):
            stance = self.start_posture(c)
            if stance != "stand" and stance not in LIFTED:
                continue
            if (self.library.get(c) or {}).get("unbridged") or c not in f.clips:
                continue
            end = f.clips[last(c)][1] if last(c) in f.clips else None
            family = next((x for x in (f.clips[c][0], end) if x in EXCLUDED_FAMILIES), None)
            if family:
                excluded[c] = family
        return excluded

    def _actions(self, root):
        """The action rows, and the ids of those that are unavailable or name a clip the archive lacks."""
        rows = []
        for section in ("animation", "interaction"):
            rows += _read(root / section / "actions.json")["actions"]
        missing = {r["id"] for r in rows if r.get("unavailable_reason") is not None
                   or any(c not in self.rules for c in (r.get("clips") or []) + (r.get("required_clips") or []))}
        return rows, missing

    @property
    def fixed_clips(self):
        """The base loops and the bridges between them; no chain switch turns them off."""
        fixed = self.idle_bases | {self.overview, self.relax, self.from_overview, self.normal}
        if self.families:
            fixed |= set(self.families.bases.values()) | set(self.families.bridges.values())
        return fixed

    def starts_chain(self, clip):
        return clip in self.rules and (self.chain_starts is None or clip in self.chain_starts)

    def rest_clip(self, clip):
        """Where a drawn chain from `clip` comes to rest: its last next, or a held loop's exit."""
        seen = set()
        while clip not in seen:
            seen.add(clip)
            n = self.next_clip(clip) or (self.entries[clip].exit if clip in self.entries else None)
            if not n:
                break
            clip = n
        return clip

    def standing(self, clip):
        """Starts and ends standing; a clip without metadata counts as standing."""
        return clip not in self.stances or self.stances[clip] == ("stand", "stand")

    def loop(self, clip):
        return clip in self.rules and self.rules[clip].loop

    def posture(self, clip):
        s = self.stances[clip][1] if clip in self.stances else "stand"
        return s if s in POSTURES else "stand"

    def start_posture(self, clip):
        """The posture clip starts in; a clip without metadata, or with a stance that is no posture, starts standing."""
        s = self.stances[clip][0] if clip in self.stances else "stand"
        return s if s in POSTURES else "stand"

    def event_key(self, event, posture):
        keys = [event, event + "@stand"] if posture == "stand" else [event + "@" + posture]
        return next((k for k in keys if k in self.events), None)

    def family(self, clip):
        return (self.library.get(clip) or {}).get("family") or clip

    def weight(self, clip, context, mood=None):
        e = self.library.get(clip) or {}
        w = (e.get("context_weights") or {}).get(context)
        if w is None:
            w = 1 if e.get("weight") is None else e["weight"]
        return w * 2 if mood is not None and mood in (e.get("moods") or []) else w

    def primary(self, intent):
        return next((c for c in self.ordered if intent in self.entries[c].intents), None)

    def goes_on_at(self, clip):
        """Seconds into clip at which a chain goes on from it, as the renderers' chain perform plays it: a loop timed by
        hold_seconds at its first cycle end from then, a one-shot at its exit point (auto_return_exit_normalized, else
        its end); None for a loop without hold_seconds."""
        length, e = self.lengths[clip], self.entries.get(clip)
        if self.loop(clip):
            # ActorClipPlayer.queueNext's tolerance: a whole number of cycles goes on at its last cycle end
            return None if e is None or e.hold_seconds is None \
                else f32(math.ceil(f32(e.hold_seconds - 1e-4) / length) * length)
        r = self.rules.get(clip)
        return f32(r.return_at * length) if r and r.return_at is not None else length

    def next_clip(self, clip):
        return self.returns.get(clip) or (self.entries[clip].next if clip in self.entries else None)

    def chain(self, start):
        result, c = [], start
        while c is not None and c not in result:
            result.append(c)
            c = self.next_clip(c)
        return result

    def requested_loop(self, start):
        return next((c for c in self.chain(start) if c in self.entries and self.entries[c].held), None)

    def held_chain(self, start):
        """What a request from start plays: its chain up to its held loop, then that loop's exit chain; start's whole
        chain when it holds no loop."""
        chain, held = self.chain(start), self.requested_loop(start)
        if held is None:
            return chain
        e = self.entries[held]
        return chain[:chain.index(held) + 1] + (self.chain(e.exit) if e.exit else [])

    def reaction_chain(self, start, held, end=None):
        """What a reaction from start plays: (every clip after start, the loop it holds or None, {clip: hold_seconds}
        for each other clip of start and those clips that has one: a loop loops that long, a one-shot is cut there).
        Unheld, start's chain; held, its chain up to its first loop, which it holds, then that loop's exit chain (end's
        chain when given, else the rest of start's chain)."""
        chain = self.chain(start)
        loop = next((c for c in chain if self.loop(c)), None) if held else None
        if loop is not None:
            e, at = self.entries.get(loop), chain.index(loop) + 1
            chain = chain[:at] + (self.chain(end) if end else self.chain(e.exit) if e and e.exit else chain[at:])
        timed = {c: self.entries[c].hold_seconds for c in chain
                 if c != loop and c in self.entries and self.entries[c].hold_seconds is not None}
        return chain[1:], loop, timed

    def pool_posture(self, key):
        """The posture of the event pool `key` agentd knows or of the idle tier pool `key`; None for neither."""
        if key in EVENT_RULES:
            return key.split("@", 1)[1] if "@" in key else "stand"
        return next((posture for i, posture in enumerate(self.tier_postures) if "idle.t%d" % (i + 1) == key), None)

    def pool_rejection(self, clips, posture):
        """The reason the first clip a pool in `posture` may not draw fails, None when it may draw them all. A clip passes
        when it is in the archive, starts in that posture, starts and comes to rest outside the excluded pose families,
        and its chain comes to rest in that posture, standing on a base family or connected both ways to the hub. An unbridged library clip skips the
        family checks. A grounded posture's detour plays back to the loop it left, so there its own chain is checked,
        not a held loop's exit."""
        f = self.families
        grounded = posture != "stand" and posture not in LIFTED
        for c in clips:
            if c not in self.rules or c not in self.lengths:
                return "unknown_clip"
            if self.start_posture(c) != posture:
                return "stance_mismatch"
            rest = self.chain(c)[-1] if grounded else self.rest_clip(c)
            bridged = not (self.library.get(c) or {}).get("unbridged")
            if f and bridged and (posture == "stand" or posture in LIFTED) and any(
                    x in EXCLUDED_FAMILIES for x in (f.clips[c][0] if c in f.clips else None,
                                                     f.clips[rest][1] if rest in f.clips else None)):
                return "excluded_family"
            on_base = posture != "stand" or not bridged or f is None or f.family(rest) in f.bases
            if not on_base:
                # An owned loop (for example a seat) has an exit but an event
                # alone cannot release it. Only self-completing trips can run here.
                on_base = ((self.normal, c) in self.moves and (rest, self.normal) in self.moves
                           and self.requested_loop(c) is None
                           and all(not self.loop(k) or self.goes_on_at(k) is not None for k in self.chain(c)))
            if self.posture(rest) != posture or not on_base:
                return "no_return"
        return None


class Playhead:
    """The animator's clock: the active clip and its time, and the clip it blends to."""

    def __init__(self, clip):
        self.active, self.time, self.target, self.target_time = clip, 0.0, None, 0.0
        self.blend_elapsed = self.blend_duration = 0.0
        self.first = True

    @property
    def current(self):
        return self.target or self.active

    def transition(self, clip, duration, start_time=None):
        if self.target == clip or (self.active == clip and self.target is None):
            return
        self.target, self.blend_elapsed, self.blend_duration = clip, 0.0, duration
        self.target_time = start_time if start_time is not None else (self.time if clip == self.active else 0.0)

    def advance(self, dt):
        dt = 0.0 if self.first else dt
        self.first = False
        self.time = f32(self.time + dt)
        if self.target is not None:
            self.target_time = f32(self.target_time + dt)
            self.blend_elapsed = f32(self.blend_elapsed + dt)
            if self.blend_elapsed >= self.blend_duration:
                self.active, self.time, self.target = self.target, self.target_time, None
        return dt


@dataclass
class Requested:
    start: str
    owner: tuple
    stopping: bool = False
    exiting: bool = False


@dataclass
class Staged:
    clip: str
    duration: float
    source_duration: bool
    entry: bool
    base: str
    start_time: float
    through: str = None  # the end clip of the loop it leaves, which plays out first


@dataclass
class Plan:
    """What one send or tick changed: PLANNED before and after it, the playhead and t_s before it, the clips it
    started."""
    before: dict
    after: dict
    play: tuple
    started: set
    committed: bool = False


def _appended(was, done):
    """The entries an APPENDED list `done` gained over `was`, which may have lost entries at its front meanwhile."""
    n = next(n for n in range(len(done) + 1)
             if len(done) - n <= len(was) and was[len(was) - (len(done) - n):] == done[:len(done) - n])
    return done[len(done) - n:]


@dataclass
class Seat:
    id: str
    enter: str
    loop: str
    rest: bool = False  # a rest sit: its loop boundaries give way to the rest.sleep pool
    seated: bool = False
    boundary: float = None
    detour: tuple = None


class MotionChooser:
    """One character's motion selection. `send` takes a scenario input, `tick` advances the clock; both return the
    clips started, each a choice {t_s, clip, why, id, kind, plan}: why is text for traces, id counts the chooser's
    choices, plan names what the send or tick that drew it changed (commit / refused) and kind says what it is, with
    its fields:
      pick     drawn from a pool or a requested chain's start; pool: the pool key, None for an idle variant
      gesture  a speech gesture; pool
      stage    the base she moves to before the clip `stage` starts
      bridge   a path's clip (or a bridge clip) on the way to the base `toward`
      blend    a stage or base move over a pose gap without a path (traced as motion.blend); stage when it stages
      base     back to a base
      chain    what plays after the clip `after` in its chain; step: next, exit, return (its source return) or back
               (from a detour to the loop it left)
      seat     the seat's own clip; move: enter or loop
      other    none of these"""

    def __init__(self, root, seeds=SEEDS):
        """root: the character package's root; seeds: stream -> the 32-bit value it starts at."""
        self.pack = Pack(root)
        self.package_key = None  # the Package.key_text of the library package it was built from, set by agentd
        self.seeds = dict(seeds)
        self.t_s = 0.0
        self.choices = []
        # The user's settings: the action switch table, the off chain starts, the pool overrides by key, the framing.
        self.switches, self.disabled_chains, self.pool_overrides, self.framing = {}, set(), {}, "full"
        self.tier_clips = self.pack.tier_chain_clips({})
        self.set_action_switches({})
        self._restart()

    # The user's settings, applied the way the renderer applies them.

    def set_action_switches(self, requested):
        """The whole table, a row it lacks at its default: a required row stays on, a missing one off, and the last row
        on in a section stays on. Returns [{id, reason}] for each row that differs from what was asked."""
        p = self.pack
        table, adjusted = {}, []
        for r in p.actions:
            want = requested[r["id"]] if r["id"] in requested else r.get("default_enabled") is not False
            on = r["id"] not in p.missing and (r.get("required_reason") is not None or want)
            table[r["id"]] = on
            if r["id"] in requested and on != want:
                adjusted.append({"id": r["id"], "reason": "missing" if r["id"] in p.missing else "required"})
        for section in ("talk", "react", "idle", "touch"):
            rows = [r for r in p.actions if r["section"] == section and r["id"] not in p.missing]
            if rows and not any(table[r["id"]] for r in rows):
                keep = next((r for r in rows if self.switches.get(r["id"], True)), rows[0])
                table[keep["id"]] = True
                adjusted.append({"id": keep["id"], "reason": "last_in_section"})
        self.switches = table
        self._rebuild_disabled()
        return adjusted

    def set_motion_overrides(self, chains, pools, blend_in):
        """Replaces the last overrides. An off chain turns off only its start clip; invalid clips in a known pool are
        filtered out per entry, keeping the pack's pool when no valid clip remains or when the key is unknown.
        Returns [{kind, key, reason}] for each item not applied."""
        p = self.pack
        adjusted, blends = [], {}
        self.disabled_chains, self.pool_overrides = set(), {}
        for key, on in sorted(chains.items()):
            if not p.starts_chain(key):
                adjusted.append({"kind": "chain", "key": key, "reason": "unknown_chain"})
            elif on:
                continue
            elif key in p.fixed_clips:
                adjusted.append({"kind": "chain", "key": key, "reason": "required"})
            else:
                self.disabled_chains.add(key)
        for key, rows in sorted(pools.items()):
            posture = p.pool_posture(key)
            if posture is None:
                adjusted.append({"kind": "pool", "key": key, "reason": "unknown_pool"})
                continue
            if not rows:
                continue
            kept, first_reason = [], None
            for r in rows:
                reason = p.pool_rejection([r["clip"]], posture)
                if reason is None:
                    kept.append((r["clip"], r["weight"]))
                elif first_reason is None:
                    first_reason = reason
            if kept:
                self.pool_overrides[key] = kept
            else:
                adjusted.append({"kind": "pool", "key": key, "reason": first_reason})
        for clip, seconds in sorted(blend_in.items()):
            if clip not in p.rules:
                adjusted.append({"kind": "blend_in", "key": clip, "reason": "unknown_clip"})
            elif clip in p.game_clips:
                adjusted.append({"kind": "blend_in", "key": clip, "reason": "game_clip"})
            else:
                blends[clip] = f32(seconds)
        p.blend_in, p.blend_override = {**p.pack_blend_in, **blends}, blends
        p.fill_events(self.pool_overrides)
        self._rebuild_disabled()
        self.tier_clips = p.tier_chain_clips(self.pool_overrides)
        return adjusted

    def set_framing(self, framing):
        """Allow standing gestures and in-place turns in the desktop bust camera."""
        if framing != self.framing:
            self.framing = framing
            self._rebuild_disabled()

    def _rebuild_disabled(self):
        p = self.pack
        disabled = set(self.disabled_chains)
        for r in p.actions:
            if not self.switches.get(r["id"], r.get("default_enabled") is not False):
                disabled.update(r.get("clips") or [])
        if self.framing == "bust":
            disabled.update(p.outside_bust)
        self.disabled = disabled
        self._recheck = True

    def _leave_disabled(self):
        """A loop the settings turned off while it plays gives way, at its safe exit, to the chooser's next pick."""
        clip, r = self.current, self.requested
        if self._enabled(clip) or not self.pack.loop(clip):
            return
        if r is not None:
            if not r.stopping:
                self._request(("builtin",))
        elif not self.preparation_pending:
            self._builtin()

    # Inputs and the clock.

    def send(self, item):
        kind = item["kind"]
        start = len(self.choices)
        self._open_plan()
        if kind == "sit":
            use = self.pack.seat_use
            if use is not None:
                self.sits += 1
                self._seat = Seat(use["id"], use["enter"], use["loop"], rest=item.get("variant") == "rest")
                self._call(("seat", "enter", use["id"]), lambda: self.acquire_exact(use["enter"], SEAT_BLEND))
        elif kind == "sit_variant":  # another sit took over the one she sits in: no new enter
            if self._seat:
                self._seat.rest = item.get("variant") == "rest"
        elif kind == "stand":
            # her seat goes before the plan opens: a refused choice does not seat her or stage the seat's enter again
            if self._seat is not None and self.deferred is not None and self.deferred.clip == self._seat.enter:
                self.deferred = None
            self._seat = None
            if self.exact_acquisition_pending:
                self.pending = None
            self.exact_owned, self.exact_tier, self.exact_event, self.exact_event_key = False, None, None, None
            self._open_plan()
            self._call(("input", item), self._stand)
        else:
            self._call(("input", item), lambda: self._perform(item))
        self._close_plan()
        return self.choices[start:]

    def tick(self, dt_s=1 / 60, gate=None, *, attending=False):
        """gate: what agentd would hold back before proposing it, so this frame does not draw it: "stage" every draw of
        her own, "speech" her idle tiers, fidgets and idle variants; None nothing. A held draw's clocks wait with it.
        attending: the user speaks or needs an answer; None leaves the body to a seat, walk, drag or preview."""
        start = len(self.choices)
        self.gate = gate
        self.attending = attending
        try:
            self._open_plan()
            self._seat_step()
            self.t_s += dt_s
            self._call(("tick",), lambda: self._tick(f32(dt_s)))
            self._close_plan()
        finally:
            self.gate = None
        return self.choices[start:]

    # Plans: what one send or tick drew and moved, kept until a later plan is committed, so a refused choice is undone.

    def _plan_state(self):
        return {name: copy.copy(getattr(self, name)) for name in PLANNED}

    def _open_plan(self):
        self._plan_before, self._plan = self._plan_state(), None
        self._plan_play, self._plan_started = (copy.copy(self._play), self.t_s), set()

    def _plan_id(self):
        """The id of the plan of the send or tick that runs, given at its first draw or start."""
        if self._plan is None:
            self._plan_seq += 1
            self._plan = "p%d" % self._plan_seq
        return self._plan

    def _close_plan(self):
        if self._plan is not None:
            self._plans[self._plan] = Plan(self._plan_before, self._plan_state(), self._plan_play, self._plan_started)
            while len(self._plans) > PLANS_KEPT:
                del self._plans[next(iter(self._plans))]
        self._plan_before = self._plan = None

    def commit(self, plan_id):
        """Admit and the renderer took a choice of plan_id: the plans before it are settled; it stays undoable until a
        later one is committed."""
        if plan_id not in self._plans:
            return
        self._plans[plan_id].committed = True
        for earlier in list(self._plans):
            if earlier == plan_id:
                break
            del self._plans[earlier]

    def refused(self, plan_id, reason, clip=None, time_s=0.0):
        """Admit or the renderer refused a choice of plan_id: when no later plan was committed, each of the draws,
        targets reacted to, moves, request and session the plan changed goes back to what it was before the plan,
        unless a later call changed it again, and the plan is dropped; a later plan still undoes its own. With clip:
        then interrupt(clip, time_s), the playhead on what the renderer plays; without, a playhead the plan moved goes
        back to the clip it left, which the renderer plays on."""
        ids = list(self._plans)
        if plan_id in self._plans and not any(self._plans[i].committed for i in ids[ids.index(plan_id) + 1:]):
            plan = self._plans.pop(plan_id)
            self._undo(plan, [self._plans[i] for i in ids[ids.index(plan_id) + 1:]])
            self._draw_plans = {c: i for c, i in self._draw_plans.items() if i in self._plans}
            if clip is None and self.current in plan.started:
                play, t_s = plan.play
                self.report_playhead(play.current, f32((play.target_time if play.target else play.time)
                                                       + self.t_s - t_s))
            LOG.debug("motion: plan %s refused (%s), undone", plan_id, reason)
        if clip is not None:
            self.interrupt(clip, time_s)

    def _undo(self, plan, later):
        """Puts back what plan changed and a later call did not change again; a later plan's before takes the value the
        plan found, so undoing that one does not bring the plan's back."""
        for name, was in plan.before.items():
            done, now = plan.after[name], getattr(self, name)
            if name in APPENDED:
                for x in reversed(_appended(was, done)):
                    if x in now:
                        del now[len(now) - 1 - now[::-1].index(x)]
            elif isinstance(was, dict):
                for key in set(was) | set(done):
                    old, new = was.get(key, _UNSET), done.get(key, _UNSET)
                    if old == new:
                        continue
                    if now.get(key, _UNSET) == new:
                        if old is _UNSET:
                            del now[key]
                        else:
                            now[key] = old
                    for q in later:
                        if q.before[name].get(key, _UNSET) == new:
                            # a plan that left the key as it found it keeps leaving it
                            sides = (q.before[name], q.after[name]) if q.after[name].get(key, _UNSET) == new \
                                else (q.before[name],)
                            for side in sides:
                                if old is _UNSET:
                                    del side[key]
                                else:
                                    side[key] = old
            elif was != done:
                if now == done:
                    setattr(self, name, was)
                for q in later:
                    if q.before[name] == done:
                        if q.after[name] == done:
                            q.after[name] = was
                        q.before[name] = was

    def report_playhead(self, clip, time_s):
        """The renderer's actual clip and its time, at a clip or cycle end, over the modelled ones."""
        p = self._play
        p.active, p.time, p.target = clip, f32(time_s), None

    def interrupt(self, clip, time_s, resume=False):
        """report_playhead after the renderer's base layer left what the chooser chose. When clip is none of the
        requested chain's clips (its chain, its loop's exit chain and idle variants, the detour it plays): a request
        that holds starts again from its start at the next safe exit, but an idle tier's pick is dropped, also one still
        staged behind its base, and so is a held one left again within RESTART_AGAIN_S of its restart; one that stops
        or exits is over and what it left pending goes on. resume: her body comes back from what held it a while (a
        reaction, the give-way, a walk), which is no quick leave again: a held request starts again also within
        RESTART_AGAIN_S."""
        r = self.requested
        inside = r is not None and (clip in self._request_clips(r) or self.detour_loop is not None
                                    and clip == self.current)
        self.report_playhead(clip, time_s)
        if self.posture == "stand":
            self.posture_base = None  # a later sit reaches its loop through its chain's start, not _builtin
        d = self.deferred
        if d is not None and clip not in (d.base, d.through) \
                and ((self._remembered.get(d.clip) or {}).get("pool") or "").startswith("idle.t"):
            self.deferred = self.bridging = None
            self._remembered.pop(d.clip, None)
        if r is None or inside:
            return
        tier = r.owner[0] == "activity" and r.owner[1].startswith("idle.t")
        again = not resume and self.restarted is not None and self.restarted[0] == r.owner \
            and self.t_s - self.restarted[1] < RESTART_AGAIN_S
        pending = self.pending if r.stopping or r.exiting or tier or again else ("held", r.start, r.owner)
        if pending is not self.pending:
            self.restarted = (r.owner, self.t_s)
        self._clear_requested()
        self.pending = pending

    def _request_clips(self, r):
        """Its start's chain, its held loop's exit chain and idle variants; for an idle variant's request also those of
        the loop it varies."""
        p, clips = self.pack, []
        for start in [r.start] + [c for c, e in p.entries.items() if r.start in (e.idle_variants or [])]:
            clips += p.chain(start)
            e = p.entries.get(p.requested_loop(start))
            if e is not None:
                clips += (p.chain(e.exit) if e.exit else []) + list(e.idle_variants or [])
        return clips

    def playhead(self):
        """The modelled clip, its time and, while it is still blending in, the blend's seconds (else None)."""
        p = self._play
        return (p.target, p.target_time, p.blend_duration) if p.target else (p.active, p.time, None)

    def pool(self, event, posture=None):
        """The clips and weights a standing `event` draws from, weight > 0 only, as play_event draws them and, for
        `click.single`, the renderer's click reaction; [] when neither the pack nor an override fills it. posture: the
        one that closes standing clips, the chooser's when None."""
        p = self.pack
        key = p.event_key(event, "stand")
        if event == "click.single":
            rows = self.pool_overrides.get(event) or (
                p.events[event].pool if event in p.events else [(c, 1) for c in p.click_reactions or []])
            clips, weights = [c for c, _ in rows], [w if self.open(c, posture) else 0 for c, w in rows]
        elif key is not None:
            clips, weights = self._pool(key, p.events[key].pool, posture=posture)
        else:
            return []
        return [(c, w) for c, w in zip(clips, weights) if w > 0]

    def _stand(self):
        """The seat stand-in has ended: the body stands on the clip report_playhead set, and an input kept while
        seated plays now."""
        pending, self.exact_pending_input = self.exact_pending_input, None
        if pending is None:
            self._builtin()
        elif pending[0] == "intent":
            self.apply_intent(pending[1])
        else:
            self.handle_intent(*pending[1:])

    def _perform(self, i):
        kind = i["kind"]
        if kind == "intent":
            self.handle_intent(i["intent"], i.get("state"), i.get("display_session"))
        elif kind == "activity":
            self.set_activity(i["activity"], i.get("mood"))
        elif kind == "quiet":
            self.clear_intent_presentation()
        elif kind == "text_line":
            if i["on"]:
                self.clause_gestures = False
            self.set_speech_active(i["on"])
        elif kind == "voice":
            self.set_playback_speech(i["on"])
            if i["on"]:
                self.clause_gestures = bool(i.get("clause_gestures"))
        elif kind == "clause":
            if not self._body_busy():
                self.apply_intent(i["intent"])
        elif kind == "clause_end":
            self.retract_gesture(i["intent"])
        elif kind == "semantic":  # agentd hands back the intent its own gestures took, without a clip
            self.semantic = i["intent"]
        elif kind == "event":
            if i["key"] == "user.hover":
                self.hover_region = i.get("region")
            elif i["key"] == "click.repeat":
                if self.last_click is None or f32(self.clock - self.last_click) > CLICK_RUN_GAP:
                    self.click_run = self.clock
                self.last_click = self.clock
            self.play_event(i["key"])
        else:
            raise ValueError("unknown motion input kind %s" % kind)

    def _restart(self):
        """A fresh controller on the overview loop, every stream at its seed; its first frame has no length."""
        p = self.pack
        self._play = Playhead(p.overview)
        self.attending = False
        self.last_attention = None
        self._rand = dict(self.seeds)
        self.semantic, self.clock, self.waiting_event = "idle", 0.0, None
        self.clause_gestures = False
        self.deferred, self.bridging = None, None
        self.handover = None  # the clip a bridge handed over to, while the chooser may still blend into it
        self.intent_held = self.playback_speech = self.speech = self.speech_held = False
        self.last_feedback = None
        self.activity, self.activity_start, self.last_intent_key, self.last_intent_start = "idle", None, None, None
        self.directed = self.directed_mood = None  # the Director's activity and its mood; None before it gives one
        self.last_input = ("idle", None, None)  # handle_intent's arguments of the last intent
        self.session_key = self.session_intent = self.waiting_until = None
        self.requested, self.pending = None, None
        self.restarted = None  # (owner, t_s) of the held request interrupt last started again
        self.held_idle_at = self.exit_boundary = self.activity_mood = None
        self.completing = False
        self.departed_base = self.posture_base = self.posture_event = self.detour_loop = None
        self.fidget_due = None  # (mood,) of the Director's fidget while it waits for her held loop's cycle end
        self.fidget_clip = None  # the clip that fidget's detour drew
        self.exact_owned, self.exact_pending_input, self.exact_event, self.exact_event_key = False, None, None, None
        self.since_user = float("inf")
        self.idle_clock = self.speech_clock = self.idle_total = 0.0
        self.tier_clock = self.tier_interval = 0.0
        self.exact_tier = self.lifted_tier = None
        self.tier, self.tier_enter, self.tier_last = -1, None, {}
        self.climbed = False  # the highest tier of her posture drew: once its pick has played she climbs again
        self.drawn, self.drawn_at = [], {}
        self.reacted = {}  # an event family (_target) -> the target she last reacted to in it
        self.intent_session = None
        self.hover_region = None  # the region of the last hover sent
        self.click_run = self.last_click = None  # clock times: the first repeat click of the run, the last one
        self.sits = 0  # sits sent: each is a seat of its own for the seated activity's detour
        self.next_fidget = self._range(p.fidget[1], "fidget")
        self.next_gesture = self._range(p.gestures[1], "gesture") if p.gestures else 0.0
        self._seat = None
        self._transitions, self._draws, self._remembered = [], {}, {}
        self._draw_plans = {}  # clip -> the plan that drew it, until it starts
        self._plans, self._plan_seq, self._plan_before, self._plan = {}, 0, None, None
        # Each move over a pose gap without a path ({from, to, from_clip, to_clip, gap_cm, blend_s, skipped}), for
        # agentd to trace as motion.blend; skipped: a change of stance she did not make.
        self.blends, self._blended, self._missing = [], set(), None
        self.gate = None  # tick's gate while a tick runs
        self._before = self._probe()
        self._call(("tick",), lambda: self._tick(0.0))

    # Naming each start.

    def _probe(self):
        return (self._play.active, self._play.target, self.detour_loop)

    def _call(self, kind, body):
        """Runs one host call and names the clips it started: a draw names its clip, also when that clip starts in a
        later call; a start no draw chose is named by the chain, the requested owner or the base it reaches. Each
        choice carries the plan of the draw that chose it, else of this call."""
        opened = self._plan_before is None
        if opened:
            self._open_plan()
        self._transitions, self._blended = [], set()
        body()
        self._plan_started.update(to for _, to in self._transitions)
        if kind[0] == "tick" and not self._transitions:
            if opened:
                self._close_plan()
            return
        before, self._before = self._before, self._probe()
        started = {to for _, to in self._transitions}
        if kind[0] == "seat":
            d = self.deferred
            if d and d.entry and d.clip not in started:
                self._remembered[d.clip] = self._seat_choice(kind)
                self._draw_plans[d.clip] = self._plan_id()
        else:
            for clip, tag in self._draws.items():
                # A pick read off a stream without a step leaves no draw to name a later start by.
                if clip not in started and tag[0] != "fidget" and tag[1] != "speech_gestures":
                    self._remembered[clip] = self._resolve(tag, self._play.active)
        draws, self._draws = self._draws, {}
        t_s = round(self.t_s * 1000) / 1000
        for frm, to in self._transitions:
            if to not in (self._play.active, self._play.target):
                continue  # a later move of this call replaced it before it played
            choice = self._classify(frm, to, before, kind, draws)
            if to in self._blended and choice["kind"] in ("stage", "base"):
                choice["kind"] = "blend"
            self.choices.append({"t_s": t_s, "clip": to, "why": choice.pop("why"), "id": "c%d" % (len(self.choices) + 1),
                                 **choice})
        if opened:
            self._close_plan()

    def _tag(self, clip, tag):
        self._draws[clip] = tag
        self._draw_plans[clip] = self._plan_id()

    def _drawn_plan(self, clip):
        return self._draw_plans.get(clip) or self._plan_id()

    def _seat_choice(self, kind):
        """A seat call's choice: the seat's own enter or loop, or a detour drawn from a pool within it."""
        if kind[1] in ("enter", "loop"):
            return {"kind": "seat", "move": kind[1], "why": kind[1] + " " + kind[2]}
        return {"kind": "pick", "pool": kind[3], "why": kind[2]}

    def _resolve(self, tag, frm):
        """A drawn clip's choice: a pick from its pool, or a speech gesture."""
        p = self.pack
        if tag[0] == "tier":
            return {"kind": "pick", "pool": tag[1],
                    "why": tag[1] + (" detour from " + self.detour_loop if self.detour_loop else "")}
        if tag[0] == "event":
            pool = p.event_key(tag[1], p.posture(frm)) or p.event_key(tag[1], "stand") or tag[1]
            return {"kind": "pick", "pool": pool, "why": pool + " in " + self.detour_loop if self.detour_loop else pool}
        if tag[0] == "activity":
            return {"kind": "pick", "pool": "activity." + tag[2], "why": tag[1]}
        if tag[0] == "speech_gesture":
            return {"kind": "gesture", "pool": tag[1], "why": tag[1]}
        return {"kind": "pick", "pool": None if tag[0] == "held_variant" else tag[1], "why": tag[1]}

    def _classify(self, frm, to, before, kind, draws):
        """The choice that starts `to`: {kind, why, plan, ...} (see MotionChooser)."""
        d, b = self.deferred, self.bridging
        staged = d is not None and d.entry
        if staged and d.base == to and d.clip != to:
            return {"kind": "stage", "stage": d.clip, "why": "base before " + d.clip, "plan": self._drawn_plan(d.clip)}
        if self._seat and to == self._seat.loop and frm in self.pack.landings:
            return {**self._seat_choice(("seat", "loop", self._seat.id)), "plan": self._plan_id()}
        if b and b[0] == to:
            return {"kind": "bridge", "toward": b[1], "why": "toward " + b[1],
                    "plan": self._drawn_plan(d.clip) if staged else self._plan_id()}
        if staged and d.through == to:
            return {**self._fallback(frm, to, before, kind), "plan": self._drawn_plan(d.clip)}
        if kind[0] == "seat":
            return {**self._seat_choice(kind), "plan": self._plan_id()}
        if to in draws or to in self._remembered:
            plan = self._draw_plans.pop(to, None) or self._plan_id()
            remembered = self._remembered.pop(to, None)
            return {**(self._resolve(draws[to], frm) if to in draws else remembered), "plan": plan}
        return {**self._fallback(frm, to, before, kind), "plan": self._plan_id()}

    def _fallback(self, frm, clip, before, kind):
        p = self.pack
        active, target, detour = before
        if detour == clip:
            return {"kind": "chain", "step": "back", "after": frm, "why": "detour back to " + clip}
        r = self.requested
        if r and r.start == clip:
            owner = r.owner
            if owner[0] == "activity":
                if owner[1].startswith("idle.t"):
                    return {"kind": "pick", "pool": owner[1], "why": owner[1]}
                return {"kind": "pick", "pool": "activity." + owner[1], "why": self._activity_why(owner[1])}
            if owner[0] == "session":
                pool = p.event_key(owner[1], p.posture(frm)) or owner[1]
                return {"kind": "pick", "pool": pool, "why": pool}
            return {"kind": "pick", "pool": "intent." + owner[1], "why": "intent." + owner[1] + " primary"}
        for c in [x for x in (frm, target, active) if x is not None]:
            if p.next_clip(c) == clip:
                rule = p.rules.get(c)
                source = rule is not None and rule.return_clip == clip
                return {"kind": "chain", "step": "return" if source else "next", "after": c,
                        "why": ("source return of " if source else "next of ") + c}
            if c in p.entries and p.entries[c].exit == clip:
                return {"kind": "chain", "step": "exit", "after": c, "why": "exit of " + c}
        use = p.seat_use
        if use is not None and clip in (use["enter"], use["loop"]):  # a seat move a later frame started
            move = "enter" if clip == use["enter"] else "loop"
            return {"kind": "seat", "move": move, "why": move + " " + use["id"]}
        if kind[0] == "input" and kind[1]["kind"] in ("intent", "clause") and self.last_intent_start == clip \
                and self.last_intent_key:
            return {"kind": "pick", "pool": "intent." + self.last_intent_key,
                    "why": "intent." + self.last_intent_key + " primary"}
        bridges = set(p.families.bridges.values()) if p.families else set()
        if clip in bridges:
            return {"kind": "bridge", "why": "bridge clip"}
        if frm in bridges:
            return {"kind": "base", "why": "end of " + frm}
        bases = p.idle_bases | {p.relax, p.normal, p.overview, p.from_overview} | (
            p.families.base_clips if p.families else set())
        if clip in bases:
            if kind[0] == "tick" and frm in p.rules and p.rules[frm].return_at is not None:
                return {"kind": "base", "why": "auto return of " + frm}
            return {"kind": "base", "why": "return to base"}
        return {"kind": "other", "why": "unclassified"}

    def _activity_why(self, name):
        return "activity." + name + (" mood " + self.activity_mood if self.activity_mood is not None else "")

    # Random streams.

    def _step(self, stream):
        self._rand[stream] = lcg(self._rand[stream])
        return self._rand[stream]

    def _range(self, r, stream):
        x = self._step(stream)
        return f32(r[0] + f32(f32(f32(r[1] - r[0]) * (x >> 8)) / 16777216))

    def _draw(self, clips, weights, no_repeat, stream):
        """A weighted pick that leaves out the families of the last `no_repeat` picks and the last one's; it falls back
        to only the last one's family when that leaves weight, else to none. No step when nothing can be drawn."""
        p = self.pack
        history = self.drawn
        last = {p.family(history[-1])} if history else set()
        recent = {p.family(c) for c in (history[-no_repeat:] if no_repeat > 0 else [])} | last

        def left(out):
            return sum(w for c, w in zip(clips, weights) if p.family(c) not in out)
        out = recent if left(recent) > 0 else (last if left(last) > 0 else set())
        total = left(out)
        if total == 0:
            return None
        r = (self._step(stream) >> 8) % total
        for c, w in zip(clips, weights):
            if p.family(c) in out:
                continue
            r -= w
            if r >= 0:
                continue
            history.append(c)
            del history[:-HISTORY]
            self.drawn_at[c] = self.clock
            return c
        return None

    def _pool(self, context, fallback, allowed=None, posture=None):
        p = self.pack
        ok = lambda c: self.open(c, posture) and (allowed is None or allowed(c))  # noqa: E731
        if context in self.pool_overrides:
            rows = self.pool_overrides[context]
            return [c for c, _ in rows], [w if ok(c) else 0 for c, w in rows]
        variants = p.contexts.get(context) or []
        if variants:
            return variants, [p.weight(c, context) if ok(c) else 0 for c in variants]
        return [c for c, _ in fallback], [w if ok(c) else 0 for c, w in fallback]

    # State the rules read.

    @property
    def current(self):
        return self._play.current

    @property
    def posture(self):
        return self.pack.posture(self.current)

    @property
    def seated(self):
        """Her sit's enter has played and she sits on its loop."""
        return self._seat is not None and self._seat.seated

    @property
    def moving(self):
        """A path's bridge plays, or the clip it handed over to still blends in: a change now would cut that move."""
        return self.bridging is not None or self.handover is not None and self._play.target == self.handover

    @property
    def speaking(self):
        return self.speech or self.playback_speech

    @property
    def exact_acquisition_pending(self):
        return bool(self.pending) and self.pending[0] == "exact"

    @property
    def preparation_pending(self):
        return self.deferred is not None or self.exact_acquisition_pending

    def _body_busy(self):
        return self._seat is not None

    def _one_shot_left(self):
        """Seconds the one-shot she plays or blends into has left to its end; None while none plays."""
        p, a = self.pack, self._play
        clip, time = (a.target, a.target_time) if a.target else (a.active, a.time)
        length = p.lengths.get(clip)
        if not length or p.loop(clip) or (clip == a.active and self._played_out(clip)):
            return None
        return f32(length - time)

    def _one_shot_playing(self):
        """A one-shot she plays or blends into has not reached its end and has at most ONE_SHOT_HOLD_S left."""
        left = self._one_shot_left()
        return left is not None and left <= ONE_SHOT_HOLD_S

    def _enabled(self, clip):
        return clip not in self.disabled

    def _drawable(self, clip):
        return self._enabled(clip) and clip not in self.pack.excluded and clip not in self.pack.absent

    def open(self, clip, posture=None):
        """She may draw clip: posture closes the standing clips, hers when None, and then a clip that starts in another
        stance needs a path from what she plays."""
        if not self._drawable(clip) or self._seated_blocks(clip, posture):
            return False
        frm = self._leaving()
        return posture is not None or not self._crosses(frm, clip) or self.path(frm, clip) is not None

    def _resting(self, clip):
        p = self.pack
        return clip in p.idle_bases or (p.posture(clip) != "stand" and p.loop(clip))

    def _seated_blocks(self, clip, posture=None):
        p, posture = self.pack, posture or self.posture
        return posture != "stand" and clip in p.stances and p.stances[clip][0] == "stand" and not (
            posture in LIFTED and clip == p.normal)

    def _lifted_posture(self, name):
        p = self.pack
        lists = (p.activities or {}).get(name) if name else None
        for clips in (lists or {}).values():
            for c in clips:
                loop = p.requested_loop(c) if self._drawable(c) else None
                if loop and p.posture(loop) in LIFTED:
                    return p.posture(loop)
        return None

    def _lifted_activity(self, name, key):
        posture = self._lifted_posture(name)
        if posture is None:
            return False
        return key is None or self.pack.event_key(key, posture) is not None or key not in URGENT_EVENTS

    def _busy(self, a, b):
        return a in BUSY_EVENTS and b in BUSY_EVENTS

    def _continues_state(self, a, b):
        return a == b or self._busy(a, b)

    def _responding(self):
        return (self.speaking or self.attending or self.semantic not in ("idle", "think")
                or SESSION_EVENTS.get(self.last_input[1]) in URGENT_EVENTS)

    def _engaged_base(self):
        p = self.pack
        return p.normal if p.families and self._responding() else p.relax

    def _standing_rest(self):
        """Keep the renderer's actual starting pose. Change bases only while the body is free,
        through the same authored moves as actions. Never replace a missing move with a slide."""
        p, a = self.pack, self._play
        if (not p.families or self.attending is None or self.gate == "stage" or self.moving
                or a.target is not None or a.active not in p.idle_bases or not self.ready()
                or self.deferred or self.detour_loop or self.waiting_event):
            return
        goal = self._engaged_base()
        if goal == a.active or not self._enabled(goal):
            return
        if goal == p.relax:
            # Let the normal loop breathe once on arrival and after the last response.
            # Gaps between words or a follow-up question keep her facing the user.
            quiet = a.time if self.last_attention is None else min(a.time, self.clock - self.last_attention)
            if quiet < p.lengths[p.normal]:
                return
        path = self.path(a.active, goal)
        if path and path[0] != goal:
            self._transition(goal, p.crossfade)

    def _leaving(self):
        a = self._play
        if self.pack.families and a.target is not None and a.blend_elapsed < f32(a.blend_duration * 0.5):
            return a.active
        return a.current

    def _target(self, key):
        """(family, target) of an event that reacts once per target: a session's state edge (the busy states one), the
        user's attention, a click run; None for an event without one."""
        if key.startswith("session."):
            return "session", (self.intent_session, "busy" if key in BUSY_EVENTS else key)
        if key in ATTENTION_EVENTS:
            return "attention", (key, self.hover_region if key == "user.hover" else None)
        if key == "click.repeat":
            return "click", self.click_run
        return None

    @staticmethod
    def _state_edge(state, display_session):
        """The session state an intent shows, the busy states one."""
        event = SESSION_EVENTS.get(state or "")
        return display_session, "busy" if event in BUSY_EVENTS else event

    def _shown(self, key):
        target = self._target(key)
        return target is not None and self.reacted.get(target[0], _UNSET) == target[1]

    def _react(self, key):
        target = self._target(key)
        if target is not None:
            self.reacted[target[0]] = target[1]

    def _set_requested(self, **changes):
        if self.requested:
            for k, v in changes.items():
                setattr(self.requested, k, v)

    # Starting clips.

    def _transition(self, clip, duration, source_duration=False, entry=False, staged_at=None, over_gap=False,
                    start_time=None, keep_staged=False, ends_first=False):
        """Starts `clip`; False when it does not start, True when it starts, waits staged or already plays. A drawn
        chain start (`entry`) with pose families first moves to its start family's base and waits there; a move to
        another family takes the first clip of its path(). A move to another stance (but along a chain) without a path
        does not start: she stays in her stance and it is noted in `blends` (skipped), and an authored edge into it over
        a pose gap is noted too; a move to another family over a pose gap without a path blends over that gap and is
        noted.
        `keep_staged`: a bridge or source return handing over to the base keeps the clip staged there. `ends_first`: a
        move that is not urgent and would stage at a base plays the loop it leaves out through that loop's end clip
        first."""
        p, a = self.pack, self._play
        if p.moves:
            source = self._leaving()
            if self.bridging and self.current in p.landings:
                return clip in (self.current, p.landings[self.current])
            via = p.moves.get((source, p.landings.get(clip, clip)))
            if via and start_time is None and self._enabled(via) and self._enabled(p.landings[via]):
                if self.current != via:
                    if not keep_staged:
                        self.deferred = None
                    self.handover = None
                    a.transition(via, p.blend_in.get(via, duration), None)
                    self.bridging = (via, p.landings[via], False)
                    self._transitions.append((source, via))
                    self._missing = None
                    if source in p.idle_bases:
                        self.departed_base = source
                return True
        if self._seated_blocks(clip):
            self.deferred = None
            return False
        if a.target == clip or (a.active == clip and a.target is None) or (
                a.active == clip and clip in p.rules and not p.rules[clip].loop):
            self.deferred = None
            return True
        frm, f = self._leaving(), p.families
        target, bridge, slide = clip, None, None
        blend = duration if source_duration else p.blend_in.get(clip, duration)
        crosses = not over_gap and self._crosses(frm, clip)
        if crosses:
            steps = self.path(frm, clip)
            if not steps:
                gap = f.gap_cm(frm, clip) if f else None
                self._note_blend(frm, clip, self._family(frm), self._start_family(clip), gap, None)
                self.deferred = None
                return False
            if steps[0] != clip:
                target = bridge = steps[0]
            blend = self._leg_blend(frm, steps[0], duration if steps[0] != clip else blend)
            gap = self._edge_gap(self._edge(frm, steps[0]) or {})
            if gap is not None and gap > SEAMLESS_CM:  # an authored blend into another stance
                self._note_blend(frm, steps[0], self._family(frm), self._start_family(steps[0]), gap, blend)
                self._blended.add(target)
        elif entry and f:
            d = self.deferred
            if d and d.entry and d.clip == clip and d.through:
                through = d.through if a.current == d.through and not self._played_out(d.through) else None
            else:
                e = p.entries.get(frm) if ends_first and p.loop(frm) and frm not in p.fixed_clips else None
                through = (e.exit or e.next) if e and self._stage_base(clip, f) else None
            if through:
                if a.current != through:
                    self._transition(through, p.crossfade, over_gap=True)
                self.deferred = Staged(clip, duration, source_duration, True, None, start_time, through)
                return True
            base = staged_at or self._stage_base(clip, f)
            if base and (a.active != base or a.target is not None):
                if (self.bridging[1] if self.bridging else None) != base:
                    self._transition(base, p.crossfade)
                self.deferred = Staged(clip, duration, source_duration, True, base, start_time)
                return True
        if not crosses and f and (entry or clip in f.base_clips or clip in p.idle_bases):
            if self.bridging and self.bridging[1] == clip and self.bridging[0] in (a.active, a.target):
                self.deferred = None
                return True
            fa, fb = f.family(frm), f.start_family(clip)
            steps = self.path(frm, clip) if fa and fb and fa != fb else None
            if steps:
                if steps[0] != clip:
                    target = bridge = steps[0]
                blend = self._leg_blend(frm, steps[0], duration if steps[0] != clip else blend)
            else:
                gap = f.gap_cm(frm, clip)
                if gap is not None and gap > SEAMLESS_CM:
                    blend = max(blend, blend_seconds(gap))
                    if fa and fb and fa != fb:
                        slide = (fa, fb, gap)
            if frm in p.blend_out:
                blend = max(blend, p.blend_out[frm])
            if slide:
                self._note_blend(frm, clip, *slide, blend)
                self._blended.add(clip)
        elif not crosses and f:
            # a chain's next step, a detour, a seat's pick or its way back, a source return: a chain's step blends over
            # its pose gap, and any of them to another family without a leg to the clip itself blends and is noted
            fa, fb = f.family(frm), f.start_family(clip)
            across = fa and fb and fa != fb and self.path(frm, clip) != [clip]
            gap = f.gap_cm(frm, clip) if over_gap or across else None
            if gap is not None and gap > SEAMLESS_CM:
                blend = max(blend, blend_seconds(gap))
                if across:
                    self._note_blend(frm, clip, fa, fb, gap, blend)
                    self._blended.add(clip)
        d = self.deferred
        if not (keep_staged and d and d.entry and d.base == clip):
            self.deferred = None
        self.handover = None
        a.transition(target, blend, start_time)
        if frm in p.idle_bases and staged_at is None:
            self.departed_base = frm
        self.bridging = (bridge, clip, entry) if bridge else None
        self._transitions.append((frm, target))
        self._missing = None
        return True

    def path(self, frm, clip):
        """The clips that carry her from frm to where clip starts without a slide, in order: [] when frm ends there, one
        clip on a direct leg (clip itself, or one that ends where clip starts), else two over the hub (one into the
        hub, one from it); None without. A clip starts at its start family in its start stance, and ends at its family
        in its stance; family other is no place, so only a leg to clip itself reaches a clip that starts there. A leg
        goes to a clip that starts or ends at another place: a pose-families bridge; a motion-graph.json edge from frm,
        or from the base of the family frm ends in, to a clip that starts in the stance frm ends in, of kind bridge or
        over no pose gap past SEAMLESS_CM (the measured gap when the runtime's is unknown); or an edge from frm of an
        AUTHORED kind into another stance, whatever its gap. In a pack without pose families, or for a clip without a
        family, a family is the clip's stance."""
        # An exact pair can lead to a contact pose that has no named base family.
        # Use the same admission as _transition, including disabled handoffs.
        via = self.pack.moves.get((frm, clip))
        if via and self._enabled(via) and self._enabled(clip):
            return [via]
        at, to = self._place(frm), self._start_place(clip)
        if to is not None and at == to:
            return []
        legs = self._legs(frm)
        if clip in legs:
            return [clip]
        if to is None:
            return None
        direct = next((t for t in legs if self._place(t) == to), None)
        if direct is not None:
            return [direct]
        f = self.pack.families
        hub = (f.hub, self.pack.posture(f.bases[f.hub])) if f else ("stand", "stand")
        if hub in (at, to):
            return None
        for t1 in legs:
            if self._place(t1) == hub:
                t2 = next((t for t in self._legs(t1) if t == clip or self._place(t) == to), None)
                if t2 is not None:
                    return [t1, t2]
        return None

    def _legs(self, frm):
        p, f = self.pack, self.pack.families
        at = self._place(frm)
        family, stance = at
        out = [c for key, c in (f.bridges.items() if f else ()) if key.split(">", 1)[0] == family]
        base = f.bases.get(family) if f else None
        for source in dict.fromkeys(x for x in (frm, base) if x is not None):
            for to, e in p.edges.get(source, {}).items():
                kinds = e.get("kinds") or [e.get("kind")]
                if self.pack.start_posture(to) != stance:
                    if source == frm and AUTHORED.intersection(kinds):
                        out.append(to)
                elif "bridge" in kinds or self._edge_gap(e) is None or self._edge_gap(e) <= SEAMLESS_CM:
                    out.append(to)
        return [c for c in dict.fromkeys(out) if c != frm and c in p.rules and c in p.lengths and self._enabled(c)
                and (self._place(c) != at or self._start_place(c) != at)]

    @staticmethod
    def _edge_gap(e):
        """A motion-graph edge's pose gap: the runtime's family gap, else the measured one."""
        return e["runtime_gap_cm"] if e.get("runtime_gap_cm") is not None else e.get("gap")

    def _place(self, clip):
        return self._family(clip), self.pack.posture(clip)

    def _start_place(self, clip):
        family = self._start_family(clip)
        return None if family == OTHER_FAMILY else (family, self.pack.start_posture(clip))

    def _edge(self, frm, clip):
        """The motion-graph edge of a leg from frm to clip: from frm, else from the base of the family frm ends in."""
        p, f = self.pack, self.pack.families
        base = f.bases.get(self._family(frm)) if f else None
        return p.edges.get(frm, {}).get(clip) or p.edges.get(base, {}).get(clip)

    def _family(self, clip):
        f = self.pack.families
        return (f.family(clip) if f else None) or self.pack.posture(clip)

    def _start_family(self, clip):
        f = self.pack.families
        return (f.start_family(clip) if f else None) or self.pack.start_posture(clip)

    def _crosses(self, frm, clip):
        """clip starts in another stance than frm ends in, and does not go on from frm along its chain."""
        p, e = self.pack, self.pack.entries.get(frm)
        if p.next_clip(frm) == clip or e is not None and (e.exit == clip or clip in (e.idle_variants or [])):
            return False
        return p.posture(frm) != self.pack.start_posture(clip)

    def _leg_blend(self, frm, clip, duration):
        """The blend into a path's clip: the user's blend_in for it, else its leg's edge's blend_s, else the pack's
        blend_in or duration."""
        p = self.pack
        if clip in p.blend_override:
            return p.blend_override[clip]
        e = self._edge(frm, clip)
        if e is not None and e.get("blend_s") is not None:
            return f32(e["blend_s"])
        return p.blend_in.get(clip, duration)

    def _note_blend(self, frm, clip, fa, fb, gap, blend):
        """One move over a pose gap without a path for `blends`; blend None: a change of stance she does not make,
        noted once until she starts another clip or tries another one."""
        if blend is None:
            if self._missing == (frm, clip):
                return
            self._missing = (frm, clip)
        self.blends.append({"from": fa, "to": fb, "from_clip": frm, "to_clip": clip,
                            "gap_cm": None if gap is None else round(gap, 1),
                            "blend_s": None if blend is None else round(blend, 3), "skipped": blend is None})
        del self.blends[:-HISTORY]

    def _played_out(self, clip):
        p, a = self.pack, self._play
        return a.active == clip and a.target is None and a.time >= f32((p.goes_on_at(clip) or p.lengths[clip]) - EPS)

    def _stage_base(self, clip, f):
        if clip not in f.clips:
            return None
        start = f.clips[clip][0]
        base = f.bases.get(start)
        now = f.family(self._leaving())
        if base is None or base == clip or now is None or not (now != start or self.bridging is not None):
            return None
        return base

    def _advance_bridge(self):
        b, a, p = self.bridging, self._play, self.pack
        if not b:
            return
        if b[0] not in (a.active, a.target):
            self.bridging = None
            return
        if a.target is not None or b[0] not in p.lengths:
            return
        length, r = p.lengths[b[0]], p.rules.get(b[0])
        if b[0] in p.landings:
            if a.time + EPS < length:
                return
            self.bridging = None
            dest = b[1]
            if not self._enabled(dest):
                dest = p.normal if p.posture(b[0]) == "stand" else self.posture_base
            if dest:
                self._transition(dest, p.blend_out.get(b[0], 0.0), source_duration=True, over_gap=True, keep_staged=True)
                self.handover = a.target
            return
        at = f32(r.return_at * length) if r and r.return_at is not None else f32(length - p.crossfade)
        if a.time < at:
            return
        self.bridging = None
        # a drawn chain start goes in as one again, so the rest of its path plays
        if r and r.return_blend is not None:
            self._transition(b[1], f32(r.return_blend * (1 if r.return_fixed else length)), source_duration=True,
                             entry=b[2], keep_staged=True)
        else:
            self._transition(b[1], p.crossfade, entry=b[2], keep_staged=True)
        self.handover = a.target

    def _builtin(self, duration=0.25, verbatim=False):
        p, a = self.pack, self._play
        self.activity_start = None
        posture = self.posture
        if posture != "stand":
            base = self.posture_base
            if base and base != self.current and p.posture(base) == posture:
                self._transition(base, duration, source_duration=verbatim)
            else:
                self.deferred = None
            return
        if self.semantic == "idle" and not self.speaking:
            if self.current in p.idle_bases:
                self.deferred = None
            else:
                self._transition(self.departed_base or p.normal, duration, source_duration=verbatim)
        elif p.families:
            self._transition(self._engaged_base(), duration, source_duration=verbatim)
        elif a.active == p.overview and a.target is None:
            self._transition(p.from_overview, duration, source_duration=verbatim)
        elif p.from_overview not in (a.active, a.target) and a.active != p.relax:
            self._transition(p.relax, duration, source_duration=verbatim)

    # Requested chains: a held loop, an intent, a reaction or a session event that owns the body until it ends.

    def _clear_requested(self):
        self.requested = self.pending = self.exit_boundary = self.held_idle_at = None
        self.posture_event = self.detour_loop = self.fidget_due = self.fidget_clip = None

    def _request(self, value):
        self.pending = value
        if self.requested and not self.requested.stopping:
            self.requested.stopping = True
            self.exit_boundary = None
        self._advance_requested()

    def _hold(self, start, owner):
        cur = self.requested
        if cur and cur.owner == owner and not cur.exiting:
            cur.stopping = False
            self.pending = self.exit_boundary = None
            return
        if self.pending and self.pending[0] == "held" and self.pending[2] == owner:
            return
        self._request(("held", start, owner))

    def _safe_exit(self, clip):
        p, a = self.pack, self._play
        if a.target is not None:
            return False
        e = p.entries.get(clip)
        if e is None or e.exits_at_once:
            return True
        length = p.lengths.get(clip)
        if not length or length <= 0:
            return True
        if not p.loop(clip):
            return a.time >= f32(length - EPS)
        if not self.exit_boundary or self.exit_boundary[0] != clip:
            cycle = float(math.floor(f32(a.time / length)))
            at_boundary = a.time > 0 and abs(f32(a.time - f32(cycle * length))) < EPS
            self.exit_boundary = (clip, a.time if at_boundary else f32(f32(cycle + 1) * length))
        return a.time >= f32(self.exit_boundary[1] - EPS)

    def _finish_requested(self):
        self.requested = self.exit_boundary = self.activity_start = self.held_idle_at = None
        self.posture_event = self.detour_loop = self.fidget_due = self.fidget_clip = None
        pending, self.pending = self.pending, None
        self.completing = True
        try:
            if pending:
                self._perform_request(pending)
            else:
                self._builtin()
        finally:
            self.completing = False

    def _perform_request(self, value):
        kind, p = value[0], self.pack
        if kind == "held":
            _, start, owner = value
            if not self._drawable(start) or not self._transition(
                    start, p.crossfade, entry=True,
                    ends_first=owner[0] == "activity" or (owner[0] == "session" and not self._urgent(owner[1]))):
                return
            self.requested = Requested(start, owner)
            self.held_idle_at = None
            self.intent_held = False
            self.activity_start = start if owner[0] == "activity" else None
        elif kind == "intent":
            self.apply_intent(value[1])
        elif kind == "event":
            self.play_event(value[1])
        elif kind == "exact":
            self._start_exact(value[1], value[2], value[3], acquiring=True)
        elif kind == "semantic":
            self.handle_intent(*value[1:])
        elif kind == "builtin":
            self._builtin()

    def _advance_requested(self):
        """True while a requested chain owns policy advancement."""
        p, a = self.pack, self._play
        if self.requested is None and self.pending is None:
            return False
        if self._body_busy() and not self.exact_acquisition_pending:
            return True
        if self.requested is None:
            if not (a.target is None and self._safe_exit(a.active) and self.pending is not None):
                return True
            pending, self.pending, self.exit_boundary = self.pending, None, None
            self._perform_request(pending)
            return True
        held = self.requested
        if held.stopping and not held.exiting and self.detour_loop is None and self.current not in p.chain(held.start):
            self.deferred = None
            self._finish_requested()
            return True
        if a.target is not None or self.deferred is not None:
            return True
        clip = a.active
        e, loop = p.entries.get(clip), p.loop(clip)
        if held.exiting:
            if loop or clip not in p.lengths or a.time >= f32(p.goes_on_at(clip) - EPS):
                if not loop and e and e.next:
                    self._transition(e.next, p.crossfade, over_gap=True)
                else:
                    self._finish_requested()
            return True
        if held.stopping and e and e.held:
            if not self._safe_exit(clip):
                return True
            posture = self.posture
            # A session loop hands over to an air or boss take-off at its cycle edge, without its exit.
            if held.owner[0] == "session" and self.pending and self.pending[0] == "held" \
                    and self.pending[2][0] == "activity" and self._lifted_posture(self.pending[2][1]):
                self._finish_requested()
            elif e.exit:
                self._set_requested(exiting=True)
                self.exit_boundary = None
                self._transition(e.exit, p.crossfade, over_gap=True)
            elif posture in LIFTED:
                self._set_requested(exiting=True)
                self.exit_boundary = None
                self._transition(p.normal, p.blend_out.get(clip, p.crossfade), source_duration=True)
            else:
                self._finish_requested()
            return True
        if held.stopping and e and e.exit and self._safe_exit(clip):
            self._set_requested(exiting=True)
            self.exit_boundary = None
            self._transition(e.exit, p.crossfade, over_gap=True)
            return True
        if e and e.held:
            self._advance_held(held, clip, e)
            return True
        at = p.goes_on_at(clip) if clip in p.lengths else 0.0
        done = at is not None and a.time >= f32(at - EPS)
        if done:
            if e and e.next:
                self._transition(e.next, p.crossfade, over_gap=True)
            elif self.detour_loop:
                back, self.detour_loop, self.fidget_clip = self.detour_loop, None, None
                self._transition(back, self._detour_blend(back, clip), source_duration=True)
            else:
                self._finish_requested()
        return True

    def _advance_held(self, held, clip, e):
        """A held loop: a posture event's detour, the Director's fidget, a lifted posture's tier detour, or an idle
        variant."""
        p = self.pack
        if self.gate == "stage":
            return
        if self.posture_event and not held.stopping:
            if self._safe_exit(clip):
                key, self.posture_event, self.exit_boundary = self.posture_event, None, None
                self._detour(key, clip)
            return
        if self.fidget_due is not None and held.owner[0] == "activity" and not held.stopping and not self.gate:
            if self._safe_exit(clip):
                (mood,), self.fidget_due, self.exit_boundary = self.fidget_due, None, None
                self.fidget_clip = self._draw(*self._activity_pool("fidget", mood, self._detours(clip)), "activity")
                if self.fidget_clip:
                    self._tag(self.fidget_clip, ("activity", "activity.fidget detour from " + clip, "fidget"))
                    self.detour_loop, self.held_idle_at = clip, None
                    self._transition(self.fidget_clip, self._detour_blend(clip, self.fidget_clip), source_duration=True)
            return
        if held.owner[0] == "activity" and not held.stopping and self.lifted_tier is not None \
                and self._safe_exit(clip):
            posture, i = self.posture, self.lifted_tier
            self.lifted_tier = self.exit_boundary = None
            pick = self._draw_tier(i, self._posture_only(posture))
            if pick:
                self._tag(pick, ("tier", "idle.t%d" % (i + 1)))
                self.detour_loop, self.held_idle_at = clip, None
                self._transition(pick, self._detour_blend(clip, pick), source_duration=True)
            return
        if held.owner[0] == "activity" and not held.stopping and not self.speaking and not self.gate \
                and e.idle_variants and e.idle_interval_s:
            if self.held_idle_at is None:
                self.held_idle_at = f32(self.clock + self._range(e.idle_interval_s, "tier"))
            if self.clock >= self.held_idle_at and self._safe_exit(clip):
                available = [v for v in e.idle_variants if self.open(v)]
                pick = self._draw(available, [p.weight(v, "activity.relax") for v in available], 1, "tier")
                if pick:
                    loop = next(c for c in sorted(p.entries) if pick in (p.entries[c].idle_variants or []))
                    self._tag(pick, ("held_variant", "idle_variants of " + loop))
                    self.requested = Requested(pick, held.owner)
                    self.exit_boundary = self.held_idle_at = None
                    self._transition(pick, p.crossfade)
                else:
                    self.held_idle_at = f32(self.clock + self._range(e.idle_interval_s, "tier"))

    def _posture_only(self, posture):
        p = self.pack
        return lambda c: p.requested_loop(c) is None and c in p.stances and p.stances[c][0] == posture \
            and p.posture(c) == posture

    def _detours(self, loop):
        """Which clips she may play as a one-shot detour from loop and back to it."""
        p, fits = self.pack, self._posture_only(self.pack.posture(loop))
        return lambda c: fits(c) and not p.loop(c) and self.open(c)

    def _detour(self, key, loop):
        pick = self._draw_posture(key, loop, loops=True)
        if not pick:
            return
        self._tag(pick, ("event", key))
        self.detour_loop, self.held_idle_at = loop, None
        self._transition(pick, self._detour_blend(loop, pick), source_duration=True)
        self._react(key)

    def _detour_blend(self, loop, clip):
        p = self.pack
        gap = p.families.redraw_gap_cm(loop, clip) if p.families else None
        return max(p.blend_in.get(clip, p.crossfade), blend_seconds(gap) if gap is not None else 0.0)

    def _draw_posture(self, key, loop, loops):
        p = self.pack
        pool_key = p.event_key(key, p.posture(loop))
        if pool_key is None:
            return None
        e = p.events[pool_key]
        clips, weights = self._pool(pool_key, e.pool)
        weights = [w if p.requested_loop(c) is None and (loops or not p.loop(c)) else 0 for c, w in zip(clips, weights)]
        return self._draw(clips, weights, 2 if e.no_repeat is None else e.no_repeat, "event")

    # Exact owners (the seat).

    def acquire_exact(self, clip, blend=0.25, verbatim=False):
        if clip not in self.pack.rules:
            return False
        if self.exact_owned:
            return self._start_exact(clip, blend, verbatim, acquiring=False)
        if self.pending and self.pending[0] == "exact" and self.pending[1] == clip:
            return True
        if self._seated_blocks(clip) and not self._stance_allows_preparation(clip):
            return False
        self._request(("exact", clip, blend, verbatim))
        return True

    def _stance_allows_preparation(self, clip):
        p = self.pack
        if not self._seated_blocks(clip):
            return True
        loop = p.requested_loop(self.requested.start) if self.requested else None
        exit = p.entries[loop].exit if loop else None
        last = p.chain(exit)[-1] if exit else None
        return last is not None and last in p.stances and p.stances[last][1] == "stand"

    def _start_exact(self, clip, blend, verbatim, acquiring):
        p = self.pack
        if clip not in p.rules or self._seated_blocks(clip):
            return False
        if self.deferred and self.deferred.clip == clip and self.deferred.entry:
            return True
        staged = acquiring and p.families is not None and self._stage_base(clip, p.families) is not None
        if not self._transition(clip, blend, source_duration=verbatim, entry=staged, ends_first=True):
            return False
        self._clear_requested()
        self.activity_start, self.intent_held, self.exact_owned = None, False, True
        return True

    def tier_pick(self, loop):
        """For an exact owner holding `loop`: a clip of the idle tier due for its posture that starts and ends in it,
        with its length and loop flag; nil while none is due. It plays nothing itself."""
        p = self.pack
        posture = p.posture(loop)
        i = self.exact_tier
        if not self.exact_owned or self.exact_event_key is not None or posture == "stand" or i is None \
                or p.tier_postures[i] != posture:
            return None
        self.exact_tier = None
        pick = self._draw_tier(i, self._posture_only(posture))
        if pick is None:
            return None
        return pick, p.lengths[pick], p.loop(pick)

    def posture_pick(self, key, loop, taken=False):
        """For an exact owner holding `loop`: a clip of `key`'s pool for the loop's posture, recorded as the event's
        start, with its length and loop flag; None standing, without one, or, for a key not just taken (her seated
        activity's), once it played within this sit. It plays nothing itself."""
        p = self.pack
        posture, seat = p.posture(loop), (self.sits, key)
        if posture == "stand" or not taken and self.reacted.get("seat") == seat:
            return None
        pick = self._draw_posture(key, loop, loops=True)
        if pick is None:
            return None
        if taken:
            self._react(key)
        if not taken or key in SEATED_ACTIVITIES.values():  # her seated activity's pool played within this sit
            self.reacted["seat"] = seat
        return pick, p.lengths[pick], p.loop(pick)

    def _seat_boundary(self, s, t):
        """The seat loop's boundary at which _seat_step hands over next, its loop at time t."""
        length = self.pack.lengths[s.loop]
        return s.boundary if s.boundary is not None else f32(
            f32(float(math.floor(f32(f32(t + SEAT_BLEND) / length))) + 1) * length)

    def loop_left(self):
        """Seconds until what her base layer plays next comes to a loop boundary, where an activity ends without
        cutting its loop: seated, where her seat hands over from its loop or its detour (_seat_step); else the end of
        the loop's cycle. None while it blends, before her seat's loop and on a clip that does not loop."""
        p, a, s = self.pack, self._play, self._seat
        if a.target is not None:
            return None
        if s is not None:
            if not s.seated:
                return None
            end = (s.detour[1] if a.active == s.detour[0] else None) if s.detour \
                else self._seat_boundary(s, a.time) if a.active == s.loop else None
            return None if end is None else max(0.0, float(end - SEAT_BLEND - a.time))
        length = p.lengths.get(a.active)
        if not length or not p.loop(a.active):
            return None
        return float(f32(f32(float(math.floor(f32(a.time / length))) + 1) * length) - a.time)

    def _seat_step(self):
        """HostSeat's sit.seat use: enter, loop, and at each loop boundary a detour: the held session event's seated pool
        clip, else on a rest sit a rest.sleep clip, else the due seated tier's clip."""
        s = self._seat
        if s is None or self.preparation_pending:
            return
        p, a = self.pack, self._play
        clip, t = a.active, a.time

        def loop_again(blend=SEAT_BLEND, verbatim=False):
            self._call(("seat", "loop", s.id), lambda: self.acquire_exact(s.loop, blend, verbatim))
        if not s.seated:
            if clip == s.enter and t >= f32(p.lengths[s.enter] - SEAT_BLEND):
                loop_again()
            elif clip == s.loop:
                s.seated = True
            return
        if s.detour:
            if clip == s.loop and a.target is None:
                s.detour = None
            else:
                # An authored return takes the loop's last pose. Only a crossfade
                # needs to start while the detour still plays.
                via = p.moves.get((clip, s.loop))
                lead = 0.0 if via and self._enabled(via) else SEAT_BLEND
                if clip == s.detour[0] and a.target is None and t + EPS >= f32(s.detour[1] - lead):
                    gap = p.families.redraw_gap_cm(s.loop, clip) if p.families else None
                    loop_again(max(SEAT_RETURN, blend_seconds(gap) if gap is not None else 0.0), verbatim=True)
                return
        if not (clip == s.loop and a.target is None):
            s.boundary = None
            return
        at = s.boundary = self._seat_boundary(s, t)
        if t < f32(at - SEAT_BLEND):
            return
        s.boundary = None
        if self.gate == "stage":
            return
        due, event, self.exact_event = self.exact_tier, self.exact_event, None
        pick = event and self.posture_pick(event, s.loop, taken=True)
        key = event if pick else "rest.sleep" if s.rest else SEATED_ACTIVITIES.get(self.directed)
        if key and not pick:
            pick = self.posture_pick(key, s.loop)
        if pick:
            pool = p.event_key(key, p.posture(s.loop))
            why = "%s seat posturePick" % pool
        else:
            pick = self.tier_pick(s.loop)
            pool = "idle.t%d" % ((due + 1) if due is not None else 0)
            why = pool + " seat tierPick"
        if pick is None:
            return
        clip, length, loops = pick
        s.detour = (clip, f32(length * max(1.0, float(math.ceil(f32(SEAT_HOLD_S / length))))) if loops else length)
        blend = self._detour_blend(s.loop, clip)
        self._call(("seat", "pick", why, pool), lambda: self.acquire_exact(clip, blend, verbatim=True))

    # Intents, speech and activities.

    def apply_intent(self, intent):
        p = self.pack
        if intent == "none":
            return True
        if intent not in INTENTS:
            return False
        if self.exact_owned or self.exact_acquisition_pending:
            self.semantic, self.exact_pending_input = intent, ("intent", intent)
            self.exact_event = self.exact_event_key = None
            return True
        start = p.primary(intent)
        if start and self._enabled(start) and p.requested_loop(start):
            self.semantic = intent
            self._hold(start, ("intent", intent))
            return True
        if self.requested or self.pending:
            self.semantic = intent
            self._request(("intent", intent))
            return True
        if not self.completing and intent == self.semantic and self.current in p.entries:
            return True
        self.semantic = intent
        if self._body_busy():
            self.intent_held = True
            return True
        if not self._mapped_intent(intent):
            self._builtin()
        return True

    def _mapped_intent(self, intent):
        p = self.pack
        current, start = self.current, p.primary(intent)
        candidates = p.contexts.get("intent." + intent)
        if not self.clause_gestures and candidates:
            if self.last_intent_key == intent and current in p.chain(self.last_intent_start):
                return True
            context = "intent." + intent
            start = self._draw(candidates, [p.weight(c, context) if self.open(c) else 0 for c in candidates], 3,
                               "activity")
            if start:
                self._tag(start, ("intent", context))
        if start and not self._enabled(start):
            start = None
        self.last_intent_key, self.last_intent_start = intent, start
        if start:
            if current in p.chain(start):
                return True
            self.activity_start = None
            self._transition(start, p.crossfade, entry=True)
            return True
        if self.completing:
            return False
        entry = p.entries.get(current)
        if intent == "speak" and entry and current in p.chain(self.activity_start):
            self.activity_start = None
            self._transition(entry.exit or self._engaged_base(), p.crossfade, over_gap=True)
            return True
        if entry is None or entry.interruptible is True:
            return False
        if entry.exit:
            self._transition(entry.exit, p.crossfade, over_gap=True)
        return True

    def retract_gesture(self, intent):
        p = self.pack
        if self.exact_owned or self.exact_acquisition_pending:
            return
        if self.requested and self.requested.owner == ("intent", intent):
            self._request(("builtin",))
            return
        start = self.last_intent_start if self.last_intent_key == intent else p.primary(intent)
        if self.current in p.chain(start):
            self.activity_start = None
            self._builtin()

    def set_playback_speech(self, on):
        if self.playback_speech == on:
            return
        self.playback_speech = on
        self._feedback()

    def set_speech_active(self, on):
        self.speech = on
        self._feedback()

    def _feedback(self):
        intent = "speak" if self.speaking else "idle"
        if intent == self.last_feedback and self.current in self.pack.entries:
            return
        # Speech starting or ending moves her base: a one-shot she plays finishes first.
        self.speech_held = self.moving or self._one_shot_left() is not None
        if self.speech_held:
            return
        self.last_feedback = intent
        self.apply_intent(intent)
        if intent == "idle":  # speech ended: she shows the last intent again, not the idle her speech left
            intent, state, display_session = self.last_input
            # clear_intent_presentation's "speak" stands for no session's intent
            self.handle_intent("idle" if intent == "speak" else intent, state, display_session)

    def set_activity(self, name, mood=None):
        """The Director's activity, the only one whose pools give her a full-body clip of an activity: as an intent
        that changes it did, it goes in with the last intent."""
        if (name, mood) == (self.directed, self.directed_mood):
            return
        if self._aside(self.directed, self.last_input[1]) and not self._aside(name, self.last_input[1]):
            self.reacted.pop("session", None)  # back from it, her working session's clip plays again
        self.directed, self.directed_mood = name, mood
        self.handle_intent(*self.last_input)

    def fidget(self, mood=None):
        """The Director's fidget while her held activity's loop plays: at the loop's next cycle end a detour to a clip
        of the fidget activity's pool and back to the loop (_advance_held). Whether she takes it so; else it goes in as
        the fidget activity (set_activity)."""
        p, r = self.pack, self.requested
        loop = r is not None and not r.stopping and r.owner[0] == "activity" and p.requested_loop(r.start)
        if not loop or not self._activity_pool("fidget", mood, self._detours(loop))[0]:
            return False
        self.fidget_due = (mood,)
        return True

    def _aside(self, activity, state):
        """The Director's activity sets the pool of a session in a busy state aside: relax for her idle tiers, a wait
        the pack lists for its own clip."""
        return state in BUSY and (activity == "relax" or activity == "wait" and "wait" in (self.pack.activities or {}))

    def offers(self, name):
        """Whether the pack plays activity `name` in an air or boss posture of its own, from a start she may draw and
        reach from standing, and each of its loops there has a way back to standing: an exit whose chain ends standing,
        or a path to her base."""
        p, lists = self.pack, (self.pack.activities or {}).get(name) if name else None
        loops = {p.requested_loop(c) for clips in (lists or {}).values() for c in clips if self._drawable(c)
                 and (not self._crosses(p.normal, c) or self.path(p.normal, c) is not None)}
        lifted = [loop for loop in loops if loop and p.posture(loop) in LIFTED]
        return bool(lifted) and all(self._lands(loop) for loop in lifted)

    def _lands(self, loop):
        p, e = self.pack, self.pack.entries.get(loop)
        if e is not None and e.exit:
            return p.posture((p.chain(e.exit) or [e.exit])[-1]) == "stand"
        return self.path(loop, p.normal) is not None

    def acting(self, name):
        """Whether the one-shot of activity `name` waits for what holds her body to end before it is drawn, waits staged
        to start or plays its chain, up to the end of its last clip that goes on."""
        start, p, d = self.activity_start, self.pack, self.deferred
        if name == "fidget" and (self.fidget_due is not None
                                 or self.detour_loop is not None and self.fidget_clip is not None):
            return True
        if self.directed == name and self.pending is not None and self.pending[0] == "semantic":
            return True
        if self.activity != name or start is None:
            return False
        if d is not None and d.clip == start:
            return True
        chain = [c for c in p.chain(start) if c in p.lengths and p.goes_on_at(c) is not None]
        return self.current in chain and not (self.current == chain[-1] and self._played_out(self.current))

    def handle_intent(self, intent, state=None, display_session=None):
        p = self.pack
        activity, mood = self.directed, self.directed_mood
        edge = self._state_edge(state, display_session) != self._state_edge(*self.last_input[1:])
        if edge:
            self.reacted.pop("session", None)  # a new state edge plays its clip
        self.last_input = (intent, state, display_session)
        self.intent_session = display_session
        waits = activity == "wait" and self._aside(activity, state)  # her wait, not the session's pool
        if activity == "relax" and state in BUSY:  # the Director's relax spell: her idle tiers, no session pool
            intent, state, activity = "idle", None, None  # nor a held relax chain, which holds the tiers off
        event = SESSION_EVENTS.get(state or "")
        if (self.exact_owned or self.exact_acquisition_pending) and intent in INTENTS:
            self.semantic = intent
            self.exact_pending_input = ("semantic", *self.last_input)
            key = event if event in p.event_names else None
            if edge or key != self.exact_event_key:
                if edge or not self._busy(key, self.exact_event_key) or self.exact_event is not None:
                    self.exact_event = key
                self.exact_event_key = key
            return True
        key = event if event in p.event_names and intent in INTENTS else None
        current = p.entries.get(self.current)
        takes_off = self._lifted_posture(activity) is not None and current is not None and current.held
        r = self.requested
        if key and r and r.owner[0] == "session" and self._continues_state(r.owner[1], key) and not waits:
            if not r.stopping and not takes_off:
                self._hold_session(intent, key, mood)
                return True
        lifted_hold = self._lifted_activity(activity, key)
        if intent in INTENTS and (key is None or lifted_hold or waits) \
                and self._requested_activity(intent, activity, mood):
            if self.waiting_event and self.waiting_event == self.session_key \
                    and self.waiting_event not in ONE_SHOT_SESSIONS:
                self._clear_waiting()
            previous = self.session_key
            self.session_key = key if lifted_hold else None
            self.semantic = intent
            if lifted_hold and key and key != previous and self.posture in LIFTED:
                self.session_intent = intent
                self.play_event(key)
            return True
        # A held posture keeps its owner unless the event is urgent and has no pool there.
        posture, r = self.posture, self.requested
        if key and r and not r.stopping and posture != "stand" and posture not in LIFTED and (
                p.event_key(key, posture) is not None or key not in URGENT_EVENTS):
            self._hold_session(intent, key, mood)
            self.intent_held = False
            self.play_event(key)
            return True
        # A repeat of the state whose held loop waits to start keeps that wait.
        if key is not None and not edge and key == self.session_key and intent == self.session_intent \
                and self.pending and self.pending[0] == "held" and self.pending[2] == ("session", key):
            return True
        if (self.requested or self.pending) and intent in INTENTS:
            self.semantic = intent
            self._request(("semantic", *self.last_input))
            return True
        # A change within the busy state is no new edge: it keeps the chain, or the wait for it.
        flip = key != self.session_key and self._busy(key, self.session_key)
        if flip and self.waiting_event == self.session_key:
            self.waiting_event = key
        if key != self.session_key and self.waiting_event and self.waiting_event == self.session_key \
                and self.waiting_event not in ONE_SHOT_SESSIONS:
            self._clear_waiting()
        if key is None:
            self.session_key = None
            ok = self.apply_intent(intent)
        else:
            self.semantic = self.session_intent = intent
            self.intent_held = False
            self.session_key = key
            if not self._shown(key):
                played = self.play_event(key)
                if not played and self.waiting_event != key and self.current not in p.entries:
                    self._builtin()
            ok = True
        if ok:
            shown = not waits if key is not None else p.primary(intent) is not None
            self._apply_activity(intent, activity, mood, shown)
        return ok

    def _hold_session(self, intent, key, mood):
        self.semantic, self.session_key, self.session_intent, self.activity_mood = intent, key, intent, mood

    def _requested_activity(self, intent, name, mood):
        """A sustained activity: a chain with a held loop that plays until another intent or activity."""
        p = self.pack
        if self.speaking or name is None or name not in (p.activities or {}):
            return False
        lists = p.activities[name]
        owner = ("activity", name, intent)
        held_owner = self.requested.owner if self.requested else (
            self.pending[2] if self.pending and self.pending[0] == "held" else None)
        # An air or boss activity keeps its hold across intents.
        if self._lifted_posture(name) and held_owner and held_owner[0] == "activity" and held_owner[1] == name:
            owner = ("activity", name, held_owner[2])
        if (self.requested and self.requested.owner == owner) or (
                self.pending and self.pending[0] == "held" and self.pending[2] == owner):
            self.activity, self.activity_mood = name, mood
            if self.requested:
                self._hold(self.requested.start, owner)
            return True
        context = "activity." + name
        listed = lists[mood or ""] if (mood or "") in lists else lists.get("*", [])
        explicit = [c for c in listed if self._drawable(c) and p.requested_loop(c)]
        variants = [c for c in p.contexts.get(context, []) if self._drawable(c) and p.requested_loop(c)]
        candidates = explicit or variants
        if not candidates:
            return False
        weights = [1] * len(candidates) if explicit else [p.weight(c, context, mood) for c in candidates]
        start = self._draw(candidates, weights, 2 if explicit else 3, "activity")
        if start is None:
            return False
        self.activity, self.activity_mood = name, mood
        self._tag(start, ("activity", self._activity_why(name), name))
        self._hold(start, owner)
        return True

    def _apply_activity(self, intent, name, mood, shown):
        """A one-shot activity: one chain that ends at the base; none while the session's pool or the intent's own clip
        shows the input (shown)."""
        p = self.pack
        a = name if name in ONE_SHOT_ACTIVITIES or name in (p.activities or {}) else "idle"
        if a == self.activity:
            return
        self.activity = a
        if self._body_busy():
            return
        lists = (p.activities or {}).get(a)
        if lists is None or self.speaking or shown:
            return
        current = p.entries.get(self.current)
        if not self.completing and current and current.interruptible is not True:
            return
        pick, weights, no_repeat = self._activity_pool(a, mood, self.open)
        if not pick:
            return
        self.activity_start = self._draw(pick, weights, no_repeat, "activity")
        if self.activity_start:
            self._tag(self.activity_start, ("activity", self._activity_why(a), a))
            self._transition(self.activity_start, p.crossfade, entry=True, ends_first=True)

    def _activity_pool(self, a, mood, allowed):
        """The clips allowed() passes of one-shot activity a's pool, their weights and no_repeat: its library context's
        clips, else the pack's list for mood; none when the pack lists no activity a."""
        p = self.pack
        lists = (p.activities or {}).get(a)
        if lists is None:
            return [], [], 0
        context = "activity." + a
        variants = p.contexts.get(context) or []
        if variants:
            pick = [c for c in variants if allowed(c)]
            return pick, [p.weight(c, context, mood) for c in pick], 3
        listed = lists[mood or ""] if (mood or "") in lists else lists.get("*", [])
        pick = [c for c in listed if allowed(c)]
        return pick, [1] * len(pick), 2 if p.events or p.tiers is not None else 0

    def clear_intent_presentation(self):
        p = self.pack
        self.last_input = ("speak" if self.speaking else "idle", None, None)  # an activity's replay is no session's
        if self.waiting_event and self.waiting_event.startswith("session."):
            self._clear_waiting()
        r = self.requested
        if r and r.owner[0] == "activity" and r.owner[2] == "idle" and not r.stopping and not self.exact_owned:
            self.session_key = self.session_intent = None
            return  # her own idle activity is no task's presentation: it plays on
        self.session_key = self.session_intent = self.activity_start = None
        self.activity = "idle"
        intent = "speak" if self.speaking else "idle"
        if self.exact_owned or self.exact_acquisition_pending or self.requested or self.pending:
            self.intent_held = False
            self.apply_intent(intent)
            return
        self.semantic = intent
        self.intent_held = self._body_busy()
        if self.intent_held:
            return
        e = p.entries.get(self.current)
        if e and e.interruptible is not True:
            if e.exit:
                self._transition(e.exit, p.crossfade, over_gap=True)
            return
        self.deferred = None
        self._builtin()

    # Events.

    def _clear_waiting(self):
        self.waiting_event = self.waiting_until = None

    def drop_event(self, key):
        """The event `key`, sent and waiting to start, does not start: what plays in its place stands for it."""
        if self.waiting_event == key:
            self._clear_waiting()

    def look_away(self):
        """What she last looked at to a side is gone: her next look to either side reacts again."""
        if self.reacted.get("attention", (None,))[0] in ("look.left", "look.right"):
            del self.reacted["attention"]

    def ready(self):
        """Whether an intent or an event plays at once rather than waiting behind a loop, a pending change or a
        seat."""
        return not (self.exact_owned or self.exact_acquisition_pending or self.requested or self.pending
                    or self._body_busy())

    def gesture_ready(self, intent):
        """A gesture for intent may play over her idle base: she plays one without a blend, a move or a request, and
        the pack maps a clip to intent."""
        p = self.pack
        clip, _, blend = self.playhead()
        return blend is None and clip in p.idle_bases and not self.moving and self.ready() \
            and bool(p.primary(intent) or p.contexts.get("intent." + intent))

    def play_event(self, key):
        p = self.pack
        if self.exact_owned or self.exact_acquisition_pending or self._shown(key):
            return False
        posture = self.posture
        known = key in p.event_names
        if posture != "stand" and known:
            if p.event_key(key, posture) is not None:
                r = self.requested
                loop = p.requested_loop(r.start) if r else None
                if r and not r.stopping and self.pending is None and loop and p.posture(loop) == posture:
                    self.posture_event = key
                    return True
            else:
                # Without a pool here only an urgent event leaves, through the posture's exit.
                if not (key in URGENT_EVENTS and p.event_key(key, "stand") is not None):
                    return False
                if self.requested is None and self.pending is None:
                    e = p.entries.get(self.current)
                    if not (e and e.exit) or p.posture((p.chain(e.exit) or [e.exit])[-1]) != "stand":
                        return False
                    self.requested = Requested(self.current, ("session", key))
                self._request(("event", key))
                return True
        if (self.requested or self.pending) and known:
            self._request(("event", key))
            return True
        r = self._start_event(key)
        if r == "waiting":
            if self.waiting_event != key:
                self.waiting_until = f32(self.clock + 60)
            self.waiting_event = key
        elif self.waiting_event == key:
            self._clear_waiting()
        return r is None

    def _urgent(self, key):
        """The event cuts what plays at once: the user's own, a high one, or one that needs the user."""
        p = self.pack
        pool_key = p.event_key(key, self.posture) or p.event_key(key, "stand")
        return key in URGENT_EVENTS or pool_key is not None and p.events[pool_key].interrupt in ("user", "high")

    def _start_event(self, key):
        p, a = self.pack, self._play
        if key not in p.event_names:
            return "unknown"
        posture = self.posture
        pool_key = p.event_key(key, posture)
        if pool_key is None:
            return "posture"
        e = p.events[pool_key]
        level = e.interrupt
        if self._shown(key):
            return "shown"
        if self.playback_speech if level == "user" else self.speaking:
            return "waiting" if key.startswith("session.") else "speaking"
        entry = p.entries.get(self.current)
        # An event that is neither the user's nor needs the user waits for a one-shot she plays to end.
        if level != "user" and (self._body_busy() or (key not in URGENT_EVENTS and self._one_shot_playing()) or (
                level == "high" and self.since_user < 1.5) or (
                level == "mid" and entry is not None and entry.interruptible is not True) or (
                level == "low" and (a.target is not None or not self._resting(a.active) or self.semantic != "idle"))):
            return "waiting"
        clips, weights = self._pool(pool_key, e.pool)
        pick = self._draw(clips, weights, 2 if e.no_repeat is None else e.no_repeat, "event")
        if pick is None:
            return "empty"
        self._tag(pick, ("event", key))
        if posture != "stand" and self._resting(self.current):
            self.posture_base = self.current
        if p.requested_loop(pick):
            self._hold(pick, ("session", key))
        else:
            self._transition(pick, p.crossfade, entry=True, ends_first=not self._urgent(key))
        self._react(key)
        if level == "user":
            self.since_user = 0.0
        self.activity_start = None
        return None

    # The frame.

    def _tick(self, dt):
        p, a = self.pack, self._play
        d = self.deferred
        if d and (self.requested is None or not self._body_busy() or self.exact_acquisition_pending):
            self._transition(d.clip, d.duration, source_duration=d.source_duration, entry=d.entry, staged_at=d.base,
                             start_time=d.start_time)
        dt = a.advance(dt)
        self.clock += dt
        if self._responding():
            self.last_attention = self.clock
        self.since_user += dt
        self._advance_bridge()  # also on the way to an exact owner's clip, which waits at the bridge's base
        if self.exact_owned:
            self.exact_tier = None if self.gate else self._due_tier(dt)
            return
        if self.requested:
            self.lifted_tier = self._due_tier(dt) if (self.posture in LIFTED or self._relax_loop()) and not self.gate \
                else None
        if self._recheck:
            self._recheck = False
            self._leave_disabled()
        if self.speech_held and not self.moving and self._one_shot_left() is None:
            self.speech_held = False
            self._feedback()
        if self._advance_requested():
            return
        if self.intent_held and not self._body_busy():
            self.intent_held = False
            if not self._mapped_intent(self.semantic):
                self._builtin()
        self._advance_events()
        self._standing_rest()
        self._advance_tiers(dt)
        self._advance_mapped(dt)
        e, r = p.entries.get(a.active), p.rules.get(a.active)
        if not (self._body_busy() and e and e.held) and a.target is None and r and r.return_at is not None \
                and a.time >= f32(p.lengths[a.active] * r.return_at):
            duration = f32((r.return_blend or 0.0) * (1 if r.return_fixed else p.lengths[a.active]))
            if r.return_clip:
                destination = r.return_clip
            elif p.tiers is not None and self.semantic == "idle" and not self.speaking:
                destination = self.departed_base or p.normal
            else:
                destination = self._engaged_base()
            self._transition(destination, duration, source_duration=r.return_clip is not None, keep_staged=True)

    def _advance_events(self):
        a = self._play
        if self.gate == "stage":
            return
        if self.waiting_until is not None and self.clock >= self.waiting_until:
            self._clear_waiting()
        if self.waiting_event and a.target is None and self._start_event(self.waiting_event) != "waiting":
            self._clear_waiting()

    def _due_tier(self, dt):
        """Advances the idle tier clocks; the tier due now, None while none is."""
        p, a = self.pack, self._play
        if p.tiers is None:
            return None
        current, posture, relax = self.current, self.posture, self._relax_loop()

        def rest(clip):
            return clip in p.idle_bases or clip == relax \
                or (posture != "stand" and posture in p.tier_postures and self._resting(clip))
        bridge = p.families is not None and current in p.families.bridges.values() \
            or self.bridging is not None and current == self.bridging[0]
        if self.semantic != "idle" or self.speaking or (not rest(current) and current not in (p.relax, p.from_overview)
                                                        and current not in self.tier_clips and not bridge):
            self.idle_total = self.tier_clock = 0.0
            self.tier, self.tier_enter, self.climbed = -1, None, False
            return None
        if self.climbed and a.target is None and rest(a.active):
            self.idle_total, self.tier, self.tier_enter, self.climbed = 0.0, -1, None, False
        if self.tier_enter is None:
            self.tier_enter = [self._range(t.after_s, "tier") for t in p.tiers]
        self.idle_total = f32(self.idle_total + dt)
        if a.target is not None or not rest(a.active):
            self.tier_clock = 0.0
            return None
        self.tier_clock = f32(self.tier_clock + dt)
        reached = -1
        for i, enter in enumerate(self.tier_enter):
            if self.idle_total >= enter and p.tier_postures[i] == posture:
                reached = i
        if reached < 0 or (reached == self.tier and self.tier_clock < self.tier_interval):
            return None
        return reached

    def _relax_loop(self):
        """The loop her held relax activity holds, where she rests as on an idle base; None while none holds."""
        r = self.requested
        if r is None or r.stopping or r.owner[:2] != ("activity", "relax"):
            return None
        return self.pack.requested_loop(r.start)

    def _draw_tier(self, i, allowed=None):
        """Restarts tier i's interval and draws from its pool. With pose families a clip starting in the family she
        is in comes first, unless all of those were drawn within no_repeat."""
        p = self.pack
        self.tier = i
        t = p.tiers[i]
        cooldown = t.after_s[0]
        self.tier_interval = self._range(t.interval_s or t.after_s, "tier")
        self.tier_clock = 0.0

        def ok(c):
            at = self.drawn_at.get(c)
            return (allowed is None or allowed(c)) and not (
                c in t.min_gap_s and at is not None and f32(self.clock - at) < t.min_gap_s[c]) and not (
                at is not None and f32(self.clock - at) < cooldown)
        clips, weights = self._pool("idle.t%d" % (i + 1), t.pool, ok)
        if len(clips) > 1 and i in self.tier_last:
            weights = [0 if c == self.tier_last[i] else w for c, w in zip(clips, weights)]
        no_repeat = 2 if t.no_repeat is None else t.no_repeat
        f = p.families
        now = f.family(self._leaving()) if f else None
        if now is not None:
            recent = {p.family(c) for c in self.drawn[-max(1, no_repeat):]}
            same = [w if (f.start_family(c) == now or (p.library.get(c) or {}).get("unbridged"))
                    and p.family(c) not in recent else 0 for c, w in zip(clips, weights)]
            if any(w > 0 for w in same):
                weights = same
        pick = self._draw(clips, weights, no_repeat, "tier")
        if pick:
            self.tier_last[i] = pick
            same = [j for j, posture in enumerate(p.tier_postures) if posture == p.tier_postures[i]]
            if len(same) > 1 and i == same[-1]:  # the highest tier of its posture: the next idle stretch climbs again
                self.climbed = True
        return pick

    def _advance_tiers(self, dt):
        if self.gate or self.moving or (self.semantic == "idle" and self._responding()):
            return
        p = self.pack
        current, posture = self.current, self.posture
        i = self._due_tier(dt)
        if i is None:
            return
        pick = self._draw_tier(i)
        if pick is None:
            return
        self._tag(pick, ("tier", "idle.t%d" % (i + 1)))
        self.activity_start = None
        if posture != "stand" and self._resting(current):
            self.posture_base = current
        if p.requested_loop(pick):
            self._hold(pick, ("activity", "idle.t%d" % (i + 1), self.semantic))
        else:
            self._transition(pick, p.crossfade, entry=True, ends_first=True)

    def _advance_mapped(self, dt):
        """A mapped clip's end or next, then speech gestures while speaking, and fidgets in a pack without tiers."""
        p, a = self.pack, self._play
        if a.target is not None:
            return
        clip = a.active
        if clip in p.rules and p.rules[clip].return_clip:
            return
        if self.deferred is not None and self.deferred.through == clip:
            return  # the staged chain start follows it
        # With pose families overview is a pose chains pass through, not a resting base.
        if self.deferred is None and p.families and clip in p.families.base_clips and clip not in p.idle_bases:
            self._builtin()
            return
        e = p.entries.get(clip)
        if e and e.held and self._body_busy():
            return
        if e:
            at = p.goes_on_at(clip)
            done = at is not None and a.time >= f32(at - EPS)
            if done:
                if e.next:
                    self._transition(e.next, p.crossfade, over_gap=True)
                elif (self.posture != "stand" and not self._body_busy() and self.detour_loop is None
                      and (clip, self.departed_base or p.normal) in p.moves
                      and self._enabled(p.moves[clip, self.departed_base or p.normal])):
                    # Only a free-standing activity owns the rise. A seat owner
                    # or posture detour must retain its existing support.
                    self._transition(self.departed_base or p.normal, p.crossfade)
                else:
                    self._builtin()
            if e.complete_on_enter is not True:
                return
        if self.gate:
            return
        variants = p.contexts.get("speech.gesture") or []
        gestures = variants or [c for c in (p.gestures[0] if p.gestures else []) if self._drawable(c)]
        if self.speaking and not self.clause_gestures and clip == self._engaged_base() and gestures:
            self.speech_clock = f32(self.speech_clock + dt)
            if self.speech_clock >= self.next_gesture:
                if variants:
                    pick = self._draw(gestures, [p.weight(c, "speech.gesture") if self.open(c) else 0
                                                 for c in gestures], 3, "gesture")
                    why = "speech.gesture"
                else:
                    # A pick outside the library reads the stream without stepping it.
                    pick = gestures[(self._rand["gesture"] >> 8) % len(gestures)]
                    why = "speech_gestures"
                if pick:
                    self._tag(pick, ("speech_gesture", why))
                    self._transition(pick, p.crossfade, entry=True)
                self.speech_clock = 0.0
                if p.gestures:
                    self.next_gesture = self._range(p.gestures[1], "gesture")
        elif not self.speaking:
            self.speech_clock = 0.0
        if clip not in p.idle_bases or self.semantic != "idle" or self.speaking or p.tiers is not None:
            self.idle_clock = 0.0
            return
        self.idle_clock = f32(self.idle_clock + dt)
        if self.idle_clock < self.next_fidget:
            return
        fidgets = [c for c in p.fidget[0] if self._drawable(c)]
        if fidgets:
            # The fidget pick reads the stream without stepping it; shift out LCG bit-0 alternation.
            pick = fidgets[(self._rand["fidget"] >> 8) % len(fidgets)]
            self._tag(pick, ("fidget", "idle_fidget"))
            self._transition(pick, p.crossfade, entry=True)
        self.idle_clock = 0.0
        self.next_fidget = self._range(p.fidget[1], "fidget")
