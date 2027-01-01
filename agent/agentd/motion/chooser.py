from dataclasses import dataclass, field, fields
import json
import math
import re

from character import pack_rows
from character.routine import BUSY, CALM
from c1 import CHAIN_MAX, MOTION_LENGTH
from character_library import CHAIN_LINKS
from motion.catalog import DEBUT
from motion.edits import _object, default_enabled, laid

POSTURES = frozenset(["stand", "sit", "floor", "lie", "air", "boss"])
LIFTED = frozenset(["air", "boss"])
SESSION_EVENTS = {"thinking": "session.thinking", "compacting": "session.thinking", "running_tool": "session.tool",
                  "subagent": "session.subagent", "awaiting_approval": "session.approval",
                  "awaiting_input": "session.input", "error": "session.error", "done": "session.done",
                  "stale": "session.stale", "background": "session.background"}
ONE_SHOT_SESSIONS = frozenset(["session.done", "session.error"])
URGENT_EVENTS = frozenset(["session.approval", "session.input", "session.error"])
BUSY_EVENTS = frozenset(["session.thinking", "session.tool"])
ATTENTION_EVENTS = frozenset(["user.hover", "look.left", "look.right"])
SEATED_ACTIVITIES = {"think": "session.thinking", "sleep": "rest.sleep"}
# What the renderer plays by itself, {its name for it: the event}, and for a click on a part of her the events in turn.
REACTION_EVENTS = {"click": "click.single", "pat": "pat.head", "pinch": "pinch.cheek", "drag_lift": "drag.lift",
                   "present": "present.snap", "hover": "user.hover", "click_repeat": "click.repeat",
                   "pinch_annoyed": "pinch.annoyed", "drop": "drag.land"}
REGION_KEYS = {"cheek_l": ["click.cheek", "click.face"], "cheek_r": ["click.cheek", "click.face"],
               "head_top": ["click.head"], "hand_l": ["click.hand"], "hand_r": ["click.hand"]}
REACTIONS = frozenset([*REACTION_EVENTS.values(), *(key for keys in REGION_KEYS.values() for key in keys)])
# She comes from nowhere, every time and the first time: the renderer fades her out of what shows before a clip that begins elsewhere.
ENTER = "character.enter"
ARRIVALS = (ENTER, DEBUT)
EVENT_RULES = {
    ENTER: {"interrupt": "mid"}, DEBUT: {"interrupt": "mid"}, "user.greet": {"interrupt": "mid"},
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
SEAMLESS_CM = 8  # a pose gap one clip may follow the other over without a clip between
EXCLUDED_FAMILIES = frozenset(["boss"])
ANNOTATE_STROKES = frozenset(["ink"])
# The feeling she gestures with where a line has this intent and no emotion.
INTENT_FEELINGS = {"think": "think", "uncertain": "puzzled", "apologize": "sad", "celebrate": "happy", "reassure": "calm",
                   "offer": "explain", "explain": "explain"}
PLAIN_TALK = "talk.explain"
SEEDS = {"activity": 1018, "event": 2110, "tier": 1021, "gesture": 2026}
HISTORY = 16
SETTING_ROWS = frozenset(["look_cursor", "drag_sway"])  # the settings look_at_cursor and drag_inertia, which the shell keeps
LOOP_S = 8.0  # seconds a loop without a time of its own is kept
SEAT_FADE = 0.8  # seconds a loop of hers in a seat fades back into the seat's own
ACT_HOLD_S = (20.0, 60.0)  # seconds she keeps the clip of what she sat down to do
ACT_AGAIN = 0.5  # chance at each end of the seat's loop that it is that clip again
ACT_GAP_S = (20.0, 80.0)  # seconds from one small act of hers to the next as she stands or sits
POSE_S = (120.0, 180.0)  # seconds after which she takes another pose, when she has one for the same
ASK_LASTS = 60.0  # seconds an event waits for her to be free
MOOD_POOLS = {"low": "mood.low", "down": "mood.low", "lively": "mood.lively"}  # her mood -> what she also does then as she stands idle
MOOD_CHANCE, MOOD_GAP_S = 0.5, 300.0  # that an idle clip is one of these, and the least seconds from one to the next
AUTHORED = frozenset(["auto_return", "exit", "next"])
OTHER_FAMILY = "other"
NAME_BYTES = 64  # the most a clip's name has in C1: the renderer refuses the whole message that holds a longer one


def lcg(x):
    return (1664525 * x + 1013904223) & 0xFFFFFFFF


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

    @classmethod
    def load(cls, row):
        return cls(**{x.name: row[x.name] for x in fields(cls) if row.get(x.name) is not None})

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
    def __init__(self, doc):
        self.bases = doc["bases"]
        self.hub = doc["hub"]
        self.bridges = doc["bridges"]
        self.base_clips = set(self.bases.values())
        self.clips = {c: (r["start"], r["end"]) for c, r in doc["clips"].items()}
        self.clips.update({clip: (family, family) for family, clip in self.bases.items()})

    def family(self, clip):
        return self.clips[clip][1] if clip in self.clips else None

    def start_family(self, clip):
        return self.clips[clip][0] if clip in self.clips else None


def _hold_length(seconds, length):
    # The clip list's tolerance: a whole number of cycles goes on at its last cycle end.
    return math.ceil((seconds - 1e-4) / length) * length


def _optional(find):
    """The JSON object at find()'s path, {} for none or a broken one: only the feature it is for goes."""
    try:
        path = find()
        return _object(_read(path)) if path is not None else {}
    except (OSError, ValueError):
        return {}


class Pack:
    def __init__(self, root, links=None, graph=None):
        """links: the user's chain edits (motion.edits), and graph her motion graph under them, when there are any."""
        table = lambda name: _read(root / name)  # noqa: E731
        pack = table("presentation.json")
        self.id = pack["id"]
        self.lengths = {c["name"]: c["length"] for c in table("actor/manifest.json")["clips"]}
        rows = _read(pack_rows.resolve(root, pack_rows.single(pack, "animation", "palette_contract")))["clips"]
        self.rules = {r["name"]: Rule(r["loop"], r.get("auto_return_clip"), r.get("auto_return_exit_normalized"))
                      for r in rows + table("animation/supplemental-clips.json")["clips"] if r["name"] in self.lengths}
        self.returns = {name: r.return_clip for name, r in self.rules.items() if r.return_clip in self.lengths}
        own = table("animation/intent-motion-map.json")
        m = laid(own, links or {}, self.lengths.keys())
        # What each clip the user changed leads on to and how long it holds now, for the renderer.
        self.links = {clip: {f: m["clips"][clip][f] for f in CHAIN_LINKS if m["clips"][clip].get(f) is not None}
                      for clip in links or () if clip in self.lengths and clip in m["clips"]}
        kept = lambda clips: [c for c in clips if c in self.lengths]  # noqa: E731
        self.entries = {c: Entry.load(row) for c, row in m["clips"].items() if c in self.lengths}
        for entry in self.entries.values():
            entry.next, entry.exit = (c if c in self.lengths else None for c in (entry.next, entry.exit))
        # The loops with a weapon in her hands (an event's 1: shown, 4: also outside fights): in a guard she holds them until asked.
        shown = _optional(lambda: pack_rows.find(root, pack, "interaction", "weapon-visibility-events.json"))
        self.armed = {c["name"] for c in shown.get("clips", []) if any(e["parameter"] & 5 == 5 for e in c["events"])
                      and c["name"] in self.entries and self.entries[c["name"]].exit and self.loop(c["name"])}
        for clip in self.armed:
            self.entries[clip].hold_policy = "while_requested"
        metadata = table("interaction/motion-metadata.json")["clips"]
        self.stances = {c: (r["stance_start"], r["stance_end"]) for c, r in metadata.items()}
        # The renderer measures a clip without the mark itself and refuses it when it does not fit.
        self.outside_bust = {c for c, row in metadata.items() if not row.get("fits_bust", True)}
        # A stationary intro must not take us into a walk or strand us before a flying exit.
        previous = {}
        for clip, entry in self.entries.items():
            for dest in (self.next_clip(clip), entry.exit):
                previous.setdefault(dest, []).append(clip)
        # What no message to the renderer can name, and what leads on to it.
        self.unsent = {c for c in self.lengths if len(c.encode()) > NAME_BYTES}
        for found in (self.outside_bust, self.unsent):
            pending = list(found)
            while pending:
                for source in previous.get(pending.pop(), ()):
                    if source not in found:
                        found.add(source)
                        pending.append(source)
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
        bindings = table("animation/motion-bindings.json")
        self.overview, self.relax = bindings["overview"], bindings["relax"]
        roles = bindings.get("roles") or {}
        # The pick-up's start and end clips; None: the drag.lift and drag.land pools.
        self.lift = (roles["lift_start"], roles["lift_end"]) if "lift_start" in roles and "lift_end" in roles else None
        # The clip a lift lands with, cutting the lift's list; None: that list plays on. Into a heavy one the renderer mixes the lighter
        # by the height she fell.
        self.land = roles.get("land_heavy") or roles.get("land_start")
        self.families = PoseFamilies(table("animation/pose-families.json"))
        self.normal = self.families.bases[self.families.hub]
        # The stance most of her speaking gestures begin and end in.
        self.talk = self.families.bases.get("dialog", self.normal)
        self.idle_bases = {self.normal, self.relax, self.talk}
        self.fixed_clips = self.idle_bases | self.families.base_clips | {self.overview, bindings["from_overview"], *self.families.bridges.values()}
        # The loops a clip of their own leads into: a transition from a named pose into one is none, nor is a link the user made.
        self.started = {dest for clip, row in own["clips"].items() if clip in self.lengths and not self.loop(clip)
                        and not metadata.get(clip, {}).get("transition_from")
                        and self.loop(dest := self.returns.get(clip) or row.get("next"))} - self.fixed_clips
        if self.normal in self.entries:  # a package under construction reads this before its entries are written
            self.entries[self.normal] = Entry(self.entries[self.normal].intents, interruptible=True)
        self.library = m["motion_library"]
        self.contexts = {}
        for clip, row in self.library.items():
            if row.get("reviewed") is True and clip in self.lengths:
                for context in dict.fromkeys(row.get("contexts") or []):
                    self.contexts.setdefault(context, []).append(clip)
        pool = lambda rows: [(r["clip"], r.get("weight", 1)) for r in rows if r["clip"] in self.lengths]  # noqa: E731
        event = lambda e: Event(pool(e.get("pool", ())), e["interrupt"], e.get("no_repeat", 2))  # noqa: E731
        self.pack_events = {k: event(e) for k, e in m["events"].items()}
        self.empty_events = {k: event(e) for k, e in EVENT_RULES.items() if k not in m["events"]}
        self.fill_events(())
        self.tiers = []
        for t in m["idle_tiers"]:
            clips = pool(t["pool"])
            held = {p for c, _ in clips for p in (self.start_posture(c), self.posture(c))}
            self.tiers.append(Tier(clips, t["after_s"], t.get("interval_s") or t["after_s"], t.get("min_gap_s") or {}, t.get("no_repeat", 2),
                                   t.get("stance") or (held.pop() if len(held) == 1 else "stand")))
        self.activities = {name: {mood: kept(clips) for mood, clips in lists.items()}
                           for name, lists in m["activities"].items()}
        self.gesture_interval_s = m["speech_gestures"]["interval_seconds"]
        # The clips the pack declares her point and her ink chain start with; None when it declares none.
        self.point_clip, self.ink_clip = ((kept([m.get(k)]) or [None])[0] for k in ("point_clip", "ink_clip"))
        pooled = {c for clips in self.contexts.values() for c in clips}
        pooled |= {c for x in [*self.events.values(), *self.tiers] for c, _ in x.pool}
        pooled |= {c for lists in self.activities.values() for clips in lists.values() for c in clips}
        self.excluded = self.unsent | {c for c in pooled if self.start_posture(c) in ("stand", *LIFTED)
                                       and self._excluded_family(c, self.rest_clip(c))}
        self.actions = [r for section in ("animation", "interaction") for r in table(section + "/actions.json")["actions"]
                        if r["id"] not in SETTING_ROWS]
        self.missing = {r["id"] for r in self.actions if r.get("unavailable_reason") is not None
                        or not self.rules.keys() >= {*(r.get("clips") or ()), *(r.get("required_clips") or ())}}
        # The seconds of each action whose chain the user changed: one cycle of each clip.
        self.durations = {r["id"]: sum(self.lengths[c] for c in chain) for r in self.actions
                          if len(r.get("clips") or ()) == 1 and r["clips"][0] in self.lengths
                          and not self.links.keys().isdisjoint(chain := self.held_chain(r["clips"][0]))}
        graph = graph or table("animation/motion-graph.json")
        self.edges = {}
        for e in graph["edges"]:
            self.edges.setdefault(e["from"], {})[e["to"]] = e
        self.game_clips = {c["name"] for c in graph["clips"] if c.get("origin") == "game"}
        self.uses = _optional(lambda: root / "interaction/affordance-uses.json").get("uses", [])
        self.seat_use = next((u for u in self.uses if u.get("surface") == "seat" and u.get("enter")), None)
        self.seat_clips = {v["id"]: v["clip"] for v in (self.seat_use or {}).get("variants", ())}
        seat = self.posture(self.seat_use["loop"]) if self.seat_use is not None else None
        if (clips := kept(self.seat_clips.values())) and all(t.posture != seat for t in self.tiers):
            self.tiers.append(Tier([(c, 1) for c in clips], ACT_GAP_S, ACT_GAP_S, {}, 1, seat))
        for posture in POSTURES - LIFTED:  # the first tier of a posture sets how often she does anything there
            if (first := next((t for t in self.tiers if t.posture == posture), None)) is not None:
                first.after_s = first.interval_s = ACT_GAP_S
        composites = _optional(lambda: pack_rows.find(root, pack, "interaction", "composites.json"))
        self.unit = bool(_object(composites.get("unit")).get("entity"))
        # the style her annotations on other windows are drawn in, {"stroke", "color"}; None: the shell's plain lines
        annotate = _object(composites.get("annotate"))
        self.annotate = {"stroke": annotate["stroke"], "color": annotate["color"]} \
            if annotate.get("stroke") in ANNOTATE_STROKES \
            and re.fullmatch(r"#[0-9A-Fa-f]{6}", str(annotate.get("color"))) else None

    def fill_events(self, keys):
        self.events = {**self.pack_events, **{k: self.empty_events[k] for k in keys if k in self.empty_events}}
        self.event_names = {k.split("@", 1)[0] for k in self.events}

    def _excluded_family(self, clip, rest):
        f = self.families
        return not self.library.get(clip, {}).get("unbridged") \
            and not EXCLUDED_FAMILIES.isdisjoint((f.start_family(clip), f.family(rest)))

    def activity_list(self, name, mood):
        lists = self.activities.get(name, {})
        return lists.get(mood or "", lists.get("*", []))

    def acts(self, name, mood):
        """Whether a clip of what she does once for name is of that mood."""
        rows, lists = self.contexts.get("activity." + name), self.activities.get(name, {})
        return bool(lists.get(mood)) if rows is None else \
            bool(lists) and any(mood in (self.library.get(c, {}).get("moods") or []) for c in rows if c not in self.excluded)

    def _activity_clips(self, name, mood, ok):
        """The clips of name's list and of her library that ok allows, and their weights."""
        listed, rows = self.activity_list(name, mood), self.contexts.get("activity." + name, [])
        clips = [c for c in dict.fromkeys([*listed, *rows]) if ok(c)]
        return clips, [self.weight(c, "activity." + name, mood) if c in rows else 1 for c in clips]

    def held_pool(self, name, mood, ok):
        """(clips, weights, how many of the last it does not repeat) of those ok allows that lead to a loop she keeps name with:
        she draws from no others while there is one. She keeps nothing for a fidget."""
        if name == "fidget":
            return [], [], 0
        return *self._activity_clips(name, mood, lambda c: ok(c) and self.requested_loop(c)), 2

    def shot_pool(self, name, mood, ok):
        """The same of what she does once for name from her rest: for a fidget, any small act of hers."""
        return (*self._activity_clips(name, mood, ok), 3) if name == "fidget" else self.activity_pool(name, mood, ok)

    def activity_pool(self, name, mood, ok):
        """The same of what she does once for name, a fidget out of a loop she holds and back to it."""
        context = "activity." + name
        if name not in self.activities:
            return [], [], 0
        if context in self.contexts:
            clips = [c for c in self.contexts[context] if ok(c)]
            return clips, [self.weight(c, context, mood) for c in clips], 3
        clips = [c for c in self.activity_list(name, mood) if ok(c)]
        return clips, [1] * len(clips), 2

    def posture_only(self, posture):
        return lambda c: self.requested_loop(c) is None and c in self.stances and self.stances[c][0] == posture \
            and self.posture(c) == posture

    def rest_clip(self, clip):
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
        s = self.stances[clip][1] if clip in self.stances else "stand"
        return s if s in POSTURES else "stand"

    def start_posture(self, clip):
        s = self.stances[clip][0] if clip in self.stances else "stand"
        return s if s in POSTURES else "stand"

    def event_key(self, event, posture):
        keys = [event, event + "@stand"] if posture == "stand" else [event + "@" + posture]
        return next((k for k in keys if k in self.events), None)

    def family(self, clip):
        """What counts as the same motion where none shall follow itself. The game has a relax motion twice, the one of its menu
        with ui_ in its name."""
        return re.sub(r"^SourceUI_|(?<=_)ui_(?=relax_)", "", self.library.get(clip, {}).get("family") or clip)

    def weight(self, clip, context, mood=None):
        e = self.library.get(clip, {})
        w = (e.get("context_weights") or {}).get(context, e.get("weight", 1))
        return w * 2 if mood is not None and mood in (e.get("moods") or []) else w

    def base_pool(self, key):
        # A click plays the event's own pool, never a motion library row of its name.
        rows = [(c, self.weight(c, key)) for c in self.contexts[key]] if key in self.contexts and key != "click.single" else []
        if key.startswith("idle.t"):
            tier = self.tiers[int(key[len("idle.t"):]) - 1]
            return list(dict([*tier.pool, *rows]).items()) if tier.posture == "stand" else list(tier.pool)
        if rows:
            return rows
        if key.startswith("intent."):
            return [(c, 1) for c in [self.primary(key[len("intent."):])] if c]
        return list(self.events[key].pool) if key in self.events else []

    def _draws(self, rows, posture="stand"):
        """{clip: weight} of rows, a pool's of her package in posture, that she can draw."""
        found = {c: w for c, w in rows if w > 0 and c not in self.excluded and (
            posture == "stand" or self.start_posture(c) == posture and self.requested_loop(c) is None)}
        return {c: found[c] for c in self.lengths if c in found}

    def pools(self):
        """Every pool her motions are drawn from, {"kind", "key", "posture", "clips": {clip: weight}}, with the clips she can draw
        there; an event's stays without one."""
        drawn = lambda kind, key, rows, **more: dict(kind=kind, key=key, posture=self.pool_posture(key),  # noqa: E731
                                                     clips=self._draws(rows, self.pool_posture(key)), **more)
        pools = [drawn("event", key, self.base_pool(key), no_repeat=self.events[key].no_repeat) if key in self.events
                 else drawn("event", key, ()) for key in EVENT_RULES]
        pools += [drawn("tier", "idle.t%d" % i, self.base_pool("idle.t%d" % i), after_s=t.after_s, interval_s=t.interval_s, no_repeat=t.no_repeat)
                  for i, t in enumerate(self.tiers, 1)]
        pools += [drawn("mood", key, self.base_pool(key)) for key in dict.fromkeys(MOOD_POOLS.values()) if key in self.contexts]
        activities, fit = {}, lambda c: c not in self.excluded
        for name, moods in self.activities.items():
            rows = activities[name] = {}
            for mood in (*moods, None):  # None last: a row's weight is the one without a mood
                pool = self.held_pool(name, mood, fit)
                rows.update(zip(*(pool if pool[0] else self.shot_pool(name, mood, fit))[:2]))
        pools += [dict(kind="activity", key=name, posture="stand", clips=self._draws(rows.items())) for name, rows in activities.items()]
        for name in dict.fromkeys([i for entry in self.entries.values() for i in entry.intents]
                                  + [c.removeprefix("intent.") for c in self.contexts if c.startswith("intent.")]):
            pools.append(drawn("intent", "intent." + name, self.base_pool("intent." + name)))
        pools += [drawn("speech", key, self.base_pool(key), interval_s=self.gesture_interval_s)
                  for key in self.contexts if key.startswith("talk.") or key == "speech.gesture"]
        return [p for p in pools if p["clips"] or p["kind"] == "event"]

    def talk_pools(self, intent, emotion=None, mine=()):
        """The pools of a line's gesture among hers and mine, the keys of the user's lists, the first one first: her table's for what
        she feels, `talk.<feeling>`, or the intent's own where she has no table. A greeting or a nod is one whatever she feels."""
        table, own = ["talk." + f for f in (emotion, INTENT_FEELINGS.get(intent)) if f], ["intent." + intent]
        return [c for c in dict.fromkeys(table + own if intent in INTENT_FEELINGS else own + table) if c in self.contexts or c in mine]

    def answers(self, clip):
        """Whether clip is one of her greetings or nods."""
        return any(clip in self.contexts.get("intent." + i, ()) or clip in self.entries and i in self.entries[clip].intents
                   for i in ("greet", "acknowledge"))

    def primary(self, intent):
        return next((c for c, entry in self.entries.items() if intent in entry.intents), None)

    def goes_on_at(self, clip):
        """Seconds into clip at which a chain goes on from it, as the renderers' chain perform plays it; None for a loop
        without hold_seconds."""
        length, e = self.lengths[clip], self.entries.get(clip)
        if self.loop(clip):
            return None if e is None or e.hold_seconds is None else _hold_length(e.hold_seconds, length)
        r = self.rules.get(clip)
        return r.return_at * length if r and r.return_at is not None else length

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
        """The posture of the event pool `key` agentd knows, or of the idle tier, the mood pool or the pool of her gestures as she
        speaks `key`; None for none of them."""
        if key in EVENT_RULES:
            return key.split("@", 1)[1] if "@" in key else "stand"
        if key in MOOD_POOLS.values() or self._said(key) and self.base_pool(key):
            return "stand"
        return next((t.posture for i, t in enumerate(self.tiers) if "idle.t%d" % (i + 1) == key), None)

    @staticmethod
    def _said(key):
        """Whether `key` is a pool of her gestures as she speaks."""
        return key.startswith(("talk.", "intent.")) or key == "speech.gesture"

    def seamless(self, source, to):
        """Whether the graph's edge from source to `to` is one she goes over without a clip between."""
        e = self.edges[source][to]
        gap = e["runtime_gap_cm"] if e.get("runtime_gap_cm") is not None else e.get("gap")
        return "bridge" in (e.get("kinds") or [e.get("kind")]) or gap is None or gap <= SEAMLESS_CM

    def pool_refusals(self, key, clips):
        """{clip: why} of those of clips the pool `key` never draws. What her package has her draw there she draws, in a list the
        user changed too, and only what the user puts in is checked; but as she stands idle she draws nothing she has no way into."""
        posture = self.pool_posture(key)
        own = self._draws(self.base_pool(key), posture)
        idle = key.startswith("idle.t") and posture == "stand"

        def why(clip):
            return clip not in own and self._pool_rejection(clip, posture, key) \
                or idle and not any(self.follows(base, clip) for base in (self.normal, self.relax)) and "excluded_family"
        return {c: reason for c in clips if (reason := why(c))}

    def _pool_rejection(self, clip, posture, key):
        """The reason clip does not fit into the pool `key` in `posture`; None when it does. A grounded posture's detour plays back
        to the loop it left, so there its own chain is checked, not a held loop's exit, and a loop held until asked never does."""
        if clip not in self.rules or clip in self.unsent:
            return "unknown_clip"
        if self.start_posture(clip) != posture and key not in ARRIVALS or clip in self.started and key in REACTIONS:
            return "stance_mismatch"
        if self._said(key):  # as she speaks she plays only what she has a way into and stands up from
            if self.families.start_family(clip) == OTHER_FAMILY and (self.talk, clip) not in self.moves \
                    and not (clip in self.edges.get(self.talk, {}) and self.seamless(self.talk, clip)):
                return "excluded_family"
            if self.posture(self.held_chain(clip)[-1]) != "stand":
                return "no_return"
        grounded = posture != "stand" and posture not in LIFTED
        if grounded and self.requested_loop(clip) is not None:
            return "no_return"
        rest = self.chain(clip)[-1] if grounded else self.rest_clip(clip)
        if not grounded and self._excluded_family(clip, rest):
            return "excluded_family"
        on_base = posture != "stand" or self.library.get(clip, {}).get("unbridged") \
            or self.families.family(rest) in self.families.bases
        if not on_base:
            # An event alone cannot release an owned loop (a seat): only self-completing trips run here.
            on_base = ((self.normal, clip) in self.moves and (rest, self.normal) in self.moves
                       and self.requested_loop(clip) is None
                       and all(self.goes_on_at(k) is not None for k in self.chain(clip)))
        return None if self.posture(rest) == posture and on_base else "no_return"

    # Ways between poses; enabled: whether a clip may be one of them

    def follows(self, frm, clip, enabled=lambda c: True):
        """Whether clip begins in the pose frm ends in, or a clip leads there."""
        return self.path(frm, clip, enabled) is not None or not self.crosses(frm, clip) and bool(
            self.families.start_family(clip) == self.families.family(frm) or self.library.get(clip, {}).get("unbridged"))

    def path(self, frm, clip, enabled):
        """[] when frm ends where clip starts; None without a path."""
        f = self.families
        at, to = self._place(frm), self.start_place(clip)
        via = self.moves.get((frm, clip)) or self.moves.get((f.bases.get(at[0]), clip))
        if via and enabled(via) and enabled(clip):
            return [via]
        if to is not None and at == to:
            return []
        legs = self._legs(frm, enabled)
        if clip in legs:
            return [clip]
        if to is None:
            return None
        direct = next((t for t in legs if self._place(t) == to), None)
        if direct is not None:
            return [direct]
        hub = f.hub, self.posture(self.normal)
        if hub in (at, to):
            return None
        for t1 in legs:
            if self._place(t1) == hub:
                t2 = next((t for t in self._legs(t1, enabled) if t == clip or self._place(t) == to), None)
                if t2 is not None:
                    return [t1, t2]
        return None

    def _legs(self, frm, enabled):
        f = self.families
        at = self._place(frm)
        family, stance = at
        out = [c for key, c in f.bridges.items() if key.split(">", 1)[0] == family]
        base = f.bases.get(family)
        for source in dict.fromkeys(x for x in (frm, base) if x is not None):
            out += [self.moves[source, to] for to in sorted(self.idle_bases) if (source, to) in self.moves]
            for to, e in self.edges.get(source, {}).items():
                kinds = e.get("kinds") or [e.get("kind")]
                if self.start_posture(to) != stance:
                    if source == frm and AUTHORED.intersection(kinds):
                        out.append(to)
                elif self.seamless(source, to):
                    out.append(to)
        return [c for c in dict.fromkeys(out) if c != frm and c in self.rules and enabled(c)
                and (self._place(c) != at or self.start_place(c) != at)]

    def crosses(self, frm, clip):
        """Whether clip begins in another posture than frm leaves her in, and frm does not lead on to it."""
        e = self.entries.get(frm)
        if self.next_clip(frm) == clip or e is not None and (e.exit == clip or clip in (e.idle_variants or [])):
            return False
        return self.posture(frm) != self.start_posture(clip)

    def _place(self, clip):
        posture = self.posture(clip)
        return self.families.family(clip) or posture, posture

    def start_place(self, clip):
        family, posture = self.families.start_family(clip), self.start_posture(clip)
        return None if family == OTHER_FAMILY else (family or posture, posture)


@dataclass
class Play:
    """One motion she asks the renderer for, and what the renderer has said of it since. In a seat and on the overlay, where
    a renderer plays no chain, its steps go out one by one."""
    steps: list
    why: str
    kind: tuple = ("rest", None)
    clip: str = None  # the one drawn; None for a base loop
    pool: str = None
    layer: str = "base"
    start: str = "now"
    hold: str = None  # the loop it keeps until it is released
    timed: dict = field(default_factory=dict)  # clip -> the least seconds it loops
    lands: str = None  # the base loop after its last step
    seated: bool = False
    detour: str = None  # what it does meanwhile, before it is back on its hold
    tier: tuple = None  # (its index, seconds to that tier's next clip)
    ask: object = None
    stamp: tuple = None  # the situation it was drawn in
    step: str = None  # what plays of it now; None before it runs
    since: float = None  # clock time that began, or its last cycle
    until: float = None  # clock time from which that loop, or the one it holds, ends with its cycle
    released: bool = False
    id: str = None  # the behavior it runs as
    more: object = None  # the Play of the clips after its last step, for a motion longer than a renderer's chain
    goes_on: bool = False  # it is such a rest

    @property
    def one_by_one(self):
        return self.seated or self.layer == "overlay" or len(self.steps) == 1

    @property
    def rests(self):
        return self.kind[0] == "rest" and self.step == self.lands

    def after(self, clip=None):
        """Its clips after clip, all of them for None, with those of more."""
        steps = self.steps[self.steps.index(clip) + 1:] if clip else self.steps
        return steps + (self.more.after() if self.more is not None else [])


@dataclass
class Ask:
    """Something she shall do once she is free."""
    kind: str  # "event" or "intent"
    name: str
    until: float = math.inf  # clock time from which it is too late
    ran: object = None  # called as it runs: the user's return asked for it


@dataclass
class Seat:
    loop: str
    settled: float  # clock time its loop begins
    act: str = None  # tea, read, still or rest: what she sat down to do
    begins: bool = True  # act has not shown its clip yet
    look: float = 0.0  # clock time she may next do something of her own there


class MotionChooser:
    """What she does next. choose() is asked when the renderer says a motion began, went round or is over, when send()
    changed her situation, and when due() comes. What plays is what the renderer reported, never what was sent."""

    def __init__(self, root, seeds=SEEDS, links=None, graph=None):
        self.pack = Pack(root, links, graph)
        self.package_key = None
        self.pool_overrides, self.framing = {}, "full"
        self.unplayable = set()  # the clips the renderer refused since it loaded her package
        self.walks = {}  # Performer.walks: these clips play from her library, not from the package
        self.now = self.wound = 0.0  # seconds the clock was set back since: her own time never does
        self.play = self.next = None  # what runs on her body, and what was sent and does not run yet
        self.overlay = None
        self.base = self.pack.normal  # what shows while no play of hers runs
        self.seat = None
        self.gate, self.attending = None, False
        self.last_input = ("idle", None, None)
        self.directed = self.directed_mood = None  # the Director's; None before it gives one
        self.asks, self.shot, self.intent, self.intent_due = [], None, "idle", None
        # her activity's loop begins when it or the session's state changes, not again after something else took her from it
        self.known, self.hold_due = None, False
        self.clause, self.fidget_due = None, None
        self.speech = self.playback_speech = False
        self.hover_region = None
        self.boundary = False  # her hold loop just went round
        self.last_attention = self.rested = -math.inf  # clock times she last responded, and came back to rest
        self.rand = dict(seeds)
        self.drawn, self.drawn_at, self.reacted, self.sits = [], {}, {}, 0
        self.mood_drawn = None  # the idle clip drawn last, when it is one of her mood's
        self.mood_due = -math.inf  # clock time from which an idle clip may be one of her mood's
        self.tier_at = None  # clock time each idle tier is due, None while she is not idle
        self.shown_tier, self.tier_last = None, {}  # (the tier whose clip runs, seconds to its next without calm), {tier: its last clip}
        self.variant_at = self.gesture_at = self.feeling = None  # feeling: of what she says, None for plain talk
        self.calm = False  # she does less of her own, for the user must not be disturbed
        self.pose_at = math.inf  # clock time from which she takes another pose for her rest
        self.left_pose = None  # the loop her activity shall leave for another one
        self.set_action_switches({})

    def carry(self, old):
        """Goes on from old, the chooser of the same body before her motions changed."""
        for name in ("now", "wound", "gate", "attending", "last_input", "directed", "directed_mood", "asks", "shot", "intent",
                     "known", "hold_due", "speech", "playback_speech", "last_attention", "rested", "rand",
                     "drawn", "drawn_at", "mood_due", "reacted", "sits", "calm"):
            setattr(self, name, getattr(old, name))
        known = lambda play: play is None or play.seated or self.pack.rules.keys() >= {*play.after()}  # noqa: E731
        self.play, self.next = (play if known(play) else None for play in (old.play, old.next))
        self.base = old.clip if old.clip in self.pack.rules else self.base
        self.set_unplayable(old.unplayable)

    def at(self, now):
        """Clock time now in her own time, in which every time she keeps is."""
        if now + self.wound < self.now - 1.0:
            self.wound = self.now - now
        self.now = max(self.now, now + self.wound)
        return self.now

    def set_action_switches(self, requested):
        """requested: {id: on}, an action's id, or the first clip of a chain that no action holds."""
        p = self.pack
        table, adjusted = {}, []
        for r in p.actions:
            want = requested.get(r["id"], default_enabled(r))
            on = r["id"] not in p.missing and (r.get("required_reason") is not None or want)
            table[r["id"]] = on
            if r["id"] in requested and on != want:
                adjusted.append({"id": r["id"], "reason": "missing" if r["id"] in p.missing else "required"})
        for clip in sorted(requested.keys() & p.rules.keys() - {c for r in p.actions for c in r.get("clips") or ()}):
            table[clip] = requested[clip] or clip in p.fixed_clips
            if table[clip] != requested[clip]:
                adjusted.append({"id": clip, "reason": "required"})
        self.switches = table
        self._rebuild_disabled()
        return adjusted

    def set_motion_overrides(self, pools, blend_in):
        """What is left out, each with its reason. The renderer blends: a refused blend_in is only told here."""
        p, adjusted = self.pack, []
        self.pool_overrides = {}
        for key, rows in sorted(pools.items()):
            if p.pool_posture(key) is None:
                adjusted.append({"kind": "pool", "key": key, "reason": "unknown_pool"})
                continue
            refused = p.pool_refusals(key, [r["clip"] for r in rows])
            self.pool_overrides[key] = [(r["clip"], r["weight"]) for r in rows if r["clip"] not in refused]
            adjusted += [{"kind": "pool", "key": key, "clip": clip, "reason": reason} for clip, reason in refused.items()]
        adjusted += [{"kind": "blend_in", "key": clip, "reason": "unknown_clip" if clip not in p.rules else "game_clip"}
                     for clip in sorted(blend_in) if clip not in p.rules or clip in p.game_clips]
        p.fill_events(self.pool_overrides)
        return adjusted

    def set_framing(self, framing):
        if framing != self.framing:
            self.framing = framing
            self._rebuild_disabled()

    def _rebuild_disabled(self):
        p = self.pack
        disabled = {c for r in p.actions if not self.switches[r["id"]] for c in r.get("clips") or []}
        disabled.update(i for i, on in self.switches.items() if not on and i in p.rules)
        if self.framing == "bust":
            disabled.update(p.outside_bust)
        self.disabled = disabled | self.unplayable

    # What she is told

    def send(self, item, now):
        """Takes one input at clock time now; choose() then says what comes of it."""
        now = self.at(now)
        kind = item["kind"]
        if kind == "intent":
            self._state(item["intent"], item.get("state"), item.get("display_session"))
        elif kind == "activity":
            self._activity(item["activity"], item.get("mood"))
        elif kind == "quiet":
            self.last_input, self.shot = ("idle", None, None), None
            self.asks = [a for a in self.asks if not a.name.startswith("session.")]
        elif kind == "text_line":
            self.speech = item["on"]
            self._speaks()
        elif kind == "voice":
            self.playback_speech = item["on"]
            self._speaks()
        elif kind == "clause":
            intent, emotion = self.clause = item["intent"], item.get("emotion")
            self.feeling = emotion or INTENT_FEELINGS.get(intent)
        elif kind == "clause_end":
            self.clause = None if self.clause == (item["intent"], item.get("emotion")) else self.clause
        elif kind == "event":
            if item["key"] == "user.hover":
                self.hover_region = item.get("region")
            self.ask("event", item["key"], item.get("ran"))
        elif kind == "sit":
            self.sits += 1
            self.play = self.next = None
            use = self.pack.seat_use
            if use is not None:
                self.base, self.tier_at = use["loop"], None
                settled = now + self.pack.lengths.get(use["enter"], 0.0)
                self.seat = Seat(use["loop"], settled, item.get("act"), look=settled)
        elif kind == "sit_act":
            if self.seat is not None:
                self.seat.act, self.seat.begins = item.get("act"), True
        elif kind == "stand":
            self.seat = self.play = self.next = self.tier_at = None
            self.base = self.pack.normal

    def discard_reactions(self):
        """Events and gestures that lost their moment do not play on the next idle frame."""
        self.asks.clear()
        self.shot = self.clause = self.fidget_due = self.intent_due = None
        self.last_input = ("idle", None, None)
        self.intent = "idle"
        self.tier_at = None

    def ask(self, kind, name, ran=None):
        if kind == "event" and name not in self.pack.event_names:
            return
        self.drop(name)
        self.asks.append(Ask(kind, name, self.now + ASK_LASTS, ran))

    def drop(self, *names):
        self.asks = [a for a in self.asks if a.name not in names]

    def arrival(self, met):
        """The event of her coming: the first meeting's when she was not `met` and may play something of it."""
        return DEBUT if not met and DEBUT in self.pack.events and any(self._pool(DEBUT, None, "stand")[1]) else ENTER

    def look_away(self):
        if self.reacted.get("attention", (None,))[0] in ("look.left", "look.right"):
            del self.reacted["attention"]

    def _state(self, intent, state, display_session):
        aside = self._aside(self.directed, self.last_input[1])
        edge = self._state_edge(state, display_session) != self._state_edge(*self.last_input[1:])
        self.last_input = (intent, state, display_session)
        if edge:
            self.reacted.pop("session", None)
            if SESSION_EVENTS.get(state or "") in ONE_SHOT_SESSIONS:
                self.ask("event", SESSION_EVENTS[state])
        if aside and not self._aside(self.directed, state):
            self.shot = (self.directed, self.directed_mood)

    def _activity(self, name, mood):
        if (name, mood) == (self.directed, self.directed_mood):
            return
        state = self.last_input[1]
        if self._aside(self.directed, state) and not self._aside(name, state):
            self.reacted.pop("session", None)
        if name != self.directed:
            self.shot = (name, mood)
        self.directed, self.directed_mood = name, mood

    def _speaks(self):
        if not self.speaking:
            self.gesture_at = self.clause = self.feeling = None
        elif self.gesture_at is None:
            self.gesture_at = self.now + self._range(self.pack.gesture_interval_s, "gesture")

    def fidget(self, mood=None):
        """Whether a fidget goes out of the loop her activity holds and back to it, at that loop's next end."""
        play = self.play
        if play is None or play.kind[0] != "activity" or play.hold is None or play.released \
                or not self.pack.activity_pool("fidget", mood, self._detours(play.hold))[0]:
            return False
        self.fidget_due = mood or "normal"
        return True

    # What the renderer tells

    def sent(self, play):
        if play.layer == "overlay":
            self.overlay = play
        else:
            self.next = play

    def started(self, play, clip, now):
        """The renderer began clip of play."""
        now = self.at(now)
        if play is self.next:
            self.play, self.next = play, None
            self.ran(play)
        elif play is self.overlay and play.step is None:
            self.ran(play)
        if clip == play.step:
            return
        play.step = clip
        play.since = now
        if play.rests or clip == play.hold:
            self._rests()
        if clip in play.timed and (play.seated or clip == play.steps[-1]):
            length = self.pack.lengths[clip]
            # said within the last cycle, the renderer leaves at that cycle's end; a fade begins before it
            early = SEAT_FADE if play.seated and clip == play.steps[-1] else 0.5 * length
            play.until = now + _hold_length(play.timed[clip], length) - early
        if clip == play.hold:
            play.detour = None
            if not play.seated and play.until is None and play.kind[0] in ("activity", "tier"):
                play.until = now + (self._range(ACT_HOLD_S, "activity") if play.kind[0] == "tier" else self._range(POSE_S, "activity"))
            interval = self.pack.entries[clip].idle_interval_s if clip in self.pack.entries else ()
            self.variant_at = now + self._range(interval, "tier") if interval else None

    def went_round(self, play, now):
        """A loop of play ended a cycle."""
        play.since = self.at(now)
        self.boundary = play is self.play and play.step == play.hold

    def over(self, play, now, expired=False):
        """The renderer plays it no more: she is back on her base loop."""
        now = self.at(now)
        if expired and play.step is None and play.ask is not None:
            self._done(play.ask)
        if play is self.overlay:
            self.overlay = None
        elif play in (self.next, self.play):
            if play.hold is not None and play.step is not None:  # what she held it for may last longer than it did
                self.hold_due = self.hold_due or not play.released
                if not play.seated:
                    self.reacted.pop("session", None)
            self.next = self.play = None
            self.base = self.pack.normal if self.seat is None else self.seat.loop
            self._rests()
            if self.seat is not None:
                self.seat.settled, self.seat.look = now, now + self.pack.lengths[self.seat.loop]

    def set_unplayable(self, clips):
        self.unplayable = clips
        self._rebuild_disabled()

    def back(self, play):
        """What took its place was refused."""
        if self.play is None and self.seat is None and play.step is not None:
            self.play = play

    def ran(self, play):
        """Only what the renderer runs counts as drawn."""
        if play.clip is not None and play.pool is not None:
            self.drawn.append(play.clip)
            del self.drawn[:-HISTORY]
            self.drawn_at[self.pack.family(play.clip)] = self.now
        if play.tier is not None:
            self.shown_tier, self.tier_last[play.tier[0]] = play.tier, play.clip
            if play.clip == self.mood_drawn:
                self.mood_due = self.now + MOOD_GAP_S
        if play.ask is not None:
            self._done(play.ask)
            if play.ask.ran is not None:
                play.ask.ran()
        if play.kind[0] == "activity":
            self.hold_due = self.hold_due and play.kind[1] != self.directed
            self.left_pose = None
            self.shot = None if self.shot is not None and play.kind[1] == self.shot[0] else self.shot
        if play.kind == ("intent", self.intent_due):
            self.intent_due = None

    def _done(self, ask):
        self.asks = [a for a in self.asks if a is not ask]
        target = self._target(ask.name)
        if target is not None:
            self.reacted[target[0]] = target[1]

    # What she knows of herself

    @property
    def clip(self):
        """What the renderer shows on her body."""
        return self.play.step if self.play is not None and self.play.step is not None else self.base

    @property
    def posture(self):
        return self.pack.posture(self.clip)

    @property
    def speaking(self):
        return self.speech or self.playback_speech

    def ready(self):
        """She is at rest: what she is asked now begins at once."""
        return self.seat is None and self.next is None and (self.play is None or self.play.rests)

    def has(self, intent):
        return bool(self._primary(intent) or self.pack.talk_pools(intent, mine=self.pool_overrides))

    def _primary(self, intent):
        """The clip her package names by the intent alone; None once the user made a list for it."""
        return None if "intent." + intent in self.pool_overrides else self.pack.primary(intent)

    def gesture_ready(self, intent):
        return self.ready() and self.clip in self.pack.idle_bases and self.has(intent)

    def welcomes(self):
        """Whether the user's return is still to be reacted to, or is just now."""
        return any(a.ran for a in self.asks) or any(p is not None and p.ask is not None and p.ask.ran for p in (self.next, self.play))

    def acting(self, name):
        """Whether the one-shot activity name is still to come or plays; one on a loop without an end is over."""
        if self.shot is not None and self.shot[0] == name or name == "fidget" and self.fidget_due is not None:
            return True
        return any(play is not None and (play.detour == name or play.kind == ("activity", name)
                                         and (play.step is None or play.step != play.hold))
                   for play in (self.next, self.play))

    def loop_left(self, now):
        """Seconds until her loop has gone round, where an activity ends without cutting it, in her seat after what plays over the
        seat's loop; None on any other clip."""
        now, p, play, seat = self.at(now), self.pack, self.play, self.seat
        if play is None and (seat is None or now < seat.settled):
            return None
        clip, since = (play.step, play.since) if play is not None else (seat.loop, seat.settled)
        rounds = lambda c: play.timed.get(c, p.lengths[c])  # noqa: E731
        if play is not None and play.seated:
            left = since + rounds(clip) - now + sum(map(rounds, play.steps[play.steps.index(clip) + 1:]))
            return max(0.0, left if play.until is None else play.until - now)
        if not p.loop(clip):
            return None
        length = p.lengths[clip]
        left = length - (now - since) % length
        return left if self.next is None or not self.next.seated else left + sum(
            self.next.timed.get(c, p.lengths[c]) for c in self.next.steps)

    def seat_act_left(self, now):
        """Seconds what she does over the loop of her seat still takes."""
        return self.loop_left(now) if self.play is not None and self.play.seated else 0.0

    def offers(self, name):
        p = self.pack
        loops = {p.requested_loop(c) for clips in p.activities.get(name, {}).values() for c in clips if self._in_reach(c)}
        held = [loop for loop in loops if loop and (p.posture(loop) in LIFTED or loop in p.armed)]
        return bool(held) and all(
            p.posture(p.chain(e.exit)[-1]) == "stand" if (e := p.entries[loop]).exit
            else self.path(loop, p.normal) is not None for loop in held)

    def pool(self, event, posture=None):
        p = self.pack
        key = p.event_key(event, "stand")
        return [(c, w) for c, w in zip(*self._pool(key, posture=posture)) if w > 0] if key else []

    @staticmethod
    def _state_edge(state, display_session):
        event = SESSION_EVENTS.get(state or "")
        return display_session, "busy" if event in BUSY_EVENTS else event

    def _aside(self, activity, state):
        return state in BUSY and (activity == "relax" or activity == "wait" and "wait" in self.pack.activities)

    def _situation(self):
        """(intent, session event or None, activity)"""
        intent, state, _ = self.last_input
        activity = self.directed
        if activity == "relax" and state in BUSY:
            intent, state, activity = "idle", None, None
        event = SESSION_EVENTS.get(state or "")
        intent = "speak" if self.speaking else "idle" if intent == "speak" else intent
        return intent, event if event in self.pack.event_names else None, activity

    def _responding(self):
        return bool(self.speaking or self.attending or self._situation()[0] not in ("idle", "think")
                    or SESSION_EVENTS.get(self.last_input[1]) in URGENT_EVENTS)

    def _target(self, key):
        if key.startswith("session."):
            return "session", (self.last_input[2], "busy" if key in BUSY_EVENTS else key)
        if key in ATTENTION_EVENTS:
            return "attention", (key, self.hover_region if key == "user.hover" else None)
        return None

    def _shown(self, key):
        target = self._target(key)
        return target is not None and self.reacted.get(target[0]) == target[1]

    # What comes next

    def choose(self, now, gate=None, attending=False, calm=False):
        """The play to send now for her body, the running one when it is to be released, or None. gate "stage": her body is not
        hers to move; "speech": her reply is being written, and she does nothing of her own. attending None: she walks, sits or
        holds on, and keeps the base pose she has. calm: the user must not be disturbed."""
        now, self.gate, self.attending = self.at(now), gate, attending
        self._pace(calm)
        boundary, self.boundary = self.boundary, False
        if self._responding():
            self.last_attention = now
        intent, key, activity = situation = self._situation()
        if situation != self.known:
            self.known, self.hold_due = situation, True
        if intent != self.intent:
            self.intent, self.intent_due = intent, intent if key is None else None
        if self.shot is not None and (self.speaking or self.pack.primary(intent) is not None or key is not None
                                      and not (activity == "wait" and self._aside(activity, self.last_input[1]))):
            self.shot = None
        self._count_idle()
        if gate == "stage" or self.seat is not None:
            self.clause = None  # she makes no gestures there
        if gate == "stage" or self.next is not None:
            return None
        play = self.play
        if self.seat is not None:
            return self._from_seat(self.seat)
        if play is None or play.rests:
            return self._from_rest()
        if play.released or play.step is None:
            return None
        if play.step == play.hold:
            return self._from_hold(play, boundary)
        if play.step != play.steps[-1] or play.until is not None and now < play.until:
            return None
        then = play.more or self._rest(play.lands)
        then.start = "after_exit" if play.until is None else "cycle_end"
        return then

    def greet_seated(self):
        """The wave or other greeting she gives from her seat, a nod where she has none."""
        p, greets = self.pack, "intent.greet"
        for rows, context in ((self._rows("user.greet"), greets), ([(self._primary("greet"), 1)], greets), (self._rows(greets), greets),
                              (self._rows("intent.acknowledge"), "intent.acknowledge")):
            rows = [(c, w) for c, w in rows if c is not None and w > 0 and self._drawable(c) and not p.loop(self._steps(c)[0][-1])]
            if rows:
                clip = self._draw(*zip(*rows), 1, "gesture")
                return Play(self._steps(clip)[0], context, ("gesture", "greet"), clip, context, "overlay",
                            "now" if self.overlay is None else "after_exit", seated=True)
        return None

    def _rest(self, base, start="now"):
        return Play([base], "base loop", lands=base, start=start)

    def rest(self):
        """The base loop that shows, for a renderer that plays none of hers."""
        return self._rest(self.base if self.base in self.pack.idle_bases else self.pack.normal, "sync")

    def _from_rest(self):
        if self.clip not in self.pack.idle_bases:
            return self._base_change()
        ask = self._ask_due("stand")
        play = ask and self._answer(ask) or self._speech_gesture() or self.gate is None and self._own() or self._base_change()
        if not play and self.gate is None and not self._responding() and (i := self._tier("stand")) is not None:
            play = self._rest_pose() or self._tier_play(i)
        return play or (self.rest() if self.play is None else None)

    def _speech_gesture(self):
        """The gesture of the sentence she says or, without one, the next of a long speech. Her whole body makes it, as in the
        game: over another clip's hips its upper body would lean with them. None follows itself while another is there,
        and one between two sentences never does; a greeting or a nod does before she shows a feeling in its place."""
        p, said, self.clause = self.pack, self.clause, None
        if said is None:
            if self.gate is not None or self.gesture_at is None or self.now < self.gesture_at:
                return None
            self.gesture_at = self.now + self._range(p.gesture_interval_s, "gesture")
        plain = [PLAIN_TALK] if PLAIN_TALK in p.contexts else []
        if said:
            pools = [*p.talk_pools(*said, mine=self.pool_overrides), *(plain if self.feeling else ())]
        else:
            pools = [*([c] if (c := f"talk.{self.feeling}") in p.contexts else ()), *plain] or ["speech.gesture"]
        way = lambda c: p.posture(self._steps(c)[0][-1]) == "stand" and (  # noqa: E731
            p.start_place(c) is not None or self.path(self.clip, c) is not None)
        last = p.family(self.drawn[-1]) if self.drawn else None
        tries = [(pool, ok) for ok in (lambda c: way(c) and p.family(c) != last, way)[:2 if said else 1] for pool in pools]
        if said and said[0] not in INTENT_FEELINGS:
            tries.sort(key=lambda x: x[0] != "intent." + said[0])
        for pool, ok in tries:
            if clip := self._draw(*self._pool(pool, ok), 3, "gesture"):
                return self._play(clip, pool, ("gesture", said and said[0]))
        clip = said and self._primary(said[0])
        return self._play(clip, "intent." + said[0], ("gesture", said[0])) if clip and self._enabled(clip) and way(clip) else None

    def _own(self):
        """The motion of her activity or of her intent."""
        activity = self._held_activity() if self.hold_due else None
        if activity is not None:
            name, (clips, weights, no_repeat) = activity
            others = [w if self._another_pose(c, self.left_pose) else 0 for c, w in zip(clips, weights)]
            if play := self._pick(name, (clips, others if any(others) else weights, no_repeat)):
                return play
        if self.shot is not None:
            name, mood = self.shot
            if play := self._pick(name, self.pack.shot_pool(name, mood, self._follows if name == "fidget" else self.open)):
                return play
            self.shot = None
        return self._intent(self.intent_due) if self.intent_due is not None else None

    def _base_change(self):
        """The way to the base loop her attention asks for; a missing one is never replaced with a slide."""
        p, at = self.pack, self.clip
        if at not in p.idle_bases:
            e = p.entries.get(at)
            legs = p.chain(e.exit) if e is not None and e.exit else self._legs_to(at, p.normal)
            return Play(legs, "to base loop", lands=p.normal) if legs else self._rest(p.normal)
        goal = self._attentive() or p.relax
        if goal == at or self.attending is None or not self._enabled(goal) or goal == p.relax and self.now < self._quiet_until():
            return None
        legs = self._legs_to(at, goal)
        return Play(legs, "to base loop", lands=goal) if legs else None

    def _attentive(self):
        """The base loop she speaks or answers from, None while she does neither."""
        if self.speaking or self.clip == self.pack.talk and self._responding():
            return self.pack.talk
        return self.pack.normal if self._responding() else None

    def _quiet_until(self):
        return max(self.rested, self.last_attention) + self.pack.lengths[self.pack.normal]

    def _held_activity(self):
        """The activity and pool she keeps a loop for, None while something else shows."""
        p, (_, key, name) = self.pack, self._situation()
        if self.speaking or name not in p.activities:
            return None
        pool = p.held_pool(name, self.directed_mood, self._in_reach)
        if not pool[0]:
            return None
        lifted = self._lifted_posture(name)
        if key is None or name == "wait" and self._aside(name, self.last_input[1]) \
                or (lifted is not None and p.event_key(key, lifted) is not None
                    or (lifted is not None or self._armed(name)) and key not in URGENT_EVENTS):
            return name, pool
        return None

    def _keeps(self, play):
        """Whether what play was drawn for still lasts."""
        (kind, name), key = play.kind, self._situation()[1]
        if kind == "activity":
            activity = self._held_activity()
            return activity is not None and name == activity[0]
        if kind == "session":
            return not self.speaking and self._held_activity() is None and key is not None and (key == name or {key, name} <= BUSY_EVENTS)
        return play.stamp == self._situation()

    def _from_hold(self, play, boundary):
        p, loop = self.pack, play.hold
        e, posture = p.entries.get(loop), p.posture(loop)
        ask = self._ask_due(posture)
        inside = ask is not None and posture != "stand" and p.event_key(ask.name, posture) is not None
        if not self._keeps(play) or ask is not None and not inside or not self._enabled(loop) or self._pose_over(play):
            if play.kind[0] == "tier" or play.more is not None:
                # A chain the renderer is asked to end ends in the renderer's own base loop: her way back to lands is a play of its own.
                if not boundary and not (e is not None and e.exits_at_once):
                    return None
                if play.more is not None:
                    return play.more
                out = play.steps[play.steps.index(loop) + 1:]
                return Play(out, "to base loop", lands=play.lands, timed={c: t for c, t in play.timed.items() if c in out}, goes_on=True) \
                    if out else self._rest(play.lands)
            return play if len(play.steps) > 1 else self._rest(play.lands, "cycle_end")
        if not boundary and not (e is not None and e.exits_at_once):
            return None
        if inside:
            return self._answer(ask, play)
        if play.kind[0] != "activity" or self.gate is not None:
            return None
        if self.fidget_due is not None:
            mood, self.fidget_due = self.fidget_due, None
            detour = self._pick("fidget", self.pack.activity_pool("fidget", mood, self._detours(loop)), play)
            if detour is not None:
                return detour
        if (posture in LIFTED or play.kind[1] == "relax") and (i := self._tier(posture)) is not None:
            return self._tier_play(i, self.pack.posture_only(posture), play)
        if e is not None and self.variant_at is not None and self.now >= self.variant_at:
            clips = [v for v in e.idle_variants if self.open(v)]
            self.variant_at = self.now + self._range(e.idle_interval_s, "tier")
            return self._back(self._draw(clips, [p.weight(v, "activity.relax") for v in clips], 1, "tier"), play,
                              "idle_variants of " + loop, "variant")
        return None

    def _pose_over(self, play):
        """Whether she has held play's loop long enough and has another one for the same."""
        if play.until is None or self.now < play.until or self.gate is not None:
            return False
        if play.kind[0] == "activity":
            if not any(self._another_pose(c, play.hold) for c in self._held_activity()[1][0]):
                return False
            self.hold_due, self.left_pose = True, play.hold
        return True

    def _another_pose(self, clip, loop):
        """Whether clip leads to another loop than loop that she holds in the same posture."""
        p, held = self.pack, self.pack.requested_loop(clip)
        return held != loop and loop is not None and p.posture(held) == p.posture(loop)

    def _rest_pose(self):
        """Another pose of hers for the same rest, held a while, once she has had the one she stands in for long."""
        p = self.pack
        if self.now < self.pose_at or self.directed not in (None, "idle", "relax"):
            return None
        held = lambda c: next((x for x in self._steps(c)[0][1:] if p.loop(x)), None)  # noqa: E731
        clip = self._draw(*p.activity_pool("relax", self.directed_mood, lambda c: c not in self.drawn[-1:] and self.open(c) and held(c)
                                             and p.posture(held(c)) == "stand"), "tier")
        if clip is None:
            return None
        self.pose_at = self.now + self._range(POSE_S, "tier")
        i = self._tier_times("stand")[0][0]
        return self._play(clip, "activity.relax", ("tier", i), pose=held(clip), tier=(i, self._range(ACT_GAP_S, "tier")))

    def _from_seat(self, seat):
        """In her seat the renderer's own loop is the base: a detour begins and ends at that loop's end."""
        p, play = self.pack, self.play
        posture = p.posture(seat.loop)
        if play is not None:
            return play if play.step == play.hold and not play.released and (
                self.now >= play.until or self._ask_due(posture) is not None) else None
        if self.now < seat.settled:
            return None
        if (ask := self._ask_due(posture)) is not None:
            clip = self._draw_seated(ask.name, seat)
            if clip is None:
                self._done(ask)
                return None
            if ask.name in SEATED_ACTIVITIES.values():
                self.reacted["seat"] = self.sits, ask.name
            return self._seat_play(seat, clip, ("session", ask.name), ask.name, ask=ask)
        if self.now < seat.look or self.gate is not None or self.speaking:
            return None
        seat.look = self.now + p.lengths[seat.loop]
        key = "rest.sleep" if seat.act == "rest" else SEATED_ACTIVITIES.get(self.directed)
        if key is not None and self.reacted.get("seat") != (self.sits, key) and (clip := self._draw_seated(key, seat)):
            self.reacted["seat"] = self.sits, key
            return self._seat_play(seat, clip, ("activity", self.directed), key)
        clip, i = p.seat_clips.get(seat.act), None if self._responding() else self._tier(posture)
        # A loop goes on between her small acts, a clip played once is one of them.
        if clip is not None and self._drawable(clip) and (seat.begins or (
                p.loop(clip) if i is None else not p.loop(clip) and self.drawn[-1:] != [clip])
                and self._range((0.0, 1.0), "activity") < ACT_AGAIN):
            seat.begins = False
            return self._seat_play(seat, clip, ("act", seat.act), "seat." + seat.act,
                                   tier=None if i is None else (i, self._range(p.tiers[i].interval_s, "tier")))
        if i is not None:
            tier = self._draw_tier(i, self.pack.posture_only(posture))
            if tier is not None:
                return self._seat_play(seat, tier[0], ("tier", i), "idle.t%d" % (i + 1), tier=(i, tier[1]))
        return None

    def _draw_seated(self, key, seat):
        p = self.pack
        pool = p.event_key(key, p.posture(seat.loop))
        return pool and self._draw(*self._pool(pool, lambda c: p.requested_loop(c) is None), p.events[pool].no_repeat,
                                   "event")

    def _seat_play(self, seat, clip, kind, pool, **fields):
        p = self.pack
        way = lambda a, b: [via] if (via := p.moves.get((a, b))) and self._enabled(via) else []  # noqa: E731
        loop = p.loop(clip)
        seconds = self._range(ACT_HOLD_S, "activity") if loop and clip == p.seat_clips.get(seat.act) else LOOP_S
        return Play([*way(seat.loop, clip), clip, *way(clip, seat.loop)], pool + " in her seat", kind, clip, pool,
                    start="cycle_end", hold=clip if loop else None, timed={clip: seconds} if loop else {}, lands=seat.loop,
                    seated=True, **fields)

    def _ask_due(self, posture):
        """What she shall react to now in posture, or None."""
        self.asks = [a for a in self.asks if self.now < a.until and not (a.kind == "event" and self._shown(a.name))]
        if self.speaking:  # a welcome goes with what she says
            return next((a for a in self.asks if a.ran is not None and self._may(a, posture)), None)
        key = self._situation()[1]
        state = [Ask("event", key)] if key is not None and key not in ONE_SHOT_SESSIONS and not self._shown(key) else []
        return next((a for a in self.asks + state if self._may(a, posture)), None)

    def _may(self, ask, posture):
        p = self.pack
        if ask.kind == "intent":
            return self.seat is None
        pool = p.event_key(ask.name, posture)
        if pool is None:  # only what waits for the user takes her out of another posture
            return posture != "stand" and self.seat is None and ask.name in URGENT_EVENTS \
                and p.event_key(ask.name, "stand") is not None
        return p.events[pool].interrupt != "low" or self._situation()[0] == "idle"

    def _answer(self, ask, back=None):
        p = self.pack
        if ask.kind == "intent":
            play = self._intent(ask.name)
        else:
            pool = p.event_key(ask.name, self.posture)
            allowed = (lambda c: p.requested_loop(c) is None) if back else None
            clip = self._draw(*self._pool(pool, allowed, "stand" if pool in ARRIVALS else None), p.events[pool].no_repeat, "event")
            play = self._back(clip, back, pool, ask.name) if back \
                else clip and self._play(clip, pool, ("session" if ask.name.startswith("session.") else "event", ask.name))
        if not play:
            self._done(ask)
            return None
        play.ask = ask
        return play

    def _intent(self, intent):
        """The motion of her intent. A nod and a greeting answer somebody, so what she does in a feeling's pool here is neither."""
        p = self.pack
        ok = lambda c: intent not in INTENT_FEELINGS or not p.answers(c)  # noqa: E731
        clip, context = next(((c, pool) for pool in p.talk_pools(intent, mine=self.pool_overrides) if (c := self._draw(*self._pool(pool, ok), 3, "activity"))),
                             (self._primary(intent), "intent." + intent))
        play = self._play(clip, context, ("intent", intent)) if clip is not None and clip not in p.idle_bases \
            and ok(clip) and self.open(clip) else None
        if play is None and self.intent_due == intent:
            self.intent_due = None
        return play

    def _pick(self, name, pool, back=None):
        clip = self._draw(*pool, "activity")
        if clip is None:
            return None
        why = "activity." + name
        return self._back(clip, back, why, name) if back else self._play(clip, why, ("activity", name))

    def _play(self, clip, pool, kind, pose=None, **fields):
        """The way from what she shows into clip, clip's own chain with the loop it holds and the way out of it, and the way to
        the base loop after it. None without a way in. A gesture, an idle motion and what she was asked once hold no loop, for
        nothing asks for its end, but pose, the loop of a pose she takes for a while."""
        p = self.pack
        into = [] if pool in ARRIVALS else self._legs_to(self.clip, clip)
        if into is None:
            return None
        if clip in self.walks:
            return Play([clip], pool, kind, clip, pool, **fields)
        steps, hold, lands = self._steps(clip)
        if kind[0] in ("gesture", "tier", "event") or kind[0] == "intent" and kind[1] != self.intent:
            hold = pose
        if hold is not None and pose is None:  # its end is asked for: only then the next motion is drawn, from the renderer's own base loop
            lands = p.normal
        elif lands is None:
            lands = self._attentive() or self.clip
        out = self._legs_to(steps[-1], lands)
        if out is None:
            lands, out = p.normal, self._legs_to(steps[-1], p.normal) or []
        return self._whole(into, steps, out, why=pool, kind=kind, clip=clip, pool=pool, hold=hold, lands=lands, **fields)

    def _back(self, clip, play, pool, detour, **fields):
        """clip played out of the loop play holds and back to it, or on to the loop clip itself holds."""
        if clip is None:
            return None
        steps, hold, _ = self._steps(clip)
        into, out = self._legs_to(play.hold, clip) or [], self._legs_to(steps[-1], play.lands) or []
        if hold is None or hold == play.hold:
            hold, steps = play.hold, [c for c in steps if c != play.hold]
            steps += [*(self._legs_to(steps[-1], hold) or []), hold]
            out = play.after(hold)
            fields["until"] = play.until
        return self._whole(into, steps, out, why=pool, kind=play.kind, clip=clip, pool=pool, hold=hold, lands=play.lands,
                            detour=detour, **fields)

    def action_chain(self, action_id, length_s):
        """One complete pass of a named action of length_s, including its exit. The renderer plays a bare action's first clip only,
        and C1 has no longer one than MOTION_LENGTH."""
        pack = self.pack
        clips = next((row.get("clips") for row in pack.actions if row["id"] == action_id), None)
        if not clips or clips[0] not in pack.lengths:
            return None
        steps, _, _ = self._steps(clips[0])
        if len(steps) < 2:
            return None if length_s <= MOTION_LENGTH[1] else ({"id": steps[0]}, pack.lengths[steps[0]])
        clip = {"id": steps[0], "chain": steps[1:]}
        # Unbounded holds last one cycle here. Keep authored timings, including the user's chain edits.
        times = {c: pack.goes_on_at(c) or pack.lengths[c] for c in steps}
        loops = {c: times[c] for c in steps if pack.loop(c)}
        if loops:
            clip["hold_s"] = loops
        return clip, sum(times.values())

    def _steps(self, clip):
        """(the clips a renderer can play as one chain from clip, the loop it holds or None, the base loop it ends at or None)"""
        p, steps = self.pack, []
        held = p.requested_loop(clip)
        for step in dict.fromkeys(p.held_chain(clip)):
            if step in p.idle_bases:
                return steps or [clip], held, step
            steps.append(step)
        return steps, held, None

    def _whole(self, into, steps, out, **fields):
        """The motion steps with the ways into it and out of it."""
        steps = [c for c in into if c not in steps] + steps
        steps += [c for c in out if c not in steps]
        entries, once = self.pack.entries, fields["kind"][0] == "gesture"
        timed = {c: self.pack.lengths[c] if once else c in entries and entries[c].hold_seconds or LOOP_S
                 for c in steps if c != fields["hold"] and self.pack.loop(c)}
        return self._linked(steps, timed=timed, stamp=self._situation(), **fields)

    def _linked(self, steps, hold, timed, **fields):
        """A renderer's chain has CHAIN_MAX clips after its first: a longer motion goes on, from the loop it holds or from its last
        clip there, as another play."""
        most, more = CHAIN_MAX + 1, None
        if len(steps) > most and hold in steps[:most]:
            at = steps.index(hold) + 1
            more = self._linked(steps[at:], None, timed, why="to base loop", lands=fields["lands"], goes_on=True)
            steps = steps[:at]
        elif len(steps) > most:
            rest = {k: v for k, v in fields.items() if k not in ("clip", "pool", "tier")}
            more = self._linked(steps[most:], hold, timed, **{**rest, "goes_on": True})
            steps, hold = steps[:most], None
            fields.pop("until", None)
        return Play(steps, hold=hold, timed={c: t for c, t in timed.items() if c in steps}, more=more, **fields)

    # Doing nothing for long

    def _pace(self, calm):
        """What is left of her waits grows or shrinks with calm."""
        if calm != self.calm and self.tier_at is not None:
            self.tier_at = [self.now + max(0.0, at - self.now) * (CALM if calm else 1 / CALM) for at in self.tier_at]
        self.calm = calm

    def _paced(self, seconds):
        return seconds * (CALM if self.calm else 1.0)

    def _wait(self, r):
        return self._paced(self._range(r, "tier"))

    def _count_idle(self):
        play = self.play or self.next
        kind = play.kind if play is not None else ("rest", None)
        idle = not self._responding() \
            and (kind[0] in ("rest", "tier", "act") or kind == ("activity", "relax")
                 or play.hold is not None and self.pack.posture(play.hold) in LIFTED)
        if not idle:
            self.tier_at = self.shown_tier = None
        elif self.tier_at is None:
            self.tier_at = [self.now + self._wait(t.after_s) for t in self.pack.tiers]
            self.pose_at = self.now + self._range(POSE_S, "tier")

    def _rests(self):
        """She came back to rest, from where the tier whose clip ran waits for its next one, and each below it with it."""
        self.rested = self.now
        if self.speaking:  # and her next gesture
            self.gesture_at = self.now + self._range(self.pack.gesture_interval_s, "gesture")
        if self.shown_tier is None or self.tier_at is None:
            return
        (i, interval), self.shown_tier = self.shown_tier, None
        tiers = self.pack.tiers
        same = [j for j, t in enumerate(tiers) if t.posture == tiers[i].posture]
        if len(same) > 1 and i == same[-1]:
            self.tier_at = None  # past the last tier she begins again with the first
            return
        for j in same[:same.index(i) + 1]:
            wait = self._paced(interval) if j == i else self._wait(tiers[j].interval_s)
            self.tier_at[j] = max(self.tier_at[j], self.now + wait)

    def _tier_times(self, posture):
        return [] if self.tier_at is None else [(i, at) for i, at in enumerate(self.tier_at) if self.pack.tiers[i].posture == posture]

    def _tier(self, posture):
        """The last tier that is due once the posture's first one is."""
        times = self._tier_times(posture)
        return max(i for i, at in times if self.now >= at) if times and self.now >= times[0][1] else None

    def _tier_play(self, i, allowed=None, back=None):
        drawn = self._draw_tier(i, allowed)
        if drawn is None:
            return None
        pool = "idle.t%d" % (i + 1)
        return self._back(drawn[0], back, pool, pool, tier=(i, drawn[1])) if back \
            else self._play(drawn[0], pool, ("tier", i), tier=(i, drawn[1]))

    def _draw_tier(self, i, allowed):
        """(a clip of tier i, seconds to the tier's next one without calm), or None and that wait begins now."""
        p, t = self.pack, self.pack.tiers[i]
        interval, self.mood_drawn = self._range(t.interval_s, "tier"), None
        mood = MOOD_POOLS.get(self.directed_mood)
        if mood in p.contexts and t.posture == "stand" and self.now >= self.mood_due and self._range((0, 1), "tier") < MOOD_CHANCE:
            clip = self._draw(*self._pool(mood, allowed), 1, "tier")
            if clip is not None:
                self.mood_drawn = clip
                return clip, interval

        def ok(c):
            at = self.drawn_at.get(p.family(c))
            return (allowed is None or allowed(c)) and not (
                at is not None and self.now - at < max(t.after_s[0], t.min_gap_s.get(c, 0.0)))
        clips, weights = self._pool("idle.t%d" % (i + 1), ok)
        others = [0 if c == self.tier_last.get(i) else w for c, w in zip(clips, weights)]
        weights = others if any(others) else weights
        near = [w if self._follows(c) else 0 for c, w in zip(clips, weights)]
        weights = near if allowed is None or any(near) else weights
        clip = self._draw(clips, weights, t.no_repeat, "tier")
        if clip is not None:
            return clip, interval
        self.tier_at[i] = self.now + interval
        return None

    def due(self, now):
        """The clock time at which choose() may have something new without a word from the renderer or an input, or None."""
        now, times, play, seat = self.at(now), [], self.play, self.seat
        if self.gate != "stage" and self.next is None:
            tiers = lambda posture: [at for _, at in self._tier_times(posture)[:1]] \
                if self.gate is None else []  # noqa: E731
            if seat is not None:
                if play is not None:
                    times += [] if play.until is None else [play.until]
                else:
                    own = self.pack.seat_clips.get(seat.act) or seat.act == "rest" or self.directed in SEATED_ACTIVITIES
                    times += [seat.settled, *([seat.look] if own else []),
                              *(max(at, seat.look) for at in tiers(self.pack.posture(seat.loop)))]
            elif play is not None and play.rests:
                times += [self._quiet_until(), *tiers("stand")]
                times += [self.gesture_at] if self.gate is None and self.gesture_at is not None else []
            elif play is not None and play.until is not None and play.step != play.hold:
                times.append(play.until)
            elif play is not None and play.step == play.hold is not None:
                times += [] if play.until is None else [play.until]
                e = self.pack.entries.get(play.hold)
                if e is not None and e.exits_at_once:
                    times += tiers(self.pack.posture(play.hold)) + ([self.variant_at] if self.variant_at is not None else [])
        return min((at - self.wound for at in times if at > now), default=None)

    # Drawing

    def _step(self, stream):
        self.rand[stream] = (1664525 * self.rand[stream] + 1013904223) & 0xFFFFFFFF
        return self.rand[stream]

    def _range(self, r, stream):
        return r[0] + (r[1] - r[0]) * (self._step(stream) >> 8) / 16777216

    def _draw(self, clips, weights, no_repeat, stream):
        p = self.pack
        last = {p.family(self.drawn[-1])} if self.drawn else set()
        recent = {p.family(c) for c in self.drawn[-max(1, no_repeat):]}

        def left(out):
            return sum(w for c, w in zip(clips, weights) if p.family(c) not in out)
        out = recent if left(recent) > 0 else (last if left(last) > 0 else set())
        total = left(out)
        if total == 0:
            return None
        r = (self._step(stream) >> 8) / 16777216 * total
        for c, w in zip(clips, weights):
            if p.family(c) in out:
                continue
            r -= w
            if r < 0:
                return c

    def _pool(self, context, allowed=None, posture=None):
        ok = lambda c: self.open(c, posture) and (allowed is None or allowed(c))  # noqa: E731
        rows = self._rows(context)
        return [c for c, _ in rows], [w if ok(c) else 0 for c, w in rows]

    def _rows(self, context):
        return self.pool_overrides[context] if context in self.pool_overrides else self.pack.base_pool(context)

    def _enabled(self, clip):
        if clip in self.walks:
            return clip not in self.disabled and self.framing != "bust" and self.walks[clip][0]()
        return clip not in self.disabled

    def _drawable(self, clip):
        return self._enabled(clip) and clip not in self.pack.excluded

    def open(self, clip, posture=None):
        """She may draw clip: posture closes the standing clips, hers when None, and then a clip that starts in another
        stance needs a path from what she plays."""
        if not self._drawable(clip) or self._seated_blocks(clip, posture):
            return False
        return posture is not None or not self.pack.crosses(self.clip, clip) or self.path(self.clip, clip) is not None

    def _follows(self, clip):
        """She may draw clip and has a way into it: it begins in the pose she is in, or a clip leads there."""
        return self.open(clip) and self.pack.follows(self.clip, clip, self._enabled)

    def _seated_blocks(self, clip, posture):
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

    def _armed(self, name):
        p = self.pack
        return any(p.requested_loop(c) in p.armed for clips in p.activities.get(name, {}).values() for c in clips
                   if self._drawable(c))

    def _in_reach(self, clip):
        normal = self.pack.normal
        return self._drawable(clip) and (not self.pack.crosses(normal, clip) or self.path(normal, clip) is not None)

    def _detours(self, loop):
        fits = self.pack.posture_only(self.pack.posture(loop))
        return lambda c: fits(c) and not self.pack.loop(c) and self.open(c)

    # Ways between poses

    def _legs_to(self, frm, to):
        """The clips between frm and to: [] when to can follow at once, None without a way."""
        steps = self.path(frm, to)
        if steps is None:
            return None if self.pack.crosses(frm, to) else []
        return [c for c in steps if c != to and not self.pack.loop(c)]

    def path(self, frm, clip):
        return self.pack.path(frm, clip, self._enabled)
