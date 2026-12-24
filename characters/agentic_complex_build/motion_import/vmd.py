"""VMD through import_vmd's importer."""
from pathlib import Path

from ..import_vmd import import_motion, vmd_info


def probe(path, take=0):
    v = vmd_info(path)
    end = v['frames']
    return {'takes': [{'index': 0, 'name': Path(path).name, 'duration_s': end / 30, 'frames': end + 1, 'frame_rate': 30.0}],
            'has_face': v['morphs'] > 0, 'has_camera': v['cameras'] > 0, 'warnings': []}


def import_file(package, path, stage, *, title=None, bgm=None, bgm_start=None, foot_lock=True, camera: Path | None = None,
                morph: Path | None = None, progress=None, identity=None):
    report = import_motion(package, path, stage, title=title, bgm=bgm, bgm_start=bgm_start, foot_ik=foot_lock, camera=camera,
                           morph_vmd=morph, progress=progress, identity=identity)
    return {key: report[key] for key in ('format', 'action', 'source', 'tracks', 'warnings')}
