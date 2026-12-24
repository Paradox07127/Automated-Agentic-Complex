"""The one entry point motion_tool imports a motion source through, whatever its format."""
from pathlib import Path

from . import formats, generated, vmd
from .bake import import_take
from .take import bad_source


def probe_file(path, fmt='auto', take=0):
    if fmt == 'auto': fmt = formats.detect(path)
    return dict(format=fmt, **formats.importer(fmt).probe(path, take))


def import_file(package, path, fmt, stage, *, take=0, title=None, bgm=None, bgm_start=None, foot_lock=True,
                camera: Path | None = None, morph: Path | None = None, progress=None, identity=None, reserved=()):
    """Write the motion into stage, the overlay the character_library Package package reads (package_copy.overlay_stage);
    the import result's parts (take.build_result's arguments but character, version and created_at).
    progress(stage, fraction): import_motion's stages for a VMD, import_take's for the other formats. identity: the
    action's id without the prefix of its format, in place of the slug of its file name; reserved: ids it must
    leave free, for the formats but VMD."""
    if fmt == 'auto': fmt = formats.detect(path)
    if title is None: title = Path(path).stem
    if fmt == 'vmd':
        if take != 0: raise bad_source('take')
        return vmd.import_file(package, path, stage, title=title, bgm=bgm, bgm_start=bgm_start, foot_lock=foot_lock,
                               camera=camera, morph=morph, progress=progress, identity=identity)
    if camera is not None or morph is not None: raise bad_source('a camera or face VMD goes only with a VMD body motion')
    if fmt == 'generated':
        if take != 0 or bgm or not foot_lock: raise bad_source('a generated motion takes no take, music or foot lock setting')
        return generated.import_file(package, path, stage, title=title, identity=identity, reserved=reserved)
    return import_take(package, formats.importer(fmt).load(path, take), stage, title=title, bgm=bgm, bgm_start=bgm_start,
                       foot_lock=foot_lock, progress=progress, identity=identity, reserved=reserved)
