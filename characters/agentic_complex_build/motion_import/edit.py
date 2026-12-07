"""Rename or remove an imported motion, or give it other music, in the character's overlay stage, undoing what
import_vmd.install_clips wrote."""
import json
from pathlib import Path

from character import pack_rows
from character_library import PackageError, need, read_json, relative, write_json
from ..motion_graph import FILE as GRAPH, pack_graph, text
from .take import RESULT_SCHEMA, VMD_SCHEMA

EDIT_SCHEMA = 'endfield-motion-edit/v1'
MAP = 'intent-motion-map.json'


def write_document(path, value):
    """write_json, except the intent-motion-map keeps its key order: ActorMotionPolicy prefers an intent's clips in that order."""
    if Path(path).name != MAP: return write_json(path, value)
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_text(json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False) + '\n', encoding='utf-8')


def imported_report(package, action):
    """The entry name of the provenance report of the import that added action and its clip name, or (None, None)."""
    for path in package.root.glob('provenance/*.json'):
        doc = read_json(path)
        if doc.get('schema') == VMD_SCHEMA and doc.get('action') == action: return 'provenance/'+path.name, doc['clip']
        if doc.get('schema') == RESULT_SCHEMA and doc['action']['id'] == action: return 'provenance/'+path.name, doc['action']['clip']
    return None, None


def edit_package(package, stage, *, action, title=None, remove=False, music=None):
    """Write into stage, the overlay package reads (package_copy.overlay_stage), action removed (remove=True), given other music
    (music=dict(source, start): source None takes the music out, start None starts it with the motion) or renamed to title;
    what removing it leaves unused goes from stage.

    Returns the endfield-motion-edit/v1 report. Raises PackageError unknown_action, not_imported (music for a motion
    import_vmd did not add too), bad_title, linked_motion (another clip's next or exit or another action row names the clip to
    remove) or outside_package (package JSON names a file outside the package)."""
    root, stage = package.root, Path(stage)
    rows = read_json(root/'animation/actions.json')['actions']
    need(any(x['id'] == action for x in rows), 'unknown_action')
    report_name, clip = imported_report(package, action)
    need(report_name is not None, 'not_imported')
    op = 'remove' if remove else 'music' if music is not None else 'rename'
    if op == 'music':
        need(read_json(root/report_name)['schema'] == VMD_SCHEMA, 'not_imported')
    if op == 'rename':
        title = (title or '').strip(); need(1 <= len(title) <= 64, 'bad_title')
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
        # A chain edit may have led another clip to this one or put it in another action row; that edge would dangle.
        intents = read_json(root/'animation/intent-motion-map.json')['clips']
        others = [row for name in ('animation/actions.json', 'interaction/actions.json') for row in read_json(root/name)['actions'] if row['id'] != action]
        need(not any(clip in (x.get('next'), x.get('exit')) for name, x in intents.items() if name != clip) and
             not any(clip in (row.get('clips') or []) + (row.get('required_clips') or []) for row in others), 'linked_motion')
        archive = read_json(root/archive_name)
        [item] = [x for x in archive['clips'] if x['name'] == clip]
        metadata = read_json(root/listed(item['file']))
        # Every file to delete is checked before the first is; a release package ships without oracle files.
        doomed = [listed(metadata['keys']['file']), listed(item['file']), listed(metadata['oracle']['file'])]
        media = read_json(root/media_name) if (root/media_name).is_file() else None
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
        change('animation/intent-motion-map.json', lambda d: d['clips'].pop(clip))
        change('animation/actions.json', lambda d: d.update(actions=[x for x in d['actions'] if x['id'] != action]))
        change('interaction/motion-metadata.json', lambda d: d['clips'].pop(clip))
        change('interaction/blend-times.json', lambda d: d['clips'].pop(clip))
        if faceless:
            for row in faceless: library['clips'].remove(row)
            write_json(stage/'animation/facial-animations.json', library)
        if media is not None:
            if media['tracks']: write_json(stage/media_name, media)
            else: (stage/media_name).unlink(missing_ok=True); unlisted(media_name)
    elif op == 'music':
        from ..import_vmd import prepare_music
        report = read_json(root/report_name)
        [length] = [x['length'] for x in palette['clips'] if x['name'] == clip]
        media = read_json(root/media_name) if (root/media_name).is_file() else dict(schema='endfield-motion-media/v1', tracks=[])
        track = next((x for x in media['tracks'] if x['action'] == action), None)
        if track is None: track = dict(action=action, clip=clip, length=length); media['tracks'].append(track)
        if 'audio' in track:
            (stage/listed(track['audio']['file'])).unlink(missing_ok=True)
            for name in ('audio', 'sample_rate', 'channels'): track.pop(name)
        info = None
        if music['source'] is not None:
            wav = 'animation/music/'+action[len('mmd_'):]+'.wav'
            start = report['provenance']['source_start_seconds'] if music['start'] is None else music['start']
            info = prepare_music(music['source'], stage/wav, start, length)
            track.update(audio=dict(file=wav), sample_rate=48000, channels=2)
        if not track.keys() & {'audio', 'face', 'camera'}: media['tracks'].remove(track)
        if any('face' in x or 'camera' in x for x in media['tracks']): media['schema'] = 'endfield-motion-media/v2'
        if media['tracks']:
            write_json(stage/media_name, media)
            if not pack_rows.listed(pack, 'animation', 'motion-media.json'): pack['animation']['data'].append(dict(file=media_name))
        elif (root/media_name).is_file():
            (stage/media_name).unlink(missing_ok=True); unlisted(media_name)
        change('interaction/blend-times.json', lambda d: d['clips'][clip].update(blend_in_s=0 if info else .25))
        change(report_name, lambda d: d.update(bgm=info))
    else:
        change('animation/actions.json', lambda d: [x.update(name=title) for x in d['actions'] if x['id'] == action])
    write_json(stage/palette_name, palette)
    if (root/'animation'/GRAPH).is_file():
        # From the old graph's poses: the app's content lacks the interaction_motion that sampling the archive needs.
        graph = text(pack_graph(package.id, root/pack_name, root/archive_name, previous=read_json(root/'animation'/GRAPH)))
        (stage/'animation'/GRAPH).write_text(graph, encoding='utf-8')
    write_json(stage/pack_name, pack)
    return dict(schema=EDIT_SCHEMA, character=package.id, op=op, action=action, title=title if op == 'rename' else None,
                previous_version=package.version)
