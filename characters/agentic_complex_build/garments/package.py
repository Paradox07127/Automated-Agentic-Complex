"""What the tool reads of an unpacked character package: meshes as drawn, their levels, bones by their place in a human."""
import json
from pathlib import Path
import numpy as np


class Mesh:
    """One level of a mesh: points, weights and joints of its vertices, faces of all its draws, the number of the condition
    each face is drawn under. segments: {file of indices: [(first index, how many, number of a condition)]}."""
    def __init__(self, root, entry, indices, segments):
        channel = {a['source_channel']: a['file'] for a in entry['attributes']}
        self.points = np.fromfile(root/channel[0], '<f4').reshape(-1, 3).astype(float)
        self.weights = np.fromfile(root/channel[12], '<f4').reshape(-1, 4).astype(float)
        self.joints = np.fromfile(root/channel[13], '<u4').reshape(-1, 4).astype(int)
        blocks = {file: np.fromfile(root/file, f'<u{size}').reshape(-1, 3).astype(int) for file, size in indices}; whens = {file: np.zeros(len(faces), int) for file, faces in blocks.items()}
        for file in blocks:
            for first, count, number in segments.get(file, ()):whens[file][first//3:(first+count)//3] = number
        self.faces, self.when = np.concatenate(list(blocks.values())), np.concatenate(list(whens.values()))


class Package:
    def __init__(self, root, appearance):
        self.root = Path(root); read = lambda name:json.loads((self.root/name).read_bytes())
        self.manifest = read('source/manifest.json')
        slots = {path.split('/', 1)[1]: slot for slot, path in read('animation/humanoid.json')['bones'].items()}
        self.paths, self.slots, self.binds, self.materials = {}, {}, {}, {}
        drawn = {d['mesh'] for d in self.manifest['draws']}
        for mesh in read('animation/palette-contract.json')['meshes']:
            name = mesh['mesh']
            if name not in drawn or mesh.get('visible_with_clips') or appearance not in mesh.get('appearances', [appearance]):continue
            if not all('path' in bone for bone in mesh['bones']):continue
            self.paths[name] = paths = [bone['path'] for bone in mesh['bones']]
            self.slots[name] = np.array([self.slot(path, slots) for path in paths])
            self.binds[name] = np.array([bone['bindpose_row_major'] for bone in mesh['bones']], float).reshape(-1, 4, 4)
            self.materials[name] = ' '.join(d['material'] for d in self.manifest['draws'] if d['mesh'] == name)
        self.bones = {slot: path for path, slot in slots.items()}; self.loaded = {}
        switches = self.root/'interaction/mod-settings.json'; table = json.loads(switches.read_bytes())['appearances'].get(appearance) if switches.is_file() else None
        table = table or {'settings': [], 'segments': []}
        self.values = {s['id']: [v['value'] for v in s['values']] for s in table['settings']}; self.state = {s['id']: s['default'] for s in table['settings']}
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
            self.loaded[mesh, level] = Mesh(self.root, entry, indices, self.segments.get(mesh, {}))
        return self.loaded[mesh, level]

    def into(self, mesh, frame):
        """The matrix from the space of a mesh to the space of the mesh frame, by a bone both have or through meshes
        between them, None where nothing joins them."""
        found, new = {frame: np.eye(4)}, [frame]
        for near in new:
            if near == mesh:return found[mesh]
            for other in self.paths:
                bone = None if other in found else next((path for path in self.paths[other] if path in self.paths[near]), None)
                if bone is None:continue
                step = np.linalg.inv(self.binds[near][self.paths[near].index(bone)])@self.binds[other][self.paths[other].index(bone)]
                found[other] = found[near]@step; new.append(other)
        return None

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
