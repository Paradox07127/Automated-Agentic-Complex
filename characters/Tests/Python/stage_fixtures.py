"""A small MMD stage written here: a PMX file of flat boxes and quads and its PNG pictures. Run with a folder to write one there."""
from pathlib import Path
import struct
import sys
import zlib

import numpy as np


def png(pixels):
    """An RGBA PNG of (height, width, 4) uint8 pixels."""
    h, w = pixels.shape[:2]; rows = np.concatenate([np.zeros((h, 1), np.uint8), pixels.reshape(h, -1)], 1).tobytes()
    def chunk(kind, data):return struct.pack('>I', len(data))+kind+data+struct.pack('>I', zlib.crc32(kind+data))
    return b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR', struct.pack('>2I5B', w, h, 8, 6, 0, 0, 0))+chunk(b'IDAT', zlib.compress(rows))+chunk(b'IEND', b'')


def text(s):data = s.encode('utf-16-le'); return struct.pack('<i', len(data))+data


def quad(corner, u, v, tiles=(1, 1), cuts=1):
    """(position and uv rows, triangles) of a parallelogram in `cuts` x `cuts` pieces, seen from where u then v turn clockwise."""
    k = np.arange(cuts+1)/cuts; a, b = (x.ravel() for x in np.meshgrid(k, k)); at = np.asarray(corner, float)+a[:, None]*np.asarray(u, float)+b[:, None]*np.asarray(v, float)
    first = (np.arange(cuts)+np.arange(cuts)[:, None]*(cuts+1)).ravel()[:, None]; n = cuts+1
    return np.c_[at, a*tiles[0], (1-b)*tiles[1]], np.concatenate([first+[0, n, n+1], first+[0, n+1, 1]])


def box(low, high):
    """A box of quads whose fronts look outward."""
    (x, y, z), (X, Y, Z) = low, high; w, h, d = X-x, Y-y, Z-z
    return [quad(low, (w, 0, 0), (0, h, 0)), quad((X, y, Z), (-w, 0, 0), (0, h, 0)), quad((X, y, z), (0, 0, d), (0, h, 0)), quad((x, y, Z), (0, 0, -d), (0, h, 0)), quad((x, Y, z), (w, 0, 0), (0, 0, d))]


def pmx(materials, textures):
    """materials: [(name, its quads, diffuse RGBA, ambient RGB, texture number or -1, two-sided)]."""
    vertices, triangles, rows, count = [], [], b'', 0
    for name, quads, diffuse, ambient, texture, both in materials:
        corners = 0
        for v, t in quads:vertices.append(v); triangles.append(t+count); count += len(v); corners += t.size
        rows += text(name)+text('')+struct.pack('<4f3ff3fB4ff', *diffuse, 0, 0, 0, 5, *ambient, int(both), 0, 0, 0, 1, 1)+struct.pack('<2b', texture, -1)+b'\0\1\0'+text('')+struct.pack('<i', corners)
    v = np.concatenate(vertices); row = np.zeros(len(v), [('v', '<f4', 8), ('kind', 'u1'), ('bone', 'i1'), ('edge', '<f4')]); row['v'][:, :3] = v[:, :3]; row['v'][:, 4] = 1; row['v'][:, 6:] = v[:, 3:]
    out = b'PMX '+struct.pack('<f9B', 2., 8, 0, 0, 4, 1, 1, 1, 1, 1)+text('舞台')+text('')*3+struct.pack('<i', len(v))+row.tobytes()
    t = np.concatenate(triangles).astype('<i4'); out += struct.pack('<i', t.size)+t.tobytes()+struct.pack('<i', len(textures))+b''.join(map(text, textures))
    out += struct.pack('<i', len(materials))+rows+struct.pack('<i', 1)+text('センター')+text('')+struct.pack('<3fbiH3f', 0, 0, 0, -1, 0, 0x1a, 0, 1, 0)
    return out+struct.pack('<4i', 0, 0, 0, 0)


def grid(light, dark, cells=8, side=256):
    k = np.arange(side)*cells//side; odd = (k+k[:, None]) % 2 == 1; line = (np.arange(side) % (side//cells)) < 2
    out = np.where(odd[..., None], np.uint8((*light, 255)), np.uint8((*dark, 255))); out[line], out[:, line] = (40, 40, 40, 255), (40, 40, 40, 255); return out.astype(np.uint8)


def leaves(side=256):
    """Green discs on nothing."""
    k = (np.arange(side) % 64)-31.5; inside = k**2+k[:, None]**2 < 26**2
    return np.where(inside[..., None], np.uint8((70, 160, 60, 255)), np.uint8((70, 160, 60, 0))).astype(np.uint8)


WHITE = (1, 1, 1, 1), (.4, .4, .4)


def write_stage(folder, cuts=1, pillar=((-9, 0, -7), (-6, 22, -4))):
    """A floor with a grid, a back and a side wall, a pillar, a pane of blue glass and a cut-out hedge; the MMD file faces -z."""
    materials = [('床', [quad((-60, 0, -40), (120, 0, 0), (0, 0, 100), (12, 10), cuts)], *WHITE, 0, False),
                 ('壁', [quad((-60, 0, 60), (120, 0, 0), (0, 40, 0), (12, 4), cuts), quad((-60, 0, -40), (0, 0, 100), (0, 40, 0), (10, 4), cuts)], *WHITE, 1, False),
                 ('ガラス', [quad((6, 0, -8), (8, 0, 0), (0, 20, 0))], (.3, .6, 1, .4), (.2, .4, .6), -1, True),
                 ('柱', box(*pillar), (.9, .5, .2, 1), (.3, .2, .1), -1, False),
                 ('生垣', [quad((-40, 0, 20), (80, 0, 0), (0, 6, 0), (10, .75))], *WHITE, 2, True)]
    folder = Path(folder); (folder/'tex').mkdir(parents=True, exist_ok=True)
    for name, pixels in dict(floor=grid((225, 225, 230), (150, 155, 170)), wall=grid((190, 120, 130), (150, 90, 105)), hedge=leaves()).items():(folder/'tex'/(name+'.png')).write_bytes(png(pixels))
    path = folder/'stage.pmx'; path.write_bytes(pmx(materials, ['tex\\floor.png', 'tex\\Wall.PNG', 'tex\\hedge.png'])); return path


if __name__ == '__main__':
    print(write_stage(sys.argv[1], *map(int, sys.argv[2:3])))
