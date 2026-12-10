"""verify and prune on an extracted v2 package: a synthetic one built here, no character data."""
import json
from pathlib import Path
import sys
import tempfile
import unittest

PACKAGING = Path(__file__).resolve().parents[2]/'packaging'
sys.path[:0] = [str(PACKAGING)]
import native_bundle  # noqa: E402
import pack_v2  # noqa: E402
import package_format as pf  # noqa: E402


def frame(blob, data):
    """vulkan/frame.bin of character t 1.0.0 with one blob record naming blob."""
    strings = b'\0t\x001.0.0\0'+blob.encode()+b'\0'
    bodies = {t: b'' for t in pf.TABLES}
    bodies.update(strings=strings, blobs=pf.STRUCTS['Blob'].pack(dict(size=len(data), file=9)))
    return pack_v2.frame_bytes(dict(pf.STRUCTS['Header'].defaults(), magic=pf.MAGIC, version=pf.VERSION, character=1, package_version=3), bodies)


def package(root):
    """Writes the package tree at root; returns its bundle.json document."""
    ref = lambda name: dict(file=name)
    shader = b'\3\2\x23\7'
    bundle = dict(schema='metal-native-character-bundle/v1', characters=[dict(
        id='t', default_clip='A', default_appearance='default', presentation=ref('presentation.json'), actor_archive=ref('actor/manifest.json'),
        source=ref('source/manifest.json'), library=ref('programs/manifest.json'), graph=ref('graph/frame-graph.json'),
        lighting=ref('lighting/lighting.json'), vulkan_frame=ref('vulkan/frame.bin'))])
    voice = dict(character='t', language='zh', model=dict(engine='gsv-gguf', languages=dict(zh=dict(
        ar=ref('voice/zh/ar.gguf'), references=[dict(ref('voice/zh/reference-1.wav'), text='x')]))))
    files = {
        'character.json': dict(id='t', version='1.0.0', components=dict(
            render=dict(native_bundle=ref('bundle.json')), persona=dict(card=ref('persona/card.json'), lore=ref('persona/lore.json')),
            ui=dict(head=ref('ui/head.png')), game_data=ref('game-data/profile.json'), voice=voice)),
        'bundle.json': bundle,
        'presentation.json': dict(schema='endfield-character-pack/v1', id='t', appearances=[dict(id='default')],
                                  animation=dict(palette_contract=ref('animation/palette-contract.json'))),
        'animation/palette-contract.json': dict(clips=[dict(name='A')], meshes=[]),
        'actor/manifest.json': dict(schema='metal-actor-source-export-v1', rig=ref('actor/rig.json'), clips=[dict(name='A', file='actor/clips/A.json')]),
        'actor/rig.json': dict(nodes=[]), 'actor/clips/A.json': dict(schema='metal-actor-clip-v1', keys=ref('actor/clips/A.keys')),
        'source/manifest.json': dict(draws=[dict(mesh='m', pass_name='ForwardLit', queue=2000, indices=ref('source/meshes/m/submesh0.idx16'))]),
        'graph/frame-graph.json': dict(passes=[dict(phase='forward', draws=[0])]),
        'programs/manifest.json': dict(schema='metal-program-library-v1', programs=[]), 'lighting/lighting.json': {},
        'persona/card.json': dict(name='T'), 'persona/lore.json': dict(entries=[]), 'game-data/profile.json': dict(id='t', fields=[]),
        'interaction/unread.json': {},
    }
    for name, value in files.items():
        (root/name).parent.mkdir(parents=True, exist_ok=True); (root/name).write_text(json.dumps(value))
    raw = {'actor/clips/A.keys': b'EFKEY002', 'source/meshes/m/submesh0.idx16': b'\0\0\1\0\2\0', 'vulkan/shaders/x.spv': shader,
           'vulkan/frame.bin': frame('vulkan/shaders/x.spv', shader), 'ui/head.png': b'png', 'voice/zh/ar.gguf': b'gguf',
           'voice/zh/reference-1.wav': b'wav'}
    for name, data in raw.items():
        (root/name).parent.mkdir(parents=True, exist_ok=True); (root/name).write_bytes(data)
    return bundle


def names(root):return sorted(p.relative_to(root).as_posix() for p in root.rglob('*') if p.is_file())


class ExtractedPackageTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory(); self.root = Path(self.dir.name); self.bundle = package(self.root)

    def tearDown(self):self.dir.cleanup()

    def test_prune_removes_what_nothing_names_and_keeps_the_rest(self):
        before = names(self.root)
        self.assertEqual(native_bundle.prune(self.root, self.bundle), ['interaction/unread.json'])
        self.assertEqual(names(self.root), [n for n in before if n != 'interaction/unread.json'])
        self.assertEqual(native_bundle.verify(self.root)['characters'], ['t'])

    def test_verify_names_an_entry_nothing_names(self):
        with self.assertRaisesRegex(native_bundle.BundleError, 'interaction/unread.json'):native_bundle.verify(self.root)

    def test_a_missing_entry_is_named(self):
        (self.root/'actor/clips/A.keys').unlink()
        with self.assertRaisesRegex(native_bundle.BundleError, 'actor/clips/A.keys'):native_bundle.prune(self.root, self.bundle)

    def test_a_clip_without_keys_is_named_though_another_clip_names_the_keys_entry(self):
        (self.root/'interaction/unread.json').unlink()
        archive = json.loads((self.root/'actor/manifest.json').read_text())
        archive['clips'].append(dict(name='B', file='actor/clips/B.json'))
        (self.root/'actor/manifest.json').write_text(json.dumps(archive))
        (self.root/'actor/clips/B.json').write_text(json.dumps(dict(schema='metal-actor-clip-v1')))
        with self.assertRaisesRegex(native_bundle.BundleError, 'actor/clips/B.json'):native_bundle.verify(self.root)


if __name__ == '__main__':
    unittest.main()
