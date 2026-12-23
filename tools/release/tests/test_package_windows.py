"""package_windows.py stages the Windows portable directory from tiny build outputs under a path with a space."""
from contextlib import nullcontext
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import build_components
import package_windows
import windows_exe
from character_library import container
from test_harness_runtime import prepared_fixture, write_manifest
from test_build_components import fake_breeze, fake_gsv

FUSES = {'file': '', 'version': '1', 'fuses': {'RunAsNode': 'disabled'}}
PACK_ID = 'AgenticComplex'
BRANDING = {'version': {'ProductName': 'Agentic Complex'}, 'icons': 6, 'icon_groups': ['1'], 'icon_sizes': [256]}


def card_table_inputs(root):
    """One table entry for the renderer and one shop item for the overlay."""
    props, game_ui = root / 'props.acchar', root / 'artwork'
    container.write(props, {'interaction/cardtable.json': b'{"group":"table"}'})
    shop = game_ui / 'cardtable/shop'
    shop.mkdir(parents=True)
    (shop / 'catalogue.json').write_text('{"goods":[{"id":"sample","name":"Sample"}]}', encoding='utf-8')
    return props, game_ui


def check_card_table(test, components):
    props = container.Package(components / 'props.cardtable/payload/cardtable.acchar')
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
        # pywin32's IDE and help file, which every Windows site has.
        for relative in ('pythonwin/win32ui.pyd', 'PyWin32.chm'):
            (self.prepared / 'python-site' / relative).parent.mkdir(exist_ok=True)
            (self.prepared / 'python-site' / relative).write_text('site ' + relative, encoding='utf-8')
        write_manifest(self.prepared)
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
            (self.electron_dir / 'dist' / name).parent.mkdir(exist_ok=True); (self.electron_dir / 'dist' / name).write_text('shell ' + name, encoding='utf-8')
        # npm ci's velopack, with the native modules of every platform, and its loader.
        for relative in (*package_windows.VELOPACK_SDK_FILES, 'node_modules/velopack/lib/index.d.ts',
                         'node_modules/velopack/lib/native/velopack_nodeffi_osx.node', 'node_modules/esbuild/package.json'):
            (self.electron_dir / relative).parent.mkdir(parents=True, exist_ok=True); (self.electron_dir / relative).write_text('npm ' + relative, encoding='utf-8')
        self.helper = self.root / 'ac-helper.exe'; self.helper.write_text('helper', encoding='utf-8')
        # build.bat puts the speech runtime's DLLs beside ac-helper.exe.
        for name in ('sherpa-onnx-c-api.dll', 'onnxruntime.dll'): (self.root / name).write_text('dll ' + name, encoding='utf-8')
        self.renderer = self.root / 'renderer'; self.renderer.mkdir()
        # run.bat's build directory: the QA build efw-qa.exe and the objects beside efw.exe and its .spv stay out of the release.
        for name in ('efw.exe', 'efw-qa.exe', 'depth_copy.spv', 'premultiply_alpha.spv', 'main.obj', 'product.txt'):
            (self.renderer / name).write_text('renderer ' + name, encoding='utf-8')
        self.fbx_tool = self.root / 'fbx-motion.exe'; self.fbx_tool.write_text('fbx', encoding='utf-8')
        self.music_tool = self.root / 'music-decode.exe'; self.music_tool.write_text('music', encoding='utf-8')
        self.lzfse_lib = self.root / 'lzfse-decode.dll'; self.lzfse_lib.write_text('lzfse', encoding='utf-8')
        self.image_lib = self.root / 'image-decode.dll'; self.image_lib.write_text('image', encoding='utf-8')
        self.fbx_model_tool = self.root / 'fbx-model.exe'; self.fbx_model_tool.write_text('fbx model', encoding='utf-8')
        self.renderer_licenses = {name: self.root / name for name in package_windows.RENDERER_LICENSES}
        for name, path in self.renderer_licenses.items(): path.write_text('license ' + name, encoding='utf-8')
        self.output = self.root / 'pack out'
        self.profile = self.root / 'release.json'
        self.profile.write_text(json.dumps(dict(schema='endfield-release-config/v1')), encoding='utf-8')
        fake_gsv(self, self.root)
        fake_breeze(self, self.root)

    def stage(self, **changes):
        library = self.root / 'empty'
        library.mkdir(exist_ok=True)
        args = dict(library=library, python=self.python, harness_runtime=self.prepared,
                    web_dist=self.web, electron_runtime=self.electron_runtime, electron_dir=self.electron_dir,
                    helper=self.helper, renderer=self.renderer, fbx_tool=self.fbx_tool, music_tool=self.music_tool,
                    lzfse_lib=self.lzfse_lib, image_lib=self.image_lib, fbx_model_tool=self.fbx_model_tool, output=self.output,
                    build_version='20261121.1', vpk=self.root / 'vpk/vpk.exe', profile=self.profile,
                    product_name=None, app_version=None)
        args.update(changes)
        # The fixture's python.exe cannot run here; this interpreter compiles the zipped stdlib and the site instead.
        zip_stdlib, compile_tree = build_components.zip_stdlib, build_components.compile_tree
        with patch.object(build_components, 'python_version', return_value='3.12.10'), \
                patch.object(build_components, 'zip_stdlib', side_effect=lambda python, *a: zip_stdlib(Path(sys.executable), *a)), \
                patch.object(build_components, 'compile_tree', side_effect=lambda python, root: compile_tree(Path(sys.executable), root)), \
                patch.object(package_windows, 'brand', return_value=BRANDING), \
                patch.object(package_windows, 'flip_fuses', return_value=FUSES), \
                patch.object(package_windows, 'RENDERER_LICENSES', self.renderer_licenses), \
                patch.object(package_windows, 'check_runtime_python') as check, \
                patch.object(package_windows, 'vpk_pack', return_value=[]):
            receipt = package_windows.stage(**args)
        return receipt, check

    def test_the_portable_directory_has_the_shell_helper_renderer_and_components_in_place(self):
        props, game_ui = card_table_inputs(self.root)
        receipt, check = self.stage(props=props, game_ui=game_ui)
        package = self.output / 'Agentic Complex'
        check_card_table(self, package / 'resources/components')
        self.assertEqual(receipt['fuses'], FUSES)
        app = package / 'resources/app'
        entry = json.loads((app / 'package.json').read_text(encoding='utf-8'))['main']
        self.assertTrue((app / entry).is_file())
        runtime = 'resources/components/runtime.python/payload/python.exe'
        for name in ('Agentic Complex.exe', 'bin/ac-helper.exe', 'bin/efw.exe', runtime,
                     'bin/sherpa-onnx-c-api.dll', 'bin/onnxruntime.dll', 'resources/app/dist/native/preview.node',
                     'resources/app/node_modules/velopack/lib/native/velopack_nodeffi_win_x64_msvc.node',
                     'resources/components/agentd/payload/browser/native_host.py',
                     *('resources/components/agentd/payload/tools/' + tool for tool in ('music-decode.exe', 'image-decode.dll', 'fbx-model.exe'))):
            self.assertTrue((package / name).is_file(), name)
        check.assert_called_once_with(package / runtime)

    def test_the_self_tests_shaders_stay_out_of_the_release(self):
        (self.renderer / 'selftest_pattern_2d.spv').write_text('renderer', encoding='utf-8')
        self.assertEqual(package_windows.stage_renderer(self.root / 'staged', self.renderer),
                         ['efw.exe', 'depth_copy.spv', 'premultiply_alpha.spv'])

    def test_the_ui_arts_icon_is_beside_the_app_for_a_portable_copys_notifications(self):
        art = self.root / 'ui-art'; (art / 'brand').mkdir(parents=True)
        (art / 'art-manifest.json').write_text(json.dumps(dict(files=[])), encoding='utf-8')
        (art / 'brand/AppIcon-1024.png').write_bytes(windows_exe.write_png(256, 256, [bytes(1024)] * 256))
        self.stage(ui_art=art)
        self.assertEqual(windows_exe.read_png((self.output / 'Agentic Complex/resources/AppIcon.png').read_bytes())[:2], (256, 256))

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
        with self.assertRaisesRegex(ValueError, 'helper_dll_missing: onnxruntime.dll'):
            package_windows.stage_host(self.output, self.electron_runtime, self.electron_dir, self.helper, 'Agentic Complex', '0.2.0')

    def test_the_relocation_check_runs_python_with_only_systemroot_and_appdata_and_needs_its_own_prefix(self):
        python = self.root / 'Agentic Complex/resources/components/runtime.python/payload/python.exe'
        prefix = str(python.parent)
        for stdout, code, error in ((json.dumps([prefix, [prefix, prefix + os.sep + 'Lib']]), 0, None),
                                    (json.dumps([prefix, ['C:\\Python312\\Lib']]), 0, 'runtime_python_path_outside'),
                                    (json.dumps(['C:\\Python312', []]), 0, 'runtime_python_prefix'),
                                    ('', 1, 'runtime_python_import_failed: .*No module named win32api')):
            with self.subTest(error), patch.object(package_windows.subprocess, 'run') as run, \
                    patch.dict(package_windows.os.environ, {'APPDATA': 'C:\\Users\\u\\AppData\\Roaming', 'PATH': 'C:\\Python312'}):
                run.return_value = package_windows.subprocess.CompletedProcess([], code, stdout,
                                                                               'Traceback\nModuleNotFoundError: No module named win32api\n')
                if error is None: package_windows.check_runtime_python(python)
                else:
                    with self.assertRaisesRegex(ValueError, error): package_windows.check_runtime_python(python)
                argv, env = run.call_args.args[0], run.call_args.kwargs['env']
                self.assertEqual(argv[:4], [str(python), '-I', '-B', '-c'])
                for module in ('ssl', 'sqlite3', 'ctypes', 'httpx', 'jwt', 'mcp', 'numpy', 'pydantic_core', 'cryptography',
                               'win32api', 'onnxruntime', 'opencc', 'fasttext', 'jieba', 'pyopenjtalk', 'nltk', 'pypinyin'):
                    self.assertIn(module, argv[4])
                # Its import would download NLTK data.
                self.assertNotIn('g2p_en', argv[4])
                # nltk's import finds its default download directory from APPDATA, as in agentd's child environment.
                self.assertEqual(set(env), {'SYSTEMROOT', 'APPDATA'})
                self.assertEqual(env['APPDATA'], 'C:\\Users\\u\\AppData\\Roaming')

    def test_vpk_packs_the_main_exe_under_the_stable_id_and_its_files_are_listed(self):
        releases = self.root / 'releases'
        written = {PACK_ID + '-win-Setup.exe': b'setup', PACK_ID + '-0.2.0-20261121.1-full.nupkg': b'full',
                   PACK_ID + '-win-Portable.zip': b'portable zip', 'releases.win.json': b'{}'}

        def vpk(argv, **kwargs):
            if argv[1] != 'pack': return
            releases.mkdir()
            for name, data in written.items(): (releases / name).write_bytes(data)
        with patch.object(package_windows.windows_setup, 'tool_with_setup', side_effect=lambda tool, _: nullcontext((str(tool),))), \
                patch.object(package_windows.subprocess, 'run', side_effect=vpk) as run:
            found = package_windows.vpk_pack(Path('C:/vpk/vpk.exe'), Path('C:/out/Agentic Complex'), releases, '0.2.0-20261121.1',
                                             'Agentic Complex', Path('C:/out/AppIcon.ico'), 'stable')
        # Before the pack: the previous full package, from which vpk pack builds the delta.
        self.assertEqual([call.args[0][1] for call in run.call_args_list], ['download', 'pack'])
        argv = run.call_args.args[0]
        options = dict(zip(argv[2:-2:2], argv[3:-2:2]))
        self.assertEqual((options['--packId'], options['--mainExe']), (PACK_ID, 'Agentic Complex.exe'))
        self.assertEqual(options['--aumid'], 'local.agenticcomplex.companion')
        self.assertNotIn(' ', PACK_ID)
        self.assertTrue(run.call_args.kwargs['check'])
        self.assertEqual(found, [dict(file=name, bytes=len(written[name]), sha256=package_windows.digest(releases / name))
                                 for name in sorted(written)])
        with patch.object(package_windows.windows_setup, 'tool_with_setup', side_effect=lambda tool, _: nullcontext((str(tool),))), \
                patch.object(package_windows.subprocess, 'run') as run:
            package_windows.vpk_pack(Path('vpk.exe'), Path('pack'), releases, '0.2.0-1', 'Agentic Complex', None, 'beta')
        self.assertNotIn('--icon', run.call_args.args[0])
        self.assertEqual(run.call_args.args[0][run.call_args.args[0].index('--channel') + 1], 'win-x64-beta')
        self.assertEqual(run.call_args_list[0].args[0][5:7], ['--channel', 'win-x64-beta'])

    def test_the_release_version_is_the_app_version_with_the_build_as_prerelease_rising_with_the_build(self):
        self.assertEqual(package_windows.release_version('0.2.0', '20261121.1'), '0.2.0-20261121.1')

        def semver(version):
            """SemVer2 precedence of MAJOR.MINOR.PATCH-<numeric prerelease> as a sortable key."""
            core, _, pre = version.partition('-')
            return [int(n) for n in core.split('.')], [int(n) for n in pre.split('.')]
        builds = ['20261121.1', '20261121.2', '20261121.10', '20261122', '20261122.1', '20261201.1']
        versions = [package_windows.release_version('0.2.0', build) for build in builds]
        self.assertEqual(sorted(versions, key=semver), versions)
        self.assertLess(semver(package_windows.release_version('0.2.0', '20291231.9')), semver(package_windows.release_version('0.2.1', '1')))
        for app, build, error in (('0.2', '20261121.1', 'app_version_not_semver'), ('0.2.0-rc', '1', 'app_version_not_semver'),
                                  ('0.2.0', '20261121.01', 'build_version_not_numeric'), ('0.2.0', '2026-11-21', 'build_version_not_numeric'),
                                  ('0.2.0', '', 'build_version_not_numeric')):
            with self.subTest(app=app, build=build), self.assertRaisesRegex(ValueError, error):
                package_windows.release_version(app, build)
        # Refused before anything is written.
        with self.assertRaisesRegex(ValueError, 'build_version_not_numeric'): self.stage(build_version='x')
        self.assertFalse(self.output.exists())


class WindowsExeTests(unittest.TestCase):
    @unittest.skipUnless(os.name == 'nt', 'kernel32 resource update: Windows only')
    def test_brand_replaces_the_icon_and_version_of_a_real_exe(self):
        with tempfile.TemporaryDirectory() as tmp:
            exe = Path(tmp, 'Agentic Complex.exe')
            exe.write_bytes(Path(sys.executable).read_bytes())
            rows = [bytearray(b'\x10\x20\x30\xff' * 256) for _ in range(256)]
            read = windows_exe.brand(exe, icon_png=windows_exe.write_png(256, 256, rows), product_name='Agentic Complex',
                                     app_version='0.2.0', build_version='20261121.1', executable=exe.name, description='Agentic Complex Helper')
            self.assertEqual(read['version'], dict(ProductName='Agentic Complex', FileDescription='Agentic Complex Helper', FileVersion='0.2.0',
                                                   ProductVersion='0.2.0', OriginalFilename=exe.name, BuildVersion='20261121.1'))
            self.assertEqual((read['icons'], read['icon_sizes']), (len(windows_exe.ICON_SIZES), list(windows_exe.ICON_SIZES)))
            self.assertEqual(len(read['icon_groups']), 1)

    def test_task_manager_tells_the_shell_helper_and_renderer_apart(self):
        with patch.object(package_windows.windows_exe, 'brand', return_value={}) as brand:
            for name in ('Agentic Complex.exe', 'ac-helper.exe', 'efw.exe'):
                package_windows.brand(Path('staged') / name, None, 'Agentic Complex', '0.2.0', '20261121.1')
        self.assertEqual([call.kwargs['description'] for call in brand.call_args_list],
                         ['Agentic Complex', 'Agentic Complex Helper', 'Agentic Complex Renderer'])


if __name__ == '__main__': unittest.main()
