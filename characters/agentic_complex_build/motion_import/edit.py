"""Remove an imported motion or its music, in the character's overlay stage, undoing what
import_vmd.install_clips wrote."""
import json
from pathlib import Path

from character import pack_rows
from character_library import MOTION_MAP, PackageError, need, read_json, relative, write_json
from ..motion_graph import FILE as GRAPH, pack_graph, write_graph
from .take import RESULT_SCHEMA, read_report, report_document

EDIT_SCHEMA = 'endfield-motion-edit/v1'
MAP = 'intent-motion-map.json'


def write_document(path, value):
    """write_json, except the intent-motion-map keeps its key order: ActorMotionPolicy prefers an intent's clips in that order."""
    if Path(path).name != MAP: return write_json(path, value)
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_text(json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False) + '\n', encoding='utf-8', newline='\n')


def imported_report(package, action):
    """The entry name of the provenance report of the import that added action and the report, or (None, None)."""
    for path in package.root.glob('provenance/*.json'):
        doc = read_report(path)
        if doc.get('schema') == RESULT_SCHEMA and doc['action']['id'] == action: return 'provenance/'+path.name, doc
    return None, None


def edit_package(package, stage, *, action, only_music=False):
    """Write into stage, the overlay package reads (package_copy.overlay_stage), action removed, or its music alone (only_music);
    what that leaves unused goes from stage.

    Returns the endfield-motion-edit/v1 report. Raises PackageError unknown_action, not_imported, no_music or outside_package
    (package JSON names a file outside the package)."""
    root, stage = package.root, Path(stage)
    rows = read_json(root/'animation/actions.json')['actions']
    need(any(x['id'] == action for x in rows), 'unknown_action')
    report_name, report = imported_report(package, action)
    need(report_name is not None, 'not_imported')
    clip = report['action']['clip']
    op = 'music' if only_music else 'remove'
    # Package JSON names the files this rewrites and deletes; an absolute or .. path would reach the user's own files.
    def listed(file):
        """file, an entry name package JSON gives; PackageError outside_package for an absolute, .. or non-POSIX one."""
        try: return relative(file)
        except PackageError: raise PackageError('outside_package') from None
    archive_name, pack_name = listed(package.native_entry['actor_archive']['file']), listed(package.native_entry['presentation']['file'])
    pack = read_json(root/pack_name)
    palette_name = listed(pack_rows.single(pack, 'animation', 'palette_contract')); palette = read_json(root/palette_name)
    def change(name, fn):
        d = read_json(root/name); fn(d); write_document(stage/name, d)
    def unlisted(name):
        pack['animation']['data'] = [dict(file=x) for x in pack_rows.names(pack, 'animation') if x != name]
    media_name = 'animation/motion-media.json'
    if op == 'remove':
        archive = read_json(root/archive_name)
        [item] = [x for x in archive['clips'] if x['name'] == clip]
        metadata = read_json(root/listed(item['file']))
        # Every file to delete is checked before the first is.
        doomed = [listed(metadata['keys']['file']), listed(item['file'])]
        media = read_json(root/media_name) if pack_rows.listed(pack, 'animation', 'motion-media.json') else None
        faceless = []
        if media is not None:
            removed = [x for x in media['tracks'] if x['action'] == action]
            media['tracks'] = [x for x in media['tracks'] if x['action'] != action]
            doomed += [listed(track[name]['file']) for track in removed for name in ('audio', 'camera') if name in track]
            # A facial animation only the removed tracks play.
            faces = {x['face']['facial_animation'] for x in removed if 'face' in x} - \
                    {x.get('face', {}).get('facial_animation') for x in media['tracks']}
            if faces:
                library = read_json(root/'animation/facial-animations.json')
                faceless = [x for x in library['clips'] if x['id'] in faces and x.get('motion_only')]
                doomed += [listed(row['animation']['file']) for row in faceless]
        doomed.append(report_name)
        for name in doomed: (stage/name).unlink(missing_ok=True)
        archive['clips'].remove(item); write_json(stage/archive_name, archive)
        palette['clips'] = [x for x in palette['clips'] if x['name'] != clip]
        def cut(row):
            chain = row.get('required_clips') or []
            if clip not in chain: return row
            at = chain.index(clip)
            return dict(row, required_clips=chain[:at], duration=row['duration'] - sum(lengths[c] for c in chain[at:]))
        lengths = {x['name']: x['length'] for x in (item, *archive['clips'])}
        change(MOTION_MAP, lambda d: d['clips'].pop(clip))
        for name in ('animation/actions.json', 'interaction/actions.json'):
            change(name, lambda d: d.update(actions=[cut(x) for x in d['actions'] if x['id'] != action]))
        change('interaction/motion-metadata.json', lambda d: d['clips'].pop(clip))
        change('interaction/blend-times.json', lambda d: d['clips'].pop(clip))
        if faceless:
            for row in faceless: library['clips'].remove(row)
            write_json(stage/'animation/facial-animations.json', library)
        if media is not None:
            if media['tracks']: write_json(stage/media_name, media)
            else: (stage/media_name).unlink(missing_ok=True); unlisted(media_name)
    else:
        from ..import_vmd import load_media
        media = load_media(root, pack)
        track = next((x for x in media['tracks'] if x['action'] == action and 'audio' in x), None)
        need(track is not None, 'no_music')
        (stage/listed(track['audio']['file'])).unlink(missing_ok=True)
        for name in ('audio', 'sample_rate', 'channels'): track.pop(name)
        if not {'face', 'camera'} & track.keys(): media['tracks'].remove(track)
        if media['tracks']: write_json(stage/media_name, media)
        else: (stage/media_name).unlink(missing_ok=True); unlisted(media_name)
        change('interaction/blend-times.json', lambda d: d['clips'][clip].update(blend_in_s=.25))
        write_json(stage/report_name, report_document(character=report['character'], format=report['format'], source=report['source'],
            action=dict(report['action'], has_bgm=False), tracks=dict(report['tracks'], audio=None), warnings=report['warnings']))
    write_json(stage/palette_name, palette)
    if (root/'animation'/GRAPH).is_file():
        # From the old graph's poses: only the character build samples the archive.
        write_graph(stage, pack_graph(package.id, root, previous=read_json(root/'animation'/GRAPH)))
    write_json(stage/pack_name, pack)
    return dict(schema=EDIT_SCHEMA, character=package.id, op=op, action=action,
                previous_version=package.version)
