"""package_windows.py stages the Windows portable directory from tiny build outputs under a path with a space."""
from contextlib import nullcontext
import io
import json
import os
import shutil
from pathlib import Path
import re
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import build_components
import component_manifest
import package_windows
import windows_exe
from test_harness_runtime import prepared_fixture, write_manifest
from test_build_components import fake_breeze, fake_gsv

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / 'agent/agentd/tests'))
from test_character_library import fixture as character_fixture
from character_library import Library, Package
LIBRARY = ROOT / 'protocol/character-library/fixtures/library'
FUSES = {'file': '', 'version': '1', 'fuses': {'RunAsNode': 'disabled'}}
PACK_ID = 'AgenticComplex'
BRANDING = {'version': {'ProductName': 'Agentic Complex'}, 'icons': 6, 'icon_groups': ['1'], 'icon_sizes': [256]}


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
        self.output = self.root / 'pack out'
        self.profile = self.root / 'release.json'
        self.profile.write_text(json.dumps(dict(schema='endfield-release-config/v1')), encoding='utf-8')
        fake_gsv(self, self.root)
        fake_breeze(self, self.root)

    def stage(self, **changes):
        args = dict(library=LIBRARY, python=self.python, harness_runtime=self.prepared,
                    web_dist=self.web, electron_runtime=self.electron_runtime, electron_dir=self.electron_dir,
                    helper=self.helper, renderer=self.renderer, fbx_tool=self.fbx_tool, music_tool=self.music_tool,
                    lzfse_lib=self.lzfse_lib, output=self.output,
                    build_version='20261121.1', vpk=self.root / 'vpk/vpk.exe', profile=self.profile,
                    product_name=None, app_version=None)
        args.update(changes)
        order, self.icon = [], None

        def pack(vpk, package, releases, version, title, icon, channel):
            order.append('vpk')
            self.icon = icon and icon.read_bytes()
            return [dict(file=PACK_ID + '-win-Setup.exe', bytes=1, sha256='0' * 64)]
        # The fixture's python.exe cannot run here; this interpreter compiles the zipped stdlib and the site instead.
        zip_stdlib, compile_tree = build_components.zip_stdlib, build_components.compile_tree
        with patch.object(build_components, 'python_version', return_value='3.12.10') as version, \
                patch.object(build_components, 'zip_stdlib', side_effect=lambda python, *a: zip_stdlib(Path(sys.executable), *a)), \
                patch.object(build_components, 'compile_tree', side_effect=lambda python, root: compile_tree(Path(sys.executable), root)), \
                patch.object(package_windows, 'brand', side_effect=lambda *a: order.append('brand') or BRANDING) as brand, \
                patch.object(package_windows, 'flip_fuses', side_effect=lambda *a: order.append('fuses') or FUSES) as fuses, \
                patch.object(package_windows, 'check_runtime_python') as check, \
                patch.object(package_windows, 'vpk_pack', side_effect=pack) as vpk:
            receipt = package_windows.stage(**args)
        self.brand, self.order, self.vpk = brand, order, vpk
        return receipt, version, fuses, check

    def art(self):
        """A UI art directory: art-manifest.json, a page image and the brand icon."""
        art = self.root / 'ui art'
        (art / 'brand').mkdir(parents=True); (art / 'common').mkdir()
        (art / 'brand/AppIcon-1024.png').write_bytes(windows_exe.write_png(256, 256, [bytearray(b'\x10\x20\x30\xff' * 256)] * 256))
        (art / 'common/tab.png').write_bytes(b'tab')
        files = [dict(key=f[:-4], file=f, sha256=package_windows.digest(art / f))
                 for f in ('brand/AppIcon-1024.png', 'common/tab.png')]
        (art / 'art-manifest.json').write_text(json.dumps(dict(schema='endfield-ui-art/v1', files=files)), encoding='utf-8')
        return art

    def files(self, root):
        return {path.relative_to(root).as_posix() for path in root.rglob('*') if path.is_file()}

    def test_the_portable_directory_has_the_shell_helper_renderer_and_components_in_place(self):
        receipt, version, fuses, check = self.stage()
        package = self.output / 'Agentic Complex'
        self.assertEqual(receipt['package'], package.name)
        files = self.files(package)
        self.assertEqual(receipt['files'], len(files))
        self.assertEqual(receipt['bytes'], sum((package / f).stat().st_size for f in files))
        self.assertEqual(receipt['fuses'], FUSES)
        top = {f for f in files if '/' not in f}
        # The one exe a user may start sits at the top; the helper and the renderer, which only the shell starts, are in bin\.
        self.assertEqual(top, {'Agentic Complex.exe', 'ffmpeg.dll', 'icudtl.dat', 'LICENSE'})
        self.assertEqual({f for f in files if f.startswith('bin/')},
                         {'bin/' + name for name in ('ac-helper.exe', 'sherpa-onnx-c-api.dll', 'onnxruntime.dll', 'efw.exe',
                                                     'depth_copy.spv', 'premultiply_alpha.spv')})
        for name in ('sherpa-onnx-c-api.dll', 'onnxruntime.dll'): self.assertEqual((package / 'bin' / name).read_text(encoding='utf-8'), 'dll ' + name)
        self.assertEqual(sorted(p.name for p in (package / 'licenses').iterdir()),
                         ['lzfse-LICENSE.txt', 'onnxruntime-LICENSE.txt', 'onnxruntime-ThirdPartyNotices.txt', 'sherpa-onnx-LICENSE.txt',
                          'volk-LICENSE.md'])
        self.assertEqual((package / 'Agentic Complex.exe').read_text(encoding='utf-8'), 'electron electron.exe')
        # Chromium's strings only in the languages kept; it falls back to en-US.pak for the others.
        self.assertEqual({f for f in files if f.startswith('locales/')},
                         {'locales/en-US.pak', 'locales/ja.pak', 'locales/zh-CN.pak', 'locales/zh-TW.pak'})
        self.assertNotIn('resources/default_app.asar', files)
        self.assertEqual({f for f in files if f.startswith('resources/app/')},
                         {'resources/app/package.json', 'resources/app/dist/main.mjs', 'resources/app/dist/preload.cjs',
                          'resources/app/dist/native/preview.node', *('resources/app/' + f for f in package_windows.VELOPACK_SDK_FILES)})
        self.assertIn('resources/app/node_modules/velopack/lib/native/velopack_nodeffi_win_x64_msvc.node', files)
        app = json.loads((package / 'resources/app/package.json').read_text(encoding='utf-8'))
        self.assertEqual(app, dict(name='agentic-complex-electron', productName='Agentic Complex', version='0.2.0', private=True,
                                   type='module', main='dist/main.mjs'))
        self.assertEqual((package / 'resources/parent_watch.py').read_bytes(), (ROOT / 'app/Resources/parent_watch.py').read_bytes())
        # The electron.exe the fuses were flipped in is the host payload's renamed one.
        self.assertEqual(Path(fuses.call_args.args[0]).name, 'Agentic Complex.exe')
        version.assert_called_once_with(self.python.resolve() / 'python.exe')
        # The relocation check runs the shipped python.exe, under the path with the space.
        python = package / 'resources/components/runtime.python/payload/python.exe'
        check.assert_called_once_with(python)
        self.assertIn(' ', str(python))

    def test_runtime_python_is_the_base_prefix_without_build_parts_and_the_locked_site(self):
        self.stage()
        runtime = self.output / 'Agentic Complex/resources/components/runtime.python/payload'
        files = self.files(runtime)
        for relative in ('python.exe', 'pythonw.exe', 'python312.dll', 'vcruntime140.dll', 'DLLs/_ssl.pyd', 'DLLs/libssl-3.dll',
                         'Lib/os.py', 'python312.zip', 'LICENSE.txt',
                         'licenses/numpy/LICENSE.txt'):
            self.assertIn(relative, files)
        self.assertNotIn('Lib/encodings/__init__.py', files)
        with zipfile.ZipFile(runtime / 'python312.zip') as packed: self.assertIn('encodings/__init__.py', packed.namelist())
        for relative in ('Lib/__pycache__/os.cpython-312.pyc', 'Lib/test/test_os.py', 'Lib/site-packages/host_only.py',
                         'Scripts/pip.exe', 'include/Python.h', 'libs/python312.lib', 'Doc/python.chm', 'Tools/i18n/msgfmt.py'):
            self.assertNotIn(relative, files)
        self.assertFalse([f for f in files if f.startswith('bin/')])
        # The build host's installer stays out.
        self.assertFalse([f for f in files if f.startswith(('Lib/site-packages/pip/', 'Lib/site-packages/pip-'))])

    def test_runtime_python_leaves_out_tests_stubs_pythonwin_and_the_stdlib_agentd_never_imports(self):
        for relative in ('Lib/ensurepip/__init__.py', 'Lib/venv/__init__.py', 'Lib/pydoc_data/topics.py', 'Lib/lib2to3/__init__.py'):
            (self.python / relative).parent.mkdir(parents=True); (self.python / relative).write_text('# python ' + relative, encoding='utf-8')
        site = self.prepared / 'python-site'
        for relative in ('numpy/core.py', 'numpy/core.pyi', 'numpy/tests/test_core.py'):
            (site / relative).parent.mkdir(parents=True, exist_ok=True); (site / relative).write_text('# site ' + relative, encoding='utf-8')
        write_manifest(self.prepared)
        self.stage()
        files = self.files(self.output / 'Agentic Complex/resources/components/runtime.python/payload')
        self.assertIn('Lib/site-packages/numpy/core.py', files)
        self.assertEqual([f for f in files if f.startswith(('Lib/ensurepip/', 'Lib/venv/', 'Lib/pydoc_data/', 'Lib/lib2to3/',
                          'Lib/site-packages/numpy/tests/', 'Lib/site-packages/pythonwin/')) or f.endswith('.pyi')
                          or f == 'Lib/site-packages/PyWin32.chm'], [])

    def test_every_manifest_and_the_lock_are_windows_x64_and_compose(self):
        self.stage()
        resources = self.output / 'Agentic Complex/resources'
        lock = json.loads((resources / 'composition.lock.json').read_text(encoding='utf-8'))
        self.assertEqual((lock['platform'], lock['edition'], lock['host']['id']), ('windows-x64', 'portable', 'host'))
        ids = {'runtime.python', 'harness.pi', 'agentd', 'voice.gsv', 'voice.breeze', 'web-ui', 'renderer'}
        self.assertEqual({ref['id'] for ref in lock['components']}, ids)
        manifests = {path.parent.name: json.loads(path.read_text(encoding='utf-8')) for path in (resources / 'components').glob('*/component.json')}
        self.assertEqual(set(manifests), ids | {'host'})
        self.assertEqual({doc['platform'] for doc in manifests.values()}, {'windows-x64'})
        c11 = component_manifest.c11
        for doc in manifests.values(): self.assertIsNone(c11.check_component(doc), doc['id'])
        self.assertIsNone(c11.check_lock(lock))
        self.assertIsNone(c11.check_composition(lock, list(manifests.values())))
        entries = {id: doc['entrypoints'] for id, doc in manifests.items()}
        self.assertEqual(entries['runtime.python'], {'python': 'python.exe'})
        self.assertEqual(entries['harness.pi'], {'node': 'node/node.exe'})
        self.assertEqual(entries['agentd']['fbx_tool'], 'tools/fbx-motion.exe')
        self.assertEqual(entries['agentd']['music_tool'], 'tools/music-decode.exe')
        self.assertEqual(entries['agentd']['lzfse_lib'], 'tools/lzfse-decode.dll')
        self.assertEqual(entries['host'], {'executable': 'Agentic Complex.exe'})
        self.assertEqual(entries['renderer'], {'executable': 'efw.exe'})
        self.assertEqual(manifests['agentd']['requires'], {'runtime.python': '3.12.10'})
        self.assertEqual(entries['voice.gsv'], {'server': 'bin/gsv_server.exe', 'sidecar': 'text-frontend/tools/text_sidecar.py'})
        self.assertEqual(manifests['voice.gsv']['requires'], {'runtime.python': '3.12.10'})
        # gsv_server.exe loads its ggml DLLs and the VC++ runtime from its own directory.
        self.assertEqual(sorted(path.name for path in (resources / 'components/voice.gsv/payload/bin').iterdir()),
                         ['ggml-base.dll', 'ggml-cpu.dll', 'ggml-vulkan.dll', 'ggml.dll', 'gsv_server.exe',
                          'msvcp140.dll', 'vcomp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll'])
        self.assertTrue((resources / 'components/voice.gsv/payload/LICENSES/Microsoft-VC-Runtime.txt').is_file())
        self.assertEqual((entries['voice.breeze'], manifests['voice.breeze']['requires']), ({'server': 'bin/breeze-server.exe'}, {}))
        # breeze-server.exe links ggml in: beside it only the VC++ runtime, in a directory of its own.
        self.assertEqual(sorted(path.name for path in (resources / 'components/voice.breeze/payload/bin').iterdir()),
                         ['breeze-server.exe', 'msvcp140.dll', 'vcomp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll'])
        self.assertTrue((resources / 'components/voice.breeze/payload/LICENSES/Microsoft-VC-Runtime.txt').is_file())
        self.assertEqual(manifests['renderer']['placed'], {name: 'bin/' + name for name in ('efw.exe', 'depth_copy.spv', 'premultiply_alpha.spv')})
        placed = manifests['host']['placed']
        self.assertEqual(list(placed)[:2], ['Agentic Complex.exe', 'bin/ac-helper.exe'])
        self.assertTrue({'resources/app', 'resources/parent_watch.py', 'locales', 'ffmpeg.dll'} <= set(placed))
        self.assertFalse({'resources', 'resources/default_app.asar', 'electron.exe'} & set(placed))
        package = self.output / 'Agentic Complex'
        for id in ('host', 'renderer'):
            for target in manifests[id]['placed'].values(): self.assertTrue((package / target).exists(), target)
        for id in ids - {'renderer'}:
            payload = resources / 'components' / id / 'payload'
            self.assertEqual(manifests[id]['tree_sha256'], component_manifest.tree_sha256(payload), id)
            for relative in manifests[id]['entrypoints'].values(): self.assertTrue((payload / relative).is_file(), relative)
        self.assertEqual((resources / 'components/agentd/payload/tools/fbx-motion.exe').read_text(encoding='utf-8'), 'fbx')
        self.assertEqual((resources / 'components/agentd/payload/tools/music-decode.exe').read_text(encoding='utf-8'), 'music')
        self.assertEqual((resources / 'components/agentd/payload/tools/lzfse-decode.dll').read_text(encoding='utf-8'), 'lzfse')
        self.assertTrue((resources / 'components/agentd/payload/licenses/lzfse').is_file())
        self.assertEqual((resources / 'components/harness.pi/payload/node/node.exe').read_bytes(), b'synthetic executable')
        self.assertFalse(list(self.output.glob('.components*')))

    def test_distribution_names_the_portable_layout_and_the_build(self):
        self.stage()
        distribution = json.loads((self.output / 'Agentic Complex/resources/distribution.json').read_text(encoding='utf-8'))
        catalog = json.loads((LIBRARY / 'current.json').read_text(encoding='utf-8'))
        self.assertEqual(distribution, dict(schema='endfield-distribution/v3', id='local.agenticcomplex.companion',
                                            layout='portable', port=48800, buildVersion='20261121.1',
                                            defaultCharacter=catalog.get('default_character')))

    def test_the_browser_host_sits_beside_agentd_where_the_shell_looks_for_it(self):
        self.stage()
        # app/electron/src/main/index.ts: resolve(agentdDir, '..', 'browser', 'native_host.py'), agentdDir the payload's agentd.
        payload = self.output / 'Agentic Complex/resources/components/agentd/payload'
        self.assertTrue((payload / 'agentd/codex_hook_forward.py').is_file())
        browser = payload / 'agentd' / '..' / 'browser'
        self.assertEqual(sorted(path.name for path in browser.iterdir()), ['extension-origin', 'native_host.py'])
        for name in ('native_host.py', 'extension-origin'):
            self.assertEqual((browser / name).read_bytes(), (ROOT / 'agent/browser' / name).read_bytes())

    def test_no_payload_is_staged_in_a_mkdtemp_directory(self):
        # On Windows mkdtemp's directory admits only its creator, and what is moved out of it keeps that ACL.
        with patch.object(tempfile, 'mkdtemp', wraps=tempfile.mkdtemp) as mkdtemp:
            self.stage()
        made = [dict(zip(('suffix', 'prefix', 'dir'), call.args), **call.kwargs) for call in mkdtemp.call_args_list]
        self.assertEqual([m for m in made if Path(m['dir']) == self.output], [])

    def test_an_existing_output_or_a_renderer_without_shaders_is_refused(self):
        self.output.mkdir()
        with self.assertRaisesRegex(ValueError, 'output already exists'): self.stage()
        self.output.rmdir()
        for path in self.renderer.glob('*.spv'): path.unlink()
        with self.assertRaisesRegex(ValueError, 'renderer_shaders_missing'): self.stage()

    def test_a_file_past_max_path_under_the_longest_installed_root_is_refused(self):
        prefix = 'resources/components/web-ui/payload/ui/'
        at_limit = 'a' * (192 - len(prefix))
        (self.web / at_limit).write_text('web', encoding='utf-8')
        self.stage()
        shutil.rmtree(self.output)
        (self.web / at_limit).unlink(); (self.web / (at_limit + 'b')).write_text('web', encoding='utf-8')
        with self.assertRaisesRegex(ValueError, f'^package_path_too_long: 1 over 192, longest {prefix}a+b$'): self.stage()

    def test_a_profile_of_another_schema_is_refused(self):
        self.profile.write_text(json.dumps(dict(schema='endfield-release-config/v0')), encoding='utf-8')
        with self.assertRaisesRegex(ValueError, 'Unsupported release profile'): self.stage()
        self.assertFalse(self.output.exists())

    def test_a_helper_without_its_speech_dlls_beside_it_is_refused(self):
        (self.root / 'onnxruntime.dll').unlink()
        with self.assertRaisesRegex(ValueError, 'helper_dll_missing: onnxruntime.dll'): self.stage()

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

    def test_the_ui_art_ships_in_the_pages_and_brands_the_exe_before_the_fuses(self):
        art = self.art()
        receipt, *_ = self.stage(ui_art=art)
        ui = self.output / 'Agentic Complex/resources/components/web-ui/payload/ui'
        self.assertEqual((ui / 'art/common/tab.png').read_bytes(), b'tab')
        # The exe's icon comes from the UI art itself; no page loads the app icon.
        self.assertFalse((ui / 'art/brand/AppIcon-1024.png').exists())
        self.assertEqual(receipt['ui_art'], dict(files=1, manifest_sha256=package_windows.digest(art / 'art-manifest.json')))
        self.assertEqual(self.order, ['brand', 'brand', 'brand', 'fuses', 'vpk'])
        calls = [(Path(call.args[0]).name, *call.args[1:])
                 for call in self.brand.call_args_list]
        self.assertEqual(sorted(calls), [(name, art, 'Agentic Complex', '0.2.0', '20261121.1')
                                         for name in ('Agentic Complex.exe', 'ac-helper.exe', 'efw.exe')])
        self.assertEqual(receipt['branding'], {name: BRANDING for name in ('Agentic Complex.exe', 'ac-helper.exe', 'efw.exe')})
        self.assertEqual(json.loads(json.dumps(receipt)), receipt)

    def test_the_props_package_ships_as_a_component_in_the_lock(self):
        props = self.root / 'built.acchar'; props.write_bytes(b'props zip')
        self.stage(props=props)
        resources = self.output / 'Agentic Complex/resources'
        self.assertEqual((resources / 'components/props.cardtable/payload/cardtable.acchar').read_bytes(), b'props zip')
        lock = json.loads((resources / 'composition.lock.json').read_text(encoding='utf-8'))
        self.assertIn('props.cardtable', [c['id'] for c in lock['components']])

    def test_without_ui_art_the_pages_have_none_and_the_exe_gets_only_its_version(self):
        receipt, *_ = self.stage()
        self.assertFalse((self.output / 'Agentic Complex/resources/components/web-ui/payload/ui/art').exists())
        self.assertIsNone(receipt['ui_art'])
        self.assertIsNone(self.brand.call_args.args[1])
        with patch.object(windows_exe, 'brand') as brand:
            package_windows.brand(Path('x.exe'), None, 'Agentic Complex', '0.2.0', '1')
            self.assertIsNone(brand.call_args.kwargs['icon_png'])
            self.assertEqual(brand.call_args.kwargs['executable'], 'x.exe')
            package_windows.brand(Path('x.exe'), self.art(), 'Agentic Complex', '0.2.0', '1')
            self.assertEqual(brand.call_args.kwargs['icon_png'][:8], b'\x89PNG\r\n\x1a\n')

    def test_contents_counts_entries_and_components_and_lists_large_and_removable_files(self):
        with patch.object(package_windows, 'LARGE_FILE', 2 * 1024 * 1024):
            receipt, *_ = self.stage()
        package = self.output / 'Agentic Complex'
        big = os.urandom(2 * 1024 * 1024)
        for relative in ('resources/components/harness.pi/payload/pi-runtime/node_modules/a/big.bin', 'big copy.bin'):
            (package / relative).parent.mkdir(parents=True, exist_ok=True); (package / relative).write_bytes(big)
        (package / 'resources/app/dist/main.mjs.map').write_text('map', encoding='utf-8')
        with patch.object(package_windows, 'LARGE_FILE', 2 * 1024 * 1024):
            found = package_windows.contents(package)
        files = self.files(package)
        top = {row['entry']: row for row in found['top']}
        self.assertEqual(set(top), {f.split('/')[0] for f in files})
        self.assertEqual(sum(row['files'] for row in top.values()), len(files))
        self.assertEqual(top['resources']['files'], len([f for f in files if f.startswith('resources/')]))
        components = {row['id']: row for row in found['components']}
        self.assertEqual(set(components), {'runtime.python', 'harness.pi', 'agentd', 'voice.gsv', 'voice.breeze', 'web-ui', 'renderer', 'host'})
        # host's are its placed paths (the exe, the runtime's files and resources\app) and its component.json.
        host = [f for f in files if '/' not in f and f != 'big copy.bin']
        host += [f for f in files if f.startswith(('bin/ac-helper.exe', 'bin/sherpa-onnx-c-api.dll', 'bin/onnxruntime.dll', 'locales/',
                                                   'licenses/', 'resources/app/', 'resources/components/host/'))]
        self.assertEqual(components['host']['files'], len(host + ['resources/parent_watch.py']))
        self.assertEqual(components['renderer']['files'], 4)
        self.assertEqual(sorted(row['path'] for row in found['large']),
                         ['big copy.bin', 'resources/components/harness.pi/payload/pi-runtime/node_modules/a/big.bin'])
        removable = {row['what']: row for row in found['removable']}
        self.assertEqual(removable['source maps (*.map)']['files'], 1)
        self.assertIn('resources/components/harness.pi/payload/pi-runtime/node_modules', removable)
        self.assertEqual(found['duplicates'], [dict(paths=['big copy.bin', 'resources/components/harness.pi/payload/pi-runtime/node_modules/a/big.bin'],
                                                    bytes=len(big))])
        self.assertEqual(receipt['contents']['large'], [])

    def test_the_staged_directory_is_packed_by_vpk_into_releases_and_the_receipt_lists_its_files(self):
        art = self.art()
        receipt, *_ = self.stage(ui_art=art, app_version='0.3.1', build_version='20261123.2')
        (vpk, package, releases, version, title, icon, channel), _ = self.vpk.call_args
        self.assertEqual((vpk, package, releases), (self.root / 'vpk/vpk.exe', self.output / 'Agentic Complex', self.output / 'releases'))
        self.assertEqual((version, title, channel), ('0.3.1-20261123.2', 'Agentic Complex', 'stable'))
        # The icon brand() embeds, only for vpk.
        self.assertEqual(self.icon, windows_exe.ico(windows_exe.icon((art / 'brand/AppIcon-1024.png').read_bytes())))
        self.assertFalse(icon.exists())
        self.assertEqual({k: receipt[k] for k in ('pack_id', 'version', 'releases')},
                         dict(pack_id=PACK_ID, version='0.3.1-20261123.2',
                              releases=[dict(file=PACK_ID + '-win-Setup.exe', bytes=1, sha256='0' * 64)]))
        self.stage(output=self.root / 'no art')
        self.assertIsNone(self.vpk.call_args.args[5])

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
        # Windows files an app's toasts and its toast setting under the Start menu shortcut's id: the one the shell takes
        # (setNotificationId) and the helper reads the setting of.
        shell_id = re.search(r"appId: '([^']+)'", (package_windows.ROOT / 'app/electron/src/common/config.ts').read_text(encoding='utf-8'))[1]
        self.assertEqual(options['--aumid'], shell_id)
        self.assertIn(f'CreateToastNotifierWithId(HStringReference(L"{shell_id}")',
                      (package_windows.ROOT / 'app/helpers/windows/src/ops_win32.cpp').read_text(encoding='utf-8'))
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

    def test_a_failed_download_of_the_previous_package_still_packs_the_full_one(self):
        def vpk(argv, **kwargs):
            if argv[1] == 'download': raise subprocess.CalledProcessError(1, argv)
            (self.root / 'releases').mkdir()
        with patch.object(package_windows.windows_setup, 'tool_with_setup', side_effect=lambda tool, _: nullcontext((str(tool),))), \
                patch.object(package_windows.subprocess, 'run', side_effect=vpk) as run, patch('sys.stderr', new_callable=io.StringIO) as stderr:
            package_windows.vpk_pack(Path('vpk.exe'), Path('pack'), self.root / 'releases', '0.2.0-1', 'Agentic Complex', None, 'stable')
        self.assertEqual([call.args[0][1] for call in run.call_args_list], ['download', 'pack'])
        self.assertEqual(len(stderr.getvalue().splitlines()), 1)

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
        # No default: two builds of one app_version must not publish the same version.
        done = subprocess.run([sys.executable, '-I', str(ROOT / 'tools/release/package_windows.py')], capture_output=True, text=True, encoding='utf-8', errors='replace')
        self.assertEqual(done.returncode, 2)
        required = done.stderr.splitlines()[-1].split('required: ')[1].split(', ')
        self.assertTrue({'--build-version', '--profile'} <= set(required), required)

    def test_the_velopack_lock_pins_vpk_to_the_shell_package(self):
        lock = json.loads((ROOT / 'app/packaging/velopack.lock.json').read_text(encoding='utf-8'))
        self.assertEqual(lock['version'], lock['npm_version'])
        # The other dependencies are bundled into dist/main.mjs; velopack is the one package_windows ships from node_modules.
        self.assertEqual(json.loads((ROOT / 'app/electron/package.json').read_text(encoding='utf-8'))['dependencies']['velopack'], lock['npm_version'])
        # The SDK vpk runs on: win-x64 at the top, as the Windows host reads it, and osx-arm64 for release.py.
        sdk = lock['dotnet_sdk']
        for platform, entry in (('win-x64', sdk), ('osx-arm64', sdk['platforms']['osx-arm64'])):
            with self.subTest(platform=platform):
                self.assertEqual((entry['platform'], entry['version']), (platform, sdk['version']))
                self.assertRegex(entry['archive'], rf'^dotnet-sdk-{re.escape(sdk["version"])}-{platform}\.(zip|tar\.gz)$')
                self.assertEqual(entry['url'], f'https://builds.dotnet.microsoft.com/dotnet/Sdk/{sdk["version"]}/{entry["archive"]}')
                self.assertRegex(entry['sha512'], '^[0-9a-f]{128}$')


class WindowsExeTests(unittest.TestCase):
    def test_the_icon_is_png_images_of_each_size_in_one_ico_and_one_group(self):
        rows = [bytearray(b''.join(bytes((min(x, 255), min(y, 255), 0, 255 if x > 10 else 0)) for x in range(300))) for y in range(300)]
        images = windows_exe.icon(windows_exe.write_png(300, 300, rows))
        self.assertEqual(list(images), list(windows_exe.ICON_SIZES))
        for size, png in images.items():
            width, height, decoded = windows_exe.read_png(png)
            self.assertEqual((width, height, len(decoded)), (size, size, size))
        # The transparent columns stay without colour; the opaque ones keep theirs.
        first = windows_exe.read_png(images[256])[2][0]
        self.assertEqual((first[:4], first[-4:]), (bytes(4), bytes((255, 0, 0, 255))))
        ico = windows_exe.ico(images)
        self.assertEqual(ico[:6], b'\0\0\1\0' + bytes((len(images), 0)))
        width, height, _, _, planes, bits, size, offset = struct.unpack('<BBBBHHII', ico[6:22])
        self.assertEqual((width, height, planes, bits, ico[offset:offset + size]), (0, 0, 1, 32, images[256]))
        group = windows_exe.group_icon(images)
        self.assertEqual(len(group), 6 + 14 * len(images))
        self.assertEqual(group[6 + 14 * 5 + 12:], b'\x06\x00')
        with self.assertRaisesRegex(ValueError, 'square'):
            windows_exe.icon(windows_exe.write_png(300, 200, rows[:200]))

    def test_the_version_resource_holds_the_product_name_and_versions(self):
        data = windows_exe.version_info('Agentic Complex', '0.2.0', '20261121.1', 'Agentic Complex.exe')
        self.assertEqual(struct.unpack('<HHH', data[:6]), (len(data), 52, 0))
        self.assertEqual(data[6:38].decode('utf-16-le'), 'VS_VERSION_INFO\0')
        self.assertEqual(struct.unpack('<5I', data[40:60]), (0xFEEF04BD, 0x10000, 0x00000002, 0, 0x00000002))
        for key, value in (('ProductName', 'Agentic Complex'), ('OriginalFilename', 'Agentic Complex.exe'), ('FileVersion', '0.2.0'),
                           ('BuildVersion', '20261121.1')):
            with self.subTest(key):
                at = data.index((key + '\0').encode('utf-16-le'))
                length, chars, kind = struct.unpack('<HHH', data[at - 6:at])
                self.assertEqual((chars, kind), (len(value) + 1, 1))
                self.assertEqual(data[at - 6 + length - 2 * chars:at - 6 + length].decode('utf-16-le'), value + '\0')
        for text in ('040904b0', 'StringFileInfo', 'VarFileInfo', 'Translation'):
            self.assertIn(text.encode('utf-16-le'), data)
        self.assertEqual(windows_exe.version_numbers('1.2'), [1, 2, 0, 0])
        for bad in ('20261121.1', '1.2.3.4.5', 'x'):
            with self.subTest(bad), self.assertRaises(ValueError):
                windows_exe.version_numbers(bad)

    @unittest.skipUnless(os.name == 'nt', 'kernel32 resource update: Windows only')
    def test_brand_replaces_the_icon_and_version_of_a_real_exe(self):
        with tempfile.TemporaryDirectory() as tmp:
            exe = Path(tmp, 'Agentic Complex.exe')
            exe.write_bytes(Path(sys.executable).read_bytes())
            rows = [bytearray(b'\x10\x20\x30\xff' * 256) for _ in range(256)]
            read = windows_exe.brand(exe, icon_png=windows_exe.write_png(256, 256, rows), product_name='Agentic Complex',
                                     app_version='0.2.0', build_version='20261121.1', executable=exe.name)
            self.assertEqual(read['version'], dict(ProductName='Agentic Complex', FileDescription='Agentic Complex', FileVersion='0.2.0',
                                                   ProductVersion='0.2.0', OriginalFilename=exe.name, BuildVersion='20261121.1'))
            self.assertEqual((read['icons'], read['icon_sizes']), (len(windows_exe.ICON_SIZES), list(windows_exe.ICON_SIZES)))
            self.assertEqual(len(read['icon_groups']), 1)


if __name__ == '__main__': unittest.main()
