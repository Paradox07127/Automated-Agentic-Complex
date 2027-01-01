"""The one entry point motion_tool imports a motion source through, whatever its format."""
from pathlib import Path

from . import formats, generated
from .bake import import_take
from .take import bad_source


def _read(reader, path, take):
    try: return reader(path, take)
    except (LookupError, TypeError, AttributeError, ArithmeticError, RecursionError) as e: raise bad_source('%s: %s' % (type(e).__name__, e)) from e


def probe_file(path, fmt='auto', take=0):
    if fmt == 'auto': fmt = formats.detect(path)
    return dict(format=fmt, **_read(formats.importer(fmt).probe, path, take))


def import_file(package, path, fmt, stage, *, take=0, title=None, bgm=None, bgm_start=None, foot_lock=True,
                progress=None, identity=None, reserved=()):
    """Write the motion into stage, the overlay the character_library Package package reads (package_copy.overlay_stage);
    the import result's parts (take.build_result's arguments but character, version and created_at).
    progress(stage, fraction): import_take's stages. identity: the action's id without the prefix of its format, in place of
    the slug of its file name; reserved: ids it must leave free."""
    if fmt == 'auto': fmt = formats.detect(path)
    if title is None: title = Path(path).stem
    if fmt == 'generated':
        if take != 0 or bgm or not foot_lock: raise bad_source('a generated motion takes no take, music or foot lock setting')
        return generated.import_file(package, path, stage, title=title, identity=identity, reserved=reserved)
    return import_take(package, _read(formats.importer(fmt).load, path, take), stage, title=title, bgm=bgm, bgm_start=bgm_start,
                       foot_lock=foot_lock, progress=progress, identity=identity, reserved=reserved)
