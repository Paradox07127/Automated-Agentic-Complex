"""An MMD stage (a PMX model and its pictures) as the one file the renderers draw behind a dance (player_dance_stage.h), at rest."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import posixpath
from types import SimpleNamespace

import numpy as np

import container
from .model_import import bone_names, images, pmx, source
from .model_import.model import REQUIRED, bad_model
from .model_import.parts import linear, srgb

SCHEMA = 'endfield-dance-stage/v1'
# The least width and depth, in the file's units of 8 cm, of a model with room to dance in: a chair or a microphone is smaller.
ROOM = 50
# The most pictures in memory together; the mips of one take about 400 MB to make.
PICTURES_AT_ONCE = 4


def levels(pixels):
    """The mips of an sRGB picture, averaged as light."""
    out, light = [pixels], np.dstack([linear(np.float32(pixels[..., :3])/255), np.float32(pixels[..., 3])/255])
    while max(light.shape[:2]) > 1:
        light = images.halved(light); out.append(np.rint(255*np.dstack([srgb(light[..., :3]), light[..., 3]])).astype(np.uint8))
    return out


def opened(path, member=None):
    """(the source of the PMX file, folder or ZIP `path`, the names of the PMX models in it). With `member`, one of them, a folder is not listed:
    it may hold more files than an import takes."""
    files = source.Source([(member, lambda: (path/member).open('rb'))], path) if member and path.is_dir() else source.open(path)
    return files, [n for n in files.models if n.lower().endswith('.pmx')]


def read(files, member):
    """(the PMX model `member` of the source `files`, the triangles of each of its materials, the numbers of the materials that show)."""
    file = pmx.File(files.file(member)); file.rest(); corners = [m[5] for m in file.materials]
    if sum(corners) > 3*len(file.triangles) or any(n < 0 or n % 3 for n in corners):raise bad_model('index', 'material')
    parts = np.split(file.triangles, np.cumsum(corners)//3)
    shown = [i for i, m in enumerate(file.materials) if corners[i] and m[1][3] > 0]
    if not shown:raise bad_model('no_mesh')
    if not all(np.isfinite(rows[parts[i]]).all() for i in shown for rows in (file.positions, file.uvs)):raise bad_model('vertex')
    return file, parts, shown


def pictures(files, member, file, shown):
    """({the name in `files` of each picture the model `member` shows: its name in the model}, the names in the model of those that are missing)."""
    named = {name: files.named(member, name) for name in (file.textures[t] for t in dict.fromkeys(file.materials[i][4] for i in shown) if t >= 0)}
    return {files.find(n)[0]: name for name, n in named.items() if n is not None}, [name for name, n in named.items() if n is None]


def look(files, member):
    """(whether the model `member` has a person's bones, whether it has room to dance in, the names of its pictures)."""
    file, parts, shown = read(files, member); held = (file.weights > 0) & (file.joints >= 0); weight = np.bincount(file.joints[held], file.weights[held], len(file.bones))
    at = file.positions[np.concatenate([parts[i].ravel() for i in shown])]; width, _, depth = np.ptp(at, 0)
    return 2*bone_names.required(pmx.humanoid(file.bones, weight)) > len(REQUIRED), min(width, depth) >= ROOM, list(pictures(files, member, file, shown)[0])


def own_files(files, member, left_out):
    """(name, bytes) of each file the stage `member` is made of, a few read at a time, named from the folder that holds them all. The pictures it
    will go without are added to `left_out`, as `stage` names them."""
    file, _, shown = read(files, member); held, missing = pictures(files, member, file, shown); names = [member, *held]; left_out += ['missing_texture:'+n for n in missing]
    paths = ['/'+n.replace('\\', '/') for n in names]; top = posixpath.commonpath([posixpath.dirname(p) for p in paths])
    for first in range(0, len(names), PICTURES_AT_ONCE):
        taken = []
        for name in names[first:first+PICTURES_AT_ONCE]:
            try:data = files.file(name); taken.append((data, images.workers().submit(images.decoder(data, held[name])[1]) if name in held else None))
            except ValueError:
                if name not in held:raise
                taken.append((None, None))
        for name, path, (data, picture) in zip(names[first:], paths[first:], taken):
            try:
                if picture:picture.result()
            except ValueError:data = None
            if data is None:left_out.append('image_format:'+held[name])
            else:yield posixpath.relpath(path, top), data


def stage(files, member):
    """(the entries of the stage file, what it leaves out) of the PMX model `member` of the source `files`."""
    (file, parts, shown), left_out = read(files, member), []
    used, local = np.unique(np.concatenate([parts[i] for i in shown]), return_inverse=True)
    vertices = np.hstack([file.positions[used], file.uvs[used]]).astype('<f4')
    entries = {'vertices.bin': vertices.tobytes(), 'indices.bin': local.astype('<u4').tobytes()}
    starts = np.cumsum([0]+[parts[i].size for i in shown]).tolist(); packed, textures, materials = [], [], {}
    # A stage may hold more pictures than fit in memory together: a few are read, compressed and let go.
    with ThreadPoolExecutor(PICTURES_AT_ONCE) as pool:
        order = list(dict.fromkeys(file.materials[i][4] for i in shown))
        for at, texture in enumerate(order):
            if at % PICTURES_AT_ONCE == 0:
                near = order[at:at+PICTURES_AT_ONCE]; decoded, errors = pmx.pictures(SimpleNamespace(materials=[m for m in file.materials if m[4] in near], textures=file.textures), files, member)
            if len(packed) >= PICTURES_AT_ONCE:packed[-PICTURES_AT_ONCE].result()
            number = None
            for i, start in zip(shown, starts):
                if file.materials[i][4] != texture:continue
                m = pmx.material(file, i, decoded, errors, left_out)
                if m.color is not None and number is None:number = len(packed); packed.append(pool.submit(lambda pixels: images.stored(levels(pixels), color=True), m.color))
                alpha = m.alpha if m.alpha == 'blend' or m.color is None else pmx.seen_through(m, file.uvs, parts[i])
                materials[i] = dict(first=start, count=parts[i].size, tint=[float(v) for v in np.where(np.isfinite(m.factor), m.factor, 1)], cutoff=pmx.CUTOFF if alpha == 'mask' else 0, texture=number,
                                    blend=alpha == 'blend', two_sided=m.two_sided)
        for number, done in enumerate(packed):
            data, form = done.result(); name = 'textures/%d.bin' % number; entries[name] = data
            textures.append(dict(file=name, format='bc7' if form['rd_format_name'].startswith('BC7') else 'rgba8', width=form['width'], height=form['height'], mips=form['mip_count']))
    entries['stage.json'] = json.dumps(dict(schema=SCHEMA, name=file.name, materials=[materials[i] for i in shown], textures=textures), ensure_ascii=False).encode()
    return entries, left_out


def write(path, output):
    """Packs the one stage of `path` to the file `output`; returns its entries and what it leaves out."""
    files, models = opened(path)
    if len(models) != 1:raise bad_model('model_count', len(models))
    entries, left_out = stage(files, models[0]); container.write(output, entries); return entries, left_out


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('model', type=Path, help='the PMX file, or a folder or ZIP that holds it')
    parser.add_argument('--output', type=Path, required=True, help='stage.acstage')
    args = parser.parse_args(argv); args.output.parent.mkdir(parents=True, exist_ok=True); part = args.output.with_name(args.output.name+'.part')
    entries, left_out = write(args.model, part); part.replace(args.output)
    print(json.dumps(dict(triangles=len(entries['indices.bin'])//12, textures=sum(n.startswith('textures/') for n in entries), bytes=args.output.stat().st_size, left_out=left_out), ensure_ascii=False))


if __name__ == '__main__':
    main()
