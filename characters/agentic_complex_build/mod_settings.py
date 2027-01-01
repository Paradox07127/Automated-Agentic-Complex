"""An EFMI mod's switches as the endfield-mod-settings/v1 table; value 0 is the defaults."""
import base64
from collections import Counter
import copy
from dataclasses import dataclass, field
import itertools
import math
from pathlib import PurePosixPath
import re
import struct
import zlib

import numpy as np

from . import efmi_geometry, efmi_mod, mesh_codec, texture_mips

SCHEMA = 'endfield-mod-settings/v1'
FILE = 'mod-settings.json'
MAX_SETTINGS = 64
MAX_VALUES = 16
MAX_SEGMENTS = 256
# A block draws its hidden segments' gaps, one run more than them, and the renderer draws at most 16 runs a block.
MAX_RUNS = 15
MAX_VARIANTS = 64
MAX_VARIANT_BYTES = 192*2**20
LABEL_BYTES = 64
# The condition of a segment the defaults do not draw, in place of its blocks' tests, so that it forms groups of its own.
MARK = 'mod_settings'
CATEGORY_WORDS = (('accessory', ('耳坠', '耳环', '头箍', '发箍', '角', '尾巴', '挎包', '包', '武器', '眼镜', '项链',
                                 'earring', 'horn', 'tail', 'bag', 'weapon', 'glasses')),
                  ('clothing', ('上衣', '外套', '裙', '裤', '袜', '丝袜', '鞋', '绑带', '衣',
                                'dress', 'skirt', 'shirt', 'jacket', 'coat', 'shoes', 'stockings', 'gloves')),
                  ('color', ('color', 'colour', '色')))
HAIR_MESH = re.compile(r'(?:^|_)hair', re.IGNORECASE)
IMAGES = ('.png', '.jpg', '.jpeg')
# A menu icon's longest side in the table, in pixels, and the longest data URL of one kept.
ICON_SIZE = 64
ICON_BYTES = 32768
EQUALS = re.compile(r'\$[\\\w.]+==(-?\d+)')
REPORTED = ('setting_fixed', 'variant_unplaced', 'segment_unmappable', 'setting_ignored', 'needs_mips')
# The combinations of switches that one condition reads which an import evaluates.
MAX_GRID = 64
CONSTANT = re.compile(r'[xyzw]\d*')


@dataclass
class Setting:
    id: str
    name: str
    origin: dict
    # Variable -> value where it differs from the defaults, after that many presses of the key.
    states: list
    icon: str | None = None
    picture: str | None = None


@dataclass
class Plan:
    settings: list
    # (component, (first, count)) -> {setting id: values} of a segment the defaults draw and some value hides.
    controlled: dict = field(default_factory=dict)
    # (component, (first, count)) -> ({setting id: values}, Segment as drawn) of a segment only other values draw.
    extras: dict = field(default_factory=dict)
    # Component -> (setting id, {value: Component}) of a component values of one switch draw of another index buffer.
    moved: dict = field(default_factory=dict)
    # Component -> (setting id, {value: Component}) of a component values of one switch draw with other vertex buffers.
    shapes: dict = field(default_factory=dict)
    # (component, slot) -> (default file, [(setting id, value, file)]) of a slot that other values bind another file at.
    slots: dict = field(default_factory=dict)
    # Default `this` file -> [(setting id, value, file)] of the texture overrides that other values switch.
    this: dict = field(default_factory=dict)
    # (component, slot) -> [(setting id, value, default file, file, spans)], another file at only the segments `spans`.
    partial: dict = field(default_factory=dict)
    split: dict = field(default_factory=dict)
    fixed: list = field(default_factory=list)
    warnings: list = field(default_factory=list)
    labels: dict = field(default_factory=dict)

    def used(self):
        ids = {i for when in self.controlled.values() for i in when} | {i for when, _ in self.extras.values() for i in when}
        ids |= {i for _, found in self.slots.values() for i, _, _ in found} | {i for found in self.this.values() for i, _, _ in found}
        ids |= {x[0] for found in self.partial.values() for x in found} | {i for i, _ in (*self.moved.values(), *self.shapes.values())}
        return [s.id for s in self.settings if s.id in ids]

    def drop(self, sid):
        for key, when in list(self.controlled.items()):
            when.pop(sid, None)
            if not when:del self.controlled[key]
        # An extra another switch draws too is drawn under that one's values where its value 0 draws it.
        for key, (when, segment) in list(self.extras.items()):
            if sid not in when:continue
            if 0 in when[sid] and len(when) > 1:self.extras[key] = ({i: v for i, v in when.items() if i != sid}, segment)
            else:del self.extras[key]
        self.moved = {c: m for c, m in self.moved.items() if m[0] != sid}
        self.shapes = {c: m for c, m in self.shapes.items() if m[0] != sid}
        self.slots = {k: (f, [x for x in found if x[0] != sid]) for k, (f, found) in self.slots.items()}
        self.this = {k: [x for x in found if x[0] != sid] for k, found in self.this.items()}
        self.partial = {k: [x for x in found if x[0] != sid] for k, found in self.partial.items()}

    def unmove(self, cid):
        """Leave out the other buffer's geometry of component `cid`: its switch's values draw the defaults' segments."""
        sid, found = self.moved.pop(cid)
        size = next(len(s.states) for s in self.settings if s.id == sid)
        for key, when in list(self.controlled.items()):
            if key[0] != cid or sid not in when:continue
            when[sid] = sorted(set(when[sid]) | set(found))
            if len(when[sid]) == size:del when[sid]
            if not when:del self.controlled[key]

    def warn(self, code):
        if code not in self.warnings:self.warnings.append(code)


def label(text):
    text = ' '.join(text.split())
    return text.encode()[:LABEL_BYTES].decode(errors='ignore') or None


def setting_id(variable, taken):
    base = re.sub(r'[^a-z0-9_]+', '_', variable.lstrip('$').split('\\')[-1].lower())
    base = re.sub(r'^[^a-z]+', '', base).rstrip('_')[:32] or 'setting'
    found, n = base, 1
    while found in taken:
        n += 1; found = base[:31-len(str(n))]+'_'+str(n)
    return found


def presses(scene, section, start):
    kind = (section.get('type') or '').lower()
    lists = {}
    for e in section.entries:
        if not e.key.startswith('$'):continue
        try:lists[e.key] = [float(v) for v in e.value.split(',')]
        except ValueError:return [{}]
    runs = [efmi_mod.resource_name(e.value) for e in section.entries if e.key in ('run', 'pre run')]
    def press(state):
        now = dict(start, **state)
        for k, values in lists.items():
            v = now.get(k, 0.0)
            if kind == 'cycle' or (not kind and len(values) > 1):
                i = next((i for i, x in enumerate(values) if x == v), -1); now[k] = values[(i+1) % len(values)]
            elif kind in ('toggle', 'hold'):now[k] = start.get(k, 0.0) if v == values[0] else values[0]
            else:now[k] = values[0]
        for name in runs:
            run = efmi_mod.Run(scene, now)
            try:run.call(name, (), (), 0)
            except efmi_mod.Overrun:pass
            now = run.values
        return {k: v for k, v in now.items() if v != start.get(k, 0.0)}
    states = [{}]
    while len(states) < MAX_VALUES:
        state = press(states[-1])
        if state in states:break
        states.append(state)
    return states


def icons(mod):
    images = {s.name.lower(): PurePosixPath(s.get('filename')).stem for s in mod.sections
              if (s.get('filename') or '').lower().endswith(IMAGES)}
    out = {}
    for section in mod.sections:
        icon = None
        for e in section.entries:
            if efmi_mod.SLOT.fullmatch(e.key):icon = images.get(efmi_mod.resource_name(e.value))
            elif e.key.startswith('$') and icon and efmi_mod.VARIABLE.search(e.value):
                for v in efmi_mod.VARIABLE.findall(e.value.lower()):out.setdefault(v, icon)
                icon = None
    return out


def read(mod):
    found = icons(mod)
    out, taken, governed = [], set(), set()
    for section in mod.sections:
        if not section.name.lower().startswith('key'):continue
        states = presses(mod.scene, section, mod.defaults)
        variables = list(dict.fromkeys(k for s in states for k in s))
        if len(states) < 2 or governed & set(variables):continue
        governed.update(variables)
        sid = setting_id(variables[0], taken); taken.add(sid)
        icon = next((found[v] for v in variables if v in found), None)
        name = label(section.comment or '') or label(re.sub(r'^\d+[_\s]*', '', icon or '').replace('_', ' ')) or \
            label(variables[0].lstrip('$').split('\\')[-1]) or sid
        origin = dict(section=section.name, variable=variables[0], **{k: section.get(k) for k in ('key', 'type') if section.get(k)})
        out.append(Setting(sid, name, origin, states, icon))
    # What the keys set themselves is the menu's own state (open, dragged), no option of it.
    governed |= {e.key for s in mod.sections if s.name.lower().startswith('key') for e in s.entries if e.key.startswith('$')}
    options = menu_options(mod)
    pictures = menu_pictures(mod, options)
    for variable, (where, values) in options.items():
        default = mod.defaults.get(variable, 0.0)
        if variable in governed or default not in values:continue
        sid = setting_id(variable, taken); taken.add(sid)
        icon = found.get(variable)
        name = label(re.sub(r'^\d+[_\s]*', '', icon or '').replace('_', ' ')) or label(variable.lstrip('$').split('\\')[-1]) or sid
        states = [{}]+[{variable: float(v)} for v in values if v != default]
        out.append(Setting(sid, name, dict(section=where, variable=variable), states, icon,
                           picture(mod.files[pictures[variable]]) if variable in pictures else None))
    return out


def chain(conditions):
    """Per enclosing branch, outermost first, the constant c of its `$x == c` test, or ('else', the constants tested before it)."""
    def constant(test):return (m := EQUALS.fullmatch(re.sub(r'\s+', '', test.lower()))) and int(m.group(1))
    out = []
    for earlier, test in conditions:
        if test is not None and (c := constant(test)) is not None:out.append(c)
        elif test is None and earlier and None not in (cs := tuple(constant(t) for t in earlier)):out.append(('else', *cs))
    return tuple(out)


def menu_pictures(mod, options):
    """Variable -> the one DDS the menu draws under the longest chain that ends the option's own."""
    images = {s.name.lower(): f for s in mod.sections if (f := s.get('filename')) in mod.files and f.lower().endswith('.dds')}
    drawn = {}
    for s in mod.sections:
        for e in s.entries:
            if (m := re.fullmatch(r'ps-t(\d+)', e.key)) and int(m.group(1)) >= efmi_mod.TEMPLATE_REGISTERS and (f := images.get(efmi_mod.resource_name(e.value))):
                drawn.setdefault(chain(e.conditions), set()).add(f)
    out = {}
    for variable, (where, _) in options.items():
        chains = {chain(e.conditions) for e in mod.scene.by_name[where.lower()].entries if e.key == variable}
        if len(chains) != 1:continue
        at = chains.pop()
        ends = [c for c in drawn if c and at[len(at)-len(c):] == c]
        if ends and len(files := drawn[max(ends, key=len)]) == 1:out[variable] = next(iter(files))
    return out


def picture(path):
    """None for a format texture_mips does not decode or a PNG of more than ICON_BYTES."""
    try:blob = efmi_mod.read_dds(path)
    except ValueError:return None
    fmt = blob.rd_format_name
    if fmt not in texture_mips.CODECS or texture_mips.CODECS[fmt][5]:return None
    m = next((m for m in blob.mips if max(m['width'], m['height']) <= ICON_SIZE), blob.mips[0])
    data, w, h = blob.data[m['offset']:m['offset']+m['size']], m['width'], m['height']
    level = texture_mips.decode_level(fmt, data, w, h)
    while max(level.shape[:2]) > ICON_SIZE:level = texture_mips.halved(fmt, level)
    h, w = level.shape[:2]; rows = b''.join(b'\0'+row.tobytes() for row in np.rint(texture_mips.values(fmt, level)).astype(np.uint8))
    def chunk(kind, body):return struct.pack('>I', len(body))+kind+body+struct.pack('>I', zlib.crc32(kind+body))
    png = b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR', struct.pack('>2I5B', w, h, 8, 6, 0, 0, 0))+chunk(b'IDAT', zlib.compress(rows, 9))+chunk(b'IEND', b'')
    url = 'data:image/png;base64,'+base64.b64encode(png).decode()
    return url if len(url) <= ICON_BYTES else None


def menu_options(mod):
    """Variable -> (section, values) of each variable the key lists change only as `$x = 1 - $x`, or as `$x = $x + step` wrapped at a
    constant or by `$x = $x % N`."""
    lists = key_lists(mod)
    found = {}
    for section in mod.sections:
        if section.name.lower() not in lists or section.name.lower() == 'constants' or section.name.lower().startswith('key'):continue
        for e in section.entries:
            if not e.key.startswith('$'):continue
            x, value = e.key, re.sub(r'\s+', '', e.value.lower())
            test = re.sub(r'\s+', '', (e.conditions[-1][1] or '').lower()) if e.conditions else ''
            seen = found.setdefault(x, dict(section=section.name, kinds=set(), high=set(), low=set(), rem=set(), steps=set()))
            if value == '1-'+x:seen['kinds'].add('toggle')
            elif value.startswith(x+'+') and len(value) > len(x)+1:
                seen['kinds'].add('step')
                m = re.fullmatch(r'(?:(\d+)\*)?(\$[\\\w.]+|\d+)', value[len(x)+1:])
                seen['steps'].add(int(m.group(1) or (m.group(2) if m.group(2).isdigit() else 1)) if m else 1)
            elif value == '0' and (m := re.fullmatch(re.escape(x)+r'>(\d+)', test)):seen['high'].add(int(m.group(1)))
            elif value.isdigit() and test == x+'<0':seen['low'].add(int(value))
            elif m := re.fullmatch(re.escape(x)+r'%(\d+)', value):seen['rem'].add(int(m.group(1)))
            else:seen['kinds'].add('other')
    def reached(start, step, wrap, back):
        out, todo = set(), [start]
        while todo and len(out) <= MAX_VALUES:
            v = todo.pop()
            if v in out:continue
            out.add(v); todo += [wrap(v+step)]+([wrap(v-step)] if back else [])
        return sorted(out) if len(out) <= MAX_VALUES else None
    out = {}
    for x, seen in found.items():
        default = mod.defaults.get(x, 0.0)
        start = int(default) if default == int(default) else None
        step = next(iter(seen['steps'])) if len(seen['steps']) == 1 else None
        values = None
        if seen['kinds'] == {'toggle'} and not seen['high'] | seen['low']:values = [0, 1]
        elif seen['kinds'] == {'step'} and step and len(seen['high']) == 1 and len(seen['low']) <= 1 and 1 <= (top := min(seen['high'])) < MAX_VALUES \
                and seen['low'] <= set(range(top+1)) and start is not None and 0 <= start <= top:
            low = min(seen['low'], default=None)
            values = reached(start, step, lambda v: 0 if v > top else low if v < 0 else v, low is not None)
        elif seen['kinds'] == {'step'} and step and not seen['high'] | seen['low'] and len(seen['rem']) == 1 and 2 <= (n := min(seen['rem'])) <= MAX_VALUES \
                and start is not None and 0 <= start < n:
            values = reached(start, step, lambda v: v % n, False)
        if values and len(values) > 1:out[x] = (seen['section'], values)
    return out


def key_lists(mod):
    """The lower-cased names of the [Constants] and key sections and of the command lists keys run."""
    by_name, out = mod.scene.by_name, {'constants'}
    todo = [n for n in by_name if n.startswith('key')]
    while todo:
        name = todo.pop()
        if name in out or name not in by_name:continue
        out.add(name)
        todo += [efmi_mod.resource_name(e.value) for e in by_name[name].entries if efmi_mod.phase_key(e.key) == 'run']
    return out


def tests_of(entry):
    return [t for earlier, test in entry.conditions for t in (*earlier, test) if t]


def this_files(mod, values):
    resources = {s.name.lower(): f if (f := s.get('filename')) in mod.files else None for s in mod.sections if s.get('filename')}
    out = {}
    for o in mod.overrides:
        lines = [e for e in o.lines if e.key == 'this' and efmi_mod.resource_name(e.value) in resources]
        if not lines or not o.keys.get('this'):continue
        live = [e for e in lines if efmi_mod.active(e, values)]
        out[o.section] = resources[efmi_mod.resource_name(live[-1].value)] if live else None
    return out


class Switches:
    def __init__(self, mod):
        self.mod = mod
        self.settings = read(mod)
        self.own = {k for s in self.settings for state in s.states for k in state}
        skip = key_lists(mod)
        # Lines outside the keys that compute a variable, which may follow a switch's (aster-toggle's CommandListProcessToggles).
        self.lines = [e for s in mod.sections if s.name.lower() not in skip for e in s.entries
                      if e.key.startswith('$') and '[' not in e.key and '\\' not in e.key and e.key not in self.own]

    def derived(self, values):
        out, sources = dict(values), set(self.own)
        def lookup(name):return None if name.endswith('->format') else out.get(name)
        for _ in range(2):
            for e in self.lines:
                if not sources & set(efmi_mod.VARIABLE.findall(e.value.lower())) or not efmi_mod.active(e, out):continue
                value = efmi_mod.calculate(e.value, lookup)[0]
                if value is not None:out[e.key] = value; sources.add(e.key)
        return out

    def at(self, base, state):
        start = dict(self.mod.defaults, **base)
        before, after = self.derived(start), self.derived(dict(start, **state))
        out = dict(base); out.update(state); out.update({k: v for k, v in after.items() if k not in state and before.get(k) != v})
        return out

    def drawing(self, base):
        return {cid for s in self.settings for state in s.states[1:]
                for cid, c in efmi_mod.components(self.mod, self.at(base, state)).items() if efmi_geometry.kept_segments(self.mod, c)}

    def gui(self):
        """The switches that are an in-game menu's own state: a held key's, one whose variables a key's condition reads, or one whose
        key's condition reads another switch's variable."""
        keys = {s.name: s for s in self.mod.sections if s.name.lower().startswith('key')}
        def tested(section):return set(efmi_mod.VARIABLE.findall((section.get('condition') or '').lower()))
        read = set().union(*map(tested, keys.values()))
        out = set()
        for s in self.settings:
            key = keys.get(s.origin['section'])
            mine = {k for state in s.states for k in state}
            if key is not None and ((key.get('type') or '').lower() == 'hold' or mine & read or tested(key) & (self.own-mine)):out.add(s.id)
        return out

    def sources(self, owner):
        """Variable -> the switches of `owner` (variable -> switch id) whose variables the lines computing it read."""
        out = {}
        for _ in range(2):
            for e in self.lines:
                for v in efmi_mod.VARIABLE.findall(e.value.lower()):out.setdefault(e.key, set()).update({owner[v]} if v in owner else out.get(v, set()))
        return out

    def couples(self, plan, out=frozenset()):
        """The sets of switches a computed variable or the tests around a line outside the keys read together, overlapping ones joined,
        without the switches `out`."""
        gui = self.gui()
        owner = {k: s.id for s in plan.settings if s.id not in gui and s.id not in out for state in s.states for k in state}
        derived = self.sources(owner)
        found, skip = [], key_lists(self.mod)
        for section in self.mod.sections:
            if section.name.lower() in skip:continue
            # A variable computed earlier in the section stands for that line's switches, so a menu's scratch variable joins none.
            local, under = {}, {}
            def reads(variables):
                return set().union(*({owner[v]} if v in owner else local.get(v, derived.get(v, set())) for v in variables))
            for e in section.entries:
                tests = reads(v for t in tests_of(e) for v in efmi_mod.VARIABLE.findall(t.lower()))
                if len(tests) > 1:found.append(tests)
                if e.key.startswith('$') and e.key not in self.own:
                    mine = efmi_mod.VARIABLE.findall(e.value.lower())
                    under[e.key] = under.get(e.key, set()) | tests if tests else set()
                    # A count (`$n = $n + 1`) depends on the tests around each line that set it.
                    local[e.key] = reads(mine) | (under[e.key] if e.key in mine else set())
                    if len(local[e.key]) > 1:found.append(local[e.key])
        for o in self.mod.overrides:
            # Flag -> (conditions, switches they read) of each line that set it to a number.
            flags = {}
            def read_by(e):
                out = set()
                for v in {v for t in tests_of(e) for v in efmi_mod.VARIABLE.findall(t.lower())}:
                    if v in owner:out.add(owner[v]); continue
                    if v not in flags:out |= derived.get(v, set()); continue
                    for conditions, tests in reversed(flags[v]):
                        out |= tests
                        # What was set before a line that runs whenever this one does is not read here.
                        if conditions <= set(e.conditions):break
                return out
            for e in o.lines:
                if e.key.startswith('drawindexed') and len(tests := read_by(e)) > 1:found.append(tests)
                elif e.key.startswith('$') and e.key not in self.own and not efmi_mod.VARIABLE.search(e.value):flags.setdefault(e.key, []).append((set(e.conditions), read_by(e)))
        out = []
        for d in found:
            joined = set(d)
            for g in [g for g in out if g & joined]:joined |= g; out.remove(g)
            out.append(joined)
        order = [s.id for s in plan.settings]
        return [tuple(sorted(g, key=order.index)) for g in out]

    def fit(self, plan, reads):
        """(couples() of `plan`, none above MAX_GRID combinations, the switches a larger one leaves out). Those are the ones that the
        fewest indices, drawn under tests of several switches, depend on. `reads`: draw line -> the sets of switches its tests read."""
        size, weight, out = {s.id: len(s.states) for s in plan.settings}, Counter(), set()
        for (_, (_, count)), tests in reads.items():
            for sid in set().union(*(r for r in tests if len(r) > 1)):weight[sid] += count or 0
        while over := [g for g in self.couples(plan, out) if math.prod(size[i] for i in g) > MAX_GRID]:
            out.add(min(reversed(over[0]), key=weight.__getitem__))
        return self.couples(plan, out), out

    def ignored(self, plan, named, planned):
        """setting_ignored:<id>:<reason> of each switch the table (ids `named`) leaves out that is no menu's own state."""
        gui, out = self.gui(), []
        for s in plan.settings:
            if s.id in named or s.id in plan.fixed or s.id in gui:continue
            mine = {k for state in s.states for k in state}
            mine |= {v for v, found in self.sources({k: s.id for k in mine}).items() if found}
            constant = any(CONSTANT.fullmatch(efmi_mod.phase_key(e.key)) and mine & set(efmi_mod.VARIABLE.findall(e.value.lower()))
                           for section in self.mod.sections for e in section.entries)
            out.append(f'setting_ignored:{s.id}:'+('unplaced' if s.id in planned else 'shader_constant' if constant else 'no_change'))
        return out

    def plan(self, base, default, shown, evaluate):
        """`default`: component id -> Component of the import's evaluation, `shown`: id -> mesh, evaluate(values): the same evaluation."""
        mod = self.mod
        plan = Plan(self.settings)
        sections = {cid: c.section for cid, c in default.items()}
        def draws(components):return [((cid, (s.first, s.count)), s) for cid in shown if cid in components for s in efmi_geometry.kept_segments(mod, components[cid])]
        def drawn(components):
            out = {}
            for k, s in draws(components):out.setdefault(k, s)
            return out
        def vertices(component):return [(s.slot, s.file or s.base_file, s.stride, s.layout) for s in component.streams]
        overrides = this_files(mod, dict(mod.defaults, **base))
        # A `this` of a file switches through this_files; its segments' `hash:` slot would count the switch twice.
        covered = {'hash:'+o.hash for o in mod.overrides if o.section in overrides}
        def bound(segments):
            out = {}
            for (cid, _), s in segments.items():
                for slot, f in efmi_geometry.slot_files(s.textures).items():
                    if slot not in covered:out.setdefault((cid, slot), set()).add(f)
            return out
        start = drawn(default); files = bound(start)
        states = {s.id: s.states for s in plan.settings}
        owner = {var: s.id for s in plan.settings for state in s.states for var in state}
        derived, reads = self.sources(owner), {}
        for o in mod.overrides:
            for e in o.lines if o.component in shown else ():
                if not e.key.startswith('drawindexed'):continue
                tests = [efmi_mod.VARIABLE.findall(t.lower()) for t in tests_of(e)]
                reads.setdefault((o.component, efmi_mod.draw_call(e)), []).extend(
                    set().union(*({owner[v]} if v in owner else derived.get(v, set()) for v in found)) for found in tests)
        joint, out = self.fit(plan, reads)
        for (cid, _), tests in reads.items():
            if any(len(r) > 1 and r & out for r in tests):plan.warn('condition_unsupported:'+sections[cid])
        size = {s.id: len(s.states) for s in plan.settings}
        group = {i: (i,) for i in size}
        for g in joint:group.update(dict.fromkeys(g, g))
        points = [{s.id: v} for s in plan.settings for v in range(1, size[s.id])]
        points += [dict(zip(g, p)) for g in joint for p in itertools.product(*(range(size[i]) for i in g)) if sum(map(bool, p)) > 1]
        def shape_at(cid, point):
            sid, found = plan.shapes.get(cid, (None, {}))
            return found.get(point.get(sid), default[cid])
        seen, found, slots, this, alone = {}, {}, {}, {}, {}
        for point in points:
            values = self.at(base, {k: x for i, v in point.items() for k, x in states[i][v].items()})
            components = evaluate(values)
            # The buffers of a component the value does not draw change nothing.
            drew = {k[0] for k, _ in draws(components)} & default.keys()
            moved = {cid for cid in drew if components[cid].ib != default[cid].ib}
            still = drew-moved
            if len(point) == 1:
                [(sid, v)] = point.items()
                for cid in sorted(moved):
                    if plan.moved.setdefault(cid, (sid, {}))[0] == sid:plan.moved[cid][1][v] = components[cid]
                for cid in sorted(c for c in still if vertices(components[c]) != vertices(default[c])):
                    if plan.shapes.setdefault(cid, (sid, {}))[0] == sid:plan.shapes[cid][1][v] = components[cid]
            mine = {cid for cid in moved if plan.moved.get(cid, (None,))[0] in point}
            for cid in sorted(moved-mine | {c for c in still if vertices(components[c]) != vertices(shape_at(c, point))}):plan.warn('segment_unmappable:'+sections[cid])
            now = {k: seg for k, seg in drawn(components).items() if k[0] not in moved}
            now.update({k: seg for k, seg in start.items() if k[0] in moved-mine})
            g = group[next(iter(point))]
            at = tuple(point.get(i, 0) for i in g)
            for k, seg in [*now.items(), *((k, s) for k, s in draws(components) if k not in start and k[0] not in moved)]:
                # A range the defaults do not draw is one extra for each set of files it is drawn with: k, (*k, 1), (*k, 2), ...
                files_of = efmi_geometry.slot_files(seg.textures)
                if k not in start:k = next(i for n in itertools.count() if files_of == efmi_geometry.slot_files(found.get(i := (*k, n) if n else k, seg).textures))
                seen.setdefault(k, {}).setdefault(g, set()).add(at); found.setdefault(k, seg)
            if len(point) > 1:
                # A file only switches together bind has no single-switch condition to carry it.
                for key in sorted(k for k, fs in bound({k: seg for k, seg in now.items() if k in start}).items() if fs - files.get(k, set()) - alone.get(k, set())):
                    plan.warn('condition_unsupported:'+sections[key[0]])
                continue
            for key, fs in bound(now).items():alone.setdefault(key, set()).update(fs)
            for key in {*bound(now), *files}:
                fs = bound(now).get(key, set())
                if not any(k[0] == key[0] for k in start):continue
                parts = {}
                for k, seg in now.items():
                    if k[0] != key[0] or k not in start:continue
                    d, f = (efmi_geometry.slot_files(x.textures).get(key[1]) for x in (start[k], seg))
                    if f != d:parts[k[1]] = (d, f)
                # The defaults' files can change places among the segments.
                if fs and not fs - files.get(key, set()) and (not parts or any(None in p for p in parts.values())):continue
                # A value binding no file where the defaults bind one leaves the slot to the template's texture, file None.
                if not fs:
                    if parts and all(key[1] not in now[key[0], span].textures for span in parts):slots.setdefault(key, []).append((sid, v, {None}, parts))
                    continue
                if not parts and len(fs) > 1:continue
                slots.setdefault(key, []).append((sid, v, fs, parts))
            for section, f in this_files(mod, dict(mod.defaults, **values)).items():
                if f != overrides[section]:this.setdefault(section, []).append((sid, v, f))
        groups = list(dict.fromkeys(group.values()))
        for k in sorted(set(start) | set(seen)):
            # A switch left out of the condition it shares with others counts there as at its default.
            rests = {i for r in reads.get(k[:2], ()) if len(r) > 1 for i in r & out}
            hit = {g: d for g in groups if not rests.issuperset(g) and (d := seen.get(k, {}).get(g, set()) | ({(0,)*len(g)} if k in start else set()))
                   and len(d) < math.prod(size[i] for i in g)}
            when, inexact = {}, False
            for g, d in hit.items():
                axes = [sorted({p[n] for p in d}) for n in range(len(g))]
                if len(d) != math.prod(map(len, axes)):
                    if k not in start:when = None; break
                    # A segment the defaults draw is drawn at the values of each switch that draw it with the others at 0.
                    inexact = True; axes = [sorted({p[n] for p in d if not any(p[:n]+p[n+1:])}) for n in range(len(g))]
                when.update({i: a for i, a in zip(g, axes) if len(a) < size[i]})
            if when is None or (k not in start and len(hit) != 1):plan.warn('condition_unsupported:'+sections[k[0]])
            elif k in start:
                if inexact:plan.warn('condition_unsupported:'+sections[k[0]])
                if when:plan.controlled[k] = when
            else:plan.extras[k] = (when, found[k])
        for o in mod.overrides:
            if o.component not in shown:continue
            for e in o.lines:
                read = [{owner[x] for x in efmi_mod.VARIABLE.findall(t.lower()) if x in owner}-out for t in tests_of(e)]
                if not e.key.startswith('drawindexed') or not any(len(r) > 1 and not any(r <= set(g) for g in joint) for r in read):continue
                # A test of two switches not evaluated together is no condition: the segment stays as the defaults draw it.
                key = (o.component, efmi_mod.draw_call(e))
                plan.controlled.pop(key, None); plan.extras = {k: e for k, e in plan.extras.items() if k[:2] != key}; plan.warn('condition_unsupported:'+o.section)
        for key, changes in slots.items():
            before = files.get(key, set())
            for sid, v, fs, parts in changes:
                pairs = set(parts.values()); changed = {f for p in pairs for f in p if f} or {f for f in fs ^ before if f}
                # An effect's map is drawn as the defaults have it.
                if 'rabbitfx:' in key[1]:plan.warn('variant_unplaced:'+', '.join(sorted(changed)))
                elif len(before) == 1 and len(fs) == 1:plan.slots.setdefault(key, (next(iter(before)), []))[1].append((sid, v, next(iter(fs))))
                elif pairs and all(d is not None and (f is not None or fs == {None}) for d, f in pairs) and (len(pairs) == 1 or not fs - before):
                    for d, f in sorted(pairs, key=str):plan.partial.setdefault(key, []).append((sid, v, d, f, sorted(k for k, p in parts.items() if p == (d, f))))
                else:plan.warn('variant_unplaced:'+', '.join(sorted(changed if not fs - before else {f or 'template' for f in fs - before})))
        for section, changes in this.items():
            first = overrides[section]
            if first is None:plan.warn('condition_unsupported:'+section); continue
            for sid, v, f in changes:
                if f is None:plan.warn('condition_unsupported:'+section)
                # The sections of one texture's hashes (full, mid, low) switch it alike.
                elif (sid, v, f) not in plan.this.get(first, []):plan.this.setdefault(first, []).append((sid, v, f))
        bound = {}
        for default_file, changes in [*plan.slots.values(), *plan.this.items()]:
            for sid, v, f in changes:bound.setdefault(sid, {0: set()})[0].add(default_file); bound[sid].setdefault(v, set()).update({f} - {None})
        for sid, v, default_file, f, _ in (x for found in plan.partial.values() for x in found):
            bound.setdefault(sid, {0: set()})[0].add(default_file); bound[sid].setdefault(v, set()).update({f} - {None})
        plan.labels = {s.id: value_names(mod, s, bound[s.id]) for s in plan.settings if s.id in bound}
        used = plan.used()
        for sid in used[MAX_SETTINGS:]:plan.drop(sid)
        while len(plan.controlled)+len(plan.extras) > MAX_SEGMENTS:plan.drop(plan.used()[-1])
        for sid in [s.id for s in plan.settings if s.id in out or s.id in used]:
            if sid not in plan.used():plan.fixed.append(sid); plan.warn('setting_fixed:'+sid)
        split = {}
        for (cid, slot), found in plan.partial.items():
            for sid, v, _, f, spans in found:
                for span in spans:split.setdefault((cid, span), []).append((slot, sid, v, f))
        plan.split = {k: tuple(sorted(x)) for k, x in split.items()}
        return plan


def value_names(mod, setting, bound):
    """Value -> the last word of the names of the resources binding its files, as `Red` of Resource_Texture_Hair_Red."""
    variables = {k for state in setting.states for k in state}
    by_file, switched = {}, set()
    for section in mod.sections:
        if section.get('filename'):by_file.setdefault(section.get('filename'), []).append(section.name)
        for e in section.entries:
            if (e.key == 'this' or efmi_mod.SLOT.fullmatch(e.key)) and any(variables & set(efmi_mod.VARIABLE.findall(t.lower())) for t in tests_of(e)):
                switched.add(efmi_mod.resource_name(e.value))
    out = {}
    for v, files in bound.items():
        ends = set()
        for f in files:
            names = by_file.get(f, [])
            ends |= {n.rsplit('_', 1)[1] if '_' in n else None for n in [n for n in names if n.lower() in switched] or names} or {None}
        if len(ends) == 1 and (end := label(ends.pop() or '')):out[v] = end
    return out


def append_run(runs, first, count, when):
    if runs and runs[-1][2] == when and sum(runs[-1][:2]) == first:runs[-1] = (runs[-1][0], runs[-1][1]+count, when)
    else:runs.append((first, count, copy.deepcopy(when)))


def cap_runs(runs, section, warn):
    if len(runs) > MAX_RUNS:warn('condition_unsupported:'+section); runs = runs[:MAX_RUNS]
    return runs


def groups(mod, component, controlled, warn):
    """(condition, runs, spans) of each index group of `component`; `controlled`: (first, count) -> the condition it is hidden under."""
    out = []
    for segments in efmi_geometry.grouped(efmi_geometry.kept_segments(mod, component)):
        condition = segments[0].condition
        spans = [(s.first, s.count) for s in segments]
        if condition[:1] == (MARK,):out.append(({sid: list(vals) for sid, vals in condition[1]}, [], spans)); continue
        runs, offset = [], 0
        for s in segments:
            when = controlled.get((s.first, s.count))
            if when is not None and (offset % 3 or s.count % 3):warn('segment_unmappable:'+component.section)
            elif when is not None:append_run(runs, offset, s.count, when)
            offset += s.count
        out.append((None, cap_runs(runs, component.section, warn), spans))
    return out


def block_runs(mod, component, first_index, draws, read_blob, controlled, warn):
    """(indices entry, runs) on the template block a component without geometry of its own draws, or None."""
    if not controlled:return None
    ib = component.ib or {}
    if ib.get('file') in mod.files:
        width = efmi_geometry.INDEX_FORMATS.get(ib.get('format'))
        raw = mod.files[ib['file']].read_bytes()
        own = mesh_codec.widen_indices(raw, width) if width and len(raw) % width == 0 else None
        hit = next((d for d in draws if own is not None and np.array_equal(mesh_codec.widen_indices(read_blob(d['indices']), d['index_component_bytes']), own)), None)
        offset = 0
    else:
        try:hit = efmi_geometry.template_submesh(component, draws, read_blob)[1]
        except ValueError:hit = None
        offset = first_index
    if hit is None:warn('segment_unmappable:'+component.section); return None
    runs = []
    for (first, count), when in sorted(controlled.items()):
        f = first-offset
        if f < 0 or f % 3 or count % 3 or f+count > hit['index_count'] or (runs and sum(runs[-1][:2]) > f):
            warn('segment_unmappable:'+component.section)
        else:append_run(runs, f, count, when)
    return hit['indices']['file'], cap_runs(runs, component.section, warn)


def place_variants(appearance, source, items, read, put, warn):
    """(texture_variants entries, textures[] of the table) of `items` (setting id, value, clone mesh, resource, file,
    index block or None for every draw of the mesh)."""
    placed, count, stored, size = [], 0, {}, 0
    for sid in dict.fromkeys(i[0] for i in items):
        mine, files = [], {}
        for _, v, mesh, resource, f, block in dict.fromkeys(i for i in items if i[0] == sid):
            try:blob = read(f)
            except ValueError:warn('variant_unplaced:'+f); continue
            draws = [d for d in source['draws'] if d['mesh'] == mesh and (block is None or d['indices']['file'] == block)]
            def slots_of(ds):
                return [r for d in ds for r in d['resources'] if r['category'] == 'separate_images' and r.get('texture') and resource in r['names']]
            spans = [(block, slots_of(draws))]
            # A variant must equal every slot it covers; slots of one mesh whose mip counts differ take one variant per index block.
            if block is None and len({r['texture']['mip_count'] for r in spans[0][1]}) > 1:
                spans = [(b, s) for b in dict.fromkeys(d['indices']['file'] for d in draws)
                         if (s := slots_of([d for d in draws if d['indices']['file'] == b]))]
            for at, slots in spans:
                levels = slots[0]['texture']['mip_count'] if slots else 0
                mips = texture_mips.chain(blob.rd_format_name, blob.width, blob.height, levels) \
                    if len(blob.mips) < levels and blob.rd_format_name in texture_mips.CODECS else blob.mips
                spec = dict(slots[0]['texture'], width=blob.width, height=blob.height, mip_count=len(mips), rd_format_name=blob.rd_format_name,
                            mips=copy.deepcopy(mips)) if slots else None
                if spec is None or any({k: r['texture'].get(k) for k in ('rd_format_name', 'width', 'height', 'mip_count')} !=
                                       {k: spec[k] for k in ('rd_format_name', 'width', 'height', 'mip_count')} for r in slots):
                    warn('variant_unplaced:'+f); continue
                # A slot takes one file at a value: the table with a second one is refused whole.
                if any(m[:3] == (v, mesh, resource) and m[-1] == at for m in mine):warn('variant_unplaced:'+f); continue
                mine.append((v, mesh, resource, (f, len(mips)), spec, slots[0]['names'], at)); files[f, len(mips)] = blob
        new = {f: x for f, x in files.items() if f not in stored}
        grown = sum(m['size'] for (_, n), b in new.items() for m in texture_mips.chain(b.rd_format_name, b.width, b.height, n))
        if count+len(mine) > MAX_VARIANTS or size+grown > MAX_VARIANT_BYTES:
            warn('variants_too_large:'+sid); continue
        stored.update(new); size += grown; count += len(mine)
        placed.append((sid, mine))
    blobs = {k: texture_mips.filled(blob, k[1]) for k, blob in stored.items()}
    entries, textures = [], {}
    for sid, mine in placed:
        for v, mesh, resource, f, spec, names, block in mine:
            variant = '/'.join((appearance, mesh.split('/', 1)[-1], *([PurePosixPath(block).stem] if block else []), resource, sid, str(v)))
            entries.append(dict(id=variant, mesh=mesh, **(dict(indices=block) if block else {}), resource_names=list(names),
                                **put(blobs[f].data, 'outfits/%s/variants/%s.tex' % (appearance, variant.split('/', 1)[1].replace('/', '.'))),
                                texture=spec))
            textures.setdefault((mesh, block, resource), []).append(dict(variant=variant, when={sid: [v]}))
    return entries, [dict(mesh=m, **(dict(indices=b) if b else {}), resource=r, variants=v) for (m, b, r), v in textures.items()]


def category(setting, segments):
    if not segments:return 'color'
    if all(HAIR_MESH.search(s['mesh'].rsplit('/', 1)[-1]) for s in segments):return 'hair'
    words = ' '.join([setting.name, setting.icon or '', *(k for state in setting.states for k in state)]).lower()
    return next((c for c, keys in CATEGORY_WORDS if any(k in words for k in keys)), 'other')


def entry(plan, segments, textures):
    named = {i for s in segments for i in s['visible_when']} | {i for t in textures for v in t['variants'] for i in v['when']}
    settings = []
    for s in plan.settings:
        if s.id not in named:continue
        mine = [g for g in segments if s.id in g['visible_when']]
        hidden = [v for v in range(len(s.states)) if mine and all(v not in g['visible_when'][s.id] for g in mine)]
        def told(v):
            if v in plan.labels.get(s.id, {}):return dict(name=plan.labels[s.id][v])
            return dict(hidden=True) if len(s.states) == 2 and hidden == [v] else {}
        settings.append(dict(id=s.id, name=s.name, category=category(s, mine), values=[dict(value=v, **told(v)) for v in range(len(s.states))],
                             default=0, origin=s.origin, **({'icon': s.picture} if s.picture else {})))
    return dict(settings=settings, segments=segments, textures=textures)
