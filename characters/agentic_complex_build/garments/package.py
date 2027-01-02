"""What the tool reads of an unpacked character package: meshes as drawn, their levels, bones by their place in a human."""
import json
import numpy as np


class Mesh:
    """One level of a mesh: points, weights and joints of its vertices, faces of all its draws, the number of the condition
    each face is drawn under and of its material's name. segments: {file of indices: [(first index, how many, number of a
    condition)]}; named: {file of indices: number of a name}, 0 for the others."""
    def __init__(self, root, entry, indices, segments, named):
        channel = {a['source_channel']: a['file'] for a in entry['attributes']}; read = lambda file, kind, width:np.frombuffer((root/file).read_bytes(), kind).reshape(-1, width)
        self.points, self.weights = read(channel[0], '<f4', 3).astype(float), read(channel[12], '<f4', 4).astype(float)
        self.joints = read(channel[13], '<u4', 4).astype(int)
        blocks = {file: read(file, f'<u{size}', 3).astype(int) for file, size in indices}; whens = {file: np.zeros(len(faces), int) for file, faces in blocks.items()}
        for file in blocks:
            for first, count, number in segments.get(file, ()):whens[file][first//3:(first+count)//3] = number
        self.faces, self.when = np.concatenate(list(blocks.values())), np.concatenate(list(whens.values()))
        self.named = np.concatenate([np.full(len(faces), named.get(file, 0)) for file, faces in blocks.items()])


class Package:
    """root: a directory, or a path that reads as one. imported: it is made from a user's model; names: {(mesh, file of indices):
    what the model's author named the material}, which a model with a look of its own has in its draws."""
    def __init__(self, root, appearance, imported=False, names=None):
        self.root, self.imported = root, imported; read = lambda name:json.loads((self.root/name).read_bytes())
        self.manifest = read('source/manifest.json')
        # Such a model's palette names its bones by the rig's ids, and all its meshes lie in the axes of the rig, where y is up.
        self.plain = (self.root/'plain/programs.json').is_file(); self.up = 1 if self.plain else 2
        rig = {n['source_id']: n['path'].split('/', 1)[1] for n in read('actor/rig.json')['nodes']} if self.plain else {}
        self.names = names or ({(d['mesh'], d['indices']['file']): d['material'] for d in self.manifest['draws']} if self.plain else {})
        self.authored = ['', *dict.fromkeys(self.names.values())]
        slots = {path.split('/', 1)[1]: slot for slot, path in read('animation/humanoid.json')['bones'].items()}
        self.paths, self.slots, self.binds, self.materials = {}, {}, {}, {}
        drawn = {d['mesh'] for d in self.manifest['draws']}
        for mesh in read('animation/palette-contract.json')['meshes']:
            name = mesh['mesh']
            if name not in drawn or mesh.get('visible_with_clips') or appearance not in mesh.get('appearances', [appearance]):continue
            if not self.plain and not all('path' in bone for bone in mesh['bones']):continue
            self.paths[name] = paths = [rig[bone['source_transform_id']] if self.plain else bone['path'] for bone in mesh['bones']]
            self.slots[name] = np.array([self.slot(path, slots) for path in paths])
            self.binds[name] = np.array([bone['bindpose_row_major'] for bone in mesh['bones']], float).reshape(-1, 4, 4)
            self.materials[name] = ' '.join(d['material'] for d in self.manifest['draws'] if d['mesh'] == name)
        self.bones = {slot: path for path, slot in slots.items()}; self.loaded = {}
        switches = self.root/'interaction/mod-settings.json'; table = json.loads(switches.read_bytes())['appearances'].get(appearance) if switches.is_file() else None
        table = table or {'settings': [], 'segments': []}
        self.values = {s['id']: [v['value'] for v in s['values']] for s in table['settings']}; self.state = {s['id']: s['default'] for s in table['settings']}; self.titles = {s['id']: s.get('name', '') for s in table['settings']}
        self.conditions, self.segments = [{}], {}
        for s in table['segments']:
            if s['visible_when'] not in self.conditions:self.conditions.append(s['visible_when'])
            self.segments.setdefault(s['mesh'], {}).setdefault(s['indices'], []).append((s['first'], s['count'], self.conditions.index(s['visible_when'])))

    @staticmethod
    def slot(path, slots):
        """The human bone a bone is, or hangs on; '' above them all."""
        while path and path not in slots:path = path.rpartition('/')[0]
        return slots.get(path, '')

    def levels(self, mesh):
        return [1]+sorted(e['level'] for e in self.manifest.get('lower_meshes', []) if e['mesh'] == mesh)

    def load(self, mesh, level=1):
        if (mesh, level) not in self.loaded:
            if level == 1:
                draws = [d for d in self.manifest['draws'] if d['mesh'] == mesh]
                entry, indices = draws[0], [(d['indices']['file'], d['index_component_bytes']) for d in draws]
            else:
                entry = next(e for e in self.manifest['lower_meshes'] if e['mesh'] == mesh and e['level'] == level)
                indices = [(i['file'], 2) for i in entry['indices']]
            named = {file: self.authored.index(self.names[mesh, file]) for file, _ in indices if (mesh, file) in self.names}
            self.loaded[mesh, level] = Mesh(self.root, entry, indices, self.segments.get(mesh, {}), named)
        return self.loaded[mesh, level]

    def into(self, mesh, frame):
        """The matrix from the space of a mesh to the space of the mesh frame, by a bone both have or through meshes
        between them, None where nothing joins them."""
        if self.plain:return np.eye(4)
        found, new = {frame: np.eye(4)}, [frame]
        for near in new:
            if near == mesh:return found[mesh]
            for other in self.paths:
                bone = None if other in found else next((path for path in self.paths[other] if path in self.paths[near]), None)
                if bone is None:continue
                step = np.linalg.inv(self.binds[near][self.paths[near].index(bone)])@self.binds[other][self.paths[other].index(bone)]
                found[other] = found[near]@step; new.append(other)
        return None

    def frame(self, parts, base):
        """The mesh whose bones the particles over these parts follow: base, or for an imported model, whose largest palette may
        be that of its hair, the one in the same space that has the most of what moves the parts."""
        if not self.imported:return base
        held = {}
        for part in parts:
            data = self.load(part.mesh); share = np.bincount(data.joints[part.vertices].ravel(), data.weights[part.vertices].ravel(), len(self.paths[part.mesh]))
            for path, weight in zip(self.paths[part.mesh], share):held[path] = held.get(path, 0)+weight
        near = [mesh for mesh in self.paths if (matrix := self.into(mesh, base)) is not None and np.allclose(matrix, np.eye(4), atol=1e-4)]
        return max([base, *near], key=lambda mesh:round(sum(held.get(path, 0) for path in set(self.paths[mesh])), 3))

    def joint(self, slot, frame):
        """The rest place of a human bone in the space of the mesh frame: its own, or where no mesh has it the middle of
        the bones that hang straight on it. None where there are none."""
        found = {}
        for mesh, paths in self.paths.items():
            matrix = self.into(mesh, frame)
            for k in np.flatnonzero(self.slots[mesh] == slot) if matrix is not None else ():found[paths[k]] = (matrix@np.linalg.inv(self.binds[mesh][k]))[:3, 3]
        top = min((path.count('/') for path in found), default=0)
        return np.median([at for path, at in found.items() if path.count('/') == top], 0) if found else None


def move(matrix, points):return points@matrix[:3, :3].T+matrix[:3, 3]
