"""Read an EFMI mod's switches as data for the importer's endfield-mod-settings/v1 table: which segments of the imported
appearance each value of a switch draws, and which textures it binds instead.

A switch is a [Key*] section; its values are the states repeated presses of its key reach, value 0 the defaults. A switch is also
a variable a menu the keys drive toggles or cycles, its values the ones it takes. Each switch is
evaluated alone, the others at their defaults, as efmi_mod evaluates the command lists, and the switches a computed variable or
a test reads together at each combination of their values; none of the mod's shaders or scripts
runs. A switch named like underwear is not listed: it stays at the value whose draws hold the most indices.
Standard library only: this module ships in the app's content.
"""
import base64
import copy
from dataclasses import dataclass, field
import itertools
import math
from pathlib import PurePosixPath
import re
import struct
import zlib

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
ADULT_PARTS = ('panties', 'pantsu', 'underwear', 'lingerie', 'naked', 'nipple', '内衣', '内裤', '胸罩', '裸')
# Matched as whole words, so that `bra` is not `library` and `pants` not `participants`.
ADULT_WORDS = {'bra', 'bras', 'pants', 'nude'}
WORD = re.compile(r'[A-Z]?[a-z]+|[A-Z]+(?![a-z])')
# The condition of a segment the defaults do not draw, in place of its blocks' tests, so that it forms groups of its own.
MARK = 'mod_settings'
# A switch's category by the words of its name, panel icon and variables, lower-cased substrings, the first category matching.
CATEGORY_WORDS = (('accessory', ('耳坠', '耳环', '头箍', '发箍', '角', '尾巴', '挎包', '包', '武器', '眼镜', '项链',
                                 'earring', 'horn', 'tail', 'bag', 'weapon', 'glasses')),
                  ('clothing', ('上衣', '外套', '裙', '裤', '袜', '丝袜', '鞋', '绑带', '衣',
                                'dress', 'skirt', 'shirt', 'jacket', 'coat', 'shoes', 'stockings', 'gloves')),
                  ('color', ('color', 'colour', '色')))
HAIR_MESH = re.compile(r'(?:^|_)hair', re.IGNORECASE)
# The files of an in-game panel's icons (si-df68a's res_panel), as opposed to textures.
IMAGES = ('.png', '.jpg', '.jpeg')
# A menu icon's longest side in the table, in pixels, and the longest data URL of one kept.
ICON_SIZE = 64
ICON_BYTES = 32768
EQUALS = re.compile(r'\$[\\\w.]+==(-?\d+)')
# The table's warnings the import's own warnings carry too.
REPORTED = ('setting_fixed', 'variant_unplaced', 'segment_unmappable', 'setting_ignored')
# The most value combinations the switches read together are evaluated at.
MAX_GRID = 16
# A line setting a constant of the mod's shaders, as `w0 = $x`.
CONSTANT = re.compile(r'[xyzw]\d*')


@dataclass
class Setting:
    id: str
    name: str
    origin: dict
    # Variable -> value where it differs from the defaults, after that many presses of the key.
    states: list
    adult: bool = False
    # The stem of the panel icon shown for the switch, as `32_earrings`.
    icon: str | None = None
    # The data URL of the PNG of the picture an in-game menu draws for the switch (menu_pictures).
    picture: str | None = None


@dataclass
class Plan:
    """What the switches change of the default evaluation, per switch id."""
    settings: list
    # (component, (first, count)) -> {setting id: values} of a segment the defaults draw and some value hides.
    controlled: dict = field(default_factory=dict)
    # (component, (first, count)) -> ({setting id: values}, Segment as drawn) of a segment only other values draw.
    extras: dict = field(default_factory=dict)
    # Component -> (setting id, {value: Component}) of a component values of one switch draw of another index buffer.
    moved: dict = field(default_factory=dict)
    # (component, slot) -> (default file, [(setting id, value, file)]) of a slot that other values bind another file at.
    slots: dict = field(default_factory=dict)
    # Default `this` file -> [(setting id, value, file)] of the texture overrides that other values switch.
    this: dict = field(default_factory=dict)
    # (component, slot) -> [(setting id, value, default file, file, spans)] of a value binding another file at only the segments
    # `spans` ((first, count) each) of the component.
    partial: dict = field(default_factory=dict)
    # (component, (first, count)) -> Segment.split of each segment of `partial`.
    split: dict = field(default_factory=dict)
    fixed: list = field(default_factory=list)
    warnings: list = field(default_factory=list)
    # Setting id -> {value: name} of the values whose bound textures' resources name them.
    labels: dict = field(default_factory=dict)

    def used(self):
        """The ids of the switches that change anything, in table order."""
        ids = {i for when in self.controlled.values() for i in when} | {i for when, _ in self.extras.values() for i in when}
        ids |= {i for _, found in self.slots.values() for i, _, _ in found} | {i for found in self.this.values() for i, _, _ in found}
        ids |= {x[0] for found in self.partial.values() for x in found} | {i for i, _ in self.moved.values()}
        return [s.id for s in self.settings if s.id in ids]

    def drop(self, sid):
        """Leave switch `sid` at its default: what only it changes is drawn as the defaults draw it."""
        for key, when in list(self.controlled.items()):
            when.pop(sid, None)
            if not when:del self.controlled[key]
        # An extra another switch draws too is drawn under that one's values where its value 0 draws it.
        for key, (when, segment) in list(self.extras.items()):
            if sid not in when:continue
            if 0 in when[sid] and len(when) > 1:self.extras[key] = ({i: v for i, v in when.items() if i != sid}, segment)
            else:del self.extras[key]
        self.moved = {c: m for c, m in self.moved.items() if m[0] != sid}
        self.slots = {k: (f, [x for x in found if x[0] != sid]) for k, (f, found) in self.slots.items()}
        self.this = {k: [x for x in found if x[0] != sid] for k, found in self.this.items()}
        self.partial = {k: [x for x in found if x[0] != sid] for k, found in self.partial.items()}

    def unmove(self, cid):
        """Leave out the other buffer's geometry of component `cid` (moved): its switch's values draw the defaults' segments."""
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
    """`text` as a display name of at most LABEL_BYTES bytes, or None."""
    text = ' '.join(text.split())
    while len(text.encode()) > LABEL_BYTES:text = text[:-1]
    return text or None


def setting_id(variable, taken):
    """A switch id after `variable`, not one of `taken`."""
    base = re.sub(r'[^a-z0-9_]+', '_', variable.lstrip('$').split('\\')[-1].lower())
    base = re.sub(r'^[^a-z]+', '', base).rstrip('_')[:32] or 'setting'
    found, n = base, 1
    while found in taken:
        n += 1; found = base[:31-len(str(n))]+'_'+str(n)
    return found


def adult(text):
    """Whether a name tells of underwear or nudity."""
    low = text.lower()
    return any(p in low for p in ADULT_PARTS) or any(w.lower() in ADULT_WORDS for w in WORD.findall(text))


def presses(scene, section, start):
    """The states repeated presses of key `section` reach from `start`, `{}` first; one state when its values are no numbers."""
    kind = (section.get('type') or '').lower()
    lists = {}
    for e in section.entries:
        if not e.key.startswith('$'):continue
        try:lists[e.key] = [float(v) for v in e.value.split(',')]
        except ValueError:return [{}]
    runs = [efmi_mod.target(e.value) for e in section.entries if e.key == 'run']
    def zero(k):return start.get(k, 0.0)
    def press(state):
        now = dict(start, **state)
        for k, values in lists.items():
            v = now.get(k, 0.0)
            if kind == 'cycle' or (not kind and len(values) > 1):
                i = next((i for i, x in enumerate(values) if x == v), -1); now[k] = values[(i+1) % len(values)]
            elif kind in ('toggle', 'hold'):now[k] = zero(k) if v == values[0] else values[0]
            else:now[k] = values[0]
        for name in runs:
            run = efmi_mod.Run(scene, now)
            try:run.call(name, (), (), 0)
            except efmi_mod.Overrun:pass
            now = run.values
        return {k: v for k, v in now.items() if v != zero(k)}
    states = [{}]
    while len(states) < MAX_VALUES:
        state = press(states[-1])
        if state in states:break
        states.append(state)
    return states


def icons(mod):
    """Variable -> the stem of the image a section binds last before a line reading the variable: the icon an in-game panel
    shows for a switch."""
    images = {s.name.lower(): PurePosixPath(s.get('filename').replace('\\', '/')).stem for s in mod.sections
              if (s.get('filename') or '').lower().endswith(IMAGES)}
    out = {}
    for section in mod.sections:
        icon = None
        for e in section.entries:
            if efmi_mod.SLOT.fullmatch(e.key):icon = images.get(efmi_mod.target(e.value))
            elif e.key.startswith('$') and icon and efmi_mod.VARIABLE.search(e.value):
                for v in efmi_mod.VARIABLE.findall(e.value.lower()):out.setdefault(v, icon)
                icon = None
    return out


def read(mod):
    """The mod's switches in section order; a key whose presses change nothing, or a variable an earlier key sets, is left out.
    A switch is named by the comment of its key, else its panel icon, else its variable. Then the options of an in-game menu
    (menu_options) no key sets, named by their panel icon, else their variable."""
    scene = efmi_mod.Scene(mod)
    found = icons(mod)
    out, taken, governed = [], set(), set()
    for section in mod.sections:
        if not section.name.lower().startswith('key'):continue
        states = presses(scene, section, mod.defaults)
        variables = list(dict.fromkeys(k for s in states for k in s))
        if len(states) < 2 or governed & set(variables):continue
        governed.update(variables)
        sid = setting_id(variables[0], taken); taken.add(sid)
        icon = next((found[v] for v in variables if v in found), None)
        name = label(section.comment or '') or label(re.sub(r'^\d+[_\s]*', '', icon or '').replace('_', ' ')) or \
            label(variables[0].lstrip('$').split('\\')[-1]) or sid
        origin = dict(section=section.name, variable=variables[0], **{k: section.get(k) for k in ('key', 'type') if section.get(k)})
        out.append(Setting(sid, name, origin, states, any(adult(t) for t in (section.name, section.comment or '', icon or '', *variables)), icon))
    # What the keys set themselves is the menu's own state (open, dragged), no option of it.
    governed |= {e.key for s in mod.sections if s.name.lower().startswith('key') for e in s.entries if e.key.startswith('$')}
    options = menu_options(mod)
    pictures = menu_pictures(mod, options)
    for variable, (where, values) in options.items():
        default = mod.defaults.get(variable, 0.0)
        if variable in governed or default not in values or len(out) >= MAX_SETTINGS:continue
        sid = setting_id(variable, taken); taken.add(sid)
        icon = found.get(variable)
        name = label(re.sub(r'^\d+[_\s]*', '', icon or '').replace('_', ' ')) or label(variable.lstrip('$').split('\\')[-1]) or sid
        states = [{}]+[{variable: float(v)} for v in values if v != default]
        out.append(Setting(sid, name, dict(section=where, variable=variable), states, any(adult(t) for t in (where, icon or '', variable)), icon,
                           picture(mod.files[pictures[variable]]) if variable in pictures else None))
    return out


def chain(conditions):
    """Where in a menu's slots an entry sits: per enclosing branch, outermost first, the constant c of its `$x == c` test, or for
    an else after only such tests ('else', their constants); other branches are left out."""
    def constant(test):return (m := EQUALS.fullmatch(re.sub(r'\s+', '', test.lower()))) and int(m.group(1))
    out = []
    for earlier, test in conditions:
        if test is not None and (c := constant(test)) is not None:out.append(c)
        elif test is None and earlier and None not in (cs := tuple(constant(t) for t in earlier)):out.append(('else', *cs))
    return tuple(out)


def menu_pictures(mod, options):
    """Variable -> the DDS file of each menu option of `options` (menu_options) whose lines changing it share one chain (chain):
    the one DDS bound to a register of the mod's own shaders under the longest chain that ends that chain, the picture the menu
    draws in the option's slot."""
    images = {s.name.lower(): f for s in mod.sections if (f := (s.get('filename') or '').replace('\\', '/')) in mod.files and f.lower().endswith('.dds')}
    drawn = {}
    for s in mod.sections:
        for e in s.entries:
            if (m := re.fullmatch(r'ps-t(\d+)', e.key)) and int(m.group(1)) >= efmi_mod.TEMPLATE_REGISTERS and (f := images.get(efmi_mod.target(e.value))):
                drawn.setdefault(chain(e.conditions), set()).add(f)
    by_name = {s.name.lower(): s for s in mod.sections}
    out = {}
    for variable, (where, _) in options.items():
        chains = {chain(e.conditions) for e in by_name[where.lower()].entries if e.key == variable}
        if len(chains) != 1:continue
        at = chains.pop()
        ends = [c for c in drawn if c and at[len(at)-len(c):] == c]
        if ends and len(files := drawn[max(ends, key=len)]) == 1:out[variable] = next(iter(files))
    return out


def picture(path):
    """The data URL of a PNG of DDS `path`, halved until no side passes ICON_SIZE; None for a format texture_mips does not decode
    or a PNG of more than ICON_BYTES."""
    try:blob = efmi_mod.read_dds(path)
    except ValueError:return None
    fmt = blob.rd_format_name
    if fmt not in texture_mips.CODECS or texture_mips.CODECS[fmt][5]:return None
    m = next((m for m in blob.mips if max(m['width'], m['height']) <= ICON_SIZE), blob.mips[0])
    data, w, h = blob.data[m['offset']:m['offset']+m['size']], m['width'], m['height']
    if texture_mips.CODECS[fmt][0] == 4 and max(w, h) > ICON_SIZE and w % 4 == 0 and h % 4 == 0:texels, w, h = texture_mips.first_level(fmt, data, w, h)
    else:texels = texture_mips.decode_level(fmt, data, w, h)
    while max(w, h) > ICON_SIZE:texels, w, h = texture_mips.downsample(fmt, texels, w, h)
    rows = b''.join(b'\0'+bytes(min(255, max(0, int(c+0.5))) for t in texels[y*w:(y+1)*w] for c in texture_mips.from_filter(fmt, t)) for y in range(h))
    def chunk(kind, body):return struct.pack('>I', len(body))+kind+body+struct.pack('>I', zlib.crc32(kind+body))
    png = b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR', struct.pack('>2I5B', w, h, 8, 6, 0, 0, 0))+chunk(b'IDAT', zlib.compress(rows, 9))+chunk(b'IEND', b'')
    url = 'data:image/png;base64,'+base64.b64encode(png).decode()
    return url if len(url) <= ICON_BYTES else None


def menu_options(mod):
    """Variable -> (section, values) of each variable the command lists keys run change only as an option of an in-game menu:
    `$x = 1 - $x` (0, 1), or `$x = $x + step` (step a number, a variable, taken as 1 or -1, or a number times one) wrapped by
    `if $x > M` `$x = 0` and `elif $x < 0` `$x = L` or by `$x = $x % N`: the values steps reach from its default."""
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
    by_name = {s.name.lower(): s for s in mod.sections}
    out = {'constants'}
    todo = [n for n in by_name if n.startswith('key')]
    while todo:
        name = todo.pop()
        if name in out or name not in by_name:continue
        out.add(name)
        todo += [efmi_mod.target(e.value) for e in by_name[name].entries if efmi_mod.phase_key(e.key) == 'run']
    return out


def this_files(mod, values):
    """Texture override section -> (its first `this` file, its `this` file at `values`) of each section binding `this`; a file the
    mod does not ship is None, as Scene.file binds it."""
    resources = {s.name.lower(): f if (f := s.get('filename').replace('\\', '/')) in mod.files else None for s in mod.sections if s.get('filename')}
    out = {}
    for o in mod.overrides:
        lines = [e for e in o.lines if e.key == 'this' and efmi_mod.target(e.value) in resources]
        if not lines or not o.keys.get('this'):continue
        live = [e for e in lines if efmi_mod.active(e, values)]
        out[o.section] = (resources.get(efmi_mod.target(o.keys['this'])), resources[efmi_mod.target(live[-1].value)] if live else None)
    return out


class Switches:
    """The mod's switches and the variables evaluating the mod at their values needs."""

    def __init__(self, mod):
        self.mod = mod
        self.settings = read(mod)
        self.own = {k for s in self.settings for state in s.states for k in state}
        skip = key_lists(mod)
        # Lines outside the keys that compute a variable, which may follow a switch's (aster-toggle's CommandListProcessToggles).
        self.lines = [e for s in mod.sections if s.name.lower() not in skip for e in s.entries
                      if e.key.startswith('$') and '[' not in e.key and '\\' not in e.key and e.key not in self.own]

    def derived(self, values):
        """`values` with every variable those lines compute from a switch's variable recomputed, in file order."""
        out, sources = dict(values), set(self.own)
        def lookup(name):return None if name.endswith('->format') else out.get(name)
        for _ in range(2):
            for e in self.lines:
                if not sources & set(efmi_mod.VARIABLE.findall(e.value.lower())) or not efmi_mod.active(e, out):continue
                value = efmi_mod.calculate(e.value, lookup)[0]
                if value is not None:out[e.key] = value; sources.add(e.key)
        return out

    def at(self, base, state):
        """The variables to evaluate the mod with: `base`, a switch's `state` and the derived variables it changes."""
        start = dict(self.mod.defaults, **base)
        before, after = self.derived(start), self.derived(dict(start, **state))
        out = dict(base); out.update(state); out.update({k: v for k, v in after.items() if k not in state and before.get(k) != v})
        return out

    def pin(self, base):
        """(variables holding each underwear switch at the value whose drawn segments hold the most indices, the lower of a tie,
        their ids)."""
        pinned, ids = dict(base), []
        for s in self.settings:
            if not s.adult:continue
            totals = [sum(seg.count for c in efmi_mod.components(self.mod, self.at(base, state)).values()
                          for seg in efmi_geometry.kept_segments(self.mod, c)) for state in s.states]
            pinned.update(self.at(base, s.states[totals.index(max(totals))])); ids.append(s.id)
        return pinned, ids

    def drawing(self, base):
        """The ids of the components some value of a listed switch draws a segment of, the others at `base`."""
        return {cid for s in self.settings if not s.adult for state in s.states[1:]
                for cid, c in efmi_mod.components(self.mod, self.at(base, state)).items() if efmi_geometry.kept_segments(self.mod, c)}

    def gui(self):
        """The ids of the switches that are an in-game menu's own state: a held key's, one whose variables a key's condition
        reads, or one whose key's condition reads another switch's variable."""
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

    def couples(self, plan):
        """The sets of switches of `plan` that are no menu state whose values decide something together: those a computed
        variable or the tests around a line outside the keys read, overlapping sets joined."""
        gui = self.gui()
        owner = {k: s.id for s in plan.settings if s.id not in gui for state in s.states for k in state}
        derived = self.sources(owner)
        found, skip = [], key_lists(self.mod)
        for section in self.mod.sections:
            if section.name.lower() in skip:continue
            # A variable a line of the section computed before stands for that line's switches: a menu's scratch variable,
            # computed from one switch after another, joins none of them.
            local = {}
            def reads(text):
                return set().union(*({owner[v]} if v in owner else local.get(v, derived.get(v, set())) for v in efmi_mod.VARIABLE.findall(text.lower())))
            for e in section.entries:
                if len(d := reads(' '.join(t for earlier, test in e.conditions for t in (*earlier, test) if t))) > 1:found.append(d)
                if e.key.startswith('$') and e.key not in self.own:
                    local[e.key] = reads(e.value)
                    if len(local[e.key]) > 1:found.append(local[e.key])
        out = []
        for d in found:
            joined = set(d)
            for g in [g for g in out if g & joined]:joined |= g; out.remove(g)
            out.append(joined)
        order = [s.id for s in plan.settings]
        return [tuple(sorted(g, key=order.index)) for g in out]

    def ignored(self, plan, named, planned):
        """setting_ignored:<id>:<reason> of each switch of `plan` the table (ids `named`) leaves out that is no menu's own state
        (gui): `unplaced` when the import placed nothing of what it changes (`planned`, the ids Plan.used gave), `shader_constant`
        when it sets constants of the mod's shaders, else `no_change`."""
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
        """The Plan of the listed switches over `base`: `default` is the import's evaluation (component id -> Component),
        `shown` the components it draws (id -> mesh) and evaluate(values) the same evaluation at other values."""
        mod = self.mod
        plan = Plan([s for s in self.settings if not s.adult])
        sections = {cid: c.section for cid, c in default.items()}
        def drawn(components):
            out = {}
            for cid in shown:
                if cid in components:
                    for s in efmi_geometry.kept_segments(mod, components[cid]):out.setdefault((cid, (s.first, s.count)), s)
            return out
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
        size = {s.id: len(s.states) for s in plan.settings}
        states = {s.id: s.states for s in plan.settings}
        joint = [g for g in self.couples(plan) if math.prod(size[i] for i in g) <= MAX_GRID]
        group = {i: (i,) for i in size}
        for g in joint:group.update(dict.fromkeys(g, g))
        # Each switch's values alone, then the combinations of the values of switches decided together.
        points = [{s.id: v} for s in plan.settings for v in range(1, size[s.id])]
        points += [dict(zip(g, p)) for g in joint for p in itertools.product(*(range(size[i]) for i in g)) if sum(map(bool, p)) > 1]
        seen, found, slots, this, alone = {}, {}, {}, {}, {}
        for point in points:
            values = self.at(base, {k: x for i, v in point.items() for k, x in states[i][v].items()})
            components = evaluate(values)
            moved = {cid for cid in shown if cid in components and cid in default and components[cid].ib != default[cid].ib}
            if len(point) == 1:
                [(sid, v)] = point.items()
                for cid in sorted(moved):
                    if plan.moved.setdefault(cid, (sid, {}))[0] == sid:plan.moved[cid][1][v] = components[cid]
            # Another buffer's ranges are no ranges of the default one: a component one switch draws of another buffer is drawn
            # apart under its values (Plan.moved), a component another switch moves too as the defaults draw it.
            mine = {cid for cid in moved if plan.moved.get(cid, (None,))[0] in point}
            for cid in sorted(moved-mine):plan.warn('segment_unmappable:'+sections[cid])
            now = {k: seg for k, seg in drawn(components).items() if k[0] not in moved}
            now.update({k: seg for k, seg in start.items() if k[0] in moved-mine})
            g = group[next(iter(point))]
            at = tuple(point.get(i, 0) for i in g)
            for k, seg in now.items():
                seen.setdefault(k, {}).setdefault(g, set()).add(at); found.setdefault(k, seg)
            if len(point) > 1:
                # A file only switches together bind has no single-switch condition to carry it.
                for key in sorted(k for k, fs in bound(now).items() if fs - files.get(k, set()) - alone.get(k, set())):
                    plan.warn('condition_unsupported:'+sections[key[0]])
                continue
            for key, fs in bound(now).items():alone.setdefault(key, set()).update(fs)
            for key in {*bound(now), *files}:
                fs = bound(now).get(key, set())
                # A component the defaults do not draw has no texture to vary: its own groups bind its files.
                if not any(k[0] == key[0] for k in start) or (fs and not fs - files.get(key, set())):continue
                # The segments drawn at the defaults too whose file for the slot changes: (default file, file) by span.
                parts = {}
                for k, seg in now.items():
                    if k[0] != key[0] or k not in start:continue
                    d, f = (efmi_geometry.slot_files(x.textures).get(key[1]) for x in (start[k], seg))
                    if f != d:parts[k[1]] = (d, f)
                # A value binding no file where the defaults bind one leaves the slot to the template's texture, file None.
                if not fs:
                    if parts and all(key[1] not in now[key[0], span].textures for span in parts):slots.setdefault(key, []).append((sid, v, {None}, parts))
                    continue
                # A new file only segments the defaults do not draw bind is their groups' own.
                if not parts and len(fs) > 1:continue
                slots.setdefault(key, []).append((sid, v, fs, parts))
            for section, (first, f) in this_files(mod, dict(mod.defaults, **values)).items():
                if f != overrides[section][1]:this.setdefault(section, []).append((sid, v, f))
        groups = list(dict.fromkeys(group.values()))
        for k in sorted(set(start) | set(seen)):
            # Per group of switches the combinations of their values that draw the segment, those of a group whose values all
            # draw it left out; the segment is drawn under the values each of them draws it at, a box of their values.
            hit = {g: d for g in groups if (d := seen.get(k, {}).get(g, set()) | ({(0,)*len(g)} if k in start else set()))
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
        owner = {var: s.id for s in plan.settings for state in s.states for var in state}
        for o in mod.overrides:
            if o.component not in shown:continue
            for e in o.lines:
                tests = [t for earlier, test in e.conditions for t in (*earlier, test) if t]
                read = [{owner[x] for x in efmi_mod.VARIABLE.findall(t.lower()) if x in owner} for t in tests]
                if not e.key.startswith('drawindexed') or not any(len(r) > 1 and not any(r <= set(g) for g in joint) for r in read):continue
                # A test of two switches not evaluated together is no condition of their values: the segment stays as the defaults
                # draw it.
                d = efmi_mod.draw_call(e); key = (o.component, (d.first, d.count))
                plan.controlled.pop(key, None); plan.extras.pop(key, None); plan.warn('condition_unsupported:'+o.section)
        for key, changes in slots.items():
            before = files.get(key, set())
            for sid, v, fs, parts in changes:
                pairs = set(parts.values())
                if len(before) == 1 and len(fs) == 1:plan.slots.setdefault(key, (next(iter(before)), []))[1].append((sid, v, next(iter(fs))))
                elif len(pairs) == 1 and next(iter(pairs))[0] is not None and (next(iter(pairs))[1] is not None or fs == {None}):
                    [(d, f)] = pairs; plan.partial.setdefault(key, []).append((sid, v, d, f, sorted(parts)))
                else:plan.warn('variant_unplaced:'+', '.join(sorted(f or 'template' for f in fs - before)))
        for section, changes in this.items():
            first, now = overrides[section]
            if first is None or now != first:plan.warn('condition_unsupported:'+section); continue
            for sid, v, f in changes:
                if f is None:plan.warn('condition_unsupported:'+section)
                # The sections of one texture's hashes (full, mid, low) switch it alike.
                elif (sid, v, f) not in plan.this.get(first, []):plan.this.setdefault(first, []).append((sid, v, f))
        bound = {}
        # The template's texture names no value.
        for default_file, changes in [*plan.slots.values(), *plan.this.items()]:
            for sid, v, f in changes:bound.setdefault(sid, {0: set()})[0].add(default_file); bound[sid].setdefault(v, set()).update({f} - {None})
        for sid, v, default_file, f, _ in (x for found in plan.partial.values() for x in found):
            bound.setdefault(sid, {0: set()})[0].add(default_file); bound[sid].setdefault(v, set()).update({f} - {None})
        plan.labels = {s.id: value_names(mod, s, bound[s.id]) for s in plan.settings if s.id in bound}
        used = plan.used()
        for sid in used[MAX_SETTINGS:]:plan.drop(sid)
        while len(plan.controlled)+len(plan.extras) > MAX_SEGMENTS:plan.drop(plan.used()[-1])
        for sid in used:
            if sid not in plan.used():plan.fixed.append(sid); plan.warn('setting_fixed:'+sid)
        split = {}
        for (cid, slot), found in plan.partial.items():
            for sid, v, _, _, spans in found:
                for span in spans:split.setdefault((cid, span), []).append((slot, sid, v))
        plan.split = {k: tuple(sorted(x)) for k, x in split.items()}
        return plan


def value_names(mod, setting, bound):
    """Value -> the last word of the names of the resources binding its files in `bound` (value -> files), as `Red` of
    Resource_Texture_Hair_Red; of a file several resources name, those a line under a test of the switch's variables binds."""
    variables = {k for state in setting.states for k in state}
    by_file, switched = {}, set()
    for section in mod.sections:
        if section.get('filename'):by_file.setdefault(section.get('filename').replace('\\', '/'), []).append(section.name)
        for e in section.entries:
            tests = [t for earlier, test in e.conditions for t in (*earlier, test) if t]
            if (e.key == 'this' or efmi_mod.SLOT.fullmatch(e.key)) and any(variables & set(efmi_mod.VARIABLE.findall(t.lower())) for t in tests):
                switched.add(efmi_mod.target(e.value))
    out = {}
    for v, files in bound.items():
        ends = set()
        for f in files:
            names = by_file.get(f, [])
            ends |= {n.rsplit('_', 1)[1] if '_' in n else None for n in [n for n in names if n.lower() in switched] or names} or {None}
        if len(ends) == 1 and (end := label(ends.pop() or '')):out[v] = end
    return out


def append_run(runs, first, count, when):
    """Add the run (first, count) hidden under `when` to `runs`, joined to the last run where adjacent and of one condition."""
    if runs and runs[-1][2] == when and sum(runs[-1][:2]) == first:runs[-1] = (runs[-1][0], runs[-1][1]+count, when)
    else:runs.append((first, count, copy.deepcopy(when)))


def cap_runs(runs, section, warn):
    """`runs` cut at MAX_RUNS, warned condition_unsupported past it."""
    if len(runs) > MAX_RUNS:warn('condition_unsupported:'+section); runs = runs[:MAX_RUNS]
    return runs


def groups(mod, component, controlled, warn):
    """(condition, runs, spans) of each index group efmi_geometry.index_groups makes of `component`, `spans` the (first, count)
    of its segments. A group of segments with a MARK condition, (MARK, ((setting id, values), ...)) of a plan's extras or moved
    components, is drawn under those values; a group of the defaults' segments hides the runs `controlled` ((first, count) ->
    condition) names, adjacent runs of one condition joined."""
    found = {}
    for s in efmi_geometry.kept_segments(mod, component):
        found.setdefault((tuple(sorted(s.textures.items())), s.condition, s.split), []).append(s)
    out = []
    for (_, condition, _), segments in found.items():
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
    """(indices entry, runs) on the template block a component without geometry of its own draws, or None: its draw calls index
    its own buffer, which must equal the block, or the game's, whose ranges start at `first_index`."""
    if not controlled:return None
    ib = component.ib or {}
    if ib.get('file') in mod.files:
        width = efmi_geometry.INDEX_FORMATS.get(ib.get('format'))
        raw = mod.files[ib['file']].read_bytes()
        own = mesh_codec.widen_indices(raw, width) if width and len(raw) % width == 0 else None
        hit = next((d for d in draws if own is not None and mesh_codec.widen_indices(read_blob(d['indices']), d['index_component_bytes']) == own), None)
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
    """(texture_variants entries, textures[] of the table, bytes stored) of `items`, (setting id, value, clone mesh, resource,
    file, index block entry or None for every draw of the mesh) in table order; read(file) is its TextureBlob, put(raw, name)
    stores bytes as an entry named like name and returns its reference. A file of fewer mip levels than its slot gets the
    slot's (texture_mips). A switch whose variants would pass MAX_VARIANTS or MAX_VARIANT_BYTES keeps its defaults' textures."""
    placed, count, stored, size = [], 0, {}, 0
    for sid in dict.fromkeys(i[0] for i in items):
        mine, files = [], {}
        # Components of one mesh binding the same file list it once each.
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
                # A file placed in slots of other mip counts is stored once a count.
                mine.append((v, mesh, resource, (f, len(mips)), spec, slots[0]['names'], at)); files[f, len(mips)] = blob
        new = {f: x for f, x in files.items() if f not in stored}
        grown = sum(m['size'] for (_, n), b in new.items() for m in texture_mips.chain(b.rd_format_name, b.width, b.height, n))
        if count+len(mine) > MAX_VARIANTS or size+grown > MAX_VARIANT_BYTES:
            warn('variants_too_large:'+sid); continue
        stored.update(new); size += grown; count += len(mine)
        placed.append((sid, mine))
    order = list(stored)
    blobs = dict(zip(order, texture_mips.fill_all([(stored[k], k[1]) for k in order])))
    entries, textures = [], {}
    for sid, mine in placed:
        for v, mesh, resource, f, spec, names, block in mine:
            # A block's part of the id is its entry's last name without the extension (<mesh>.indices-2).
            variant = '/'.join((appearance, mesh.split('/', 1)[-1], *([PurePosixPath(block).stem] if block else []), resource, sid, str(v)))
            entries.append(dict(id=variant, mesh=mesh, **(dict(indices=block) if block else {}), resource_names=list(names),
                                **put(blobs[f].data, 'outfits/%s/variants/%s.tex' % (appearance, variant.split('/', 1)[1].replace('/', '.'))),
                                texture=spec))
            textures.setdefault((mesh, block, resource), []).append(dict(variant=variant, when={sid: [v]}))
    return entries, [dict(mesh=m, **(dict(indices=b) if b else {}), resource=r, variants=v) for (m, b, r), v in textures.items()], size


def category(setting, segments):
    """What a switch changes: color when it draws no segment of its own, hair when all of them are on hair meshes, else what
    the words of its name, icon and variables tell (CATEGORY_WORDS), else other."""
    if not segments:return 'color'
    if all(HAIR_MESH.search(s['mesh'].rsplit('/', 1)[-1]) for s in segments):return 'hair'
    words = ' '.join([setting.name, setting.icon or '', *(k for state in setting.states for k in state)]).lower()
    return next((c for c, keys in CATEGORY_WORDS if any(k in words for k in keys)), 'other')


def entry(plan, segments, textures):
    """The table's entry of one appearance: the switches its segments and textures name. A value is named by its textures'
    resources (Plan.labels), else, of two values one of which draws none of the switch's segments, 显示 or 隐藏, else 选项 N."""
    named = {i for s in segments for i in s['visible_when']} | {i for t in textures for v in t['variants'] for i in v['when']}
    settings = []
    for s in plan.settings:
        if s.id not in named:continue
        mine = [g for g in segments if s.id in g['visible_when']]
        hidden = [v for v in range(len(s.states)) if mine and all(v not in g['visible_when'][s.id] for g in mine)]
        def name(v):
            if v in plan.labels.get(s.id, {}):return plan.labels[s.id][v]
            if len(s.states) == 2 and len(hidden) == 1:return '隐藏' if v in hidden else '显示'
            return f'选项 {v+1}'
        settings.append(dict(id=s.id, name=s.name, category=category(s, mine), values=[dict(value=v, name=name(v)) for v in range(len(s.states))],
                             default=0, origin=s.origin, **({'icon': s.picture} if s.picture else {})))
    return dict(settings=settings, segments=segments, textures=textures)
