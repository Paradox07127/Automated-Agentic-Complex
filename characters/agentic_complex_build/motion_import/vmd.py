"""VMD through import_vmd's importer."""
from pathlib import Path

from ..import_vmd import checked_vmd, import_motion
from ..mmd.io import last_frame


def probe(path, take=0):
    try: v = checked_vmd(path)
    except ValueError as error: raise ValueError('bad_vmd: ' + str(error)) from error
    end = last_frame(v)
    return {'takes': [{'index': 0, 'name': Path(path).name, 'duration_s': end / 30, 'frames': end + 1, 'frame_rate': 30.0}],
            'has_face': len(v.morphs) > 0, 'has_camera': len(v.cameras) > 0, 'warnings': []}


def import_file(package, path, stage, *, title=None, bgm=None, bgm_start=None, foot_lock=True, camera: Path | None = None,
                morph: Path | None = None, progress=None, identity=None):
    report = import_motion(package, path, stage, title=title, bgm=bgm, bgm_start=bgm_start, foot_ik=foot_lock, camera=camera,
                           morph_vmd=morph, progress=progress, identity=identity)
    return {key: report[key] for key in ('format', 'action', 'source', 'tracks', 'warnings')}
