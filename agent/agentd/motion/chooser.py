"""Second-level motion selection, the only place that chooses her clips: which clip she starts, when and why, from the
presentation tables of her package, on a playhead modelled from the clip lengths. Clip times and lengths are 32-bit
floats as in the renderers' clip players, so frame-edge decisions fall on the same frames."""
import copy
from dataclasses import dataclass, field, fields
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


def _f32(x):
    return None if x is None else f32(x)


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
# The monster form, which only its own take-off reaches.
EXCLUDED_FAMILIES = frozenset(["boss"])
ANNOTATE_STROKES = frozenset(["ink"])  # the annotate strokes the shell draws
# One step of a random stream is the 32-bit LCG x = 1664525 x + 1013904223.
SEEDS = {"activity": 1018, "event": 2110, "tier": 1021, "gesture": 2026}
HISTORY = 16
SEAT_BLEND = f32(0.25)
SEAT_RETURN = f32(0.8)  # the least blend from a seated detour back to the seat's loop: HostSeat's offLoopReturnBlend
SEAT_HOLD_S = f32(8)
RESTART_AGAIN_S = 10.0  # a held request the renderer leaves again this soon after its restart is over, not restarted
# What a refused plan undoes: a dict key by key, an APPENDED list entry by entry, anything else whole. The tier clocks
# are not among them: a refused pick waits out its interval.
PLANNED = ("_rand", "drawn", "drawn_at", "reacted", "tier_last", "activity", "activity_start",
           "activity_mood", "last_intent_key", "last_intent_start", "departed_base", "posture_base",
           "session_key", "session_intent", "bridging", "deferred", "detour_loop", "requested", "pending",
           "exact_event", "climbed", "posture_event", "fidget_due", "fidget_clip")
APPENDED = frozenset(["drawn"])
PLANS_KEPT = 64
_UNSET = object()
# The motion-graph edge kinds that lead across stances, whatever their gap.
AUTHORED = frozenset(["auto_return", "exit", "next"])
OTHER_FAMILY = "other"  # far from every base, so no place a leg ends at
CHAINED_STEPS = ("next", "exit", "return")  # a chain choice's steps that play on after the clip it names
ONE_SHOT_HOLD_S = f32(6)  # an event waits for a one-shot with at most this many seconds left; a longer one is cut


def lcg(x):
    return (1664525 * x + 1013904223) & 0xFFFFFFFF


def next_cycle_end(t, length):
    """The end of the loop cycle of `length` that time t is in."""
    return f32(f32(float(math.floor(f32(t / length))) + 1) * length)


def blend_seconds(gap):
    p = BLEND_CURVE
    if gap <= p[0][0]:
        return p[0][1]
    for (ac, as_), (bc, bs) in zip(p, p[1:]):
        if gap <= bc:
            return f32(as_ + f32(f32(f32(bs - as_) * f32(gap - ac)) / f32(bc - ac)))
    return p[-1][1]


def _floats(x):
    return [f32(v) for v in x]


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
    idle_variants: list = ()
    idle_interval_s: list = ()
    complete_on_enter: bool = None
    stroke_s: float = None

    @classmethod
    def load(cls, row):
        entry = cls(**{x.name: row[x.name] for x in fields(cls) if row.get(x.name) is not None})
        entry.hold_seconds, entry.idle_interval_s = _f32(entry.hold_seconds), _floats(entry.idle_interval_s)
        return entry

    @property
    def held(self):
        return self.hold_policy == "while_requested"

    @property
    def exits_at_once(self):
        return self.exit_condition == "immediate" or self.exit_condition is None and self.interruptible is True


@dataclass
class Rule:
    loop: bool
    return_clip: str
    return_at: float
    return_blend: float
    return_fixed: bool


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
    posture: str


class PoseFamilies:
    """animation/pose-families.json: base loops, bridges between them, each clip's start and end family."""

    def __init__(self, doc):
        self.bases = doc["bases"]
        self.hub = doc["hub"]
        self.bridges = doc["bridges"]
        self.base_clips, self.bridge_clips = set(self.bases.values()), set(self.bridges.values())
        self.gaps = {a: {b: f32(v) for b, v in row.items()} for a, row in doc["family_gaps_cm"].items()}
        self.clips = {c: (r["start"], r["end"], f32(r["start_cm"]), f32(r["end_cm"])) for c, r in doc["clips"].items()}
        self.clips.update({clip: (family, family, 0.0, 0.0) for family, clip in self.bases.items()})

    def family(self, clip):
        return self.clips[clip][1] if clip in self.clips else None

    def start_family(self, clip):
        return self.clips[clip][0] if clip in self.clips else None

    def gap_cm(self, a_clip, b_clip):
        if a_clip not in self.clips or b_clip not in self.clips:
            return None
        (_, a, _, end), (b, _, start, _) = self.clips[a_clip], self.clips[b_clip]
        if a == b:
            return f32(end + start) if a in self.bases else None
        gap = self.gaps.get(a, {}).get(b, self.gaps.get(b, {}).get(a))
        if gap is not None:
            return gap
        return max((cm for family, cm in ((a, end), (b, start)) if family not in self.bases), default=None)

    def redraw_gap_cm(self, loop, clip):
        return max((g for g in (self.gap_cm(loop, clip), self.gap_cm(clip, loop)) if g is not None), default=None)


def _outside_bust(row):
    stances = {row["stance_start"], row["stance_end"]}
    if not stances.isdisjoint(("air", "sit", "floor", "lie")):
        return True
    if "move" not in stances:
        return False
    # A turn with only root yaw is still at the same desktop position.
    root = row.get("root_motion")
    excursion = lambda axis, limit: any(abs(x) > limit for x in root[axis])  # noqa: E731
    return not root or not excursion("yaw", 1) or excursion("x", 0.01) or excursion("z", 0.01)


def _object(value):
    return value if isinstance(value, dict) else {}


def _optional(find):
    """The JSON object at find()'s path, {} for none or a broken one: only the feature it is for goes."""
    try:
        path = find()
        return _object(_read(path)) if path is not None else {}
    except (OSError, ValueError):
        return {}


class Pack:
    """The policy tables of one character package; root: its root, a Traversable."""

    def __init__(self, root):
        self.root = root
        table = lambda name: _read(root / name)  # noqa: E731
        pack = table("presentation.json")
        self.id = pack["id"]
        self.lengths = {c["name"]: f32(c["length"]) for c in table("actor/manifest.json")["clips"]}
        rows = _read(pack_rows.resolve(root, pack_rows.single(pack, "animation", "palette_contract")))["clips"]
        self.rules = {r["name"]: Rule(r["loop"], r.get("auto_return_clip"), _f32(r.get("auto_return_exit_normalized")),
                                      _f32(r.get("auto_return_blend")), r.get("auto_return_fixed_seconds") is True)
                      for r in rows + table("animation/supplemental-clips.json")["clips"] if r["name"] in self.lengths}
        self.returns = {name: r.return_clip for name, r in self.rules.items() if r.return_clip}
        m = table("animation/intent-motion-map.json")
        kept = lambda clips: [c for c in clips if c in self.lengths]  # noqa: E731
        self.crossfade = f32(m["crossfade_seconds"])
        self.ordered = kept(m["clips"])
        self.entries = {c: Entry.load(m["clips"][c]) for c in self.ordered}
        metadata = table("interaction/motion-metadata.json")["clips"]
        self.stances = {c: (r["stance_start"], r["stance_end"]) for c, r in metadata.items()}
        self.outside_bust = {c for c, row in metadata.items() if _outside_bust(row)}
        # Walk cycles too, whose translation the spatial executor supplies.
        for name in ("locomotion.json", "directional-locomotion.json"):
            doc = _optional(lambda: pack_rows.find(root, pack, "interaction", name))
            self.outside_bust.update(c for role, c in (doc.get("clips") or {}).items() if role.startswith("walk"))
            self.outside_bust.update(r["clip"] for r in doc.get("profiles") or [])
        # A stationary intro must not take us into a walk or strand us before a flying exit.
        previous = {}
        for clip, entry in self.entries.items():
            for dest in (self.next_clip(clip), entry.exit):
                previous.setdefault(dest, []).append(clip)
        pending = list(self.outside_bust)
        while pending:
            for source in previous.get(pending.pop(), ()):
                if source not in self.outside_bust:
                    self.outside_bust.add(source)
                    pending.append(source)
        # Directed moves: (source, destination) -> the clip between them, whose normal next clip the destination is.
        self.moves, self.landings = {}, {}
        for via, row in metadata.items():
            source = row.get("transition_from")
            if not source or via not in self.entries or self.loop(via):
                continue
            dest = self.entries[via].next
            if (source in self.rules and dest in self.rules and via not in (source, dest)
                    and self.posture(source) == self.start_posture(via) and self.posture(via) == self.start_posture(dest)):
                self.moves[source, dest] = via
                self.landings[via] = dest
        blends = table("interaction/blend-times.json")["clips"]
        self.pack_blend_in = {c: f32(r["blend_in_s"]) for c, r in blends.items()}
        self.blend_in = dict(self.pack_blend_in)
        self.blend_override = {}  # the user's blend_in seconds, which win over a graph edge's
        self.blend_out = {c: f32(r["blend_out_s"]) for c, r in blends.items() if r.get("blend_out_s") is not None}
        bindings = table("animation/motion-bindings.json")
        self.overview, self.relax, self.from_overview = bindings["overview"], bindings["relax"], bindings["from_overview"]
        roles = bindings.get("roles") or {}
        # The pick-up's start and end clips; None: the drag.lift and drag.land pools.
        self.lift = (roles["lift_start"], roles["lift_end"]) if "lift_start" in roles and "lift_end" in roles else None
        # The clip a lift lands with, cutting the lift's list; None: that list plays on.
        self.land = roles.get("land_start")
        self.families = PoseFamilies(table("animation/pose-families.json"))
        self.normal = self.families.bases[self.families.hub]
        self.idle_bases = {self.normal, self.relax}
        # The base loops and the bridges between them; no chain switch turns them off.
        self.fixed_clips = self.idle_bases | {self.overview, self.from_overview} | self.families.bridge_clips \
            | self.families.base_clips
        # The hub rests like the relax base: a terminal idle loop, not a timed chain clip.
        if self.normal in self.entries:  # a package under construction reads this before its entries are written
            self.entries[self.normal] = Entry(self.entries[self.normal].intents, interruptible=True, complete_on_enter=True)
        self.library = m["motion_library"]
        self.contexts = {}
        for clip, row in self.library.items():
            if row.get("reviewed") is True and clip in self.lengths:
                for context in dict.fromkeys(row.get("contexts") or []):
                    self.contexts.setdefault(context, []).append(clip)
        pool = lambda rows: [(r["clip"], r.get("weight", 1)) for r in rows if r["clip"] in self.lengths]  # noqa: E731
        event = lambda e: Event(pool(e.get("pool", ())), e["interrupt"], e.get("no_repeat", 2))  # noqa: E731
        self.pack_events = {k: event(e) for k, e in m["events"].items()}
        # A known key the pack lacks: its rules with an empty pool, which an override may fill.
        self.empty_events = {k: event(e) for k, e in EVENT_RULES.items() if k not in m["events"]}
        self.fill_events(())
        self.tiers = []
        for t in m["idle_tiers"]:
            clips = pool(t["pool"])
            held = {p for c, _ in clips for p in (self.start_posture(c), self.posture(c))}
            self.tiers.append(Tier(clips, _floats(t["after_s"]), _floats(t.get("interval_s") or t["after_s"]),
                                   {c: f32(s) for c, s in (t.get("min_gap_s") or {}).items()}, t.get("no_repeat", 2),
                                   t.get("stance") or (held.pop() if len(held) == 1 else "stand")))
        self.activities = {name: {mood: kept(clips) for mood, clips in lists.items()}
                           for name, lists in m["activities"].items()}
        self.gesture_interval_s = _floats(m["speech_gestures"]["interval_seconds"])
        # The clips the pack declares her point and her ink chain start with; None when it declares none.
        self.point_clip, self.ink_clip = ((kept([m.get(k)]) or [None])[0] for k in ("point_clip", "ink_clip"))
        # Standing pool clips that start, or whose chain comes to rest, in a family no desktop pool draws from.
        pooled = {c for clips in self.contexts.values() for c in clips}
        pooled |= {c for x in [*self.events.values(), *self.tiers] for c, _ in x.pool}
        pooled |= {c for lists in self.activities.values() for clips in lists.values() for c in clips}
        self.excluded = {c for c in pooled if self.start_posture(c) in ("stand", *LIFTED)
                         and self._excluded_family(c, self.rest_clip(c))}
        self.actions = table("animation/actions.json")["actions"] + table("interaction/actions.json")["actions"]
        self.missing = {r["id"] for r in self.actions if r.get("unavailable_reason") is not None
                        or not self.rules.keys() >= {*(r.get("clips") or ()), *(r.get("required_clips") or ())}}
        graph = table("animation/motion-graph.json")
        self.chain_starts = set(graph["chains"])
        self.edges = {}  # from -> to -> edge row
        for e in graph["edges"]:
            self.edges.setdefault(e["from"], {})[e["to"]] = e
        # the game's clips, which keep the game's blend in
        self.game_clips = {c["name"] for c in graph["clips"] if c.get("origin") == "game"}
        uses = _optional(lambda: root / "interaction/affordance-uses.json").get("uses", [])
        self.seat_use = next((u for u in uses if u.get("surface") == "seat" and u.get("enter")), None)
        composites = _optional(lambda: pack_rows.find(root, pack, "interaction", "composites.json"))
        # whether the pack declares a floating unit, which a dispatch_unit flies
        self.unit = bool(_object(composites.get("unit")).get("entity"))
        # the style her annotations on other windows are drawn in, {"stroke", "color"}; None: the shell's plain lines
        annotate = _object(composites.get("annotate"))
        self.annotate = {"stroke": annotate["stroke"], "color": annotate["color"]} \
            if annotate.get("stroke") in ANNOTATE_STROKES \
            and re.fullmatch(r"#[0-9A-Fa-f]{6}", str(annotate.get("color"))) else None

    def fill_events(self, keys):
        self.events = {**self.pack_events, **{k: self.empty_events[k] for k in keys if k in self.empty_events}}
        self.event_names = {k.split("@", 1)[0] for k in self.events}

    def tier_chain_clips(self, overrides):
        """Every clip an idle tier may lead to, its pool override's too."""
        clips = set()
        for i, t in enumerate(self.tiers):
            key = "idle.t%d" % (i + 1)
            for c in [c for c, _ in t.pool] + self.contexts.get(key, []) + [c for c, _ in overrides.get(key, [])]:
                clips |= self.played_clips(c)
        return clips

    def played_clips(self, start):
        clips = set()
        for x in self.chain(start):
            clips.add(x)
            if x in self.entries and self.entries[x].exit:
                clips.update(self.chain(self.entries[x].exit))
        return clips

    def _excluded_family(self, clip, rest):
        f = self.families
        return not self.library.get(clip, {}).get("unbridged") \
            and not EXCLUDED_FAMILIES.isdisjoint((f.start_family(clip), f.family(rest)))

    def activity_list(self, name, mood):
        lists = self.activities.get(name, {})
        return lists.get(mood or "", lists.get("*", []))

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

    def loop(self, clip):
        return clip in self.rules and self.rules[clip].loop

    def posture(self, clip):
        """The posture clip ends in; one without metadata, or whose stance is no posture, stands."""
        s = self.stances[clip][1] if clip in self.stances else "stand"
        return s if s in POSTURES else "stand"

    def start_posture(self, clip):
        s = self.stances[clip][0] if clip in self.stances else "stand"
        return s if s in POSTURES else "stand"

    def event_key(self, event, posture):
        keys = [event, event + "@stand"] if posture == "stand" else [event + "@" + posture]
        return next((k for k in keys if k in self.events), None)

    def family(self, clip):
        return self.library.get(clip, {}).get("family") or clip

    def weight(self, clip, context, mood=None):
        e = self.library.get(clip, {})
        w = (e.get("context_weights") or {}).get(context, e.get("weight", 1))
        return w * 2 if mood is not None and mood in (e.get("moods") or []) else w

    def base_pool(self, key):
        """(clip, weight) pool `key` draws without overrides: its library context's clips, else its idle tier's or
        event's pool; [] for an event key the chooser lacks."""
        if key in self.contexts:
            return [(c, self.weight(c, key)) for c in self.contexts[key]]
        if key.startswith("idle.t"):
            return list(self.tiers[int(key[len("idle.t"):]) - 1].pool)
        return list(self.events[key].pool) if key in self.events else []

    def primary(self, intent):
        return next((c for c in self.ordered if intent in self.entries[c].intents), None)

    def goes_on_at(self, clip):
        """Seconds into clip at which a chain goes on from it, as the renderers' chain perform plays it; None for a loop
        without hold_seconds."""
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
        """start's chain up to its held loop, then that loop's exit chain; the whole chain when it holds no loop."""
        chain, held = self.chain(start), self.requested_loop(start)
        if held is None:
            return chain
        e = self.entries[held]
        return chain[:chain.index(held) + 1] + (self.chain(e.exit) if e.exit else [])

    def reaction_chain(self, start, held, end=None):
        """What a reaction from start plays: (every clip after start, the loop it holds or None, {clip: hold_seconds}
        for each other clip that has one). Held, its chain stops at its first loop, then goes on with end's chain when
        given, else with that loop's exit chain, else with the rest."""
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
        return next((t.posture for i, t in enumerate(self.tiers) if "idle.t%d" % (i + 1) == key), None)

    def pool_rejection(self, clip, posture):
        """The reason a pool in `posture` may not draw clip; None when it may. A grounded posture's detour plays back to
        the loop it left, so there its own chain is checked, not a held loop's exit."""
        if clip not in self.rules:
            return "unknown_clip"
        if self.start_posture(clip) != posture:
            return "stance_mismatch"
        grounded = posture != "stand" and posture not in LIFTED
        rest = self.chain(clip)[-1] if grounded else self.rest_clip(clip)
        if not grounded and self._excluded_family(clip, rest):
            return "excluded_family"
        on_base = posture != "stand" or self.library.get(clip, {}).get("unbridged") \
            or self.families.family(rest) in self.families.bases
        if not on_base:
            # An owned loop (for example a seat) has an exit but an event
            # alone cannot release it. Only self-completing trips can run here.
            on_base = ((self.normal, clip) in self.moves and (rest, self.normal) in self.moves
                       and self.requested_loop(clip) is None
                       and all(self.goes_on_at(k) is not None for k in self.chain(clip)))
        return None if self.posture(rest) == posture and on_base else "no_return"


class Playhead:
    """The animator's clock: the active clip and its time, and the clip it blends to."""

    def __init__(self, clip):
        self.active, self.time, self.target, self.target_time = clip, 0.0, None, 0.0
        self.blend_elapsed = self.blend_duration = 0.0

    @property
    def current(self):
        return self.target or self.active

    def transition(self, clip, duration, start_time=None):
        if self.target == clip or (self.active == clip and self.target is None):
            return
        self.target, self.blend_elapsed, self.blend_duration = clip, 0.0, duration
        self.target_time = start_time if start_time is not None else (self.time if clip == self.active else 0.0)

    def advance(self, dt):
        self.time = f32(self.time + dt)
        if self.target is not None:
            self.target_time = f32(self.target_time + dt)
            self.blend_elapsed = f32(self.blend_elapsed + dt)
            if self.blend_elapsed >= self.blend_duration:
                self.active, self.time, self.target = self.target, self.target_time, None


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
    clips started, each a choice {t_s, clip, why, id, kind, plan}: why is text for traces, plan names what the send or
    tick that drew it changed (commit / refused) and kind says what it is, with its fields:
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
        self.pack = Pack(root)
        self.package_key = None  # the Package.key_text it was built from, set by agentd
        self.seeds = dict(seeds)
        self.t_s = 0.0
        self.choices = []
        self._chosen = 0
        self.switches, self.disabled_chains, self.pool_overrides, self.framing = {}, set(), {}, "full"
        self.tier_clips = self.pack.tier_chain_clips({})
        self.set_action_switches({})
        self._restart()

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
        """Replaces the last overrides. An off chain turns off only its start clip; a pool keeps its valid clips, the
        pack's pool when it has none. Returns [{kind, key, reason}] for each item not applied."""
        p = self.pack
        adjusted, blends = [], {}
        self.disabled_chains, self.pool_overrides = set(), {}
        for key, on in sorted(chains.items()):
            if key not in p.chain_starts:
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
            reasons = [p.pool_rejection(r["clip"], posture) for r in rows]
            kept = [(r["clip"], r["weight"]) for r, reason in zip(rows, reasons) if reason is None]
            if kept:
                self.pool_overrides[key] = kept
            elif rows:
                adjusted.append({"kind": "pool", "key": key, "reason": reasons[0]})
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

    def send(self, item):
        kind = item["kind"]
        self.choices = []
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
        return self.choices

    def tick(self, dt_s=1 / 60, gate=None, *, attending=False):
        """gate: what agentd would hold back before proposing it, so this frame does not draw it: "stage" every draw of
        her own, "speech" her idle tiers and idle variants; None nothing. A held draw's clocks wait with it.
        attending: the user speaks or needs an answer; None leaves the body to a seat, walk, drag or preview."""
        self.choices = []
        self.gate = gate
        self.attending = attending
        self._open_plan()
        self._seat_step()
        self.t_s += dt_s
        self._call(("tick",), lambda: self._tick(f32(dt_s)))
        self._close_plan()
        self.gate = None
        return self.choices

    # Plans: what one send or tick drew and moved, kept until a later plan is committed, so a refused choice is undone.

    def _plan_state(self):
        return {name: copy.copy(getattr(self, name)) for name in PLANNED}

    def _open_plan(self):
        self._plan_before, self._plan = self._plan_state(), None
        self._plan_play, self._plan_started = (copy.copy(self._play), self.t_s), set()

    def _plan_id(self):
        if self._plan is None:
            self._plan_seq += 1
            self._plan = "p%d" % self._plan_seq
        return self._plan

    def _close_plan(self):
        if self._plan is not None:
            self._plans[self._plan] = Plan(self._plan_before, self._plan_state(), self._plan_play, self._plan_started)
            while len(self._plans) > PLANS_KEPT:
                del self._plans[next(iter(self._plans))]
        self._plan = None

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
        """Admit or the renderer refused a choice of plan_id: when no later plan was committed, what the plan changed
        goes back, unless a later call changed it again. With clip: then interrupt(clip, time_s), the playhead on what
        the renderer plays; without, a playhead the plan moved goes back to the clip it left, which the renderer plays
        on."""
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
        """A later plan's before takes the value the plan found, so undoing that one does not bring the plan's back."""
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
        p = self._play
        p.active, p.time, p.target = clip, f32(time_s), None

    def interrupt(self, clip, time_s, resume=False):
        """report_playhead after the renderer's base layer left what the chooser chose. When clip is none of the
        requested chain's clips, a request that holds starts again at the next safe exit, unless it is an idle tier's
        pick or was left within RESTART_AGAIN_S of its restart; one that stops or exits is over. resume: her body comes
        back from what held it a while, which is no quick leave again."""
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
        """The clips and weights a standing `event` draws from, weight > 0 only. posture: the one that closes standing
        clips, the chooser's when None."""
        p = self.pack
        if event == "click.single":  # the renderer's click reaction, which reads no library context
            rows = self.pool_overrides.get(event) or p.events[event].pool
            return [(c, w) for c, w in rows if w > 0 and self.open(c, posture)]
        key = p.event_key(event, "stand")
        return [(c, w) for c, w in zip(*self._pool(key, posture=posture)) if w > 0] if key else []

    def _stand(self):
        """The seat has ended: she stands on the clip report_playhead set, and an input kept while seated plays now."""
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
            self.speech = i["on"]
            self._feedback()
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
        else:
            if i["key"] == "user.hover":
                self.hover_region = i.get("region")
            elif i["key"] == "click.repeat":
                if self.last_click is None or f32(self.clock - self.last_click) > CLICK_RUN_GAP:
                    self.click_run = self.clock
                self.last_click = self.clock
            self.play_event(i["key"])

    def _restart(self):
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
        self.directed = self.directed_mood = None  # the Director's; None before it gives one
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
        self.speech_clock = self.idle_total = 0.0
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
        self.next_gesture = self._range(p.gesture_interval_s, "gesture")
        self._seat = None
        self._transitions, self._draws, self._remembered = [], {}, {}
        self._draw_plans = {}  # clip -> the plan that drew it, until it starts
        self._plans, self._plan_seq = {}, 0
        # Each move over a pose gap without a path, which agentd traces as motion.blend.
        self.blends, self._blended, self._missing = [], set(), None
        self.gate = None  # tick's gate while a tick runs
        self._before = self._probe()
        self._open_plan()
        self._call(("tick",), lambda: self._tick(0.0))
        self._close_plan()

    def _probe(self):
        return (self._play.active, self._play.target, self.detour_loop)

    def _call(self, kind, body):
        """Runs one host call and names the clips it started: a draw names its clip, also when that clip starts in a
        later call; a start no draw chose is named by the chain, the requested owner or the base it reaches."""
        self._transitions, self._blended = [], set()
        body()
        self._plan_started.update(to for _, to in self._transitions)
        if kind[0] == "tick" and not self._transitions:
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
                if clip not in started:
                    self._remembered[clip] = self._resolve(tag, self._play.active)
        draws, self._draws = self._draws, {}
        t_s = round(self.t_s * 1000) / 1000
        for frm, to in self._transitions:
            if to not in (self._play.active, self._play.target):
                continue  # a later move of this call replaced it before it played
            choice = self._classify(frm, to, before, kind, draws)
            if to in self._blended and choice["kind"] in ("stage", "base"):
                choice["kind"] = "blend"
            self._chosen += 1
            self.choices.append({"t_s": t_s, "clip": to, "why": choice.pop("why"), "id": "c%d" % self._chosen, **choice})

    def _tag(self, clip, tag):
        self._draws[clip] = tag
        self._draw_plans[clip] = self._plan_id()

    def _drawn_plan(self, clip):
        return self._draw_plans.get(clip) or self._plan_id()

    def _seat_choice(self, kind):
        if kind[1] in ("enter", "loop"):
            return {"kind": "seat", "move": kind[1], "why": kind[1] + " " + kind[2]}
        return {"kind": "pick", "pool": kind[3], "why": kind[2]}

    def _resolve(self, tag, frm):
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
        if clip in p.families.bridge_clips:
            return {"kind": "bridge", "why": "bridge clip"}
        if frm in p.families.bridge_clips:
            return {"kind": "base", "why": "end of " + frm}
        if clip in p.fixed_clips:
            if kind[0] == "tick" and frm in p.rules and p.rules[frm].return_at is not None:
                return {"kind": "base", "why": "auto return of " + frm}
            return {"kind": "base", "why": "return to base"}
        return {"kind": "other", "why": "unclassified"}

    def _activity_why(self, name):
        return "activity." + name + (" mood " + self.activity_mood if self.activity_mood is not None else "")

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
        recent = {p.family(c) for c in history[-max(1, no_repeat):]}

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

    def _pool(self, context, allowed=None, posture=None):
        ok = lambda c: self.open(c, posture) and (allowed is None or allowed(c))  # noqa: E731
        rows = self.pool_overrides[context] if context in self.pool_overrides else self.pack.base_pool(context)
        return [c for c, _ in rows], [w if ok(c) else 0 for c, w in rows]

    @property
    def current(self):
        return self._play.current

    @property
    def posture(self):
        return self.pack.posture(self.current)

    @property
    def seated(self):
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
        """Seconds the one-shot she plays or blends into has left; None while none plays."""
        p, a = self.pack, self._play
        clip, time = (a.target, a.target_time) if a.target else (a.active, a.time)
        length = p.lengths.get(clip)
        if not length or p.loop(clip) or (clip == a.active and self._played_out(clip)):
            return None
        return f32(length - time)

    def _enabled(self, clip):
        return clip not in self.disabled

    def _drawable(self, clip):
        return self._enabled(clip) and clip not in self.pack.excluded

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
        for clips in p.activities.get(name, {}).values():
            for c in clips:
                loop = p.requested_loop(c) if self._drawable(c) else None
                if loop and p.posture(loop) in LIFTED:
                    return p.posture(loop)
        return None

    def _responding(self):
        return (self.speaking or self.attending or self.semantic not in ("idle", "think")
                or SESSION_EVENTS.get(self.last_input[1]) in URGENT_EVENTS)

    def _engaged_base(self):
        return self.pack.normal if self._responding() else self.pack.relax

    def _standing_rest(self):
        """Changes bases only while the body is free, through the same authored moves as actions: a missing move is
        never replaced with a slide."""
        p, a = self.pack, self._play
        if (self.attending is None or self.gate == "stage" or self.moving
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
        if a.target is not None and a.blend_elapsed < f32(a.blend_duration * 0.5):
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
        event = SESSION_EVENTS.get(state or "")
        return display_session, "busy" if event in BUSY_EVENTS else event

    def _shown(self, key):
        target = self._target(key)
        return target is not None and self.reacted.get(target[0], _UNSET) == target[1]

    def _react(self, key):
        target = self._target(key)
        if target is not None:
            self.reacted[target[0]] = target[1]

    def _transition(self, clip, duration, source_duration=False, entry=False, staged_at=None, over_gap=False,
                    start_time=None, keep_staged=False, ends_first=False):
        """Starts `clip`; False when it does not start, True when it starts, waits staged or already plays. A drawn
        chain start (`entry`) first moves to its start family's base and waits there. A move to another stance (but
        along a chain) without a path does not start; one to another family without a path blends over the pose gap.
        Both are noted in `blends`. `keep_staged`: a bridge or source return handing over to the base keeps the clip
        staged there. `ends_first`: a move that would stage at a base plays the loop it leaves out through that loop's
        end clip."""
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
                gap = f.gap_cm(frm, clip)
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
        elif entry:
            d = self.deferred
            if d and d.entry and d.clip == clip and d.through:
                through = d.through if a.current == d.through and not self._played_out(d.through) else None
            else:
                e = p.entries.get(frm) if ends_first and p.loop(frm) and frm not in p.fixed_clips else None
                through = (e.exit or e.next) if e and self._stage_base(clip) else None
            if through:
                if a.current != through:
                    self._transition(through, p.crossfade, over_gap=True)
                self.deferred = Staged(clip, duration, source_duration, True, None, start_time, through)
                return True
            base = staged_at or self._stage_base(clip)
            if base and (a.active != base or a.target is not None):
                if (self.bridging[1] if self.bridging else None) != base:
                    self._transition(base, p.crossfade)
                self.deferred = Staged(clip, duration, source_duration, True, base, start_time)
                return True
        if not crosses and (entry or clip in p.idle_bases or clip in f.base_clips):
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
        elif not crosses:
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
        clip on a direct leg, else two over the hub; None without. A place is a clip's family and stance there; family
        other is no place, so only a leg to clip itself reaches a clip that starts in it."""
        p, f = self.pack, self.pack.families
        via = p.moves.get((frm, clip))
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
        hub = f.hub, p.posture(p.normal)
        if hub in (at, to):
            return None
        for t1 in legs:
            if self._place(t1) == hub:
                t2 = next((t for t in self._legs(t1) if t == clip or self._place(t) == to), None)
                if t2 is not None:
                    return [t1, t2]
        return None

    def _legs(self, frm):
        """The clips a leg from frm goes to: a pose-families bridge; a motion-graph edge from frm, or from the base of
        the family frm ends in, within a stance and of kind bridge or over no pose gap; an AUTHORED edge from frm into
        another stance."""
        p, f = self.pack, self.pack.families
        at = self._place(frm)
        family, stance = at
        out = [c for key, c in f.bridges.items() if key.split(">", 1)[0] == family]
        base = f.bases.get(family)
        for source in dict.fromkeys(x for x in (frm, base) if x is not None):
            for to, e in p.edges.get(source, {}).items():
                kinds = e.get("kinds") or [e.get("kind")]
                if p.start_posture(to) != stance:
                    if source == frm and AUTHORED.intersection(kinds):
                        out.append(to)
                elif "bridge" in kinds or self._edge_gap(e) is None or self._edge_gap(e) <= SEAMLESS_CM:
                    out.append(to)
        return [c for c in dict.fromkeys(out) if c != frm and c in p.rules and self._enabled(c)
                and (self._place(c) != at or self._start_place(c) != at)]

    @staticmethod
    def _edge_gap(e):
        return e["runtime_gap_cm"] if e.get("runtime_gap_cm") is not None else e.get("gap")

    def _place(self, clip):
        return self._family(clip), self.pack.posture(clip)

    def _start_place(self, clip):
        family = self._start_family(clip)
        return None if family == OTHER_FAMILY else (family, self.pack.start_posture(clip))

    def _edge(self, frm, clip):
        p = self.pack
        base = p.families.bases.get(self._family(frm))
        return p.edges.get(frm, {}).get(clip) or p.edges.get(base, {}).get(clip)

    def _family(self, clip):
        return self.pack.families.family(clip) or self.pack.posture(clip)

    def _start_family(self, clip):
        return self.pack.families.start_family(clip) or self.pack.start_posture(clip)

    def _crosses(self, frm, clip):
        p, e = self.pack, self.pack.entries.get(frm)
        if p.next_clip(frm) == clip or e is not None and (e.exit == clip or clip in (e.idle_variants or [])):
            return False
        return p.posture(frm) != p.start_posture(clip)

    def _leg_blend(self, frm, clip, duration):
        p = self.pack
        if clip in p.blend_override:
            return p.blend_override[clip]
        e = self._edge(frm, clip)
        if e is not None and e.get("blend_s") is not None:
            return f32(e["blend_s"])
        return p.blend_in.get(clip, duration)

    def _note_blend(self, frm, clip, fa, fb, gap, blend):
        """One row of `blends`; blend None: a change of stance she does not make, noted once until she starts another
        clip or tries another one."""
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

    def _stage_base(self, clip):
        f = self.pack.families
        if clip not in f.clips:
            return None
        start = f.clips[clip][0]
        base = f.bases.get(start)
        now = f.family(self._leaving())
        return base if base != clip and now is not None and (now != start or self.bridging is not None) else None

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
        if r and r.return_blend is not None:
            self._transition(b[1], f32(r.return_blend * (1 if r.return_fixed else length)), source_duration=True,
                             entry=b[2], keep_staged=True)
        else:
            self._transition(b[1], p.crossfade, entry=b[2], keep_staged=True)
        self.handover = a.target

    def _builtin(self):
        p = self.pack
        self.activity_start = None
        posture = self.posture
        if posture != "stand":
            base = self.posture_base
            if base and base != self.current and p.posture(base) == posture:
                self._transition(base, 0.25)
            else:
                self.deferred = None
            return
        if self.semantic == "idle" and not self.speaking:
            if self.current in p.idle_bases:
                self.deferred = None
            else:
                self._transition(self.departed_base or p.normal, 0.25)
        else:
            self._transition(self._engaged_base(), 0.25)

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
        if not length:
            return True
        if not p.loop(clip):
            return a.time >= f32(length - EPS)
        if not self.exit_boundary or self.exit_boundary[0] != clip:
            cycle = float(math.floor(f32(a.time / length)))
            at_boundary = a.time > 0 and abs(f32(a.time - f32(cycle * length))) < EPS
            self.exit_boundary = (clip, a.time if at_boundary else next_cycle_end(a.time, length))
        return a.time >= f32(self.exit_boundary[1] - EPS)

    def _finish_requested(self):
        pending = self.pending
        self._clear_requested()
        self.activity_start = None
        self.completing = True
        if pending:
            self._perform_request(pending)
        else:
            self._builtin()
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
        p, a = self.pack, self._play
        if self.requested is None and self.pending is None:
            return False
        if self._body_busy() and not self.exact_acquisition_pending:
            return True
        if self.requested is None:
            # a path's bridge or a directed move has no entry of its own, yet plays out before what waits
            if a.target is not None or self.moving or not self._safe_exit(a.active):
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
            if held.owner[0] == "session" and self.pending and self.pending[0] == "held" \
                    and self.pending[2][0] == "activity" and self._lifted_posture(self.pending[2][1]):
                self._finish_requested()
            elif e.exit or posture in LIFTED:
                held.exiting = True
                self.exit_boundary = None
                if e.exit:
                    self._transition(e.exit, p.crossfade, over_gap=True)
                else:
                    self._transition(p.normal, p.blend_out.get(clip, p.crossfade), source_duration=True)
            else:
                self._finish_requested()
            return True
        if held.stopping and e and e.exit and self._safe_exit(clip):
            held.exiting = True
            self.exit_boundary = None
            self._transition(e.exit, p.crossfade, over_gap=True)
            return True
        if e and e.held:
            self._advance_held(held, clip, e)
            return True
        at = p.goes_on_at(clip) if clip in p.lengths else 0.0
        if at is not None and a.time >= f32(at - EPS):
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

        def detour(pick, tag):
            self._tag(pick, tag)
            self.detour_loop, self.held_idle_at = clip, None
            self._transition(pick, self._detour_blend(clip, pick), source_duration=True)
        if self.posture_event and not held.stopping:
            if self._safe_exit(clip):
                key, self.posture_event, self.exit_boundary = self.posture_event, None, None
                pick = self._draw_posture(key, clip)
                if pick:
                    detour(pick, ("event", key))
                    self._react(key)
            return
        if self.fidget_due is not None and held.owner[0] == "activity" and not held.stopping and not self.gate:
            if self._safe_exit(clip):
                (mood,), self.fidget_due, self.exit_boundary = self.fidget_due, None, None
                self.fidget_clip = self._draw(*self._activity_pool("fidget", mood, self._detours(clip)), "activity")
                if self.fidget_clip:
                    detour(self.fidget_clip, ("activity", "activity.fidget detour from " + clip, "fidget"))
            return
        if held.owner[0] == "activity" and not held.stopping and self.lifted_tier is not None \
                and self._safe_exit(clip):
            i, self.lifted_tier, self.exit_boundary = self.lifted_tier, None, None
            pick = self._draw_tier(i, self._posture_only(self.posture))
            if pick:
                detour(pick, ("tier", "idle.t%d" % (i + 1)))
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
        p, fits = self.pack, self._posture_only(self.pack.posture(loop))
        return lambda c: fits(c) and not p.loop(c) and self.open(c)

    def _detour_blend(self, loop, clip, floor=None):
        """The blend between clip and loop over their redraw pose gap, at least floor (clip's blend-in when None)."""
        p = self.pack
        gap = p.families.redraw_gap_cm(loop, clip)
        floor = p.blend_in.get(clip, p.crossfade) if floor is None else floor
        return max(floor, blend_seconds(gap) if gap is not None else 0.0)

    def _draw_posture(self, key, loop):
        p = self.pack
        pool_key = p.event_key(key, p.posture(loop))
        if pool_key is None:
            return None
        clips, weights = self._pool(pool_key, lambda c: p.requested_loop(c) is None)
        return self._draw(clips, weights, p.events[pool_key].no_repeat, "event")

    def acquire_exact(self, clip, blend=0.25, verbatim=False):
        if clip not in self.pack.rules:
            return False
        if self.exact_owned:
            return self._start_exact(clip, blend, verbatim, acquiring=False)
        if self.pending and self.pending[0] == "exact" and self.pending[1] == clip:
            return True
        if self._seated_blocks(clip) and not self._stance_allows_preparation():
            return False
        self._request(("exact", clip, blend, verbatim))
        return True

    def _stance_allows_preparation(self):
        p = self.pack
        loop = p.requested_loop(self.requested.start) if self.requested else None
        exit = p.entries[loop].exit if loop else None
        last = p.chain(exit)[-1] if exit else None
        return last is not None and last in p.stances and p.stances[last][1] == "stand"

    def _start_exact(self, clip, blend, verbatim, acquiring):
        if self._seated_blocks(clip):
            return False
        if self.deferred and self.deferred.clip == clip and self.deferred.entry:
            return True
        staged = acquiring and self._stage_base(clip) is not None
        if not self._transition(clip, blend, source_duration=verbatim, entry=staged, ends_first=True):
            return False
        self._clear_requested()
        self.activity_start, self.intent_held, self.exact_owned = None, False, True
        return True

    def tier_pick(self, loop):
        """For an exact owner holding `loop`: a clip of the idle tier due for its posture that starts and ends in it."""
        p, i = self.pack, self.exact_tier
        posture = p.posture(loop)
        if not self.exact_owned or self.exact_event_key is not None or posture == "stand" or i is None \
                or p.tiers[i].posture != posture:
            return None
        self.exact_tier = None
        return self._draw_tier(i, self._posture_only(posture))

    def posture_pick(self, key, loop, taken=False):
        """For an exact owner holding `loop`: a clip of `key`'s pool for the loop's posture; None standing, without one,
        or, for a key not just taken (her seated activity's), once it played within this sit."""
        seat = self.sits, key
        if self.pack.posture(loop) == "stand" or not taken and self.reacted.get("seat") == seat:
            return None
        pick = self._draw_posture(key, loop)
        if pick is None:
            return None
        if taken:
            self._react(key)
        if not taken or key in SEATED_ACTIVITIES.values():  # her seated activity's pool played within this sit
            self.reacted["seat"] = seat
        return pick

    def _seat_boundary(self, s, t):
        length = self.pack.lengths[s.loop]
        return s.boundary if s.boundary is not None else next_cycle_end(f32(t + SEAT_BLEND), length)

    def loop_left(self):
        """Seconds until what her base layer plays next comes to a loop boundary, where an activity ends without cutting
        its loop. None while it blends, before her seat's loop and on a clip that does not loop."""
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
        return float(next_cycle_end(a.time, length) - a.time)

    def _seat_step(self):
        """The seat's enter, its loop, and at each loop boundary a detour: the held session event's seated pool clip,
        else on a rest sit a rest.sleep clip, else the due seated tier's clip."""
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
                    loop_again(self._detour_blend(s.loop, clip, SEAT_RETURN), verbatim=True)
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
        length = p.lengths[pick]
        s.detour = (pick, f32(length * math.ceil(f32(SEAT_HOLD_S / length))) if p.loop(pick) else length)
        blend = self._detour_blend(s.loop, pick)
        self._call(("seat", "pick", why, pool), lambda: self.acquire_exact(pick, blend, verbatim=True))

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
        context = "intent." + intent
        if not self.clause_gestures and context in p.contexts:
            if self.last_intent_key == intent and current in p.chain(self.last_intent_start):
                return True
            start = self._draw(*self._pool(context), 3, "activity")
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
        if (name, mood) == (self.directed, self.directed_mood):
            return
        if self._aside(self.directed, self.last_input[1]) and not self._aside(name, self.last_input[1]):
            self.reacted.pop("session", None)  # back from it, her working session's clip plays again
        self.directed, self.directed_mood = name, mood
        self.handle_intent(*self.last_input)

    def fidget(self, mood=None):
        """The Director's fidget as a detour at the next cycle end of her held activity's loop (_advance_held); False
        when she has none for it, and it goes in as the fidget activity (set_activity)."""
        p, r = self.pack, self.requested
        loop = r is not None and not r.stopping and r.owner[0] == "activity" and p.requested_loop(r.start)
        if not loop or not self._activity_pool("fidget", mood, self._detours(loop))[0]:
            return False
        self.fidget_due = (mood,)
        return True

    def _aside(self, activity, state):
        """The Director's activity sets the pool of a session in a busy state aside."""
        return state in BUSY and (activity == "relax" or activity == "wait" and "wait" in self.pack.activities)

    def offers(self, name):
        """Whether the pack plays activity `name` in an air or boss posture of its own, from a start she may draw and
        reach from standing, each of its loops there with a way back to standing."""
        p = self.pack
        loops = {p.requested_loop(c) for clips in p.activities.get(name, {}).values() for c in clips
                 if self._drawable(c) and (not self._crosses(p.normal, c) or self.path(p.normal, c) is not None)}
        lifted = [loop for loop in loops if loop and p.posture(loop) in LIFTED]
        return bool(lifted) and all(
            p.posture(p.chain(e.exit)[-1]) == "stand" if (e := p.entries.get(loop)) is not None and e.exit
            else self.path(loop, p.normal) is not None for loop in lifted)

    def acting(self, name):
        """Whether the one-shot of activity `name` waits for what holds her body, waits staged to start or plays its
        chain, up to the end of its last clip that goes on."""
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
                if edge or not {key, self.exact_event_key} <= BUSY_EVENTS or self.exact_event is not None:
                    self.exact_event = key
                self.exact_event_key = key
            return True
        key = event if event in p.event_names and intent in INTENTS else None
        current = p.entries.get(self.current)
        lifted = self._lifted_posture(activity)
        takes_off = lifted is not None and current is not None and current.held
        r = self.requested
        if key and r and r.owner[0] == "session" and (r.owner[1] == key or {r.owner[1], key} <= BUSY_EVENTS) \
                and not waits and not r.stopping and not takes_off:
            self._hold_session(intent, key, mood)
            return True
        lifted_hold = lifted is not None and (key is None or p.event_key(key, lifted) is not None
                                              or key not in URGENT_EVENTS)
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
        flip = key != self.session_key and {key, self.session_key} <= BUSY_EVENTS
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
            self._apply_activity(activity, mood, shown)
        return ok

    def _hold_session(self, intent, key, mood):
        self.semantic, self.session_key, self.session_intent, self.activity_mood = intent, key, intent, mood

    def _requested_activity(self, intent, name, mood):
        """A sustained activity: a chain with a held loop that plays until another intent or activity."""
        p = self.pack
        if self.speaking or name not in p.activities:
            return False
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
        listed = p.activity_list(name, mood)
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

    def _apply_activity(self, name, mood, shown):
        """One chain that ends at the base; none while the session's pool or the intent's own clip shows the input
        (shown)."""
        p = self.pack
        a = name if name in ONE_SHOT_ACTIVITIES or name in p.activities else "idle"
        if a == self.activity:
            return
        self.activity = a
        if self._body_busy() or self.speaking or shown:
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
        if a not in p.activities:
            return [], [], 0
        context = "activity." + a
        if context in p.contexts:
            pick = [c for c in p.contexts[context] if allowed(c)]
            return pick, [p.weight(c, context, mood) for c in pick], 3
        pick = [c for c in p.activity_list(a, mood) if allowed(c)]
        return pick, [1] * len(pick), 2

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

    def _clear_waiting(self):
        self.waiting_event = self.waiting_until = None

    def drop_event(self, key):
        """The event `key`, sent and waiting to start, does not start: what plays in its place stands for it."""
        if self.waiting_event == key:
            self._clear_waiting()

    def look_away(self):
        if self.reacted.get("attention", (None,))[0] in ("look.left", "look.right"):
            del self.reacted["attention"]

    def ready(self):
        """Whether an intent or an event plays at once rather than waiting behind a loop, a pending change or a seat."""
        return not (self.exact_owned or self.exact_acquisition_pending or self.requested or self.pending
                    or self._body_busy())

    def gesture_ready(self, intent):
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
                    if not (e and e.exit) or p.posture(p.chain(e.exit)[-1]) != "stand":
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
        left = None if key in URGENT_EVENTS else self._one_shot_left()
        if level != "user" and (self._body_busy() or left is not None and left <= ONE_SHOT_HOLD_S or (
                level == "high" and self.since_user < 1.5) or (
                level == "mid" and entry is not None and entry.interruptible is not True) or (
                level == "low" and (a.target is not None or not self._resting(a.active) or self.semantic != "idle"))):
            return "waiting"
        clips, weights = self._pool(pool_key)
        pick = self._draw(clips, weights, e.no_repeat, "event")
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

    def _tick(self, dt):
        p, a = self.pack, self._play
        d = self.deferred
        if d and (self.requested is None or not self._body_busy() or self.exact_acquisition_pending):
            self._transition(d.clip, d.duration, source_duration=d.source_duration, entry=d.entry, staged_at=d.base,
                             start_time=d.start_time)
        a.advance(dt)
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
            elif self.semantic == "idle" and not self.speaking:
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
        current, posture, relax = self.current, self.posture, self._relax_loop()

        def rest(clip):
            return clip in p.idle_bases or clip == relax \
                or (posture != "stand" and any(t.posture == posture for t in p.tiers) and self._resting(clip))
        bridge = current in p.families.bridge_clips or self.bridging is not None and current == self.bridging[0]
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
            if self.idle_total >= enter and p.tiers[i].posture == posture:
                reached = i
        if reached < 0 or (reached == self.tier and self.tier_clock < self.tier_interval):
            return None
        return reached

    def _relax_loop(self):
        """The loop her held relax activity holds, where she rests as on an idle base."""
        r = self.requested
        if r is None or r.stopping or r.owner[:2] != ("activity", "relax"):
            return None
        return self.pack.requested_loop(r.start)

    def _draw_tier(self, i, allowed=None):
        """Restarts tier i's interval and draws from its pool. A clip starting in the family she is in comes first,
        unless all of those were drawn within no_repeat."""
        p = self.pack
        self.tier = i
        t = p.tiers[i]
        cooldown = t.after_s[0]
        self.tier_interval = self._range(t.interval_s, "tier")
        self.tier_clock = 0.0

        def ok(c):
            at = self.drawn_at.get(c)
            return (allowed is None or allowed(c)) and not (
                at is not None and f32(self.clock - at) < max(cooldown, t.min_gap_s.get(c, 0.0)))
        clips, weights = self._pool("idle.t%d" % (i + 1), ok)
        if len(clips) > 1 and i in self.tier_last:
            weights = [0 if c == self.tier_last[i] else w for c, w in zip(clips, weights)]
        now = p.families.family(self._leaving())
        if now is not None:
            recent = {p.family(c) for c in self.drawn[-max(1, t.no_repeat):]}
            same = [w if (p.families.start_family(c) == now or p.library.get(c, {}).get("unbridged"))
                    and p.family(c) not in recent else 0 for c, w in zip(clips, weights)]
            if any(w > 0 for w in same):
                weights = same
        pick = self._draw(clips, weights, t.no_repeat, "tier")
        if pick:
            self.tier_last[i] = pick
            same = [j for j, other in enumerate(p.tiers) if other.posture == t.posture]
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
        """A mapped clip's end or next, then speech gestures while speaking."""
        p, a = self.pack, self._play
        if a.target is not None:
            return
        clip = a.active
        if clip in p.rules and p.rules[clip].return_clip:
            return
        if self.deferred is not None and self.deferred.through == clip:
            return  # the staged chain start follows it
        # A base that is no idle base is a pose chains pass through.
        if self.deferred is None and clip in p.families.base_clips and clip not in p.idle_bases:
            self._builtin()
            return
        e = p.entries.get(clip)
        if e and e.held and self._body_busy():
            return
        if e:
            at = p.goes_on_at(clip)
            if at is not None and a.time >= f32(at - EPS):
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
        if not self.speaking:
            self.speech_clock = 0.0
        elif not self.clause_gestures and clip == self._engaged_base() and "speech.gesture" in p.contexts:
            self.speech_clock = f32(self.speech_clock + dt)
            if self.speech_clock >= self.next_gesture:
                pick = self._draw(*self._pool("speech.gesture"), 3, "gesture")
                if pick:
                    self._tag(pick, ("speech_gesture", "speech.gesture"))
                    self._transition(pick, p.crossfade, entry=True)
                self.speech_clock = 0.0
                self.next_gesture = self._range(p.gesture_interval_s, "gesture")
