#!/usr/bin/env python3
"""Converts built v1 character packages into v2 package files (notes/design/character-pack-v2/format.md sections 1, 3, 4;
naming rules in naming-design.md section 2).

  python3 -I characters/packaging/pack_v2.py convert <v1 file, v1 package tree or dir>... --out <dir>

A v1 package is a zip of the package tree whose renderer files sit under runtime/characters/<id>/; a package tree (a directory
holding character.json, such as a chain build out) is read as that zip's members, without the chain's receipt and _chain/ scratch.
The v2 package has them at
its root, names every payload after what it holds, stores each payload once, and every `file` reference of its JSON documents
names an entry from the package root. No JSON key names a sha256: a stage names its program by `program` (the program id), an
index block is named by its entry (`indices`). vulkan/frame.bin goes from version 5 to package_format.VERSION (6); a chain build's
version 6 frame.bin keeps its version and has its blob names renamed as the references are.
"""
import argparse
import collections
import hashlib
import json
from pathlib import Path
import posixpath
import re
import struct
import sys
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import container  # noqa: E402
import package_format as pf  # noqa: E402

EXTENSION = '.acchar'
V1_EXTENSION = '.endfield-character'
HASHED = re.compile(r'(source/Files|vulkan/blobs|programs/artifacts|graph/(Objects|ProductObjects|AAObjects))/[^/]+')
# Entries no runtime reader opens: build sources, evidence and records (presentation rows name the interaction records).
DROPPED = re.compile(r'interaction/physics-source/.*|provenance/(edit-[^/]*|layout-rename|sit-reroot|weapon-graft)\.json|lighting/environment/evidence/.*'
                     r'|interaction/(source-motion-index|source-motion-provenance|original-ui-motion-material|source-ui-migration-receipt'
                     r'|source-state-transitions|social-motion-families|source-cg-inspection|weapon-state-timing|finite-step-provenance)\.json')
# Payloads besides the hash-named ones that a reference may share with another (naming-design section 5).
SHARED = re.compile(r'(interaction/entities/[^/]+/)?actor/clips/[^/]+\.keys|lighting/environment/cube\.bc6h')
PROGRAM_MANIFEST = re.compile(r'programs/manifest[^/]*\.json')
# Files of a build chain output that are not the package's: its receipt and scratch.
CHAIN_ONLY = re.compile(r'chain-receipt\.json|_chain/.*')
# A frame graph's sampler override key: [draw:<n>:]<stage>:<SPIR-V sha256>:<set>:<binding>.
SAMPLER_KEY = re.compile(r'(?P<draw>draw:\d+:)?(?P<stage>\d+):(?P<sha>[0-9a-f]{64}):(?P<slot>\d+:\d+)')
ACTOR_SCHEMA = 'metal-actor-source-export-v1'
CHANNELS = {0: 'position', 1: 'normal', 2: 'tangent', 3: 'color', **{4+i: 'uv%d' % i for i in range(8)}, 12: 'blendweight', 13: 'blendindices'}
STAGES = {0: 'vs', 1: 'ps'}
SOLES = ['l_heel', 'l_toe', 'r_heel', 'r_toe']
VOWELS = ['a', 'i', 'u', 'e', 'o']
KIND = pf.ENUMS['ActorKind']
DRAW = pf.ENUMS['DrawKind']
# The order in which users name a payload they share (naming-design section 5); frame.bin blob records come last.
SOURCE, GRAPH, PROGRAMS, ACTOR, OTHER, FRAME = range(6)


class ConvertError(ValueError):
    pass


def require(ok, message):
    if not ok: raise ConvertError(message)


def san(value):
    """A readable value as one name segment: runs outside [A-Za-z0-9._-] become '_', no leading '.', no '..'."""
    s = re.sub(r'\.{2,}', '.', re.sub(r'[^A-Za-z0-9._-]+', '_', str(value or '')).strip('_')).lstrip('.')
    return s or 'unnamed'


def program_base(shader, stage):
    """`<Shader>.<Pass>.<vs|ps>` of a `HGRP/<Shader>/<Pass>` program name."""
    return san(re.sub(r'^HGRP/', '', shader).strip('/').replace('/', '.'))+'.'+STAGES.get(stage, 'stage%s' % stage)


def counted(name, n):
    """name with the counter n before its last extension."""
    folder, _, base = name.rpartition('/')
    stem, dot, ext = base.rpartition('.')
    return (folder+'/' if folder else '')+('%s-%d.%s' % (stem, n, ext) if dot else '%s-%d' % (base, n))


def refs(value, path=()):
    """(path, row) of each dict with a string `file`, in document order; rows nested in a row included."""
    if isinstance(value, dict):
        if isinstance(value.get('file'), str): yield path, value
        for k, v in value.items(): yield from refs(v, path+(k,))
    elif isinstance(value, list):
        for i, v in enumerate(value): yield from refs(v, path+(i,))


def json_format(raw, doc):
    """(json.dumps arguments, tail, exact): the ones that reproduce raw from doc (exact), else the nearest by raw's indent and
    separators (a writer other than Python's json, or hand layout)."""
    indent = 2 if raw.startswith((b'{\n  "', b'[\n  ')) else 1 if raw.startswith((b'{\n "', b'[\n ')) else None
    tail = '\n' if raw.endswith(b'\n') else ''
    options = [((',', ': '), False), ((',', ': '), True)] if indent else [((', ', ': '), False), ((',', ':'), False), ((', ', ': '), True), ((',', ':'), True)]
    for seps, sort in options:
        kw = dict(indent=indent, ensure_ascii=raw.isascii(), separators=seps, sort_keys=sort)
        if (json.dumps(doc, **kw)+tail).encode() == raw: return kw, tail, True
    return dict(indent=indent, ensure_ascii=raw.isascii(), separators=(',', ':') if indent is None and b'": ' not in raw[:200] else None), tail, False


# ---- frame.bin -------------------------------------------------------------------------------------------------------

# Version 5 (a v1 package's frame.bin) differs from package_format's only in its Header and Blob.
LAYOUTS = {5: dict(Header=pf.Struct('Header', 'magic:u8[8] version:u32 header_bytes:u32 file_bytes:u32 width:u32 height:u32 output_target:u32 '
                                    'character:u32 scene_sha256:u8[32] manifest_sha256:u8[32] source_index_sha256:u8[32] library_revision:u8[32] '
                                    + ' '.join('%s_offset:u32 %s_count:u32' % (t, t) for t in pf.TABLES)),
                   Blob=pf.Struct('Blob', 'sha256:u8[32] size:u64 file:u32')),
           pf.VERSION: dict(Header=pf.STRUCTS['Header'], Blob=pf.STRUCTS['Blob'])}
# String offset fields of the tables (windows_package.Package.debug); an appearance actor's first, parent and node are strings too.
STRING_FIELDS = ('name', 'phase', 'mesh', 'semantic_name', 'entry')


def record_struct(version, table):
    return LAYOUTS[version]['Blob'] if table == 'blobs' else pf.table_struct(table)


def frame_tables(data):
    """(header, {table: body bytes}, {table: unpacked records}) of a vulkan/frame.bin of a version in LAYOUTS."""
    require(data[:8] == pf.MAGIC and len(data) >= 12, 'vulkan/frame.bin is not %s' % pf.MAGIC.decode())
    version = struct.unpack_from('<I', data, 8)[0]
    require(version in LAYOUTS, 'vulkan/frame.bin is version %d, not one of %s' % (version, sorted(LAYOUTS)))
    head = LAYOUTS[version]['Header']
    require(len(data) >= head.size, 'vulkan/frame.bin is shorter than its header')
    h = head.unpack(data)
    require(h['file_bytes'] == len(data), 'vulkan/frame.bin is %d bytes, its header says %d' % (len(data), h['file_bytes']))
    bodies, rows, offset = {}, {}, head.size
    for t in pf.TABLES:
        size = 1 if t == 'strings' else record_struct(version, t).size
        offset = (offset+15) & ~15
        require(h[t+'_offset'] == offset, 'vulkan/frame.bin table %s is not where the writer puts it' % t)
        bodies[t] = data[offset:offset+h[t+'_count']*size]; offset += len(bodies[t])
        if t != 'strings': rows[t] = [record_struct(version, t).unpack(bodies[t], i*size) for i in range(h[t+'_count'])]
    require(offset == len(data), 'vulkan/frame.bin has bytes after its last table')
    return h, bodies, rows


def frame_bytes(h, bodies):
    """vulkan/frame.bin of header h (of version h['version']) and table bodies, laid out as the writer does
    (windows_package.Package.serialize)."""
    head = LAYOUTS[h['version']]['Header']
    values, layout, offset = dict(h, header_bytes=head.size), [], head.size
    for t in pf.TABLES:
        offset = (offset+15) & ~15; layout.append((t, offset)); offset += len(bodies[t])
        values[t+'_offset'] = offset-len(bodies[t]); values[t+'_count'] = len(bodies[t]) // (1 if t == 'strings' else record_struct(h['version'], t).size)
    values['file_bytes'] = offset
    out = bytearray(offset); out[:head.size] = head.pack(values)
    for t, o in layout: out[o:o+len(bodies[t])] = bodies[t]
    return bytes(out)


def text(strings, offset):
    return None if offset == pf.NONE else strings[offset:strings.index(b'\0', offset)].decode()


def frame_v6(data, names, version):
    """The package_format.VERSION frame.bin of version 5 or 6 data: blob records without sha256 whose file is names[old file], the
    header without its sha256 fields and library revision and with package_version the string `version`, and a strings table
    holding each string a field names once. Returns (bytes, old strings bytes, new strings bytes)."""
    h, bodies, rows = frame_tables(data)
    old, strings, at = bodies['strings'], bytearray(b'\0'), {'': 0}

    def put(s):
        if s not in at: at[s] = len(strings); strings.extend(s.encode()+b'\0')
        return at[s]

    def move(o):
        return pf.NONE if o == pf.NONE else put(text(old, o))
    fields = {f for f, _, _ in pf.STRUCTS['Header'].fields}
    head = dict({k: v for k, v in h.items() if k in fields}, version=pf.VERSION, character=move(h['character']), package_version=put(version))
    for t in pf.TABLES[1:]:
        for r in rows[t]:
            if t == 'blobs':
                r.pop('sha256', None); r['file'] = put(names[text(old, r['file'])]); continue
            for f in STRING_FIELDS:
                if f in r: r[f] = move(r[f])
            if t == 'actors' and r['kind'] == KIND['appearance']:
                for f in ('first', 'parent', 'node'): r[f] = move(r[f])
    bodies = {t: bytes(strings) if t == 'strings' else b''.join(pf.table_struct(t).pack(r) for r in rows[t]) for t in pf.TABLES}
    return frame_bytes(head, bodies), len(old), len(strings)


# ---- conversion ------------------------------------------------------------------------------------------------------

class User:
    """One reference to a payload: `order` sorts users (section 5), `names` are its name and qualified names in ladder order
    (None: the user cannot name a hash-named payload)."""
    def __init__(self, order, target, names):
        self.order, self.target, self.names = order, target, names


def members(path):
    """{v1 entry name: bytes} of the v1 package file or package tree at path."""
    if path.is_dir():
        files = {p.relative_to(path).as_posix(): p for p in sorted(path.rglob('*')) if p.is_file()}
        return {n: p.read_bytes() for n, p in files.items() if not CHAIN_ONLY.fullmatch(n)}
    with zipfile.ZipFile(path) as z:
        return {i.filename: z.read(i) for i in z.infolist() if not i.is_dir()}


class Conversion:
    def __init__(self, path):
        self.path = Path(path)
        v1 = members(self.path)
        ids = {n.split('/')[2] for n in v1 if n.startswith('runtime/characters/')}
        require(len(ids) == 1, '%s: expected one character under runtime/characters/, found %s' % (self.path.name, sorted(ids)))
        self.cid = ids.pop(); self.C = 'runtime/characters/%s/' % self.cid
        self.data, self.v1 = {}, {}
        for n, data in v1.items():
            name = self.flat(n)
            require(name not in self.data, '%s: %s and %s both become %s' % (self.path.name, self.v1.get(name), n, name))
            self.data[name] = data; self.v1[name] = n
        self.flat_of = {v: k for k, v in self.v1.items()}
        self.dropped = sorted(n for n in self.data if DROPPED.fullmatch(n))
        self.kept = [n for n in self.data if n not in set(self.dropped)]
        self.content = {n: hashlib.sha256(self.data[n]).hexdigest() for n in self.data}
        self.by_content = collections.defaultdict(list)
        for n in sorted(self.kept): self.by_content[self.content[n]].append(n)
        self.docs = {n: json.loads(self.data[n]) for n in self.kept if n.endswith('.json')}
        self.report = dict(package=self.path.name, character=self.cid, dropped_entries=len(self.dropped), counters=[],
                           removed_keys=collections.Counter(), replaced_keys=collections.Counter(), dropped_refs=collections.Counter(),
                           external_refs=[], sha_mismatch=0, json_layout_changed=[])

    def flat(self, name):
        if name.startswith(self.C): return name[len(self.C):]
        if name == 'runtime/bundle.json': return 'bundle.json'
        if name.startswith('runtime/scene/'): return name[len('runtime/'):]
        require(not name.startswith('runtime/'), '%s: no v2 place for %s' % (self.path.name, name))
        return name

    # -- references

    def resolve(self, doc, path, row):
        """The kept entry row names, read as the v1 readers do: beside the document or a folder above it (presentation rows
        under their section), else the entry holding the bytes of the row's sha256."""
        v = row['file']
        if v.startswith('/') or '\\' in v: return None
        bases = []
        if doc == 'presentation.json' and len(path) >= 2:
            # render.manifest names the native source manifest.
            bases.append(self.C+('source' if path[:2] == ('render', 'manifest') else path[0])+'/')
        folder = posixpath.dirname(self.v1[doc])
        while True:
            bases.append(folder+'/' if folder else '')
            if not folder: break
            folder = posixpath.dirname(folder)
        # A palette contract names its particle emitters under interaction/.
        if 'particle_palette' in path: bases.append(self.C+'interaction/')
        for base in bases:
            target = self.flat_of.get(posixpath.normpath(base+v))
            if target in self.data: return target
        sha = row.get('sha256')
        return self.by_content[sha][0] if isinstance(sha, str) and self.by_content.get(sha) else None

    def link(self):
        """Resolves every reference: self.links {(doc, path): target}; unresolvable optional rows, rows naming dropped entries and
        program rows no draw stage names are listed in self.cut, the artifacts only those rows name dropped; rows naming files outside
        the package (build provenance) stay as they are; bundle.json's files list goes."""
        self.links, self.cut, self.external = {}, [], []
        archive = self.docs.get('actor/manifest.json') or {}
        clips = {r.get('name'): self.resolve('actor/manifest.json', ('clips', i), r) for i, r in enumerate(archive.get('clips') or [])}
        # The renderer opens a program by the id a draw stage names: the programs no stage names go with their artifacts.
        self.drawn = {(s.get('source_spirv_sha256'), s.get('stage')) for doc in self.docs if doc == 'source/manifest.json' or doc.startswith('graph/')
                      for s in self.stages(self.docs[doc])}
        undrawn, artifacts = set(), set()
        for doc in (d for d in self.docs if PROGRAM_MANIFEST.fullmatch(d)):
            for i, p in enumerate(self.docs[doc].get('programs') or []):
                if (p.get('source_sha256'), p.get('stage')) in self.drawn: continue
                undrawn.add((doc, i)); self.cut.append((doc, ('programs', i))); self.report['dropped_refs']['program no draw names'] += 1
        for doc in sorted(self.docs):
            for path, row in list(refs(self.docs[doc])):
                if doc == 'bundle.json' and path[:1] == ('files',): continue
                if len(path) > 1 and path[0] == 'programs' and (doc, path[1]) in undrawn:
                    artifacts.add(self.resolve(doc, path, row)); continue
                if any(p == 'previous_probe_resource' for p in path[:-1]): continue
                if path and path[-1] == 'previous_probe_resource':
                    # An old probe's bytes, read by nothing (the build's graph stage leaves it out of the graph).
                    self.cut.append((doc, path)); self.report['dropped_refs']['previous_probe_resource'] += 1; continue
                target = self.resolve(doc, path, row)
                if target is None and path and path[-1] == 'native_clip':
                    # A copy of the archive's clip row, taken before that clip was rebuilt: the clip of that name.
                    target = clips.get(row.get('name'))
                    if target is None:
                        # A record of a clip the archive no longer holds: the row keeps its name, not the dead file.
                        self.cut.append((doc, path+('file',))); self.report['dropped_refs']['native_clip file (clip absent)'] += 1; continue
                if target is None and path == ('oracle',) and str(self.docs[doc].get('schema')).startswith('metal-actor-clip-'):
                    # A release package leaves the clip oracles out (native_bundle.references: optional_blob).
                    self.cut.append((doc, path)); self.report['dropped_refs']['oracle (absent)'] += 1; continue
                if target is None and path and (doc.startswith('provenance/') or 'provenance' in path):
                    # Build provenance naming a file outside the package (a tool, a game source): kept as `path`, not `file`.
                    self.external.append((doc, path)); self.report['external_refs'].append('%s %s: %s' % (doc, '.'.join(map(str, path)), row['file'])); continue
                require(target is not None, '%s: %s %s names no entry: %s' % (self.path.name, doc, list(path), row['file']))
                if DROPPED.fullmatch(target):
                    self.cut.append((doc, path)); self.report['dropped_refs'][target.split('/')[-2]] += 1; continue
                if isinstance(row.get('sha256'), str) and row['sha256'] != self.content[target]: self.report['sha_mismatch'] += 1
                self.links[(doc, path)] = target
        # character.json's inventory lists every entry: its rows naming a dropped artifact are dropped too.
        inventory = {k for k in self.links if k[0] == 'character.json' and k[1][:1] == ('inventory',)}
        orphans = artifacts - {t for k, t in self.links.items() if k not in inventory} - {None}
        for k in sorted(inventory):
            if self.links[k] in orphans:
                del self.links[k]; self.cut.append(k); self.report['dropped_refs']['inventory (program no draw names)'] += 1
        self.dropped = sorted(set(self.dropped) | orphans); self.kept = [n for n in self.kept if n not in orphans]
        self.report['dropped_entries'] = len(self.dropped)

    # -- naming

    def users(self):
        """Every User in section 5 order."""
        out = []
        order = [0]

        def add(family, target, names):
            order[0] += 1; out.append(User((family, order[0]), target, names))
        source = self.docs.get('source/manifest.json')
        buffers = []  # (prefix, buffer name, scope, target, order index)
        if source:
            ordinal = collections.defaultdict(list)
            for i, d in enumerate(source['draws']):
                mesh = san(d['mesh']); scope = dict(mesh=mesh, material=san(d.get('material')), pass_=san(d.get('pass_name')))
                for path, row in refs(d, ('draws', i)):
                    target = self.links.get(('source/manifest.json', path))
                    if target is None: continue
                    rest = path[2:]
                    if rest == ('indices',):
                        known = ordinal[mesh]
                        if self.content[target] not in known: known.append(self.content[target])
                        ext = 'idx16' if d.get('index_component_bytes') == 2 else 'idx32'
                        add(SOURCE, target, ['source/meshes/%s/submesh%d.%s' % (mesh, known.index(self.content[target]), ext)])
                    elif rest[:1] == ('attributes',) and len(rest) == 2:
                        add(SOURCE, target, self.channel('source/meshes/'+mesh, row))
                    elif rest[:1] == ('resources',) and len(rest) == 2 and 'texture' in row:
                        add(SOURCE, target, self.texture('source/textures', row))
                    elif rest[:1] == ('resources',) and len(rest) == 2:
                        buffers.append(('source', self.buffer(row), scope, target, len(out))); add(SOURCE, target, None)
                    elif rest == ('cutout',):
                        add(SOURCE, target, ['source/cutouts/%s.%s.%s.tex' % (mesh, scope['pass_'], scope['material'])])
                    else: add(SOURCE, target, None)
            for j, v in enumerate(source.get('texture_variants') or []):
                target = self.links.get(('source/manifest.json', ('texture_variants', j)))
                if target: add(SOURCE, target, ['source/variants/%s.tex' % san(v.get('id'))])
            if self.links.get(('source/manifest.json', ('original_cube',))):
                add(SOURCE, self.links[('source/manifest.json', ('original_cube',))], self.texture('source/textures', source['original_cube']))
        for doc in sorted(d for d in self.docs if d.startswith('graph/')):
            self.graph_users(doc, add, buffers, out)
        programs = [d for d in ('programs/manifest.json', 'programs/manifest-ssaa1.json') if d in self.docs]
        programs += sorted(d for d in self.docs if d.startswith('programs/') and d not in programs)
        main = {}
        for doc in programs:
            for i, p in enumerate(self.docs[doc].get('programs') or []):
                for artifact in ('library', 'msl', 'air', 'reflection'):
                    target = self.links.get((doc, ('programs', i, artifact)))
                    if target is None: continue
                    pid = self.program_ids.get((p.get('source_sha256'), p.get('stage')))
                    suffix = 'metallib' if artifact == 'library' else artifact
                    if doc == 'programs/manifest.json': main[(p.get('source_sha256'), p.get('stage'), artifact)] = self.content[target]
                    elif main.get((p.get('source_sha256'), p.get('stage'), artifact), self.content[target]) != self.content[target]: suffix = 'ssaa1.'+suffix
                    add(PROGRAMS, target, ['programs/%s.%s' % (pid, suffix)] if pid else None)
        actor = self.actor_order()
        for doc in actor:
            for path, _ in refs(self.docs[doc]):
                if (doc, path) in self.links: add(ACTOR, self.links[(doc, path)], None)
        rest = [d for d in sorted(self.docs) if d != 'source/manifest.json' and not d.startswith(('graph/', 'programs/')) and d not in set(actor)]
        for doc in rest:
            for path, _ in refs(self.docs[doc]):
                if (doc, path) in self.links: add(OTHER, self.links[(doc, path)], None)
        self.ladder(buffers, out)
        if self.frame: self.frame_users(add)
        return out

    def channel(self, folder, row):
        ch = CHANNELS.get(row.get('source_channel'), 'channel%s' % row.get('source_channel'))
        return ['%s/%s.bin' % (folder, ch), '%s/%s.loc%s.bin' % (folder, ch, row.get('location'))]

    def texture(self, folder, row):
        t = row.get('texture') or {}
        name = san(t.get('name') or (row.get('names') or ['texture'])[0])
        return ['%s/%s.tex' % (folder, name), '%s/%s.%s.tex' % (folder, name, san(t.get('rd_format_name'))),
                '%s/%s.%s.%sx%s.tex' % (folder, name, san(t.get('rd_format_name')), t.get('width'), t.get('height'))]

    def buffer(self, row):
        return san((row.get('names') or [None])[0] or 'set%s-b%s' % (row.get('set'), row.get('binding')))

    def graph_users(self, doc, add, buffers, out):
        g = self.docs[doc]; source = self.docs.get('source/manifest.json') or {'draws': []}
        for i, tx in enumerate(g.get('textures') or []):
            target = self.links.get((doc, ('textures', i, 'resource')))
            if target: add(GRAPH, target, ['graph/textures/%s.tex' % san(tx.get('id'))])
        ordinal = collections.defaultdict(list)
        for pi, p in enumerate(g.get('passes') or []):
            pid = san(p.get('id') or 'pass%d' % pi)
            for gi, row in enumerate(p.get('geometry') or []):
                mesh = san(row.get('mesh')); scope = dict(mesh=mesh, material=san(row.get('material')), pass_=pid)
                for path, r in refs(row, ('passes', pi, 'geometry', gi)):
                    target = self.links.get((doc, path))
                    if target is None: continue
                    rest = path[4:]
                    if rest == ('indices',):
                        known = ordinal[mesh]
                        if self.content[target] not in known: known.append(self.content[target])
                        ext = 'idx16' if row.get('index_component_bytes') == 2 else 'idx32'
                        add(GRAPH, target, ['graph/meshes/%s/submesh%d.%s' % (mesh, known.index(self.content[target]), ext)])
                    elif rest[:1] == ('attributes',) and len(rest) == 2: add(GRAPH, target, self.channel('graph/meshes/'+mesh, r))
                    elif rest[:1] == ('resources',) and len(rest) == 2 and 'texture' in r: add(GRAPH, target, self.texture('graph/textures', r))
                    elif rest[:1] == ('resources',) and len(rest) == 2:
                        buffers.append(('graph', self.buffer(r), scope, target, len(out))); add(GRAPH, target, None)
                    else: add(GRAPH, target, None)
            for fi, f in enumerate(p.get('fullscreen') or []):
                for path, r in refs(f, ('passes', pi, 'fullscreen', fi)):
                    target = self.links.get((doc, path))
                    if target is None: continue
                    if path[4] != 'resources' or len(path) != 6: add(GRAPH, target, None); continue
                    name = san((r.get('names') or [None])[0] or (r.get('texture') or {}).get('name') or 's%sb%s' % (r.get('set', 0), r.get('binding', 0)))
                    add(GRAPH, target, ['graph/passes/%s/%s.bin' % (pid, name), 'graph/passes/%s/%s.s%sb%s.bin' % (pid, name, r.get('set', 0), r.get('binding', 0))])
        for oi, o in enumerate((g.get('frame_inputs') or {}).get('overrides') or []):
            target = self.links.get((doc, ('frame_inputs', 'overrides', oi, 'resource')))
            if target is None: continue
            di = o.get('draw_index'); d = source['draws'][di] if isinstance(di, int) and 0 <= di < len(source['draws']) else None
            scope = dict(mesh=san(d['mesh']), material=san(d.get('material')), pass_=san(d.get('pass_name'))) if d else dict(mesh='draw%s' % di, material='draw%s' % di, pass_='draw%s' % di)
            buffers.append(('graph/inputs', self.buffer(o['resource']), scope, target, len(out))); add(GRAPH, target, None)

    def ladder(self, buffers, out):
        """Names each buffer user at the widest scope where every user of that buffer name has the same bytes (section 2)."""
        same = collections.defaultdict(set)
        for prefix, name, scope, target, _ in buffers:
            for level in self.LEVELS: same[(prefix, level, self.scope_key(level, scope), name)].add(self.content[target])
        for prefix, name, scope, target, index in buffers:
            names = [self.buffer_name(prefix, level, scope, name) for level in self.LEVELS if len(same[(prefix, level, self.scope_key(level, scope), name)]) == 1]
            out[index].names = names[:1] or [self.buffer_name(prefix, 'global', scope, name)]

    LEVELS = ('global', 'mesh', 'material', 'material+pass', 'material+pass+mesh')

    def scope_key(self, level, scope):
        return {'global': (), 'mesh': (scope['mesh'],), 'material': (scope['material'],), 'material+pass': (scope['material'], scope['pass_']),
                'material+pass+mesh': (scope['material'], scope['pass_'], scope['mesh'])}[level]

    def buffer_name(self, prefix, level, scope, name):
        root = prefix if prefix == 'graph/inputs' else prefix+'/buffers'
        meshes = prefix if prefix == 'graph/inputs' else prefix+'/meshes'
        materials = prefix+'/materials'
        return {'global': '%s/%s.bin' % (root, name), 'mesh': '%s/%s/%s.bin' % (meshes, scope['mesh'], name),
                'material': '%s/%s/%s.bin' % (materials, scope['material'], name),
                'material+pass': '%s/%s/%s.%s.bin' % (materials, scope['material'], scope['pass_'], name),
                'material+pass+mesh': '%s/%s/%s.%s.%s.bin' % (materials, scope['material'], scope['pass_'], scope['mesh'], name)}[level]

    def actor_order(self):
        """Actor documents: each archive manifest, then the clips it lists in archive order."""
        out = []
        for doc in sorted(d for d in self.docs if isinstance(self.docs[d], dict) and self.docs[d].get('schema') == ACTOR_SCHEMA):
            out.append(doc)
            for i, _ in enumerate(self.docs[doc].get('clips') or []):
                clip = self.links.get((doc, ('clips', i)))
                if clip and clip not in out: out.append(clip)
        return out

    # -- frame.bin

    def read_frame(self):
        self.frame = None
        if 'vulkan/frame.bin' not in self.data: return
        h, bodies, t = frame_tables(self.data['vulkan/frame.bin'])
        self.frame = (h, t, bodies['strings'])
        # Version 6 (a chain build's) names each blob by its entry alone.
        self.blob_sha = [b['sha256'].hex() if 'sha256' in b else self.entry_sha(text(bodies['strings'], b['file'])) for b in t['blobs']]

    def entry_sha(self, name):
        require(name in self.data, '%s: vulkan/frame.bin blob %s names no entry' % (self.path.name, name))
        return self.content[name]

    def frame_material(self, k):
        """The material qualifier of frame.bin draw k: its source draw's material, an auxiliary draw's graph geometry row (R1),
        else its pass."""
        h, t, strings = self.frame
        source = self.docs.get('source/manifest.json') or {'draws': []}
        d = t['draws'][k]
        passes = [p for p in t['passes'] if p['first_draw'] <= k < p['first_draw']+p['draw_count']]
        pas = text(strings, passes[0]['name']) if passes else None
        if 0 <= d['source_draw'] < len(source['draws']): return san(source['draws'][d['source_draw']].get('material')), True
        if d['kind'] == DRAW['auxiliary'] and pas is not None:
            p = passes[0]; nth = sum(1 for j in range(p['first_draw'], k) if t['draws'][j]['kind'] == DRAW['auxiliary'])
            graph = self.docs.get('graph/frame-graph.json') or {}
            rows = next((q.get('geometry') or [] for q in graph.get('passes') or [] if q.get('id') == pas), [])
            mesh = text(strings, d['mesh'])
            if nth < len(rows) and rows[nth].get('mesh') == mesh and rows[nth].get('material'): return san(rows[nth]['material']), True
        return san(pas or 'draw%d' % k), False

    def program_names(self):
        """{(SPIR-V sha256, stage): program id}, one id per SPIR-V a draw stage or frame.bin names (`<Shader>.<Pass>.<vs|ps>`,
        qualified by its first material or fullscreen pass when two SPIR-V share it)."""
        base, qualifier = {}, {}
        source = self.docs.get('source/manifest.json') or {'draws': []}
        shader_of, material_shader = {}, {}  # source draw, material -> `HGRP/<Shader>` of its frame.bin programs
        if self.frame:
            h, t, strings = self.frame
            first = {}
            for k, d in enumerate(t['draws']):
                for f in ('vs_program', 'ps_program'):
                    if d[f] == pf.NONE: continue
                    first.setdefault(d[f], k)
                    if 0 <= d['source_draw'] < len(source['draws']):
                        shader = (text(strings, t['programs'][d[f]]['name']) or '').rsplit('/', 1)[0]
                        shader_of.setdefault(d['source_draw'], shader); material_shader.setdefault(source['draws'][d['source_draw']].get('material'), shader)
            for i, p in enumerate(t['programs']):
                key = (self.blob_sha[p['spirv_blob']], p['stage'])
                if key in base: continue
                base[key] = program_base(text(strings, p['name']) or 'program', p['stage'])
                qualifier[key] = self.frame_material(first[i])[0] if i in first else 'unused'
        for doc in ('programs/manifest.json', 'programs/manifest-ssaa1.json'):
            for p in (self.docs.get(doc) or {}).get('programs') or []:
                key, stage = (p.get('source_sha256'), p.get('stage')), p.get('stage')
                # A program neither a draw stage nor frame.bin names is left out (link) and takes no id.
                if key in base or key not in self.drawn: continue
                rows = [r for r in p.get('references') or [] if isinstance(r, dict)]
                shader = next((r for r in rows if r.get('shader')), None)
                draws = [r for r in rows if isinstance(r.get('draw'), int)]
                draw = next((r for r in draws if r.get('declared_source')), draws[0] if draws else None)
                spv = next((r['source_file'] for r in rows if isinstance(r.get('source_file'), str) and '/' in r['source_file']), None)
                if shader:
                    base[key] = program_base(shader['shader']+'/'+str(shader.get('pass')), stage); qualifier[key] = san(shader.get('material'))
                elif draw and '/' in str(draw.get('pass')):
                    # A fullscreen program: `<Shader>/<pass>/<entry>`.
                    base[key] = program_base(draw['pass'], stage); qualifier[key] = san(draw['pass'])
                elif draw and 0 <= draw['draw'] < len(source['draws']):
                    # A source draw's program in one Unity pass: the draw's shader and, to qualify it, its material (R2).
                    d = source['draws'][draw['draw']]
                    # declared_source: .../<Shader>/<file>.spv
                    declared = str(draw.get('declared_source') or '').split('/')
                    shader = declared[-2] if len(declared) > 1 else shader_of.get(draw['draw'], '')
                    base[key] = program_base('%s/%s' % (shader, draw.get('pass') or d.get('pass_name')), stage)
                    qualifier[key] = san(d.get('material'))
                elif spv:
                    # `<Material>/<Unity pass>-<n>.spv`
                    material, _, file = spv.partition('/')
                    base[key] = program_base('%s/%s' % (material_shader.get(material, ''), re.sub(r'-\d+\.spv$|\.spv$', '', file)), stage)
                    qualifier[key] = san(material)
                else:
                    base[key] = program_base('program', stage); qualifier[key] = 'unmapped'
        return self.settle({k: [base[k], base[k]+'.'+qualifier[k]] for k in base}, 'program id', count=lambda name, n: '%s-%d' % (name, n))

    def stages(self, value):
        """Each dict with a source_spirv_sha256 under value: the stages of draws and graph geometry."""
        if isinstance(value, dict):
            if 'source_spirv_sha256' in value: yield value
            for v in value.values(): yield from self.stages(v)
        elif isinstance(value, list):
            for v in value: yield from self.stages(v)

    def frame_users(self, add):
        h, t, strings = self.frame
        uses = collections.defaultdict(list)
        pid = {i: self.program_ids[(self.blob_sha[p['spirv_blob']], p['stage'])] for i, p in enumerate(t['programs'])}
        for i, p in enumerate(t['programs']): uses[p['spirv_blob']].append(['vulkan/shaders/%s.spv' % pid[i]])
        for a in t['dynamic_addresses']:
            if a['default_blob'] == pf.NONE: continue
            name = san(text(strings, a['name']) or 'set%d-b%d' % (a['set'], a['binding']))
            if a['draw_kind'] in (DRAW['source'], DRAW['auxiliary']) and a['draw_index'] < len(t['draws']):
                material, found = self.frame_material(a['draw_index'])
            else: material, found = san(text(strings, t['passes'][a['pass']]['name']) if a['pass'] < len(t['passes']) else 'pass%d' % a['pass']), False
            folder = 'vulkan/materials/' if found else 'vulkan/passes/'
            uses[a['default_blob']].append([folder+'%s/%s.bin' % (material, name), folder+'%s/%s.%s.bin' % (material, san(text(strings, a['mesh'])), name)])
        for x in t['textures']:
            if x['blob'] != pf.NONE: uses[x['blob']].append(['vulkan/textures/%s.tex' % san(text(strings, x['name']))])
        kinds = {v: k for k, v in KIND.items()}
        for a in t['actors']:
            kind = kinds.get(a['kind']); name = san(text(strings, a['name']))
            for f in ('blob', 'aux_blob', 'oracle_blob'):
                if a[f] == pf.NONE: continue
                if kind == 'clip' and f == 'aux_blob': n = 'vulkan/actor/clip/%s.wrap' % name
                elif kind == 'clip' and f == 'oracle_blob': n = 'vulkan/actor/clip/%s.oracle' % name
                elif kind == 'mesh' and f == 'aux_blob': n = 'vulkan/actor/mesh/%s.visibility' % name
                elif kind == 'mesh' and f == 'oracle_blob': n = 'vulkan/actor/mesh/%s.appearances' % name
                elif kind == 'vowel': n = 'vulkan/actor/vowel/%s.bin' % (VOWELS[a['index']] if a['index'] < len(VOWELS) else 'vowel%d' % a['index'])
                elif kind == 'sole': n = 'vulkan/actor/sole/%s.bin' % (SOLES[a['index']] if a['index'] < len(SOLES) else 'sole%d' % a['index'])
                else: n = 'vulkan/actor/%s/%s.%s.bin' % (kind, name, f)
                uses[a[f]].append([n])
        for k, d in enumerate(t['draws']):
            if d['index_blob'] != pf.NONE: uses[d['index_blob']].append(['vulkan/meshes/%s/indices.bin' % san(text(strings, d['mesh']))])
        for p in t['producers']:
            if p['blob'] != pf.NONE: uses[p['blob']].append(['vulkan/producers/%s.bin' % san(text(strings, p['name']))])
        self.frame_targets = {}
        for i, b in enumerate(t['blobs']):
            name = text(strings, b['file'])
            target = name if name in self.data and not DROPPED.fullmatch(name) else (self.by_content.get(self.blob_sha[i]) or [None])[0]
            require(target is not None, '%s: vulkan/frame.bin blob %s names no entry' % (self.path.name, name))
            self.frame_targets[name] = target
            for names in uses.get(i) or [None]: add(FRAME, target, names)

    # -- names

    def settle(self, candidates, what, fixed=(), count=counted):
        """{key: name}: each key takes its first candidate no other key also takes (case-folded), else its next; when its
        candidates run out it takes a counter suffix, which is reported. Keys in `fixed` keep their one name."""
        pos = {k: 0 for k in candidates}
        while True:
            by = collections.defaultdict(list)
            for k in candidates: by[candidates[k][pos[k]].casefold()].append(k)
            moved = False
            for ks in by.values():
                if len(ks) < 2: continue
                for k in ks:
                    if k not in fixed and pos[k]+1 < len(candidates[k]): pos[k] += 1; moved = True
            if not moved: break
        names = {k: candidates[k][pos[k]] for k in candidates}
        by = collections.defaultdict(list)
        for k in candidates: by[names[k].casefold()].append(k)
        taken = set(by)
        for ks in by.values():
            if len(ks) < 2: continue
            ks.sort(key=lambda k: k not in fixed)
            for k in ks[1:]:
                n = 2
                while count(names[k], n).casefold() in taken: n += 1
                old = names[k]; names[k] = count(old, n); taken.add(names[k].casefold())
                self.report['counters'].append('%s %s: %s (%s)' % (what, old, names[k], ', '.join(c for c in candidates[k][1:]) or 'no qualifier'))
                print('counter: %s %s -> %s' % (self.path.name, old, names[k]), file=sys.stderr)
        return names

    def name_entries(self):
        """{kept entry: v2 name}; entries holding the same shareable payload get one name."""
        users = self.users()
        group = {}
        for n in self.kept:
            group[n] = ('content', self.content[n]) if HASHED.fullmatch(n) or SHARED.fullmatch(n) else ('name', n)
        by_group = collections.defaultdict(list)
        for u in sorted(users, key=lambda u: u.order): by_group[group[u.target]].append(u)
        candidates, fixed, members = {}, set(), collections.defaultdict(list)
        for n in self.kept: members[group[n]].append(n)
        for g, ns in members.items():
            hashed = [n for n in ns if HASHED.fullmatch(n)]
            if not hashed and len(ns) == 1:
                candidates[g] = [ns[0]]; fixed.add(g); continue
            us = by_group.get(g, [])
            first = next((u for u in us if u.names or not HASHED.fullmatch(u.target)), None)
            require(first is not None, '%s: nothing names %s (%d users)' % (self.path.name, ', '.join(sorted(ns)), len(us)))
            candidates[g] = first.names if first.names and HASHED.fullmatch(first.target) else [first.target]
            if not hashed: fixed.add(g)
        names = self.settle(candidates, 'entry', fixed)
        return {n: names[group[n]] for n in self.kept}

    # -- output

    def rewrite(self, doc, names):
        """The v2 bytes of document doc, or its v1 bytes when nothing in it changes."""
        value = self.docs[doc]
        fmt = json_format(self.data[doc], value)
        changed = False
        for path, row in list(refs(value)):
            target = self.links.get((doc, path))
            if target is None: continue
            new = names[target]
            if row['file'] != new: row['file'] = new; changed = True
            for key in ('sha256', 'byte_count'):
                if key in row:
                    del row[key]; changed = True; self.report['removed_keys']['%s (file reference)' % key] += 1
        for d, path in self.external:
            if d != doc: continue
            parent = value
            for p in path[:-1]: parent = parent[p]
            parent[path[-1]] = {('path' if k == 'file' else k): v for k, v in parent[path[-1]].items()}; changed = True
        if doc == 'bundle.json' and 'files' in value:
            del value['files']; changed = True; self.report['removed_keys']['files'] += 1
        # Later list items first, so earlier indices stay valid; a list left empty goes with them.
        for path in sorted((p for d, p in self.cut if d == doc), key=lambda p: [(isinstance(x, str), x) for x in p], reverse=True):
            parent = value
            for p in path[:-1]: parent = parent[p]
            del parent[path[-1]]; changed = True
            if isinstance(parent, list) and not parent:
                grand = value
                for p in path[:-2]: grand = grand[p]
                del grand[path[-2]]
        changed |= self.rekey(value, doc, names, ())
        changed |= self.strip(value)
        if not changed: return self.data[doc]
        kw, tail, exact = fmt
        if not exact: self.report['json_layout_changed'].append(doc)
        return (json.dumps(value, **kw)+tail).encode()

    def rekey(self, value, doc, names, path):
        """In place of each source_spirv_sha256 (and a programs manifest row's source_sha256) `program`, the id of that stage's
        program, or, for a list of SPIR-V digests (an EFMI pass table row's vertex and fragment SPIR-V), `programs`, their ids; in
        place of each indices_sha256 `indices`, the entry name of that index block. True when one changed."""
        changed = False
        if isinstance(value, dict) and path and path[-1] == 'sampler_overrides':
            out = {}
            for k, v in value.items():
                m = SAMPLER_KEY.fullmatch(k)
                if not m: out[k] = v; continue
                program = self.program_ids.get((m['sha'], int(m['stage'])))
                # A key no program of the package has is never looked up: it goes.
                if program is None: self.report['removed_keys']['sampler_overrides key without a program'] += 1; continue
                out['%s%s:%s:%s' % (m['draw'] or '', m['stage'], program, m['slot'])] = v
                self.report['replaced_keys']['sampler_overrides key'] += 1
            changed = out != value
            value.clear(); value.update(out)
            return changed
        if isinstance(value, dict):
            for k in value: changed |= self.rekey(value[k], doc, names, path+(k,))
            keys = dict(source_spirv_sha256='program', indices_sha256='indices')
            if PROGRAM_MANIFEST.fullmatch(doc) and len(path) == 2 and path[0] == 'programs': keys['source_sha256'] = 'program'
            if isinstance(value.get('source_spirv_sha256'), list): keys['source_spirv_sha256'] = 'programs'
            if not keys.keys() & value.keys(): return changed
            out = {}
            for k, v in value.items():
                if k not in keys: out[k] = v; continue
                where = '%s: %s %s' % (self.path.name, doc, '.'.join(map(str, path+(k,))))
                require(keys[k] not in value, '%s: the row has %s already' % (where, keys[k]))
                if keys[k] == 'program':
                    out['program'] = self.program_ids.get((v, value.get('stage')))
                    require(out['program'] is not None, '%s names no program: %s' % (where, v))
                elif keys[k] == 'programs':
                    ids = {s: sorted({p for (d, _), p in self.program_ids.items() if d == s}) for s in v}
                    require(all(len(i) == 1 for i in ids.values()), '%s names no one program for each of %s' % (where, v))
                    out['programs'] = [ids[s][0] for s in v]
                else:
                    block = self.by_content.get(v)
                    require(block, '%s names no index block: %s' % (where, v))
                    out['indices'] = names[block[0]]
                self.report['replaced_keys'][k] += 1
            value.clear(); value.update(out); changed = True
        elif isinstance(value, list):
            for i, v in enumerate(value): changed |= self.rekey(v, doc, names, path+(i,))
        return changed

    def strip(self, value):
        """Removes every key naming sha256; True when one went."""
        changed = False
        if isinstance(value, dict):
            for k in list(value):
                if 'sha256' in k: del value[k]; changed = True; self.report['removed_keys'][k] += 1
                else: changed |= self.strip(value[k])
        elif isinstance(value, list):
            for v in value: changed |= self.strip(v)
        return changed

    def convert(self):
        """{v2 entry name: bytes}."""
        self.link()
        self.read_frame()
        self.program_ids = self.program_names()
        names = self.name_entries()
        out = {}
        for n in self.kept:
            new = names[n]
            if new in out: continue
            if n.endswith('.json') and n in self.docs: out[new] = self.rewrite(n, names)
            elif n == 'vulkan/frame.bin':
                out[new], before, after = frame_v6(self.data[n], {old: names[t] for old, t in self.frame_targets.items()},
                                                   self.docs['character.json']['version'])
                self.report.update(frame_strings_bytes=[before, after])
            else: out[new] = self.data[n]
        self.report.update(entries=len(out), hashed_v1=sum(1 for n in self.data if HASHED.fullmatch(n)), shared=len(self.kept)-len(out),
                           bytes_v1=sum(len(b) for b in self.data.values()), bytes_v2=sum(len(b) for b in out.values()),
                           longest=max(out, key=len), renamed={n: names[n] for n in self.kept if names[n] != n})
        return out


def convert(path, out_dir):
    """Writes the v2 package of the v1 package at path into out_dir; returns (v2 path, report)."""
    c = Conversion(path)
    entries = c.convert()
    definition = json.loads(entries['character.json'])
    target = Path(out_dir)/('%s-%s%s' % (definition['id'], definition['version'], EXTENSION))
    partial = target.with_name(target.name+'.partial')
    container.write(partial, entries)
    partial.replace(target)
    return target, c.report


def inputs(paths):
    for p in map(Path, paths):
        if p.is_dir() and not (p/'character.json').is_file(): yield from sorted(p.rglob('*'+V1_EXTENSION))
        else: yield p


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='command', required=True)
    c = sub.add_parser('convert', help='convert v1 packages (files, package trees, or other folders searched for *%s)' % V1_EXTENSION)
    c.add_argument('packages', nargs='+'); c.add_argument('--out', required=True)
    a = ap.parse_args(argv)
    Path(a.out).mkdir(parents=True, exist_ok=True)
    for p in inputs(a.packages):
        target, report = convert(p, a.out)
        summary = {k: v for k, v in report.items() if k != 'renamed'}
        for k in ('removed_keys', 'replaced_keys', 'dropped_refs'): summary[k] = dict(report[k])
        print(json.dumps(dict(summary, output=str(target)), ensure_ascii=False), flush=True)
    return 0


if __name__ == '__main__':
    sys.exit(main())
