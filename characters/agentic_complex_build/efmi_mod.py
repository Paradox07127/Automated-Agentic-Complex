"""Read an EFMI mod folder as data; nothing in the mod is ever executed. Standard library only: this ships in the app's content."""
from dataclasses import dataclass, field
import functools
import itertools
import json
import operator
import os
from pathlib import Path
import re
import struct

from .outfit_compose import DXGI_FORMATS, TextureBlob

MAX_FILE_BYTES = 256 * 2**20
MAX_TOTAL_BYTES = 2**30
# Legacy FourCCs of a DDS without a DX10 header; mods write BC5 and BC3 this way.
FOURCC_DXGI = {b'BC5U': 83, b'ATI2': 83, b'DXT5': 77}
DXGI_CODES = {name: code for code, name in DXGI_FORMATS.items()}
# An ini's format (a DXGI name without DXGI_FORMAT_) -> rd_format_name.
DXGI_NAMES = {'BC7_UNORM': 'BC7_UNORM_BLOCK', 'BC7_UNORM_SRGB': 'BC7_SRGB_BLOCK', 'BC5_UNORM': 'BC5_UNORM_BLOCK', 'BC6H_UF16': 'BC6H_UFLOAT_BLOCK',
              'BC3_UNORM': 'BC3_UNORM_BLOCK', 'BC3_UNORM_SRGB': 'BC3_SRGB_BLOCK', 'R8G8B8A8_UNORM': 'R8G8B8A8_UNORM',
              'R8G8B8A8_UNORM_SRGB': 'R8G8B8A8_SRGB'}
# A DXGI name without DXGI_FORMAT_ -> its number, which is its place here.
DXGI_CONSTANTS = {name: code for code, name in enumerate("""UNKNOWN R32G32B32A32_TYPELESS R32G32B32A32_FLOAT R32G32B32A32_UINT R32G32B32A32_SINT
R32G32B32_TYPELESS R32G32B32_FLOAT R32G32B32_UINT R32G32B32_SINT R16G16B16A16_TYPELESS R16G16B16A16_FLOAT R16G16B16A16_UNORM R16G16B16A16_UINT
R16G16B16A16_SNORM R16G16B16A16_SINT R32G32_TYPELESS R32G32_FLOAT R32G32_UINT R32G32_SINT R32G8X24_TYPELESS D32_FLOAT_S8X24_UINT
R32_FLOAT_X8X24_TYPELESS X32_TYPELESS_G8X24_UINT R10G10B10A2_TYPELESS R10G10B10A2_UNORM R10G10B10A2_UINT R11G11B10_FLOAT R8G8B8A8_TYPELESS
R8G8B8A8_UNORM R8G8B8A8_UNORM_SRGB R8G8B8A8_UINT R8G8B8A8_SNORM R8G8B8A8_SINT R16G16_TYPELESS R16G16_FLOAT R16G16_UNORM R16G16_UINT R16G16_SNORM
R16G16_SINT R32_TYPELESS D32_FLOAT R32_FLOAT R32_UINT R32_SINT R24G8_TYPELESS D24_UNORM_S8_UINT R24_UNORM_X8_TYPELESS X24_TYPELESS_G8_UINT
R8G8_TYPELESS R8G8_UNORM R8G8_UINT R8G8_SNORM R8G8_SINT R16_TYPELESS R16_FLOAT D16_UNORM R16_UNORM R16_UINT R16_SNORM R16_SINT R8_TYPELESS R8_UNORM
R8_UINT R8_SNORM R8_SINT A8_UNORM R1_UNORM R9G9B9E5_SHAREDEXP R8G8_B8G8_UNORM G8R8_G8B8_UNORM BC1_TYPELESS BC1_UNORM BC1_UNORM_SRGB BC2_TYPELESS
BC2_UNORM BC2_UNORM_SRGB BC3_TYPELESS BC3_UNORM BC3_UNORM_SRGB BC4_TYPELESS BC4_UNORM BC4_SNORM BC5_TYPELESS BC5_UNORM BC5_SNORM B5G6R5_UNORM
B5G5R5A1_UNORM B8G8R8A8_UNORM B8G8R8X8_UNORM R10G10B10_XR_BIAS_A2_UNORM B8G8R8A8_TYPELESS B8G8R8A8_UNORM_SRGB B8G8R8X8_TYPELESS
B8G8R8X8_UNORM_SRGB BC6H_TYPELESS BC6H_UF16 BC6H_SF16 BC7_TYPELESS BC7_UNORM BC7_UNORM_SRGB AYUV Y410 Y416 NV12 P010 P016 420_OPAQUE YUY2 Y210 Y216
NV11 AI44 IA44 P8 A8P8 B4G4R4A4_UNORM""".split())}
# An uncompressed DDS without a DX10 header: DDPF_RGB (flag 0x40) with 32 bits in R, G, B, A byte order.
RGBA_MASKS = (32, 0xff, 0xff00, 0xff0000, 0xff000000)
BEM_MAGIC = b'BEM\0PKG\0'
CONTROL = {'if', 'elif', 'else', 'endif'}
SKELETON = re.compile(r'\$(\S+)\[(.+)\]')
# EFMI's pool inputs by their binding (`Pool\EFMIv1\Input_… = ref <pool>`) and by the template's own pool names.
POOL_INPUT = 'pool\\efmiv1\\input_mergedskeleton_component_vertexgroup'
TEMPLATE_POOL = 'pool_mergedskeleton_component_vertexgroup'
# (slot family, stride) -> (semantic, format, offset) per element.
STRIDE_LAYOUTS = {
    ('vb0', 12): [('POSITION0', 'R32G32B32_FLOAT', 0)],
    ('vb0', 16): [('POSITION0', 'R32G32B32_FLOAT', 0), ('ENCODEDDATA0', 'R32_UINT', 12)],
    ('vb0', 24): [('POSITION0', 'R32G32B32_FLOAT', 0), ('NORMAL0', 'R32G32B32_FLOAT', 12)],
    ('vb1', 8): [('TEXCOORD0', 'R32G32_FLOAT', 0)],
    ('vb1', 12): [('TEXCOORD0', 'R32G32_FLOAT', 0), ('COLOR0', 'R8G8B8A8_SNORM', 8)],
    ('vb1', 16): [('TEXCOORD0', 'R32G32_FLOAT', 0), ('TEXCOORD1', 'R32G32_FLOAT', 8)],
    ('vb1', 20): [('TEXCOORD0', 'R32G32_FLOAT', 0), ('TEXCOORD1', 'R32G32_FLOAT', 8), ('COLOR0', 'R8G8B8A8_SNORM', 16)],
    # Merged-skeleton family (global u16 bone ids) and local family (u8 ids into the mesh's own bones); 8 and 4 carry ids only.
    ('vb2', 16): [('BLENDWEIGHTS0', 'R16G16B16A16_UNORM', 0), ('BLENDINDICES0', 'R16G16B16A16_UINT', 8)],
    ('vb2', 8): [('BLENDINDICES0', 'R16G16B16A16_UINT', 0)],
    ('vb2', 12): [('BLENDWEIGHTS0', 'R16G16B16A16_UNORM', 0), ('BLENDINDICES0', 'R8G8B8A8_UINT', 8)],
    ('vb2', 4): [('BLENDINDICES0', 'R8G8B8A8_UINT', 0)],
    ('vb2', 24): [('BLENDWEIGHTS0', 'R32G32B32A32_FLOAT', 0), ('BLENDINDICES0', 'R16G16B16A16_UINT', 16)],
}
# The EFMI library command lists (by name prefix) that call back into the mod, with the callbacks each one runs, in order.
CALLBACKS = {'commandlist\\efmiv1\\component_drawinstances': ('commandlist\\efmiv1\\callback_mergedskeleton_connectcomponent',
                                                             'commandlist\\efmiv1\\callback_component_drawcustom'),
             'commandlist\\efmiv1\\shapekeys_apply': ('commandlist\\efmiv1\\callback_shapekeys_attachcomponent',)}
REGISTER = 'commandlist\\efmiv1\\registermod'
# EFMI's list of CheckTextureOverride ps-t0..22, and the mod callback EFMI restores every slot after, per instance.
OVERRIDE_TEXTURES = 'commandlist\\efmiv1\\overridetextures'
DRAW_CUSTOM = 'commandlist\\efmiv1\\callback_component_drawcustom'
SHAPEKEY_SETTER = 'customshader\\efmiv1\\shapekeysetter'
# RabbitFX's SetTextures binds the maps a mod handed it to the slots its character shaders read, then forgets them.
RABBITFX_SETTER = 'commandlist\\rabbitfx\\settextures'
RABBITFX_MAPS = {'resource\\rabbitfx\\diffuse': 'ps-t70', 'resource\\rabbitfx\\lightmap': 'ps-t71', 'resource\\rabbitfx\\normalmap': 'ps-t72'}
# RabbitFX's Run cuts the next draws out where FXMap's alpha is under 1 and gives them GlowMap's colour times its alpha and `Brightness`
# where that alpha is over 0. It sets its variables back.
RABBITFX_RUN = 'commandlist\\rabbitfx\\run'
CUTOUT_SLOT, GLOW_SLOT = 'rabbitfx:cutout', 'rabbitfx:glow:'
STREAM = re.compile(r'ib|vb\d+')
SLOT = re.compile(r'ps-t\d+')
FILTER_SLOT = re.compile(r'ps-t\[\s*([^\]]*?)\s*\]')
# What 3DMigoto's `%16llx` reads as a whole hash value.
HEX = re.compile(r'(?:0x)?[0-9a-f]+', re.IGNORECASE)
ELEMENT_FORMAT = re.compile(r'(vb\d+)->elementformat\(\s*([a-z]+)\s*,\s*(\d+)\s*\)')
TOKEN = re.compile(r'\s*(?:(\d+(?:\.\d*)?|\.\d+)|([a-z]{2}-t\d+)->format\b|(\$[\\\w.]+(?:\[[^\]]*\])?)|(==|!=|<=|>=|&&|\|\||[-+*/%<>!()])'
                   r'|([a-z_]\w*(?:(?:->|-)\w+)*(?:\([^)]*\))?))', re.IGNORECASE)
BINARY = (('||',), ('&&',), ('==', '!='), ('<', '<=', '>', '>='), ('+', '-'), ('*', '/', '%'))
# The vec4 count of a constant buffer the draw's pixel or vertex program declares, -1 for one it does not.
CB_SIZE = re.compile(r'([pv]s)->cb_size\((\d+)\)', re.IGNORECASE)
# Custom shader kinds whose output the import does not reproduce, so a binding made for it is not the game shader's.
UNRUN = ('compute', 'pixel_effect', '2d_panel')
OPERATORS = {'==': operator.eq, '!=': operator.ne, '<': operator.lt, '<=': operator.le, '>': operator.gt, '>=': operator.ge,
             '+': operator.add, '-': operator.sub, '*': operator.mul, '/': operator.truediv, '%': operator.mod}
MAX_DEPTH = 48
# CharacterNPR's D3D11 programs declare t0-t29; a mod binds a shader patch's own textures above them.
TEMPLATE_REGISTERS = 30
MAX_STEPS = 400000
# The section kinds another ini names as `<kind>\<namespace>\<rest of the name>`; each ini's [Constants] and [Present] run on their own.
NAMESPACED = ('textureoverride', 'shaderoverride', 'shaderregex', 'customshader', 'commandlist', 'resource', 'preset', 'filter', 'pool', 'key')
PER_FILE = ('constants', 'present')
WORD = re.compile(r'[\w.\\]+')
VARIABLE = re.compile(r'\$[\\\w.]+')


@dataclass
class Entry:
    key: str
    value: str
    # Each enclosing if block, outermost first: (the tests of its earlier branches, its own test or None for else).
    conditions: tuple = ()
    # (its if's entry index, depth, place in the if/elif/else chain) per enclosing block branch, outermost first.
    blocks: tuple = ()


@dataclass
class Section:
    name: str
    entries: list[Entry] = field(default_factory=list)
    comment: str | None = None
    # A variable as its ini writes it -> the name load_mod gave it.
    variables: dict = field(default_factory=dict)

    def get(self, key):
        return next((e.value for e in self.entries if e.key == key), None)

    @functools.cached_property
    def commands(self):
        """The pre and post lines in execution order, and the branches to test when entering each if."""
        pre, post = [], []
        for e in self.entries:
            key = phase_key(e.key)
            (post if e.key.startswith('post ') and key != e.key else pre).append((key, e))
        return pre+post, chain_tests(self.entries)


@dataclass
class Override:
    section: str
    hash: str
    component: int | None
    # match_index_count: the importer tells the level by it, since exporters name LOD sections inconsistently.
    index_count: int | None
    keys: dict
    lines: list[Entry]
    # The ini's number for pool slots and shape keys, before assigning import ids.
    source_id: int | None = field(init=False)


@dataclass
class Stream:
    slot: str
    resource: str
    file: str | None
    stride: int
    # (semantic with its index, format, byte offset) per element; empty when no source tells the layout.
    layout: list
    # A buffer a shader writes (RW type or unordered access); base_file is the file buffer copied into it.
    rw: bool = False
    base_file: str | None = None


@dataclass
class Segment:
    first: int | None
    count: int | None
    # (earlier tests, test) of the blocks around the call, its callers' included, that test a key's variable or a slot format.
    condition: tuple
    # Slot -> its candidate (file or None for unbound, the untaken tests it depends on) bindings; untouched slots keep the game's.
    # `hash:<h>` is the file a texture override puts in place of the original texture of hash h wherever the game binds it.
    textures: dict
    custom_shader: str | None = None
    # (slot, setting id, value, file) of the keys that draw the call in a group of its own (mod_settings.Plan.split).
    split: tuple = ()
    state: str | None = None
    base: int = 0


@dataclass
class Component:
    id: int
    section: str
    hash: str
    index_count: int | None
    streams: list[Stream]
    ib: dict | None
    segments: list[Segment]
    shape_keys: dict
    custom_shaders: list
    # The RW buffers a reached line binds as a vertex stream, the custom shaders writing them, and whether one is bound at the draw.
    deform: dict | None
    # Whether a later geometry draw binds other buffers than the first, whose streams are the ones read.
    mixed_buffers: bool = False
    # Whether the pass's slot formats or constant buffer sizes can change this run.
    pass_dependent: bool = False


@dataclass
class EfmiMod:
    root: Path
    sections: list[Section]
    name: str | None
    textures: list[tuple[str, str]]
    files: dict[str, Path]
    merged_skeleton: bool
    overrides: list[Override] = field(default_factory=list)
    # Import id -> the component numbers reassigned in its ini, for merged skeleton references.
    local_ids: dict[int, dict[int, int]] = field(default_factory=dict)
    slot_textures: list[tuple[str, str]] = field(default_factory=list)
    external_textures: list[tuple[str, str]] = field(default_factory=list)
    # Merged-skeleton component id -> (vertex group offset, count).
    skeleton: dict[int, tuple[int, int]] = field(default_factory=dict)
    bones_count: int | None = None
    # None when Meshes/Components.buf does not read as a JSON object.
    layouts: dict | None = field(default_factory=dict)
    defaults: dict = field(default_factory=dict)
    custom_shaders: dict = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)
    # Filename -> 'srgb' or 'linear' of a Resource's color_space, which the runtime loads the DDS by in place of its own format.
    color_spaces: dict = field(default_factory=dict)
    shader_patches: dict = field(default_factory=dict)
    # Ini file name -> (register, channel, threshold) of each patch `cutout` reads as a mask that drops pixels.
    cutouts: dict = field(default_factory=dict)
    shader_states: dict = field(default_factory=dict)
    # CustomShader section of a `clip` state -> (register, channel, threshold) of the mask hlsl_cutout reads in its pixel shader.
    clip_masks: dict = field(default_factory=dict)
    # Merged-skeleton id a compute shader of the mod makes -> the palette record of the bone that stands in for it (outfit_cloth).
    hung: dict = field(default_factory=dict)
    # Component id -> efmi_geometry.skinned_vertices of each part the mod shows.
    worn: dict = field(default_factory=dict)

    @functools.cached_property
    def scene(self):return Scene(self)

    @functools.cached_property
    def components(self):return components(self)


def parse_ini(text):
    sections, current, stack, blocks, note = [], None, [], [], None
    for raw in text.splitlines():
        # 3DMigoto reads a `;` as a comment only at the start of a line; elsewhere it is part of the value.
        line, comment = raw.strip(), ''
        if line.startswith(';'):line, comment = '', line[1:]
        if not line:
            note = comment.strip(' \t-=#*') or None if raw.strip() else None
            if note and current is not None and not current.entries and current.comment is None:current.comment = note
            continue
        if line.startswith('['):
            # The section name runs up to the first `]`, or to the end of the line without one.
            current = Section(line[1:].partition(']')[0].strip(), comment=note); sections.append(current); stack, blocks, note = [], [], None
            continue
        note = None
        word = line.split(None, 1)[0].lower()
        if word in CONTROL:
            test = line[len(word):].strip()
            # 3DMigoto reads `else if` as `elif`.
            if word == 'else' and re.match(r'if\b', test, re.IGNORECASE):word, test = 'elif', test[2:].strip()
            if word == 'if':stack.append(((), test)); blocks.append((len(current.entries) if current else 0, len(stack), 0))
            elif stack and word == 'endif':stack.pop(); blocks.pop()
            elif stack:stack[-1] = (stack[-1][0]+(stack[-1][1],), test if word == 'elif' else None); blocks[-1] = blocks[-1][:2]+(len(stack[-1][0]),)
            continue
        if current is None:continue
        key, _, value = line.partition('=')
        key = key.strip().lower()
        current.entries.append(Entry(key, value.strip(), tuple(stack), tuple(blocks)))
    return sections


def namespace(text):
    for line in text.splitlines():
        if line.strip().startswith('['):return None
        if match := re.fullmatch(r'\s*namespace\s*=\s*(.*?)\s*', line, re.IGNORECASE):return match.group(1)
    return None


def qualified(name, ns):
    kind = next((len(k) for k in NAMESPACED if name.lower().startswith(k)), 0)
    return f'{name[:kind]}\\{ns}\\{name[kind:]}'


def evaluate(test, values):
    """None for a test that needs what only the game knows."""
    return truth(calculate(test, values.get)[0])


def active(entry, values):
    return all(all(evaluate(t, values) is False for t in earlier) and (test is None or evaluate(test, values) is not False)
               for earlier, test in entry.conditions)


def checked_path(root, filename):
    step = root
    for part in Path(filename).parts:
        # By listing, not exists(): a case-insensitive volume would accept the ini's spelling and keep it.
        if part not in ('.', '..') and step.is_dir() and not step.is_symlink() and part not in (names := set(os.listdir(step))):
            match = [n for n in names if n.casefold() == part.casefold()]
            if len(match) == 1:part = match[0]
        step = step/part
        if step.is_symlink():raise ValueError('unsafe_path')
    resolved = step.resolve()
    if not resolved.is_relative_to(root):raise ValueError('unsafe_path')
    return resolved


def reach(entries, by_name, seen):
    return spliced(entries, by_name, seen, set(), (), [0])[0]


def spliced(entries, by_name, seen, looped, outer, count):
    """(reach's lines, whether a loop stopped them); `looped` collects (list, tests around its call) a loop stopped."""
    out, stopped = [], False
    for e in entries:
        out.append(e); count[0] += 1
        if count[0] > MAX_STEPS:raise ValueError('mod_too_large')
        name = resource_name(e.value)
        if (e.key in ('run', 'pre run', 'post run') or e.value.lower().startswith('ref ')) and name.startswith('commandlist') and name in by_name:
            key = (name, outer+e.conditions)
            if name in seen or key in looped:
                stopped = True; continue
            # `seen` holds the section the lists start in too.
            if len(seen) > MAX_DEPTH:continue
            lines, cut = spliced(by_name[name].entries, by_name, seen | {name}, looped, key[1], count)
            if cut:looped.add(key); stopped = True
            out += [Entry(c.key, c.value, e.conditions+c.conditions, e.blocks+c.blocks) for c in lines]
    return out, stopped


def is_draw(key, value):
    """`draw = from_caller` redraws the caller's draw as it came."""
    return key in ('drawindexed', 'drawindexedinstanced') or (key == 'draw' and value.strip().lower() == 'from_caller')


def draw_call(entry):
    """(first, count) of drawindexed = count, first, base or drawindexedinstanced = count, INSTANCE_COUNT, first, base,
    FIRST_INSTANCE; (None, None) for `INDEX_COUNT, FIRST_INDEX`, the original geometry passed through."""
    values = [v.strip() for v in entry.value.split(',')]+['', '', '']
    count, first, base = (values[0], values[1], values[2]) if entry.key == 'drawindexed' else (values[0], values[2], values[3])
    if count.isdigit() and first.isdigit() and (base.isdigit() or not base):return int(first), int(count)
    return None, None


def excluded(name):
    """EFMI's include_recursive skips DISABLED* and desktop.ini."""
    return name.casefold().startswith('disabled') or name.casefold() == 'desktop.ini'


def loaded_ini(name):
    # 3DMigoto compares the extension case-sensitively.
    return name.endswith('.ini') and not excluded(name)


def ini_files(root, folder=''):
    entries = sorted((p for p in (checked_path(root, folder) if folder else root).iterdir() if not excluded(p.name)),
                     key=lambda p: p.name.casefold())
    files = [checked_path(root, f'{folder}/{p.name}' if folder else p.name) for p in entries if loaded_ini(p.name) and p.is_file()]
    return files+[f for p in entries if p.is_dir() for f in ini_files(root, f'{folder}/{p.name}' if folder else p.name)]


def hex_value(text):
    """The number 3DMigoto reads from a whole hash value (`%16llx`), or None."""
    text = (text or '').strip()
    return int(text, 16) if len(text) <= 16 and HEX.fullmatch(text) else None


def filter_keys(sections):
    """[Filter*] section with a match_dhash -> its slot key `filter:<dhash>:<match_format>:<max Hamming distance>`."""
    out = {}
    for s in sections:
        if not s.name.lower().startswith('filter') or (dhash := hex_value(s.get('match_dhash'))) is None:continue
        try:confidence = max(min(1.0, float(s.get('match_confidence') or 0.75)), 0.0)
        except ValueError:confidence = 0.75
        out[s.name.lower()] = f'filter:{dhash:016x}:{plain_format(s.get("match_format") or "")}:{int((1-confidence)*64)}'
    return out


def slot_key(key, filters):
    if SLOT.fullmatch(key):return key
    match = FILTER_SLOT.fullmatch(key)
    return filters.get(match.group(1)) if match else None


def priority(text):
    text = (text or '').strip()
    return int(text) if re.fullmatch(r'[-+]?\d+', text) else 0


def bem_package(root):
    for d, _, names in os.walk(root):
        for n in names:
            path = Path(d)/n
            if path.is_file() and not path.is_symlink():
                with path.open('rb') as f:
                    if f.read(len(BEM_MAGIC)) == BEM_MAGIC:return True
    return False


def phase_key(key):
    word, _, rest = key.partition(' ')
    return rest.strip() if word in ('pre', 'post') and rest.strip() else key


def resource_name(value):
    words = value.strip().split(None, 1)
    if len(words) == 2 and words[0].lower() in ('ref', 'reference', 'copy'):value = words[1]
    return value.strip().lower()


def plain_format(name):
    name = name.strip().upper()
    return name[len('DXGI_FORMAT_'):] if name.startswith('DXGI_FORMAT_') else name


def variant(fmt, space):
    if space == 'srgb' and fmt != 'BC5_UNORM_BLOCK':return fmt.replace('_UNORM', '_SRGB')
    if space == 'linear':return fmt.replace('_SRGB', '_UNORM')
    return fmt


def truth(value):
    return None if value is None else value != 0


def tokens(text):
    """The (group, text) tokens of an ini expression, or None when part of it is no expression."""
    out, i, text = [], 0, text.strip()
    while i < len(text):
        match = TOKEN.match(text, i)
        if not match or match.end() == i:return None
        out.append((match.lastindex, match.group(match.lastindex))); i = match.end()
    return tuple(out)


def apply(op, a, b):
    if op in ('||', '&&'):
        ta, tb = truth(a), truth(b)
        if op == '||':return 1.0 if True in (ta, tb) else None if None in (ta, tb) else 0.0
        return 0.0 if False in (ta, tb) else None if None in (ta, tb) else 1.0
    if a is None or b is None or (op in ('/', '%') and b == 0):return None
    return float(OPERATORS[op](a, b))


@functools.lru_cache(1 << 14)
def compiled(text):
    """tokens(text) as a function of (lookup, unsure): its value, `unsure` told of each slot whose format is unknown; None for no expression."""
    found, at = tokens(text), 0
    def atom():
        nonlocal at
        group, word = found[at]; at += 1
        if group == 4 and word == '(':
            inner = level(0)
            if found[at] != (4, ')'):raise ValueError
            at += 1
            return inner
        if group == 4 and word in '!-+':
            inner = atom()
            def signed(lookup, unsure):
                value = inner(lookup, unsure)
                return None if value is None else float(value == 0) if word == '!' else -value if word == '-' else value
            return signed
        if group == 4:raise ValueError
        if group == 1:
            number = float(word); return lambda lookup, unsure: number
        name = word.lower()
        if group == 2:
            def slot(lookup, unsure):
                value = lookup(name+'->format')
                if value is None:unsure.append(name)
                return value
            return slot
        if name.startswith('dxgi_format_'):
            code = DXGI_CONSTANTS.get(plain_format(name)); return lambda lookup, unsure: code
        if (group == 3 and '[' not in word) or (group == 5 and CB_SIZE.fullmatch(word)):return lambda lookup, unsure: lookup(name)
        return lambda lookup, unsure: None
    def level(n):
        nonlocal at
        if n == len(BINARY):return atom()
        first, rest = level(n+1), []
        while at < len(found) and found[at][0] == 4 and found[at][1] in BINARY[n]:
            op = found[at][1]; at += 1
            rest.append((op, level(n+1)))
        def chained(lookup, unsure):
            value = first(lookup, unsure)
            for op, right in rest:value = apply(op, value, right(lookup, unsure))
            return value
        return chained if rest else first
    try:whole = level(0) if found else None
    except (ValueError, IndexError, RecursionError):return None
    return whole if found and at == len(found) else None


def calculate(text, lookup):
    """(value, None where it needs what only the game knows; whether a slot's format was among those unknowns)."""
    value, unsure = compiled(text), []
    return (None, False) if value is None else (value(lookup, unsure), bool(unsure))


class Overrun(ValueError):
    pass


ORIGINAL = object()
MISSING = object()


class Scene:
    def __init__(self, mod):
        self.mod = mod
        self.by_name = {s.name.lower(): s for s in mod.sections}
        self.key_vars = {e.key for s in mod.sections if s.name.lower().startswith('key') for e in s.entries if e.key.startswith('$')}
        geometry = {resource_name(e.value).split('[')[0] for s in mod.sections for e in s.entries if STREAM.fullmatch(phase_key(e.key))}
        self.kinds = {s.name.lower(): shader_kind(s, geometry) for s in mod.sections if s.name.lower().startswith('customshader')}
        self.states = {n.lower() for n in mod.shader_states}
        # Variables a ShaderOverride sets: the game's shader at the draw decides them, so they stay unknown.
        self.routed = {words[-1] for s in mod.sections if s.name.lower().startswith('shaderoverride')
                       for e in reach(s.entries, self.by_name, {s.name.lower()}) if (words := phase_key(e.key).split()) and words[-1].startswith('$')}
        self.writers, self.inputs = {}, {}
        for s in mod.sections:
            if s.name.lower() in self.kinds:
                for e in s.entries:
                    if re.fullmatch(r'cs-u\d+', e.key) and (name := resource_name(e.value)) != 'null':
                        self.writers.setdefault(name.split('[')[0], []).append(s.name.lower())
                    if e.key == 'cs-t0' and (name := resource_name(e.value)) != 'null':self.inputs.setdefault(s.name.lower(), name.split('[')[0])
        self.formats = {}
        self.filters = filter_keys(mod.sections)
        # The overrides a texture check runs, those that reach a `this` line, in the runtime's (match_priority, section name) order.
        self.checked = sorted((o for o in mod.overrides if any(phase_key(e.key) == 'this' for e in o.lines)),
                              key=lambda o: (priority(self.by_name[o.section.lower()].get('match_priority')), o.section))

    def file(self, name):
        section = self.by_name.get(name.split('[')[0]) if name else None
        filename = section.get('filename') if section else None
        # A file the mod does not ship (load_mod's file_missing) binds nothing, as the game binds a resource it could not load.
        return filename if filename in self.mod.files else None

    def rw(self, name):
        section = self.by_name.get(name)
        return bool(section) and ('rw' in (section.get('type') or '').lower() or 'unordered_access' in (section.get('bind_flags') or '').lower())

    def dxgi(self, filename):
        if filename not in self.formats:
            self.formats[filename] = None
            path = self.mod.files.get(filename)
            if path and filename.lower().endswith('.dds') and (found := dds_header(path)):
                name = found[0] and variant(found[0], self.mod.color_spaces.get(filename))
                self.formats[filename] = float(DXGI_CODES.get(name, found[1]))
        return self.formats[filename]

    def marks(self, condition):
        texts = [t.lower() for t in (*condition[0], condition[1]) if t]
        return any('->format' in t or self.key_vars & set(re.findall(r'\$[\\\w.]+', t)) for t in texts)

    def layout(self, slot, section, file, stride):
        names = []
        if section:
            lower = section.name.lower()
            names.append(section.name[len('resource_') if lower.startswith('resource_') else len('resource') if lower.startswith('resource') else 0:])
        if file:names.append(Path(file).stem)
        if self.mod.layouts is None:return []
        for name in names:
            if name not in self.mod.layouts:continue
            if (found := json_layout(self.mod.layouts[name])) is not None:return found
            if 'layout_invalid:'+name not in self.mod.warnings:self.mod.warnings.append('layout_invalid:'+name)
            return []
        return list(STRIDE_LAYOUTS.get((slot, stride), []))

    def origin(self, name, cid, copies, depth=0):
        """The file buffer section an RW buffer starts from: the one copied into its pool slot, or what its writer reads as cs-t0."""
        source = copies.get((name, cid)) or next((self.inputs[w] for w in self.writers.get(name, ()) if w in self.inputs), None)
        if source is None or depth > 8:return None
        return source if self.file(source) and not self.rw(source) else self.origin(source, cid, copies, depth+1)

    def stream(self, slot, name, formats, cid, copies):
        base = name.split('[')[0]
        section = self.by_name.get(base)
        rw = self.rw(base)
        source = self.origin(base, cid, copies) if rw else None
        base_file = self.file(source) if source else None
        stride = next((int(s.get('stride')) for s in (section, self.by_name.get(source or '')) if s and (s.get('stride') or '').isdigit()), 0)
        layout = self.layout(slot, self.by_name.get(source) if source else section, base_file or self.file(base), stride)
        layout = [(semantic, formats.get((slot, semantic), fmt), offset) for semantic, fmt, offset in layout]
        return Stream(slot, section.name if section else name, self.file(base), stride, layout, rw, base_file)

    def index_buffer(self, name):
        if not name:return None
        section = self.by_name.get(name.split('[')[0])
        stride = int(section.get('stride')) if section and (section.get('stride') or '').isdigit() else 0
        fmt = plain_format(section.get('format') or '') if section else ''
        return dict(file=self.file(name), format=fmt or {2: 'R16_UINT', 4: 'R32_UINT'}.get(stride, ''))

    def component(self, override, run, shape_keys):
        bound, formats = run.drawn or run.streams(())
        cid = override.source_id
        streams = [self.stream(slot, name, formats, cid, run.copies) for slot, name in sorted(bound.items()) if slot != 'ib' and name and name != 'null']
        named = [resource_name(e.value) for e in override.lines if phase_key(e.key) == 'run' and resource_name(e.value) in self.kinds]
        shaders = list(dict.fromkeys(named+run.ran))
        rw = list(dict.fromkeys(n for e in override.lines if STREAM.fullmatch(phase_key(e.key)) and phase_key(e.key) != 'ib'
                                and self.rw(n := resource_name(e.value).split('[')[0])))
        deform = dict(writers=sorted({self.by_name[w].name for n in rw for w in self.writers.get(n, ())}),
                      active=any(s.rw for s in streams)) if rw else None
        return Component(cid, override.section, override.hash, override.index_count, streams, self.index_buffer(bound.get('ib')),
                         run.segments, shape_keys, [(self.by_name[n].name, self.kinds[n], n in run.ran) for n in shaders], deform, run.mixed, run.pass_dependent)


def json_layout(entry):
    """(semantic, format, offset) elements of a Components.buf entry, or None when it is not one."""
    if not isinstance(entry, dict) or not isinstance(entry.get('semantics'), list):return None
    out, offset = [], 0
    for s in entry['semantics']:
        if not isinstance(s, dict) or not isinstance(s.get('stride'), int) or s['stride'] < 0 or not isinstance(s.get('name'), str) or not isinstance(s.get('format'), str):
            return None
        out.append((s['name'].upper()+str(s.get('index', 0)), plain_format(s['format']), offset)); offset += s['stride']
    return out


def shader_kind(section, geometry):
    """geometry, pixel_effect (a pixel shader alone), 2d_panel (a non-indexed draw), compute or state (render state only)."""
    def stage(key):return (section.get(key) or '').strip().lower() not in ('', 'null')
    if stage('cs'):
        writes = {resource_name(e.value).split('[')[0] for e in section.entries if re.fullmatch(r'cs-u\d+', e.key)}
        return 'geometry' if writes & geometry else 'compute'
    if section.get('draw') is not None and not any(e.key.startswith('drawindexed') for e in section.entries):return '2d_panel'
    if any(stage(k) for k in ('vs', 'gs', 'hs', 'ds')):return 'geometry'
    return 'pixel_effect' if stage('ps') else 'state'


def shader_state(section, ps_text):
    """'blend': blends into its first target without depth writes; 'clip': writes no color and drops pixels; else None."""
    blend = (section.get('blend[0]') or section.get('blend') or '').split()
    # 3DMigoto's `blend = <op> <source> <destination>`: a destination factor of ZERO overwrites.
    if blend and blend[-1].upper() not in ('ZERO', 'DISABLE') and (section.get('depth_write_mask') or '').strip().upper() == 'ZERO':return 'blend'
    if ps_text and 'sv_target' not in ps_text.lower() and re.search(r'\b(clip\s*\(|discard\b)', ps_text):return 'clip'
    return None


def chain_tests(entries):
    """(if's entry index, depth) -> the tests of its chain's branches up to the last holding one of `entries`, None for else."""
    out = {}
    for e in entries:
        for (earlier, test), block in zip(e.conditions, e.blocks):
            if len(earlier) >= len(out.get(block[:2], ())):out[block[:2]] = earlier+(test,)
    return out


class Run:

    def __init__(self, scene, values, slot_formats=None, override=None, cb_sizes=None):
        """`override`: whose pass this is. `cb_sizes` ({'ps' or 'vs': {register: vec4 count}}): with them a slot the mod binds after a
        custom shader of UNRUN ran, since the last draw, keeps the file the mod bound it to before."""
        self.scene, self.values, self.slot_formats, self.override, self.cb_sizes = scene, dict(values), slot_formats, override, cb_sizes
        self.lists, self.bound, self.slots, self.saved, self.element_formats = {}, {}, {}, {}, {}
        # (RW buffer, $component_id) -> the section this pass copied into its pool slot.
        self.copies = {}
        # Section.variables of the section running.
        self.variables = {}
        self.segments, self.ran, self.shader, self.drawn, self.steps, self.shaded, self.mixed = [], [], [], None, 0, False, False
        self.states = []; self.pass_dependent = False
        # Whether a line hid the game's own draw, and whether one ran a command list.
        self.skipped = self.reached = False
        # (an ini's $component_id, component number) -> its shape keys.
        self.shape_keys = {}
        # Variable -> its value before the innermost called list declared it local (MISSING for none), one dict a call.
        self.frames = []
        self.hashes, self.this = {}, None

    def lookup(self, name):
        if match := CB_SIZE.fullmatch(name):
            self.pass_dependent = True
            return None if self.cb_sizes is None else float(self.cb_sizes[match.group(1)].get(int(match.group(2)), -1))
        if not name.endswith('->format'):return self.values.get(name)
        bound = self.slots.get(name[:-len('->format')])
        if bound and len(bound) == 1 and not bound[0][1]:
            # A slot holding one of the mod's textures has that texture's format; an unbound one is -2 (RESOURCE_NOT_FOUND).
            return -2.0 if bound[0][0] is None else self.scene.dxgi(bound[0][0])
        self.pass_dependent = True
        if bound or self.slot_formats is None:return None
        if name[:-len('->format')] not in self.slot_formats:return -2.0
        found = self.slot_formats[name[:-len('->format')]]
        return None if found is None else float(found)

    def own(self, name):
        """The value of the variable the running section's ini writes as `name`."""
        return self.values.get(self.variables.get(name, name))

    @staticmethod
    def forked(into, key, value, fork):
        """Under an open slot-format test what was set before stays for when the test fails."""
        into[key] = (*(row for row in into.get(key, ()) if fork and row[1] != fork), (value, fork))

    def streams(self, fork):
        """(stream slot -> the last buffer bound under no other slot-format test than those of `fork`, else the last bound;
        (slot, semantic) -> the last format given its elements under no other than those and that buffer's own)."""
        def last(found, tests):return next((row for row in reversed(found) if tests.issuperset(row[1])), None)
        bound = {slot: last(found, set(fork)) or found[-1] for slot, found in self.bound.items()}
        formats = {key: last(found, {*fork, *(bound[key[0]][1] if key[0] in bound else ())}) for key, found in self.element_formats.items()}
        return {slot: name for slot, (name, _) in bound.items()}, {key: row[0] for key, row in formats.items() if row}

    def test(self, text):
        value, unsure = calculate(text, self.lookup)
        return truth(value), unsure

    def branch(self, earlier, test):
        """The open slot-format tests a branch is taken under, or None when it is not taken; any other unknown test is taken."""
        fork = ()
        for t in earlier:
            value, unsure = self.test(t)
            if value or (value is None and not unsure):return None
            if value is None:fork += ('!('+t+')',)
        if test is None:return fork
        value, unsure = self.test(test)
        if value is False:return None
        return fork+((test,) if value is None and unsure else ())

    def section(self, section, outer, fork, depth):
        """An if chain's tests are all taken at the first of its lines: a line changing a variable a test reads does not reopen it."""
        commands, chains = section.commands; taken = {}
        for key, e in commands:
            # Each line sets it again: a list the line before ran may be another ini's.
            self.variables = section.variables
            own = ()
            for block in e.blocks:
                chain = block[:2]
                if chain not in taken:
                    taken[chain] = [self.branch(chains[chain][:i], t) for i, t in enumerate(chains[chain])]
                if taken[chain][block[2]] is None:break
                own += taken[chain][block[2]]
            else:self.line(key, e.value, outer+e.conditions, fork+own, depth)

    def line(self, key, value, conditions, fork, depth):
        self.steps += 1
        if self.steps > MAX_STEPS:raise Overrun('mod_too_large')
        if key == 'run' or value.lower().startswith('ref commandlist'):self.reached = True
        if key == 'run':self.call(resource_name(value), conditions, fork, depth)
        elif key == 'handling':self.skipped |= value.strip().lower() == 'skip'
        elif is_draw(key, value):self.draw(key, value, conditions, fork)
        elif STREAM.fullmatch(key):self.forked(self.bound, key, self.buffer(value), fork)
        elif slot := slot_key(key, self.scene.filters):self.bind(slot, value, fork, self.slots)
        elif key == 'this':
            if self.this is not None:self.bind('hash:'+self.this, value, fork, self.hashes)
        elif key == 'checktextureoverride' and SLOT.fullmatch(resource_name(value)):self.check(conditions, fork, depth)
        elif match := ELEMENT_FORMAT.fullmatch(key):self.forked(self.element_formats, (match.group(1), match.group(2).upper()+match.group(3)), plain_format(value), fork)
        elif (words := key.split()) and words[-1].startswith('$') and set(words[:-1]) <= {'global', 'local', 'persist'}:
            if '[' in words[-1]:return
            if 'local' in words and self.frames and words[-1] not in self.frames[-1]:self.frames[-1][words[-1]] = self.values.get(words[-1], MISSING)
            number = calculate(value, self.lookup)[0] if value else 0.0
            if number is None or words[-1] in self.scene.routed:
                # An effect told a value that is not known is another than one told none.
                if words[-1].startswith('$\\rabbitfx\\'):self.values[words[-1]] = None
                else:self.values.pop(words[-1], None)
            else:self.values[words[-1]] = number
        elif key.startswith('commandlist'):self.lists[key] = None if value.strip().lower() == 'null' else resource_name(value)
        elif key.startswith('resource'):
            name = resource_name(value)
            self.saved[key] = self.slots.get(name, ORIGINAL) if SLOT.fullmatch(name) else self.saved.get(name, name)
        elif '[' in key and value.strip().lower().startswith('copy ') and self.own('$component_id') is not None:
            self.copies[key.split('[')[0], int(self.own('$component_id'))] = resource_name(value)

    def call(self, name, conditions, fork, depth):
        for _ in range(8):
            if name not in self.lists:break
            name = self.lists[name]
            if name is None:return
        if name == OVERRIDE_TEXTURES:return self.check(conditions, fork, depth)
        if name == RABBITFX_SETTER:
            for resource, slot in RABBITFX_MAPS.items():
                if resource in self.saved:self.bind(slot, resource, fork, self.slots); del self.saved[resource]
                else:self.slots.pop(slot, None)
            return
        if name == RABBITFX_RUN:
            for slot in [s for s in self.slots if s.startswith('rabbitfx:')]:del self.slots[slot]
            slots = {'resource\\rabbitfx\\fxmap': CUTOUT_SLOT}
            brightness = self.values.get('$\\rabbitfx\\brightness', 1.)
            if brightness is not None and not any(self.values.get('$\\rabbitfx\\'+k, 0.) != 0 for k in 'hsv'):
                slots['resource\\rabbitfx\\glowmap'] = GLOW_SLOT+'%g' % brightness
            for resource, slot in slots.items():
                if resource in self.saved:self.bind(slot, resource, fork, self.slots)
            for resource in ('resource\\rabbitfx\\fxmap', 'resource\\rabbitfx\\glowmap'):self.saved.pop(resource, None)
            for name in ('h', 's', 'v', 'brightness'):self.values.pop('$\\rabbitfx\\'+name, None)
            return
        if name == SHAPEKEY_SETTER:
            cid, sid = self.own('$component_id'), self.own('$shapekey_id')
            if cid is not None and sid is not None:
                self.shape_keys.setdefault((self.variables.get('$component_id'), int(cid)), {})[int(sid)] = self.own('$shapekey_value')
        if depth >= MAX_DEPTH:return
        # Variants such as Component_DrawInstances_NoDecomposition call back alike.
        for callback in next((v for k, v in CALLBACKS.items() if name.startswith(k)), ()):
            if not self.lists.get(callback):continue
            kept = dict(self.slots), dict(self.hashes)
            self.call(self.lists[callback], conditions, fork, depth+1)
            # Component_Instance_DrawCustom restores every slot after the custom draw; NoDecomposition calls it bare.
            if callback == DRAW_CUSTOM and not name.endswith('_nodecomposition'):self.slots, self.hashes = kept
        section = self.scene.by_name.get(name)
        if section is None:return
        kind = self.scene.kinds.get(name)
        if kind is not None:self.ran.append(name)
        if kind in UNRUN:
            self.pass_dependent = True
            if self.cb_sizes is not None:self.shaded = True
        if kind not in (None, 'state'):self.shader.append(section.name)
        if name in self.scene.states:self.states.append(section.name)
        self.frames.append({})
        try:self.section(section, conditions, fork, depth+1)
        finally:
            if kind not in (None, 'state'):self.shader.pop()
            if name in self.scene.states:self.states.pop()
            for variable, before in self.frames.pop().items():
                if before is MISSING:self.values.pop(variable, None)
                else:self.values[variable] = before

    def buffer(self, value):
        name = resource_name(value)
        for _ in range(8):
            if not isinstance(self.saved.get(name), str):break
            name = self.saved[name]
        return name

    def check(self, conditions, fork, depth):
        """Each texture override that accepts the draw runs, its `this` replacing the texture of its hash."""
        if depth >= MAX_DEPTH:return
        outer = self.this
        try:
            for o in self.scene.checked:
                if not self.matches(o):continue
                self.this = o.hash
                self.section(self.scene.by_name[o.section.lower()], conditions, fork, depth+1)
        finally:self.this = outer

    def matches(self, o):
        for key in ('match_index_count', 'match_first_index'):
            own, drawn = o.keys.get(key, '').strip(), (self.override.keys.get(key, '') if self.override else '').strip()
            if own.isdigit() and drawn.isdigit() and int(own) != int(drawn):return False
        return True

    def bind(self, slot, value, fork, into):
        if self.shaded and into is self.slots and slot in self.slots:return
        name = resource_name(value)
        state = self.slots.get(name, ORIGINAL) if SLOT.fullmatch(name) else self.saved.get(name, name)
        if isinstance(state, str):state = ((None if state == 'null' else self.scene.file(state), ()),)
        if not fork:
            if state is ORIGINAL:into.pop(slot, None)
            else:into[slot] = state
            return
        # Under an open slot-format test the binding is one candidate more; the others stay for when the test fails.
        kept = tuple(c for c in into.get(slot, ()) if c[1] != fork)
        added = () if state is ORIGINAL else tuple((f, fork+t) for f, t in state)
        if kept+added:into[slot] = kept+added
        else:into.pop(slot, None)

    def draw(self, key, value, conditions, fork):
        args = [a.strip() for a in value.split(',')]+['', '', '']
        if key == 'drawindexedinstanced' and args[1] and calculate(args[1], self.lookup)[0] == 0:return
        count, first = (None, None) if key == 'draw' else \
            (calculate(a, self.lookup)[0] if a else None for a in (args[0], args[1 if key == 'drawindexed' else 2]))
        base = args[2 if key == 'drawindexed' else 3] if key != 'draw' else ''
        base = calculate(base, self.lookup)[0] if base else 0.0
        if base is None:count, first = None, None
        shader = self.shader[-1] if self.shader else None
        textures = dict(self.slots, **self.hashes)
        self.segments.append(Segment(None if first is None else int(first), None if count is None else int(count),
                                     tuple(c for c in conditions if self.scene.marks(c)), textures, shader,
                                     state=self.states[-1] if self.states else None, base=int(base or 0)))
        self.shaded = False
        if shader is None:
            drawn = self.streams(fork)
            if self.drawn is None:self.drawn = drawn
            elif self.drawn != drawn:self.mixed = True


@functools.lru_cache(8)
def startup(scene, values=()):
    """The Run after a frame in which the mod draws: [Constants], `values` (items), registration, [Present], and it again detected."""
    run = Run(scene, {})
    sections = scene.mod.sections
    present = [s for s in sections if s.name.lower() == 'present']
    def each(found):
        for s in found:run.section(s, (), (), 0)
    each([s for s in sections if s.name.lower() == 'constants'])
    run.values = with_values(run.values, dict(values))
    each([s for s in sections if any(phase_key(e.key) == 'run' and resource_name(e.value) == REGISTER for e in s.entries)]+present)
    run.values = with_values(run.values, {'$object_detected': 1.0})
    each(present)
    return run


def with_values(base, values):
    """A plain name also sets the variable of that name each ini declares as its own (`$\\<namespace>\\x`)."""
    out = dict(base)
    for k, v in values.items():
        name = k.lower()
        for n in [name]+[n for n in out if n.endswith('\\'+name[1:])]:out[n] = None if v is None else float(v)
    return out


def components(mod, values=None, slot_formats=None, cb_sizes=None, cids=None):
    """Component id -> Component of its override with the largest match_index_count, at the defaults with `values` over them;
    `slot_formats` (ps-tN -> DXGI code or None for one not known, others unbound), `cb_sizes` (Run's), `cids`: only these."""
    scene = mod.scene
    first = startup(scene, tuple((values or {}).items()))
    chosen = {}
    for o in mod.overrides:
        if o.component is not None and (o.component not in chosen or (o.index_count or -1) > (chosen[o.component].index_count or -1)):
            chosen[o.component] = o
    out = {}
    for cid, o in sorted(chosen.items()):
        if cids is not None and cid not in cids:continue
        run = Run(scene, first.values, slot_formats, o, cb_sizes)
        # A pool slot [Constants] copied a component's buffer into, such as EFMI's shape keyed positions, starts from that buffer.
        run.copies = dict(first.copies)
        run.section(scene.by_name[o.section.lower()], (), (), 0)
        keys = scene.by_name[o.section.lower()].variables.get('$component_id'), o.source_id
        out[cid] = scene.component(o, run, {**first.shape_keys.get(keys, {}), **run.shape_keys.get(keys, {})})
    return out


def handled(mod, override, values):
    """(whether the override hides the game's own draw, whether it runs a command list) where the variables have `values`."""
    run = Run(mod.scene, values, override=override)
    run.section(mod.scene.by_name[override.section.lower()], (), (), 0)
    return run.skipped, run.reached


def load_mod(root):
    root = Path(root).resolve()
    if not any(loaded_ini(p.name) and p.is_file() for p in root.iterdir()):
        found = []
        for d, folders, names in os.walk(root):
            folders[:] = [n for n in folders if not excluded(n)]
            if any(loaded_ini(n) for n in names):found.append((len(Path(d).relative_to(root).parts), Path(d)))
        found.sort()
        if len(found) > 1 and found[0][0] == found[1][0]:
            raise ValueError('ambiguous_ini:'+', '.join(d.relative_to(root).as_posix() for depth, d in found if depth == found[0][0]))
        if found:return load_mod(found[0][1])
        if bem_package(root):raise ValueError('unsupported_mod:BEM 包（BEM\\0PKG\\0）不是 EFMI mod，这里只读 EFMI 的 .ini')
        raise ValueError('unsupported_mod:目录里没有 .ini，不是 EFMI mod')
    sections, owner, total, parsed = [], {}, 0, []
    for ini in ini_files(root):
        size = ini.stat().st_size; total += size
        if size > MAX_FILE_BYTES or total > MAX_TOTAL_BYTES:raise ValueError('mod_too_large')
        # 3DMigoto reads an ini's bytes undecoded; a comment in another encoding than UTF-8 is no error.
        text = ini.read_text(encoding='utf-8-sig', errors='replace')
        own = parse_ini(text)
        # A resource's file is relative to the folder of the ini naming it.
        if (folder := ini.parent.relative_to(root).as_posix()) != '.':
            for e in (e for s in own for e in s.entries if e.key == 'filename'):e.value = folder+'/'+e.value
        # 3DMigoto's namespace of an ini that declares none is its path.
        parsed.append((ini, namespace(text) or ini.relative_to(root).as_posix().replace('/', '\\'), own))
    # Each ini is a namespace: a name in two of them is renamed to its qualified name, which its own ini's lines then name.
    homes = {}
    for ini, _, own in parsed:
        for s in own:
            if s.name.lower() not in PER_FILE:homes.setdefault(s.name.lower(), set()).add(ini)
    shared, aliases, mine = {n for n, found in homes.items() if len(found) > 1}, {}, {}
    for ini, ns, own in parsed:
        for s in own:
            name = qualified(s.name, ns)
            if s.name.lower() in shared:mine.setdefault(ini, {})[s.name.lower()] = s.name = name
            aliases[name.lower()] = s.name
    # 3DMigoto's IniHandler keeps an ini's [Constants] `global $x` as `$\<namespace>\x`, which `$x` in that ini reads first.
    declared = {}
    for ini, ns, own in parsed:
        for e in (e for s in own if s.name.lower() == 'constants' for e in s.entries):
            if len(words := e.key.split()) > 1 and words[-1].startswith('$') and 'global' in words[:-1]:
                declared.setdefault(words[-1], {})[ini] = f'$\\{ns}\\{words[-1][1:]}'.lower()
    own_vars, variables = {}, {}
    for name, found in declared.items():
        for ini, full in found.items():
            # A namespace that is a file name can hold a dash or a space, which TOKEN does not read in a variable.
            variables[full] = own_vars.setdefault(ini, {})[name] = re.sub(r'[^\w.\\$]', '_', full) if len(found) > 1 else name
    for ini, _, own in parsed:
        def resolve(match):
            word = match.group(0)
            if word.lower() in mine.get(ini, {}):return mine[ini][word.lower()]
            if word.lower() in shared:raise ValueError(f'ambiguous_ini:{ini.relative_to(root).as_posix()}:{word}')
            return aliases.get(word.lower(), word)
        def variable(match):
            word = match.group(0).lower()
            return own_vars.get(ini, {}).get(word) or variables.get(word) or match.group(0)
        def rename(text):return VARIABLE.sub(variable, text)
        for e in (e for s in own for e in s.entries):
            e.conditions = tuple((tuple(map(rename, earlier)), test and rename(test)) for earlier, test in e.conditions)
            e.key, e.value = WORD.sub(resolve, rename(e.key)).lower(), WORD.sub(resolve, rename(e.value))
            if e.key == 'filename':e.value = e.value.replace('\\', '/')
        for s in own:
            owner.setdefault(s.name.lower(), ini); s.variables = own_vars.get(ini, {})
        sections += own
    if any(s.name.lower() == 'mod' and s.get('format') is not None for s in sections):raise ValueError('unsupported_mod:eff_inside')
    files, missing = {}, []
    for s in sections:
        for e in s.entries:
            name = e.value
            if e.key != 'filename' or name in files or name in missing:continue
            path = checked_path(root, name)
            # 3DMigoto leaves a resource whose file is not there unloaded.
            if not path.is_file():missing.append(name); continue
            files[name] = path
            size = path.stat().st_size; total += size
            if size > MAX_FILE_BYTES or total > MAX_TOTAL_BYTES:raise ValueError('mod_too_large')
    by_name = {s.name.lower(): s for s in sections}
    resources = {s.name.lower(): s.get('filename') for s in sections if s.get('filename') and s.get('filename') not in missing}
    filters = filter_keys(sections)
    bound = {resource_name(e.value) for s in sections for e in s.entries}
    textures, name = [], None
    constants, skeleton, overrides, slots, external = {}, {}, [], [], []
    pools = {TEMPLATE_POOL+'offsets': 'offsets', TEMPLATE_POOL+'counts': 'counts'}
    pools.update({resource_name(e.value): e.key[len(POOL_INPUT):] for s in sections for e in s.entries if e.key in (POOL_INPUT+'offsets', POOL_INPUT+'counts')})
    for s in sections:
        lower = s.name.lower()
        if lower == 'resourcemodname':name = (s.get('data') or '').strip('"')
        # A buffer no line binds stays unloaded, as a texture does.
        elif lower.startswith('resource') and lower in bound and s.get('filename') in missing and (
                (s.get('type') or '').lower() == 'buffer' or s.get('filename').lower().endswith(('.buf', '.ib', '.vb'))):
            raise ValueError('unsupported_mod:missing_file:'+s.get('filename'))
        if lower == 'constants':
            for e in s.entries:
                words = e.key.split()
                if words and words[-1].startswith('$'):constants[words[-1]] = e.value
        variables = {}
        for e in s.entries:
            if e.key.startswith('$') and e.value.isdigit():variables[e.key] = int(e.value)
            if (match := SKELETON.fullmatch(e.key)) and match.group(1) in pools and e.value.isdigit():
                index = match.group(2).strip()
                index = int(index) if index.isdigit() else variables.get(index)
                if index is not None:
                    offset, count = skeleton.get(index, (None, None))
                    skeleton[index] = (int(e.value), count) if pools[match.group(1)] == 'offsets' else (offset, int(e.value))
            if e.key.startswith('resource\\') and resource_name(e.value) in resources and resources[resource_name(e.value)].lower().endswith('.dds'):
                external.append((e.key, resources[resource_name(e.value)]))
        # The runtime skips a texture override whose hash it cannot read.
        if not lower.startswith('textureoverride') or (number := hex_value(s.get('hash'))) is None:continue
        lines = reach(s.entries, by_name, {lower})
        own = {k: s.get(k) for k in ('hash', 'match_first_index', 'match_index_count', 'filter_index', 'handling', 'this') if s.get(k) is not None}
        cid = next((int(e.value) for e in s.entries+lines if e.key == '$\\efmiv1\\component_id' and e.value.isdigit()), None)
        if cid is None and (match := re.search(r'component(\d+)', lower)):cid = int(match.group(1))
        count = own.get('match_index_count')
        override = Override(s.name, '%08x' % (number & 0xffffffff), cid, int(count) if count and count.isdigit() else None, own, lines)
        overrides.append(override)
        if own.get('this') and resource_name(own['this']) in resources:textures.append((override.hash, resources[resource_name(own['this'])]))
        slots += [(slot, resources[resource_name(e.value)]) for e in lines
                  if (slot := slot_key(e.key, filters)) and resource_name(e.value) in resources]
    layouts = {}
    if (path := checked_path(root, 'Meshes/Components.buf')).is_file() and path.stat().st_size <= MAX_FILE_BYTES:
        try:layouts = json.loads(path.read_bytes())
        except ValueError:layouts = None
    # A section that draws or binds buffers without an id gets the next one no other section or skeleton row has.
    free = itertools.count(max([-1, *skeleton, *(o.component for o in overrides if o.component is not None)])+1)
    # LOD sections share an import id only within the ini that declares the component.
    first_ini, remapped, local_ids = {}, {}, {}
    for o in overrides:
        if o.component is None and any(is_draw(e.key, e.value) or STREAM.fullmatch(phase_key(e.key)) for e in o.lines):o.component = next(free)
        o.source_id = o.component
        if o.component is None:continue
        ini = owner[o.section.lower()]
        ids = remapped.setdefault(ini, {})
        if first_ini.setdefault(o.source_id, ini) != ini:
            if o.source_id not in ids:ids[o.source_id] = next(free)
            o.component = ids[o.source_id]
        local_ids[o.component] = ids
    # EFMI's guide says there is no merged skeleton, but its template and exporter emit these pools and remap buffers.
    merged = any(s.name.lower().startswith('pool_mergedskeleton') or
                 (s.name.lower().startswith('resource_') and s.name.lower().endswith('_blendremap')) for s in sections) or \
        any(e.key.startswith(POOL_INPUT) for s in sections for e in s.entries)
    bones = constants.get('$bones_count')
    if bones is None and (given := next((e.value.lower() for s in sections for e in s.entries if e.key == '$\\efmiv1\\bones_count'), None)):
        bones = constants.get(given, given)
    color_spaces = {resources[s.name.lower()]: space for s in sections if s.name.lower().startswith('resource') and s.name.lower() in resources
                    and (space := (s.get('color_space') or '').strip().lower()) in ('srgb', 'linear')}
    patches, texts = {}, {}
    for s in sections:
        if s.name.lower().startswith('shaderregex'):
            ini = owner[s.name.lower()].relative_to(root).as_posix()
            patches.setdefault(ini, set()).update(
                int(n) for e in s.entries for n in re.findall(r'\bt(\d+)\b', e.key+' '+e.value))
            texts[ini] = texts.get(ini, '')+'\n'.join(e.key+' '+e.value for e in s.entries)+'\n'
    cutouts = {name: c for name, text in texts.items() if (c := cutout(text))}
    states, masks = {}, {}
    for s in (s for s in sections if s.name.lower().startswith('customshader')):
        ps, text = (s.get('ps') or '').strip().replace('\\', '/'), None
        folder = owner[s.name.lower()].parent.relative_to(root).as_posix()
        try:path = checked_path(root, ps if folder == '.' else folder+'/'+ps) if ps.lower().endswith('.hlsl') else None
        except ValueError:path = None
        if path and path.is_file() and path.stat().st_size <= MAX_FILE_BYTES:text = path.read_text(encoding='utf-8-sig', errors='replace')
        if state := shader_state(s, text):states[s.name] = state
        if state == 'clip' and (mask := hlsl_cutout(text)):masks[s.name] = mask
    def drawn(name):
        owners = {s.name.lower() for s in sections if s.get('filename') == name}
        return any(not ((r := re.fullmatch(r'ps-t(\d+)', e.key)) and int(r.group(1)) >= TEMPLATE_REGISTERS)
                   for s in sections for e in s.entries if resource_name(e.value) in owners)
    warnings = ['shader_patch_ignored:'+name for name in patches] + ['file_missing:'+name for name in missing if drawn(name)]
    if not isinstance(layouts, dict):layouts = None; warnings.append('layout_invalid:Components.buf')
    mod = EfmiMod(root=root, sections=sections, name=name, textures=textures, files=files, merged_skeleton=merged, overrides=overrides,
                  local_ids=local_ids, slot_textures=slots, external_textures=external, skeleton=skeleton,
                  bones_count=int(bones) if bones and bones.isdigit() else None, layouts=layouts,
                  warnings=warnings, color_spaces=color_spaces, shader_patches=patches, cutouts=cutouts, shader_states=states, clip_masks=masks)
    mod.custom_shaders = {by_name[n].name: kind for n, kind in mod.scene.kinds.items()}
    mod.defaults = startup(mod.scene).values
    return mod


def mip_size(rd_format_name, width, height):
    if rd_format_name.endswith('_BLOCK'):return ((width+3)//4)*((height+3)//4)*16
    return width*height*4


def cutout(text):
    """(register, channel, threshold) of a shader patch (lower case) that drops a pixel where one channel of a texture, read at the
    texel frac(v1.xy) falls in, is below a constant; None for any other patch."""
    declared = re.search(r'dcl_resource_texture2d\s*\([^)]*\)\s*t(\d+)', text)
    if not declared or not re.search(r'\bfrc\s+\S+,\s*v1\.xy', text):return None
    load = re.search(r'ld_indexable\(texture2d\)\([^)]*\)\s*(\S+)\.([xyzw]),\s*\S+,\s*t'+declared.group(1)+r'\.xyzw', text)
    test = load and re.search(r'\blt\s+(\S+)\.x,\s*'+re.escape(load.group(1))+r'\.'+load.group(2)+r',\s*l\(([0-9.]+)\)', text)
    if not test or not re.search(r'\bdiscard_nz\s+'+re.escape(test.group(1))+r'\.x\b', text):return None
    return int(declared.group(1)), 'xyzw'.index(load.group(2)), float(test.group(2))


def hlsl_cutout(text):
    for name, register in re.findall(r'\bTexture2D\s*(?:<[^>]*>)?\s+(\w+)\s*:\s*register\s*\(\s*t(\d+)\s*\)', text):
        test = re.search(r'\bclip\s*\(\s*'+name+r'\.Load\s*\([^;]*?\)\s*\.([xyzwrgba])\s*-\s*(\d*\.?\d+)\s*\)\s*;', text)
        if test and re.search(r'\bfrac\s*\(', text):return int(register), 'xyzwrgba'.index(test.group(1)) % 4, float(test.group(2))
    return None


def dds_header(path):
    """(rd_format_name, None for one the import does not read; DXGI code; offset of the pixel data), or None for no known header."""
    with Path(path).open('rb') as f:head = f.read(148)
    # File offsets: 'DDS ' magic, 124-byte header (pixel format flags at 80, fourCC at 84), then a 20-byte DX10 header from 128.
    if len(head) < 128 or head[:4] != b'DDS ':return None
    fourcc = head[84:88]
    if fourcc == b'DX10' and len(head) == 148:dxgi, offset = *struct.unpack_from('<I', head, 128), 148
    elif fourcc in FOURCC_DXGI:dxgi, offset = FOURCC_DXGI[fourcc], 128
    elif fourcc == b'\0\0\0\0' and struct.unpack_from('<I', head, 80)[0] & 0x40 and struct.unpack_from('<5I', head, 88) == RGBA_MASKS:dxgi, offset = 28, 128
    else:return None
    return DXGI_FORMATS.get(dxgi), dxgi, offset


def read_dds(path, color_space=None):
    raw = Path(path).read_bytes()
    found = dds_header(path)
    if not found or found[0] is None:raise ValueError('unsupported_texture_format')
    height, width = struct.unpack_from('<2I', raw, 12)
    [mip_count] = struct.unpack_from('<I', raw, 28)
    fmt = variant(found[0], color_space)
    if not width or not height or mip_count > max(width, height).bit_length():raise ValueError('texture_size')
    mips, offset = [], 0
    for level in range(max(1, mip_count)):
        w, h = max(1, width >> level), max(1, height >> level)
        size = mip_size(fmt, w, h)
        mips.append(dict(level=level, width=w, height=h, offset=offset, size=size)); offset += size
    data = raw[found[2]:found[2]+offset]
    if offset != len(data):raise ValueError('texture_size')
    return TextureBlob(data, width, height, fmt, mips)
