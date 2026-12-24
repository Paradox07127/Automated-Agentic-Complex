#!/usr/bin/env python3
"""Packs a built character package tree into its package file (docs/architecture/characters.en.md).

  python3 -I characters/packaging/pack_v2.py convert <package tree>... --out <dir>

A package tree is a directory holding character.json laid out as the package, such as a chain build out. Its payloads under HASHED are
named by their sha256 and its programs go by the sha256 of their SPIR-V: the package names each payload after what it holds, stores equal
ones once and names each program after its shader, pass and stage.
"""
import argparse
import collections
import hashlib
import json
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import container  # noqa: E402
from container import CHANNELS, segment  # noqa: E402
import package_format as pf  # noqa: E402
from package_format import text  # noqa: E402

EXTENSION = '.acchar'
HASHED = re.compile(r'(source/Files|vulkan/blobs|programs/artifacts)/[^/]+')
# Payloads besides the hash-named ones that a reference may share with another.
SHARED = re.compile(r'(interaction/entities/[^/]+/)?actor/clips/[^/]+\.keys|lighting/environment/cube\.bc6h')
# Files of a build chain output that are not the package's: its receipt and scratch.
CHAIN_ONLY = re.compile(r'chain-receipt\.json|_chain/.*')
# What names programs by the sha256 of their SPIR-V: a stage's or a program row's `program`, the `programs` of an EFMI pass table row and a
# frame graph's sampler override key, [draw:<n>:]<stage>:<program>:<set>:<binding>.
PROGRAM = re.compile(r'"programs?":\s*(?:"[0-9a-f]{64}"|\[\s*"[0-9a-f]{64}"[^\]]*\])|\d:[0-9a-f]{64}:\d+:\d+"')
SHA = re.compile(r'[0-9a-f]{64}')
STRING = re.compile(r'(?<=")[^"\\\n]+(?=")')
ACTOR_SCHEMA = 'metal-actor-source-export-v1'
STAGES = {0: 'vs', 1: 'ps'}
SOLES = ['l_heel', 'l_toe', 'r_heel', 'r_toe']
VOWELS = ['a', 'i', 'u', 'e', 'o']
KIND = pf.ENUMS['ActorKind']
DRAW = pf.ENUMS['DrawKind']
# The order in which users name a payload they share; frame.bin blob records come last.
SOURCE, GRAPH, PROGRAMS, ACTOR, OTHER, FRAME = range(6)


class ConvertError(ValueError):
    pass


def require(ok, message):
    if not ok: raise ConvertError(message)


def program_base(shader, stage):
    """`<Shader>.<Pass>.<vs|ps>` of a `HGRP/<Shader>/<Pass>` program name."""
    return segment(re.sub(r'^HGRP/', '', shader).strip('/').replace('/', '.'))+'.'+STAGES.get(stage, 'stage%s' % stage)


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


# String offset fields of the tables (windows_package.Package.debug); an appearance actor's first, parent and node are strings too.
STRING_FIELDS = ('name', 'phase', 'mesh', 'semantic_name', 'entry')


def frame_v6(data, names, version):
    """The frame.bin of data with blob records whose file is names[old file], the header's package_version the string
    `version`, and a strings table holding each string a field names once."""
    h, rows = pf.read_table(data)
    old, strings, at = rows['strings'], bytearray(b'\0'), {'': 0}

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
                r['file'] = put(names[text(old, r['file'])]); continue
            for f in STRING_FIELDS:
                if f in r: r[f] = move(r[f])
            if t == 'actors' and r['kind'] == KIND['appearance']:
                for f in ('first', 'parent', 'node'): r[f] = move(r[f])
    return pf.write_table(head, dict(rows, strings=strings))


class Conversion:
    """The packing of the package tree at path; version: the package version its frame.bin takes, that of its character.json by default."""
    def __init__(self, path, version=None):
        self.path = Path(path)
        files = {p.relative_to(self.path).as_posix(): p for p in sorted(self.path.rglob('*')) if p.is_file()}
        self.data = {n: p.read_bytes() for n, p in files.items() if not CHAIN_ONLY.fullmatch(n)}
        self.content = {n: hashlib.sha256(data).hexdigest() for n, data in self.data.items()}
        self.docs = {n: json.loads(data) for n, data in self.data.items() if n.endswith('.json')}
        self.version = version or self.docs['character.json']['version']

    def users(self):
        """[family, entry, names] of each reference to a payload, by family; names: its name and qualified names in ladder order, None
        where the reference cannot name a HASHED payload."""
        out = []

        def add(family, target, names): out.append([family, target, names])
        source = self.docs.get('source/manifest.json')
        buffers = []  # (prefix, buffer name, (mesh, material, pass), target, order index)
        if source:
            ordinal = collections.defaultdict(list)
            for d in source['draws']:
                mesh, material, pas = scope = segment(d['mesh']), segment(d.get('material')), segment(d.get('pass_name'))
                for rest, row in refs(d):
                    target = row['file']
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
                        add(SOURCE, target, ['source/cutouts/%s.%s.%s.tex' % (mesh, pas, material)])
                    else: add(SOURCE, target, None)
            for v in source.get('texture_variants') or []:
                add(SOURCE, v['file'], ['source/variants/%s.tex' % segment(v.get('id'))])
            if source.get('original_cube'):
                add(SOURCE, source['original_cube']['file'], self.texture('source/textures', source['original_cube']))
        for doc in sorted(d for d in self.docs if d.startswith('graph/')):
            self.graph_users(doc, add, buffers, out)
        programs = [d for d in ('programs/manifest.json', 'programs/manifest-ssaa1.json') if d in self.docs]
        programs += sorted(d for d in self.docs if d.startswith('programs/') and d not in programs)
        main = {}
        for doc in programs:
            for p in self.docs[doc].get('programs') or []:
                for artifact in ('library', 'msl', 'air', 'reflection'):
                    if artifact not in p: continue
                    target, suffix = p[artifact]['file'], 'metallib' if artifact == 'library' else artifact
                    if doc == 'programs/manifest.json': main[p['program'], artifact] = self.content[target]
                    elif main.get((p['program'], artifact), self.content[target]) != self.content[target]: suffix = 'ssaa1.'+suffix
                    add(PROGRAMS, target, ['programs/%s.%s' % (self.program_ids[p['program']], suffix)])
        actor = self.actor_order()
        for doc in actor:
            for _, row in refs(self.docs[doc]): add(ACTOR, row['file'], None)
        rest = [d for d in sorted(self.docs) if d != 'source/manifest.json' and not d.startswith(('graph/', 'programs/')) and d not in set(actor)]
        for doc in rest:
            for _, row in refs(self.docs[doc]): add(OTHER, row['file'], None)
        self.ladder(buffers, out)
        if self.frame: self.frame_users(add)
        return out

    def channel(self, folder, row):
        ch = CHANNELS.get(row.get('source_channel'), 'channel%s' % row.get('source_channel'))
        return ['%s/%s.bin' % (folder, ch), '%s/%s.loc%s.bin' % (folder, ch, row.get('location'))]

    def texture(self, folder, row):
        t = row.get('texture') or {}
        name = segment(t.get('name') or (row.get('names') or ['texture'])[0])
        return ['%s/%s.tex' % (folder, name), '%s/%s.%s.tex' % (folder, name, segment(t.get('rd_format_name'))),
                '%s/%s.%s.%sx%s.tex' % (folder, name, segment(t.get('rd_format_name')), t.get('width'), t.get('height'))]

    def buffer(self, row):
        return segment((row.get('names') or [None])[0] or 'set%s-b%s' % (row.get('set'), row.get('binding')))

    def graph_users(self, doc, add, buffers, out):
        g = self.docs[doc]; source = self.docs.get('source/manifest.json') or {'draws': []}
        for tx in g.get('textures') or []:
            if 'file' in tx['resource']: add(GRAPH, tx['resource']['file'], ['graph/textures/%s.tex' % segment(tx.get('id'))])
        ordinal = collections.defaultdict(list)
        for pi, p in enumerate(g.get('passes') or []):
            pid = segment(p.get('id') or 'pass%d' % pi)
            for row in p.get('geometry') or []:
                mesh = segment(row.get('mesh')); scope = mesh, segment(row.get('material')), pid
                for rest, r in refs(row):
                    target = r['file']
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
            for f in p.get('fullscreen') or []:
                for path, r in refs(f):
                    target = r['file']
                    if path[0] != 'resources' or len(path) != 2: add(GRAPH, target, None); continue
                    name = segment((r.get('names') or [None])[0] or (r.get('texture') or {}).get('name') or 's%sb%s' % (r.get('set', 0), r.get('binding', 0)))
                    add(GRAPH, target, ['graph/passes/%s/%s.bin' % (pid, name), 'graph/passes/%s/%s.s%sb%s.bin' % (pid, name, r.get('set', 0), r.get('binding', 0))])
        for o in (g.get('frame_inputs') or {}).get('overrides') or []:
            target = o['resource'].get('file')
            if target is None: continue
            di = o.get('draw_index'); d = source['draws'][di] if isinstance(di, int) and 0 <= di < len(source['draws']) else None
            scope = (segment(d['mesh']), segment(d.get('material')), segment(d.get('pass_name'))) if d else ('draw%s' % di,)*3
            buffers.append(('graph/inputs', self.buffer(o['resource']), scope, target, len(out))); add(GRAPH, target, None)

    def ladder(self, buffers, out):
        """Names each buffer user at the widest scope where every user of that buffer name has the same bytes."""
        def levels(prefix, scope, name):
            """[(what the level's users share, the name there)], the widest first."""
            mesh, material, pas = scope; inputs = prefix == 'graph/inputs'
            return [((), '%s/%s.bin' % (prefix if inputs else prefix+'/buffers', name)),
                    ((mesh,), '%s/%s/%s.bin' % (prefix if inputs else prefix+'/meshes', mesh, name)),
                    ((material,), '%s/materials/%s/%s.bin' % (prefix, material, name)),
                    ((material, pas), '%s/materials/%s/%s.%s.bin' % (prefix, material, pas, name)),
                    ((material, pas, mesh), '%s/materials/%s/%s.%s.%s.bin' % (prefix, material, pas, mesh, name))]
        same = collections.defaultdict(set)
        for prefix, name, scope, target, _ in buffers:
            for level, (key, _) in enumerate(levels(prefix, scope, name)): same[prefix, name, level, key].add(self.content[target])
        for prefix, name, scope, target, index in buffers:
            named = levels(prefix, scope, name)
            out[index][2] = [next((n for level, (key, n) in enumerate(named) if len(same[prefix, name, level, key]) == 1), named[0][1])]

    def actor_order(self):
        """Actor documents: each archive manifest, then the clips it lists in archive order."""
        out = []
        for doc in sorted(d for d in self.docs if isinstance(self.docs[d], dict) and self.docs[d].get('schema') == ACTOR_SCHEMA):
            out.append(doc)
            out += [c['file'] for c in self.docs[doc].get('clips') or [] if c['file'] not in out]
        return out

    def read_frame(self):
        self.frame = None
        if 'vulkan/frame.bin' not in self.data: return
        h, t = pf.read_table(self.data['vulkan/frame.bin'])
        self.frame = (h, t, t['strings'])
        # A blob record names its entry alone.
        self.blob_sha = []
        for b in t['blobs']:
            name = text(t['strings'], b['file'])
            require(name in self.data, '%s: vulkan/frame.bin blob %s names no entry' % (self.path.name, name))
            self.blob_sha.append(self.content[name])
        # Each draw's pass and, for an auxiliary draw, how many auxiliary draws of its pass come before it.
        self.draw_pass, self.aux_ordinal = {}, {}
        for p in t['passes']:
            nth = 0
            for k in range(p['first_draw'], p['first_draw']+p['draw_count']):
                self.draw_pass.setdefault(k, p)
                if t['draws'][k]['kind'] == DRAW['auxiliary']: self.aux_ordinal.setdefault(k, nth); nth += 1

    def frame_material(self, k):
        """The material qualifier of frame.bin draw k: its source draw's material, an auxiliary draw's graph geometry row,
        else its pass."""
        h, t, strings = self.frame
        source = self.docs.get('source/manifest.json') or {'draws': []}
        d = t['draws'][k]
        p = self.draw_pass.get(k)
        pas = text(strings, p['name']) if p else None
        if 0 <= d['source_draw'] < len(source['draws']): return segment(source['draws'][d['source_draw']].get('material')), True
        if d['kind'] == DRAW['auxiliary'] and pas is not None:
            nth = self.aux_ordinal[k]
            graph = self.docs.get('graph/frame-graph.json') or {}
            rows = next((q.get('geometry') or [] for q in graph.get('passes') or [] if q.get('id') == pas), [])
            mesh = text(strings, d['mesh'])
            if nth < len(rows) and rows[nth].get('mesh') == mesh and rows[nth].get('material'): return segment(rows[nth]['material']), True
        return segment(pas or 'draw%d' % k), False

    def program_names(self):
        """{SPIR-V sha256: program id}, one id per SPIR-V a program row or frame.bin names (`<Shader>.<Pass>.<vs|ps>`, qualified by its first material or fullscreen pass when two SPIR-V share it)."""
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
                key = self.blob_sha[p['spirv_blob']]
                if key in base: continue
                base[key] = program_base(text(strings, p['name']) or 'program', p['stage'])
                qualifier[key] = self.frame_material(first[i])[0] if i in first else 'unused'
        for doc in ('programs/manifest.json', 'programs/manifest-ssaa1.json'):
            for p in (self.docs.get(doc) or {}).get('programs') or []:
                key, stage = p['program'], p.get('stage')
                if key in base: continue
                rows = [r for r in p.get('references') or [] if isinstance(r, dict)]
                shader = next((r for r in rows if r.get('shader')), None)
                draws = [r for r in rows if isinstance(r.get('draw'), int)]
                draw = next((r for r in draws if r.get('declared_source')), draws[0] if draws else None)
                spv = next((r['source_file'] for r in rows if isinstance(r.get('source_file'), str) and '/' in r['source_file']), None)
                if shader:
                    base[key] = program_base(shader['shader']+'/'+str(shader.get('pass')), stage); qualifier[key] = segment(shader.get('material'))
                elif draw and '/' in str(draw.get('pass')):
                    # A fullscreen program: `<Shader>/<pass>/<entry>`.
                    base[key] = program_base(draw['pass'], stage); qualifier[key] = segment(draw['pass'])
                elif draw and 0 <= draw['draw'] < len(source['draws']):
                    # A source draw's program in one Unity pass: the draw's shader and, to qualify it, its material.
                    d = source['draws'][draw['draw']]
                    # declared_source: .../<Shader>/<file>.spv
                    declared = str(draw.get('declared_source') or '').split('/')
                    shader = declared[-2] if len(declared) > 1 else shader_of.get(draw['draw'], '')
                    base[key] = program_base('%s/%s' % (shader, draw.get('pass') or d.get('pass_name')), stage)
                    qualifier[key] = segment(d.get('material'))
                elif spv:
                    # `<Material>/<Unity pass>-<n>.spv`
                    material, _, file = spv.partition('/')
                    base[key] = program_base('%s/%s' % (material_shader.get(material, ''), re.sub(r'-\d+\.spv$|\.spv$', '', file)), stage)
                    qualifier[key] = segment(material)
                else:
                    base[key] = program_base('program', stage); qualifier[key] = 'unmapped'
        return self.settle({k: [base[k], base[k]+'.'+qualifier[k]] for k in base}, count=lambda name, n: '%s-%d' % (name, n))

    def frame_users(self, add):
        h, t, strings = self.frame
        uses = collections.defaultdict(list)
        pid = {i: self.program_ids[self.blob_sha[p['spirv_blob']]] for i, p in enumerate(t['programs'])}
        for i, p in enumerate(t['programs']): uses[p['spirv_blob']].append(['vulkan/shaders/%s.spv' % pid[i]])
        for a in t['dynamic_addresses']:
            if a['default_blob'] == pf.NONE: continue
            name = segment(text(strings, a['name']) or 'set%d-b%d' % (a['set'], a['binding']))
            if a['draw_kind'] in (DRAW['source'], DRAW['auxiliary']) and a['draw_index'] < len(t['draws']):
                material, found = self.frame_material(a['draw_index'])
            else: material, found = segment(text(strings, t['passes'][a['pass']]['name']) if a['pass'] < len(t['passes']) else 'pass%d' % a['pass']), False
            folder = 'vulkan/materials/' if found else 'vulkan/passes/'
            uses[a['default_blob']].append([folder+'%s/%s.bin' % (material, name), folder+'%s/%s.%s.bin' % (material, segment(text(strings, a['mesh'])), name)])
        for x in t['textures']:
            if x['blob'] != pf.NONE: uses[x['blob']].append(['vulkan/textures/%s.tex' % segment(text(strings, x['name']))])
        kinds = {v: k for k, v in KIND.items()}
        for a in t['actors']:
            kind = kinds.get(a['kind']); name = segment(text(strings, a['name']))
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
            if d['index_blob'] != pf.NONE: uses[d['index_blob']].append(['vulkan/meshes/%s/indices.bin' % segment(text(strings, d['mesh']))])
        for p in t['producers']:
            if p['blob'] != pf.NONE: uses[p['blob']].append(['vulkan/producers/%s.bin' % segment(text(strings, p['name']))])
        for i, b in enumerate(t['blobs']):
            for names in uses.get(i) or [None]: add(FRAME, text(strings, b['file']), names)

    def settle(self, candidates, fixed=(), count=counted):
        """{key: name}: each key takes its first candidate no other key also takes (case-folded), else its next; when its
        candidates run out it takes a counter suffix. Keys in `fixed` keep their one name."""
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
                print('counter: %s %s -> %s' % (self.path.name, old, names[k]), file=sys.stderr)
        return names

    def name_entries(self):
        """{entry of the tree: its name in the package}; entries holding the same shareable payload get one name."""
        group = {n: ('content', self.content[n]) if HASHED.fullmatch(n) or SHARED.fullmatch(n) else ('name', n) for n in self.data}
        users, members = collections.defaultdict(list), collections.defaultdict(list)
        for u in sorted(self.users(), key=lambda u: u[0]): users[group[u[1]]].append(u)
        for n in self.data: members[group[n]].append(n)
        candidates, fixed = {}, set()
        for g, ns in members.items():
            hashed = any(HASHED.fullmatch(n) for n in ns)
            if not hashed: fixed.add(g)
            if not hashed and len(ns) == 1: candidates[g] = ns; continue
            first = next(((target, names) for _, target, names in users[g] if names or not HASHED.fullmatch(target)), None)
            require(first, '%s: nothing names %s (%d users)' % (self.path.name, ', '.join(sorted(ns)), len(users[g])))
            candidates[g] = first[1] if HASHED.fullmatch(first[0]) else [first[0]]
        names = self.settle(candidates, fixed)
        return {n: names[group[n]] for n in self.data}

    def convert(self):
        """{entry name: bytes} of the package."""
        self.read_frame()
        self.program_ids = self.program_names()
        names = self.name_entries()

        def renamed(data):
            text = PROGRAM.sub(lambda m: SHA.sub(lambda p: self.program_ids[p[0]], m[0]), data.decode())
            return STRING.sub(lambda m: names.get(m[0], m[0]), text).encode()
        out = {names[n]: renamed(data) if n in self.docs else data for n, data in self.data.items()}
        if self.frame: out['vulkan/frame.bin'] = frame_v6(self.data['vulkan/frame.bin'], names, self.version)
        self.report = dict(package=self.path.name, entries=len(out), bytes=sum(len(b) for b in out.values()))
        return out


def convert(path, out_dir):
    """Writes the package of the package tree at path into out_dir; returns (its path, report)."""
    c = Conversion(path)
    entries = c.convert()
    definition = json.loads(entries['character.json'])
    target = Path(out_dir)/('%s-%s%s' % (definition['id'], definition['version'], EXTENSION))
    partial = target.with_name(target.name+'.partial')
    container.write(partial, entries)
    partial.replace(target)
    return target, c.report


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='command', required=True)
    c = sub.add_parser('convert', help='convert package trees')
    c.add_argument('packages', nargs='+'); c.add_argument('--out', required=True)
    a = ap.parse_args(argv)
    Path(a.out).mkdir(parents=True, exist_ok=True)
    for p in a.packages:
        target, report = convert(p, a.out)
        print(json.dumps(dict(report, output=str(target)), ensure_ascii=False), flush=True)
    return 0


if __name__ == '__main__':
    sys.exit(main())
