"""package_windows.py stages the Windows portable directory from tiny build outputs under a path with a space."""
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import build_components
import component_index
import package_windows
import windows_exe
from character_library import container
from components.index import meets, parse, provided
from components.store import Store
from harness_runtime import lock_hashes, pi_bundle, pi_version
from test_harness_runtime import prepared_fixture
from test_build_components import fake_breeze, fake_gsv, fake_meaning

FUSES = {'file': '', 'version': '1', 'fuses': {'RunAsNode': 'disabled'}}
BRANDING = {'version': {'ProductName': 'Agentic Complex'}, 'icons': 6, 'icon_groups': ['1'], 'icon_sizes': [256]}


def card_table_inputs(root):
    """One table entry for the renderer and one shop item for the overlay."""
    props, game_ui = root / 'props.acchar', root / 'artwork'
    container.write(props, {'interaction/cardtable.json': b'{"schema":"endfield-cardtable/v1","group":"table"}'})
    shop = game_ui / 'cardtable/shop'
    shop.mkdir(parents=True)
    (shop / 'catalogue.json').write_text('{"goods":[{"id":"sample","name":"Sample"}]}', encoding='utf-8')
    return props, game_ui


def material_table(root):
    path = root / 'materials.json'; path.write_text('{"materials":{"sample":{}}}', encoding='utf-8')
    return path


def check_material_table(test, components):
    test.assertEqual(json.loads((components / 'agentd/payload/content/game-materials.json').read_bytes())['materials'], {'sample': {}})


class Archives:
    """A urllib opener that answers each URL with the file of that name in directory."""

    def __init__(self, directory):
        self.directory = directory

    def open(self, request, timeout=None):
        response = io.BytesIO((self.directory / request.full_url.rsplit('/', 1)[1]).read_bytes())
        response.status, response.headers = 200, {}
        return response


def check_downloads(test, output, resources):
    """The components the app does not carry install from output/components into agentd's store, which is returned."""
    downloads = {'voice.gsv', 'props.cardtable'}
    test.assertEqual({path.name for path in (resources / 'components').iterdir()},
                     {'host', 'renderer', 'runtime.python', 'harness.pi', 'agentd', 'voice.breeze', 'web-ui'})
    index = output / 'index'; index.mkdir()
    component_index.index(sorted((output / 'components').glob('*.json')), 'https://example.invalid/', index)
    entries = {entry['id']: entry for entry in parse((index / component_index.INDEX).read_bytes())}
    test.assertEqual(entries.keys(), downloads)
    store = Store(output / 'store', opener=Archives(output / 'components'))
    for entry in entries.values(): store.install(entry)
    while not all(job['state'] in ('done', 'failed') for job in store.jobs()): time.sleep(0.05)
    test.assertEqual({job['id']: job['reason'] for job in store.jobs()}, dict.fromkeys(downloads))
    # What the app says it provides meets what its own downloads require; a public checkout has no renderer sources to say it.
    app = {**provided(resources / 'components'), **({} if build_components.TABLE_READER.is_file() else {'endfield-cardtable': '1'})}
    for entry in entries.values(): test.assertTrue(entry['requires'] and meets(entry['requires'], app), (entry['requires'], app))
    for id, entry in entries.items():
        doc = json.loads((store.payload(id).parent / 'component.json').read_text(encoding='utf-8'))
        for path in doc['entrypoints'].values(): test.assertTrue((store.payload(id) / path).is_file(), (id, path))
    return store


def check_card_table(test, components, store):
    props = container.Package(store.payload('props.cardtable') / 'cardtable.acchar')
    test.assertEqual(json.loads(props.read('interaction/cardtable.json'))['group'], 'table')
    shop = components / 'web-ui/payload/ui/game-ui/cardtable/shop/catalogue.json'
    test.assertEqual(json.loads(shop.read_bytes())['goods'][0]['id'], 'sample')


class PackageWindowsTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve() / 'build inputs'
        python = self.root / 'Python312'
        for relative in ('python.exe', 'pythonw.exe', 'python312.dll', 'vcruntime140.dll', 'DLLs/_ssl.pyd', 'DLLs/libssl-3.dll',
                         'Lib/os.py', 'Lib/encodings/__init__.py', 'Lib/__pycache__/os.cpython-312.pyc', 'Lib/test/test_os.py',
                         'Lib/site-packages/host_only.py', 'Scripts/pip.exe', 'include/Python.h', 'libs/python312.lib',
                         'Doc/python.chm', 'Tools/i18n/msgfmt.py', 'LICENSE.txt'):
            (python / relative).parent.mkdir(parents=True, exist_ok=True); (python / relative).write_text('# python ' + relative, encoding='utf-8')
        self.python = python
        self.prepared = prepared_fixture(self.root / 'harness', platform='win32-x64')
        self.web = self.root / 'web'; self.web.mkdir()
        for name in ('main.html', 'stack.html'): (self.web / name).write_text('web ' + name, encoding='utf-8')
        electron = self.root / 'electron-v45.4.1-win32-x64'
        for relative in ('electron.exe', 'ffmpeg.dll', 'icudtl.dat', 'locales/en-US.pak', 'locales/en-GB.pak', 'locales/fr.pak',
                         'locales/ja.pak', 'locales/zh-CN.pak', 'locales/zh-TW.pak', 'resources/default_app.asar', 'LICENSE'):
            (electron / relative).parent.mkdir(parents=True, exist_ok=True); (electron / relative).write_text('electron ' + relative, encoding='utf-8')
        self.electron_runtime = electron
        self.electron_dir = self.root / 'app/electron'; (self.electron_dir / 'dist').mkdir(parents=True)
        (self.electron_dir / 'package.json').write_text(json.dumps(dict(name='agentic-complex-electron', type='module',
                                                                        main='dist/main.mjs', devDependencies={})), encoding='utf-8')
        for name in ('main.mjs', 'main.mjs.map', 'preload.cjs', 'native/preview.node'):
            (self.electron_dir / 'dist' / name).parent.mkdir(exist_ok=True); (self.electron_dir / 'dist' / name).write_text('{"sources": []}' if name.endswith('.map') else 'shell ' + name, encoding='utf-8')
        # npm ci's velopack, with the native modules of every platform, and its loader.
        for relative in (*package_windows.VELOPACK_SDK_FILES, 'tray/square-normal.png', 'node_modules/velopack/lib/index.d.ts',
                         'node_modules/velopack/lib/native/velopack_nodeffi_osx.node', 'node_modules/esbuild/package.json'):
            (self.electron_dir / relative).parent.mkdir(parents=True, exist_ok=True); (self.electron_dir / relative).write_text('npm ' + relative, encoding='utf-8')
        self.helper = self.root / 'ac-helper.exe'; self.helper.write_text('helper', encoding='utf-8')
        # build.bat puts the speech runtime beside ac-helper.exe.
        for name in ('sherpa-onnx-c-api.dll', 'onnxruntime.dll', 'silero_vad.onnx'): (self.root / name).write_text('dll ' + name, encoding='utf-8')
        self.renderer = self.root / 'renderer'; self.renderer.mkdir()
        # run.bat's build directory: the QA build efw-qa.exe and the objects beside efw.exe and its .spv stay out of the release.
        for name in ('efw.exe', 'efw-qa.exe', 'depth_copy.spv', 'premultiply_alpha.spv', 'main.obj', 'product.txt'):
            (self.renderer / name).write_text('renderer ' + name, encoding='utf-8')
        self.fbx_tool = self.root / 'fbx-tool.exe'; self.fbx_tool.write_text('fbx', encoding='utf-8')
        self.music_tool = self.root / 'music-decode.exe'; self.music_tool.write_text('music', encoding='utf-8')
        self.image_lib = self.root / 'image-decode.dll'; self.image_lib.write_text('image', encoding='utf-8')
        self.renderer_licenses = {name: self.root / name for name in package_windows.RENDERER_LICENSES}
        for name, path in self.renderer_licenses.items(): path.write_text('license ' + name, encoding='utf-8')
        self.output = self.root / 'pack out'
        fake_gsv(self, self.root)
        fake_breeze(self, self.root)
        fake_meaning(self, self.root)

    def stage(self, **changes):
        args = dict(python=self.python, harness_runtime=self.prepared,
                    web_dist=self.web, electron_runtime=self.electron_runtime, electron_dir=self.electron_dir,
                    helper=self.helper, renderer=self.renderer, fbx_tool=self.fbx_tool, music_tool=self.music_tool,
                    image_lib=self.image_lib, output=self.output,
                    build_version='20261121.1', vpk=self.root / 'vpk/vpk.exe',
                    product_name=None, app_version=None, commit='c' * 40)
        args.update(changes)
        # The fixture's python.exe cannot run here; this interpreter compiles the zipped stdlib and the site instead.
        zip_stdlib, compile_tree = build_components.zip_stdlib, build_components.compile_tree
        with patch.object(build_components, 'python_version', return_value='3.12.10'), \
                patch.object(build_components, 'zip_stdlib', side_effect=lambda python, *a: zip_stdlib(Path(sys.executable), *a)), \
                patch.object(build_components, 'compile_tree', side_effect=lambda python, *a: compile_tree(Path(sys.executable), *a)), \
                patch.object(package_windows, 'brand', return_value=BRANDING), \
                patch.object(package_windows, 'flip_fuses', return_value=FUSES), \
                patch.object(package_windows, 'RENDERER_LICENSES', self.renderer_licenses), \
                patch.object(package_windows, 'check_runtime_python'), \
                patch.object(package_windows, 'vpk_pack', return_value=[]):
            return package_windows.stage(**args)

    def test_the_portable_directory_has_the_shell_helper_renderer_and_components_in_place(self):
        props, game_ui = card_table_inputs(self.root)
        (self.renderer / 'efw.pdb').write_bytes(b'pdb')
        receipt = self.stage(props=props, game_ui=game_ui, game_materials=material_table(self.root), trial=True)
        self.assertEqual(json.loads((self.output / 'release-receipt.json').read_text(encoding='utf-8')), receipt)
        self.assertEqual((receipt['commit'], receipt['publish'], receipt['trial']), ('c' * 40, False, True))
        package = self.output / 'Agentic Complex'
        check_card_table(self, package / 'resources/components', check_downloads(self, self.output, package / 'resources'))
        check_material_table(self, package / 'resources/components')
        self.assertEqual(receipt['fuses'], FUSES)
        # The shell's build number on Windows (platform/index.ts buildRecord).
        host = json.loads((package / 'resources/components/host/component.json').read_text(encoding='utf-8'))
        self.assertEqual(host['version'], '20261121.1')
        pi = json.loads((package / 'resources/components/harness.pi/component.json').read_text(encoding='utf-8'))
        self.assertEqual(pi['version'], f"{pi_version()}.{pi_bundle(lock_hashes())}")
        self.assertTrue(build_components.accepted(pi, receipt['accepts']))
        for other in (dict(pi, version='1.10.0', requires={}), dict(pi, requires={build_components.PI_BUNDLE: '1'})):
            self.assertFalse(build_components.accepted(other, receipt['accepts']))
        app = package / 'resources/app'
        entry = json.loads((app / 'package.json').read_text(encoding='utf-8'))['main']
        self.assertTrue((app / entry).is_file())
        for name in ('Agentic Complex.exe', 'bin/ac-helper.exe', 'bin/efw.exe', 'resources/components/runtime.python/payload/python.exe',
                     'bin/sherpa-onnx-c-api.dll', 'bin/onnxruntime.dll', 'bin/silero_vad.onnx', 'resources/app/dist/native/preview.node',
                     'resources/app/node_modules/velopack/lib/native/velopack_nodeffi_win_x64_msvc.node',
                     *('resources/components/agentd/payload/meaning/' + name for name in ('words.txt', 'words.npy')),
                     'resources/components/harness.pi/payload/licenses/fd-LICENSE-MIT',
                     *('resources/components/harness.pi/payload/pi-runtime/bin/' + tool for tool in ('rg.exe', 'fd.exe')),
                     *('resources/components/agentd/payload/tools/' + tool for tool in ('music-decode.exe', 'image-decode.dll', 'fbx-tool.exe'))):
            self.assertTrue((package / name).is_file(), name)
        self.assertEqual([p.relative_to(self.output).as_posix() for p in self.output.rglob('*.pdb')], ['symbols/efw.pdb'])
        self.assertEqual([p.relative_to(package).as_posix() for p in package.rglob('*.py') if not p.stat().st_size], [])

    def test_an_existing_output_or_a_renderer_without_shaders_is_refused(self):
        self.output.mkdir()
        with self.assertRaisesRegex(ValueError, 'output already exists'): self.stage()
        self.output.rmdir()
        for path in self.renderer.glob('*.spv'): path.unlink()
        with self.assertRaisesRegex(ValueError, 'renderer_shaders_missing'):
            package_windows.stage_renderer(self.output, self.renderer)

    def test_a_file_past_max_path_under_the_longest_installed_root_is_refused(self):
        prefix = 'resources/components/web-ui/payload/ui/'
        at_limit = 'a' * (192 - len(prefix))
        (self.web / (at_limit + 'b')).write_text('web', encoding='utf-8')
        with self.assertRaisesRegex(ValueError, 'package_path_too_long'): self.stage()

    def test_a_helper_without_its_speech_dlls_beside_it_is_refused(self):
        (self.root / 'onnxruntime.dll').unlink()
        with self.assertRaisesRegex(ValueError, 'helper_file_missing: onnxruntime.dll'):
            package_windows.stage_host(self.output, self.electron_runtime, self.electron_dir, self.helper, 'Agentic Complex', '0.2.0')

    def test_a_later_build_has_a_higher_release_version(self):
        def semver(version):
            """SemVer2 precedence of MAJOR.MINOR.PATCH-<numeric prerelease> as a sortable key."""
            core, _, pre = version.partition('-')
            return [int(n) for n in core.split('.')], [int(n) for n in pre.split('.')]
        builds = ['20261121.1', '20261121.2', '20261121.10', '20261122', '20261122.1', '20261201.1']
        versions = [package_windows.release_version('0.2.0', build) for build in builds]
        self.assertEqual(sorted(versions, key=semver), versions)
        self.assertLess(semver(package_windows.release_version('0.2.0', '20291231.9')), semver(package_windows.release_version('0.2.1', '1')))


class WindowsExeTests(unittest.TestCase):
    @unittest.skipUnless(os.name == 'nt', 'kernel32 resource update: Windows only')
    def test_brand_replaces_the_icon_and_version_of_a_real_exe(self):
        with tempfile.TemporaryDirectory() as tmp:
            exe = Path(tmp, 'Agentic Complex.exe')
            exe.write_bytes(Path(sys.executable).read_bytes())
            read = windows_exe.brand(exe, icon=package_windows.ROOT / 'app/packaging/ui-art' / package_windows.ICON, product_name='Agentic Complex',
                                     app_version='0.2.0', build_version='20261121.1', executable=exe.name, description='Agentic Complex Helper')
            self.assertEqual(read['version'], dict(ProductName='Agentic Complex', FileDescription='Agentic Complex Helper', FileVersion='0.2.0',
                                                   ProductVersion='0.2.0', OriginalFilename=exe.name, BuildVersion='20261121.1'))
            self.assertEqual((read['icons'], read['icon_sizes']), (6, [16, 24, 32, 48, 64, 256]))
            self.assertEqual(len(read['icon_groups']), 1)


if __name__ == '__main__': unittest.main()
