"""An MMD stage (a PMX model and its pictures) as the one file the renderers draw behind a dance (player_dance_stage.h), at rest."""
import argparse
import json
from pathlib import Path
from types import SimpleNamespace

import numpy as np

import container
from .model_import import images, pmx, source
from .model_import.model import bad_model
from .model_import.parts import linear, srgb

SCHEMA = 'endfield-dance-stage/v1'


def levels(pixels):
    """The mips of an sRGB picture, averaged as light."""
    out, light = [pixels], np.dstack([linear(np.float32(pixels[..., :3])/255), np.float32(pixels[..., 3])/255])
    while max(light.shape[:2]) > 1:
        light = images.halved(light); out.append(np.rint(255*np.dstack([srgb(light[..., :3]), light[..., 3]])).astype(np.uint8))
    return out


def stage(files, member):
    """(the entries of the stage file, what it leaves out) of the PMX model `member` of the source `files`."""
    file = pmx.File(files.file(member)); file.rest(); left_out = []; corners = [m[5] for m in file.materials]
    if sum(corners) > 3*len(file.triangles) or any(n < 0 or n % 3 for n in corners):raise bad_model('index', 'material')
    parts = np.split(file.triangles, np.cumsum(corners)//3)
    shown = [i for i, m in enumerate(file.materials) if corners[i] and m[1][3] > 0]
    if not shown:raise bad_model('no_mesh')
    used, local = np.unique(np.concatenate([parts[i] for i in shown]), return_inverse=True)
    vertices = np.hstack([file.positions[used], file.uvs[used]]).astype('<f4')
    if not np.isfinite(vertices).all():raise bad_model('vertex')
    entries = {'vertices.bin': vertices.tobytes(), 'indices.bin': local.astype('<u4').tobytes()}
    starts = np.cumsum([0]+[corners[i] for i in shown]).tolist(); textures, materials = [], {}
    # A stage may hold more pictures than fit in memory together: each is read, compressed and let go.
    for texture in dict.fromkeys(file.materials[i][4] for i in shown):
        decoded, errors = pmx.pictures(SimpleNamespace(materials=[m for m in file.materials if m[4] == texture], textures=file.textures), files, member)
        number = None
        for i, start in zip(shown, starts):
            if file.materials[i][4] != texture:continue
            m = pmx.material(file, i, decoded, errors, left_out)
            if m.color is not None and number is None:
                data, form = images.stored(levels(m.color), color=True); number = len(textures); name = 'textures/%d.bin' % number; entries[name] = data
                textures.append(dict(file=name, format='bc7' if form['rd_format_name'].startswith('BC7') else 'rgba8', width=form['width'], height=form['height'], mips=form['mip_count']))
            alpha = m.alpha if m.alpha == 'blend' or m.color is None else pmx.seen_through(m, file.uvs, parts[i])
            materials[i] = dict(first=start, count=corners[i], tint=[float(v) for v in m.factor], cutoff=pmx.CUTOFF if alpha == 'mask' else 0, texture=number,
                                blend=alpha == 'blend', two_sided=m.two_sided)
    entries['stage.json'] = json.dumps(dict(schema=SCHEMA, name=file.name, materials=[materials[i] for i in shown], textures=textures), ensure_ascii=False).encode()
    return entries, left_out


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('model', type=Path, help='the PMX file, or a folder or ZIP that holds it')
    parser.add_argument('--output', type=Path, required=True, help='stage.acstage')
    args = parser.parse_args(argv); files = source.open(args.model); models = [n for n in files.models if n.lower().endswith('.pmx')]
    if len(models) != 1:raise bad_model('model_count', len(models))
    entries, left_out = stage(files, models[0])
    args.output.parent.mkdir(parents=True, exist_ok=True); part = args.output.with_name(args.output.name+'.part')
    container.write(part, entries); part.replace(args.output)
    print(json.dumps(dict(triangles=len(entries['indices.bin'])//12, textures=sum(n.startswith('textures/') for n in entries), bytes=args.output.stat().st_size, left_out=left_out), ensure_ascii=False))


if __name__ == '__main__':
    main()
