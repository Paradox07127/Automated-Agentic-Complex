from concurrent.futures import ThreadPoolExecutor
import csv
import hashlib
import importlib.util
import json
import marshal
import re
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import build_components
from harness_runtime import inventory_tree, python_pins
from test_harness_runtime import prepared_fixture

ROOT = Path(__file__).resolve().parents[3]
FAKE_PYTHON = '#!/bin/sh\ncase "$*" in *python_version*) printf "3.12.99\\n";; *) exec "' + sys.executable + '" "$@";; esac\n'
# voice/gsv/build_mac.sh's interface: it writes OUT_DIR/gsv_server. This one also counts its runs beside itself.
FAKE_GSV_BUILD = ('#!/bin/bash\nset -e\necho built >> "$(dirname "$0")/builds"\n'
                  'printf \'#!/bin/sh\\necho "gsv_server 0.1.3"\\n\' > "$1/gsv_server"\nchmod 755 "$1/gsv_server"\n')
# voice/gsv/build_windows.py's interface: it writes OUT_DIR/gsv_server.exe and the ggml DLLs. This one also counts its runs.
FAKE_GSV_WINDOWS_BUILD = ('import pathlib, sys\nhere = pathlib.Path(__file__).parent; out = pathlib.Path(sys.argv[1])\n'
                          'with (here / "windows-builds").open("a") as count: count.write("built\\n")\n'
                          'for name in ' + repr(build_components.GSV_WINDOWS_FILES) + ': (out / name).write_text("built " + name)\n')
# voice/gsv/stage_frontend.py's interface: it writes <out_dir>/tools/text_sidecar.py, frontend/ and LICENSES/.
FAKE_GSV_FRONTEND = ('import pathlib, sys\nout = pathlib.Path(sys.argv[1])\n'
                     'for name in ("tools/text_sidecar.py", "frontend/__init__.py", "LICENSES/gsv.cpp-LICENSE"):\n'
                     '    (out / name).parent.mkdir(parents=True, exist_ok=True); (out / name).write_text("frontend " + name)\n')
VC_RUNTIME = ('Microsoft.VC143.CRT/msvcp140.dll', 'Microsoft.VC143.CRT/vcruntime140.dll', 'Microsoft.VC143.CRT/vcruntime140_1.dll',
              'Microsoft.VC143.OpenMP/vcomp140.dll')
# voice/breeze/build_mac.sh's interface: it writes OUT_DIR/breeze-server. This one also counts its runs beside itself.
FAKE_BREEZE_BUILD = ('#!/bin/bash\nset -e\necho built >> "$(dirname "$0")/builds"\n'
                     'printf \'#!/bin/sh\\necho "breeze-server"\\n\' > "$1/breeze-server"\nchmod 755 "$1/breeze-server"\n')
# voice/breeze/build_windows.py's interface: it writes OUT_DIR/breeze-server.exe alone. This one also counts its runs.
FAKE_BREEZE_WINDOWS_BUILD = ('import pathlib, sys\nhere = pathlib.Path(__file__).parent\n'
                             'with (here / "windows-builds").open("a") as count: count.write("built\\n")\n'
                             '(pathlib.Path(sys.argv[1]) / "breeze-server.exe").write_text("built breeze-server.exe")\n')


def sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def fake_studio(test, root):
    """A Visual Studio redist under root that build_components finds; returns the vc_runtime pin of its DLLs."""
    studio = Path(root) / 'Visual Studio'
    for relative in VC_RUNTIME:
        path = studio / 'VC/Redist/MSVC/14.44.1/x64' / relative
        path.parent.mkdir(parents=True, exist_ok=True); path.write_text('vc ' + relative, encoding='utf-8')
    test.enterContext(patch.object(build_components, 'visual_studios', return_value=[Path(root) / 'Other Studio', studio]))
    return dict(redist='14.44.1', files={relative: sha256(studio / 'VC/Redist/MSVC/14.44.1/x64' / relative) for relative in VC_RUNTIME})


def fake_gsv(test, root):
    """Points build_components at a synthetic voice/gsv under root (the build scripts and the frontend stager above and
    licenses), a Visual Studio redist under root and a gsv cache under root; returns the synthetic voice/gsv."""
    gsv = Path(root) / 'gsv'; (gsv / 'LICENSES/windows').mkdir(parents=True)
    (gsv / 'build_mac.sh').write_text(FAKE_GSV_BUILD, encoding='utf-8')
    (gsv / 'build_windows.py').write_text(FAKE_GSV_WINDOWS_BUILD, encoding='utf-8')
    (gsv / 'stage_frontend.py').write_text(FAKE_GSV_FRONTEND, encoding='utf-8')
    (gsv / 'LICENSES/gsv.cpp-MIT.txt').write_text('gsv.cpp MIT', encoding='utf-8')
    (gsv / 'LICENSES/windows/Microsoft-VC-Runtime.txt').write_text('vc runtime terms', encoding='utf-8')
    (gsv / 'lock.json').write_text(json.dumps(dict(version='0.1.3', vc_runtime=fake_studio(test, root))), encoding='utf-8')
    test.enterContext(patch.object(build_components, 'GSV', gsv))
    test.enterContext(patch.object(build_components, 'GSV_CACHE', Path(root) / 'gsv cache'))
    return gsv


def fake_breeze(test, root):
    """Points build_components at a synthetic voice/breeze under root (the build scripts above and licenses), a Visual
    Studio redist under root and a breeze cache under root; returns the synthetic voice/breeze."""
    breeze = Path(root) / 'breeze'; (breeze / 'LICENSES/windows').mkdir(parents=True)
    (breeze / 'build_mac.sh').write_text(FAKE_BREEZE_BUILD, encoding='utf-8')
    (breeze / 'build_windows.py').write_text(FAKE_BREEZE_WINDOWS_BUILD, encoding='utf-8')
    (breeze / 'LICENSES/Breeze-TTS-2.cpp-Apache-2.0.txt').write_text('Breeze-TTS-2.cpp Apache-2.0', encoding='utf-8')
    (breeze / 'LICENSES/windows/Microsoft-VC-Runtime.txt').write_text('vc runtime terms', encoding='utf-8')
    (breeze / 'lock.json').write_text(json.dumps(dict(vc_runtime=fake_studio(test, root))), encoding='utf-8')
    test.enterContext(patch.object(build_components, 'BREEZE', breeze))
    test.enterContext(patch.object(build_components, 'BREEZE_CACHE', Path(root) / 'breeze cache'))
    return breeze


def fake_meshoptimizer_license(test, root):
    """Points build_components at a synthetic meshoptimizer license under root: a public checkout lacks the renderer sources."""
    license = Path(root) / 'meshoptimizer-LICENSE.md'; license.write_text('meshoptimizer MIT', encoding='utf-8')
    test.enterContext(patch.object(build_components, 'MESHOPTIMIZER_LICENSE', license))


class BuildComponentsTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.stage = self.root / 'stage'; self.stage.mkdir()
        self.python = self.root / 'python'; (self.python / 'bin').mkdir(parents=True)
        # The test's own interpreter compiles the standard library zip.
        (self.python / 'bin/python3.12').write_text(FAKE_PYTHON, encoding='utf-8')
        (self.python / 'bin/python3.12').chmod(0o755)
        (self.python / 'bin/python3').symlink_to('python3.12')
        inherited = self.python / 'lib/python3.12/site-packages'; inherited.mkdir(parents=True)
        (inherited / 'inherited.py').write_text('must be replaced', encoding='utf-8')
        self.prepared = prepared_fixture(self.root / 'prepared')
        self.pins = python_pins()
        site = self.prepared / 'python-site'
        self.add_files(site, 'pydantic', {'pydantic/__init__.py': "'locked pydantic'",
                                        'shared/dependency.py': "'shared dependency'"})
        self.web = self.root / 'web'; (self.web / 'assets').mkdir(parents=True)
        for name in ('main.html', 'stack.html', 'assets/main.js'):
            (self.web / name).write_text('web ' + name, encoding='utf-8')
        self.art = self.root / 'art'; (self.art / 'brand').mkdir(parents=True)
        icon = self.art / 'brand/AppIcon.icns'; icon.write_bytes(b'icon')
        (self.art / 'art-manifest.json').write_text(json.dumps(dict(files=[
            dict(file='brand/AppIcon.icns', sha256=hashlib.sha256(icon.read_bytes()).hexdigest())])), encoding='utf-8')
        self.fbx_tool = self.root / 'fbx-motion'; self.fbx_tool.write_text('#!/bin/sh\n', encoding='utf-8'); self.fbx_tool.chmod(0o755)
        self.lzfse_lib = self.root / 'liblzfse-decode.dylib'; self.lzfse_lib.write_bytes(b'library')
        self.image_lib = self.root / 'libimage-decode.dylib'; self.image_lib.write_bytes(b'library')
        self.fbx_model_tool = self.root / 'fbx-model'; self.fbx_model_tool.write_bytes(b'tool')
        self.gsv = fake_gsv(self, self.root)
        self.breeze = fake_breeze(self, self.root)
        fake_meshoptimizer_license(self, self.root)
        self.update_prepared_manifest()

    def add_files(self, site, name, files):
        info = site / (name.replace('-', '_') + '-' + self.pins[name] + '.dist-info')
        with (info / 'RECORD').open('a', newline='', encoding='utf-8') as stream:
            writer = csv.writer(stream)
            for relative, text in files.items():
                target = site / relative; target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(text, encoding='utf-8')
                writer.writerow([relative, '', ''])

    def update_prepared_manifest(self):
        path = self.prepared / 'manifest.json'
        manifest = json.loads(path.read_text(encoding='utf-8'))
        manifest['files'] = inventory_tree(self.prepared)
        path.write_text(json.dumps(manifest), encoding='utf-8')

    def stage_components(self):
        return build_components.stage_components(self.stage, python=self.python,
            harness_runtime=self.prepared, web_dist=self.web, ui_art=self.art,
            build_version='20261106.1', fbx_tool=self.fbx_tool, lzfse_lib=self.lzfse_lib,
            image_lib=self.image_lib, fbx_model_tool=self.fbx_model_tool)

    def files(self, root):
        return {path.relative_to(root).as_posix(): path.read_bytes()
                for path in root.rglob('*') if path.is_file()}

    def test_a_public_checkout_without_the_renderer_sources_stages_agentd_without_the_meshoptimizer_license(self):
        with patch.object(build_components, 'RENDERER_SOURCES', self.root / 'no-private'):
            self.stage_components()
        self.assertFalse((self.stage / 'agentd/payload/licenses/meshoptimizer').exists())
        for name in ('ufbx', 'lzfse', 'stb_image', 'bc7enc'): self.assertTrue((self.stage / 'agentd/payload/licenses' / name).is_file(), name)

    def test_pi_ships_without_its_examples_and_doc_images_while_other_packages_keep_theirs(self):
        kept = ('node_modules/@earendil-works/pi-coding-agent/docs/guide.md',
                'node_modules/@earendil-works/pi-coding-agent/dist/index.js', 'node_modules/other/examples/keep.js')
        dropped = ('node_modules/@earendil-works/pi-coding-agent/examples/extensions/x/a.wasm',
                   'node_modules/@earendil-works/pi-coding-agent/docs/images/a.png')
        for relative in kept + dropped:
            (self.prepared / 'pi-runtime' / relative).parent.mkdir(parents=True, exist_ok=True)
            (self.prepared / 'pi-runtime' / relative).write_text(relative, encoding='utf-8')
        self.stage_components()
        runtime = self.stage / 'harness.pi/payload/pi-runtime'
        for relative in kept: self.assertTrue((runtime / relative).is_file(), relative)
        for relative in ('node_modules/@earendil-works/pi-coding-agent/examples',
                         'node_modules/@earendil-works/pi-coding-agent/docs/images'):
            self.assertFalse((runtime / relative).exists(), relative)

    def test_windows_voice_gsv_takes_the_source_build_and_the_vc_runtime_beside_the_server(self):
        component = build_components.stage_gsv(self.stage / 'voice.gsv/payload', 'windows-x64', '3.12.10')
        self.assertEqual(component, dict(id='voice.gsv', version='0.1.3', provides={}, requires={'runtime.python': '3.12.10'},
            entrypoints={'server': 'bin/gsv_server.exe', 'sidecar': 'text-frontend/tools/text_sidecar.py'}))
        files = self.files(self.stage / 'voice.gsv/payload')
        self.assertEqual({name for name in files if name.startswith('bin/')},
                         {'bin/' + name for name in ('gsv_server.exe', 'ggml.dll', 'ggml-base.dll', 'ggml-cpu.dll', 'ggml-vulkan.dll',
                                                     'msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll', 'vcomp140.dll')})
        self.assertEqual(files['bin/ggml-vulkan.dll'], b'built ggml-vulkan.dll')
        self.assertEqual(files['bin/vcomp140.dll'], b'vc Microsoft.VC143.OpenMP/vcomp140.dll')
        self.assertEqual(files['LICENSES/Microsoft-VC-Runtime.txt'], b'vc runtime terms')
        self.assertIn('text-frontend/tools/text_sidecar.py', files)

    def test_a_changed_patch_builds_the_engine_again(self):
        patch_file = self.gsv / 'patches/0001-fix.patch'; patch_file.parent.mkdir()
        patch_file.write_text('one', encoding='utf-8')
        build_components.gsv_server_macos(); build_components.gsv_server_macos()
        self.assertEqual((self.gsv / 'builds').read_text(encoding='utf-8'), 'built\n')
        patch_file.write_text('two', encoding='utf-8')
        build_components.gsv_server_macos()
        self.assertEqual((self.gsv / 'builds').read_text(encoding='utf-8'), 'built\n' * 2)

    def test_a_patch_changed_while_waiting_for_the_lock_or_during_the_build_is_not_cached_under_the_old_key(self):
        patch_file = self.gsv / 'patches/0001-fix.patch'; patch_file.parent.mkdir()
        patch_file.write_text('one', encoding='utf-8')
        locked = build_components.lock_file
        # Another build holds the lock while the patch changes.
        def lock_after_a_change(lock):
            patch_file.write_text('two', encoding='utf-8'); locked(lock)
        with patch.object(build_components, 'lock_file', lock_after_a_change):
            server = build_components.gsv_server_macos()
        self.assertEqual(set(build_components.GSV_CACHE.glob('macos-arm64-*')), {server.parent})
        self.assertEqual(build_components.gsv_server_macos(), server)
        self.assertEqual((self.gsv / 'builds').read_text(encoding='utf-8'), 'built\n')
        script = self.gsv / 'build_mac.sh'
        script.write_text(FAKE_GSV_BUILD.replace('set -e\n', f'set -e\nprintf three > "{patch_file}"\n'), encoding='utf-8')
        with self.assertRaisesRegex(ValueError, 'voice_gsv_inputs_changed'):
            build_components.gsv_server_macos()
        self.assertEqual(set(build_components.GSV_CACHE.glob('macos-arm64-*')), {server.parent})

    def test_two_builds_at_once_build_the_engine_once(self):
        script = self.gsv / 'build_mac.sh'
        script.write_text(FAKE_GSV_BUILD.replace('set -e\n', 'set -e\nsleep 0.3\n'), encoding='utf-8')
        with ThreadPoolExecutor(2) as pool:
            servers = [job.result() for job in [pool.submit(build_components.gsv_server_macos) for _ in range(2)]]
        self.assertEqual(servers[0], servers[1])
        self.assertEqual((self.gsv / 'builds').read_text(encoding='utf-8'), 'built\n')

    def test_a_failed_windows_build_or_a_vc_runtime_off_its_pin_is_refused(self):
        build = self.gsv / 'build_windows.py'
        dll = self.root / 'Visual Studio/VC/Redist/MSVC/14.44.1/x64/Microsoft.VC143.OpenMP/vcomp140.dll'
        for damage, change, error in (
                ('build fails', lambda: build.write_text('raise SystemExit(3)\n', encoding='utf-8'), 'voice_gsv_build_failed: .*build_windows.py exited 3'),
                ('runtime bytes', lambda: dll.write_text('other', encoding='utf-8'), 'voice_gsv_vc_runtime_mismatch: .*vcomp140.dll'),
                ('no redist', lambda: shutil.rmtree(self.root / 'Visual Studio'), 'voice_gsv_vc_runtime_missing: 14.44.1')):
            with self.subTest(damage):
                saved = {path: path.read_bytes() for path in (build, dll)}
                change()
                with self.assertRaisesRegex(ValueError, error):
                    build_components.stage_gsv(self.root / damage, 'windows-x64', '3.12.10')
                for path, data in saved.items(): path.parent.mkdir(parents=True, exist_ok=True); path.write_bytes(data)
                shutil.rmtree(self.root / 'gsv cache', ignore_errors=True)

    def test_windows_voice_breeze_takes_the_source_build_and_the_vc_runtime_beside_the_server(self):
        component = build_components.stage_breeze(self.stage / 'voice.breeze/payload', 'windows-x64', '20261121.1')
        self.assertEqual(component, dict(id='voice.breeze', version='20261121.1', provides={}, requires={},
                                         entrypoints={'server': 'bin/breeze-server.exe'}))
        files = self.files(self.stage / 'voice.breeze/payload')
        self.assertEqual(set(files), {'bin/' + name for name in ('breeze-server.exe', 'msvcp140.dll', 'vcruntime140.dll',
                                                                  'vcruntime140_1.dll', 'vcomp140.dll')}
                         | {'LICENSES/Breeze-TTS-2.cpp-Apache-2.0.txt', 'LICENSES/Microsoft-VC-Runtime.txt'})
        self.assertEqual(files['bin/breeze-server.exe'], b'built breeze-server.exe')
        self.assertEqual(files['bin/vcomp140.dll'], b'vc Microsoft.VC143.OpenMP/vcomp140.dll')

    def test_a_failed_breeze_build_or_a_vc_runtime_off_its_pin_is_refused_and_named(self):
        build = self.breeze / 'build_windows.py'
        dll = self.root / 'Visual Studio/VC/Redist/MSVC/14.44.1/x64/Microsoft.VC143.OpenMP/vcomp140.dll'
        for damage, change, error in (
                ('build fails', lambda: build.write_text('raise SystemExit(3)\n', encoding='utf-8'), 'voice_breeze_build_failed: .*build_windows.py exited 3'),
                ('runtime bytes', lambda: dll.write_text('other', encoding='utf-8'), 'voice_breeze_vc_runtime_mismatch: .*vcomp140.dll'),
                ('no redist', lambda: shutil.rmtree(self.root / 'Visual Studio'),
                 'voice_breeze_vc_runtime_missing: 14.44.1, the MSVC redist voice/breeze/lock.json pins')):
            with self.subTest(damage):
                saved = {path: path.read_bytes() for path in (build, dll)}
                change()
                with self.assertRaisesRegex(ValueError, error):
                    build_components.stage_breeze(self.root / damage, 'windows-x64', '20261121.1')
                for path, data in saved.items(): path.parent.mkdir(parents=True, exist_ok=True); path.write_bytes(data)
                shutil.rmtree(self.root / 'breeze cache', ignore_errors=True)
        (self.breeze / 'build_mac.sh').write_text('#!/bin/bash\nexit 3\n', encoding='utf-8')
        with self.assertRaisesRegex(ValueError, 'voice_breeze_build_failed: .*build_mac.sh exited 3'):
            self.stage_components()

    def test_site_and_agentd_ship_the_bytecode_a_read_only_runtime_imports_without_compiling(self):
        self.stage_components()
        for root, relative in ((self.stage / 'runtime.python/payload/lib/python3.12/site-packages', 'shared/dependency.py'),
                               (self.stage / 'agentd/payload/agentd', 'daemon/main.py')):
            pyc = Path(importlib.util.cache_from_source(str(root / relative))).read_bytes()
            self.assertEqual(pyc[:4], importlib.util.MAGIC_NUMBER)
            self.assertEqual(int.from_bytes(pyc[4:8], 'little'), 1)  # hash-based, never checked against the source
            self.assertEqual(marshal.loads(pyc[16:]).co_filename, relative)

    def write_stdlib(self, stdlib):
        """A standard library with a package, the modules kept out of the zip, an extension module and a data file."""
        for relative in ('json/__init__.py', 'json/decoder.py', 'os.py', 'venv/__init__.py', '_sysconfigdata__darwin_darwin.py',
                         'email/architecture.rst', 'lib-dynload/_ssl.cpython-312-darwin.so'):
            (stdlib / relative).parent.mkdir(parents=True, exist_ok=True)
            (stdlib / relative).write_text(f'NAME = {relative!r}\n', encoding='utf-8')

    def assert_stdlib_zipped(self, stdlib, archive, outside):
        with zipfile.ZipFile(archive) as packed:
            entries = {name: packed.read(name) for name in packed.namelist()}
        self.assertEqual(set(entries), {'json/__init__.py', 'json/__init__.pyc', 'json/decoder.py', 'json/decoder.pyc'})
        self.assertEqual(entries['json/decoder.py'], b"NAME = 'json/decoder.py'\n")
        pyc = entries['json/decoder.pyc']
        # An unchecked-hash .pyc whose code names its source by its path in the zip.
        self.assertEqual(pyc[:4], importlib.util.MAGIC_NUMBER)
        self.assertEqual(int.from_bytes(pyc[4:8], 'little'), 1)
        self.assertEqual(marshal.loads(pyc[16:]).co_filename, 'json/decoder.py')
        self.assertFalse([name for name, data in entries.items() if str(self.root).encode() in data])
        for relative in outside:
            self.assertTrue((stdlib / relative).is_file(), relative)
        self.assertFalse((stdlib / 'json').exists())
        self.assertEqual(list(stdlib.parent.glob('.stdlib-*')), [])

    def write_typed_site(self):
        site = self.prepared / 'python-site'
        self.add_files(site, 'pydantic', {'typed/__init__.py': 'keep', 'typed/__init__.pyi': 'drop', 'typed/py.typed': 'drop'})
        info = site / ('pydantic-' + self.pins['pydantic'] + '.dist-info')
        for name in ('INSTALLER', 'REQUESTED', 'WHEEL', 'entry_points.txt', 'licenses/LICENSE'):
            (info / name).parent.mkdir(exist_ok=True); (info / name).write_text(name, encoding='utf-8')
        return info.name

    def assert_site_stripped(self, site, info):
        self.assertTrue((site / 'typed/__init__.py').is_file())
        self.assertEqual([*site.rglob('*.pyi'), *site.rglob('py.typed')], [])
        self.assertEqual({path.relative_to(site / info).as_posix() for path in (site / info).rglob('*') if path.is_file()},
                         {'METADATA', 'entry_points.txt', 'licenses/LICENSE'})
        self.assertEqual(list(site.glob('*.dist-info/RECORD')), [])

    def test_runtime_python_zips_its_standard_library_and_strips_the_site(self):
        self.write_stdlib(self.python / 'lib/python3.12')
        info = self.write_typed_site()
        build_components.stage_runtime_python(self.stage, python=self.python,
                                              prepared_site=self.prepared / 'python-site', pins=self.pins)
        runtime = self.stage / 'runtime.python/payload'
        self.assert_stdlib_zipped(runtime / 'lib/python3.12', runtime / 'lib/python312.zip', (
            'os.py', 'venv/__init__.py', '_sysconfigdata__darwin_darwin.py', 'email/architecture.rst',
            'lib-dynload/_ssl.cpython-312-darwin.so'))
        self.assert_site_stripped(runtime / 'lib/python3.12/site-packages', info)

    def test_windows_runtime_python_zips_its_standard_library_beside_python_exe_and_strips_the_site(self):
        python = self.root / 'Python312'
        self.write_stdlib(python / 'Lib')
        (python / 'python.exe').write_text(FAKE_PYTHON, encoding='utf-8'); (python / 'python.exe').chmod(0o755)
        (python / 'DLLs').mkdir(); (python / 'DLLs/_ssl.pyd').write_text('extension', encoding='utf-8')
        info = self.write_typed_site()
        for relative in ('pythonwin/win32ui.pyd', 'PyWin32.chm'):
            (self.prepared / 'python-site' / relative).parent.mkdir(exist_ok=True)
            (self.prepared / 'python-site' / relative).write_text(relative, encoding='utf-8')
        build_components.stage_runtime_python_windows(self.stage, python=python,
                                                      prepared_site=self.prepared / 'python-site', pins=self.pins)
        runtime = self.stage / 'runtime.python/payload'
        self.assertTrue((runtime / 'python312.zip').is_file())
        self.assertTrue((runtime / 'DLLs/_ssl.pyd').is_file())
        # Lib/venv is one of the packages the Windows runtime leaves out.
        self.assert_stdlib_zipped(runtime / 'Lib', runtime / 'python312.zip', ('os.py', 'email/architecture.rst'))
        self.assertFalse((runtime / 'Lib/venv').exists())
        self.assert_site_stripped(runtime / 'Lib/site-packages', info)

    def test_ui_art_naming_a_file_outside_the_art_directory_is_refused(self):
        outside = self.root / 'outside.png'; outside.write_bytes(b'outside')
        (self.art / 'link.png').symlink_to(outside)
        for name in ('../outside.png', str(outside), 'brand/../../outside.png', 'link.png'):
            with self.subTest(name=name):
                (self.art / 'art-manifest.json').write_text(json.dumps(dict(files=[
                    dict(file=name, sha256=hashlib.sha256(outside.read_bytes()).hexdigest())])), encoding='utf-8')
                target = self.root / 'ui-art'
                with self.assertRaisesRegex(ValueError, 'UI art file outside its directory: ' + re.escape(name)):
                    build_components.copy_ui_art(self.art, target)
                self.assertFalse(target.exists())

    def test_agentd_ships_only_the_files_git_tracks(self):
        root = self.root / 'checkout'; agentd = root / 'agent/agentd'
        for name, text in {'a.py': 'tracked', 'tests/t.py': 'tests', 'credentials.json': 'secret', 'brain/x.json': '{}'}.items():
            (agentd / name).parent.mkdir(parents=True, exist_ok=True); (agentd / name).write_text(text, encoding='utf-8')
        subprocess.run(['git', 'init', '-q'], cwd=root, check=True)
        subprocess.run(['git', 'add', '--', 'agent/agentd/a.py', 'agent/agentd/tests/t.py', 'agent/agentd/brain'], cwd=root, check=True)
        service = self.root / 'service'
        with patch.object(build_components, 'ROOT', root):
            build_components.stage_agentd(service)
        self.assertEqual({path.relative_to(service).as_posix() for path in service.rglob('*') if path.is_file()},
                         {'a.py', 'brain/x.json'})

    def test_manifest_rejects_missing_or_escaping_entry(self):
        payload = self.stage / 'agentd/payload'; payload.mkdir(parents=True)
        outside = self.root / 'outside.py'; outside.write_text('outside', encoding='utf-8')
        entry = payload / 'agentd_launcher.py'
        component = dict(id='agentd', version='1', entrypoints={'launcher': entry.name}, provides={}, requires={})
        for damage in ('missing', 'symlink'):
            with self.subTest(entry=damage):
                if damage == 'symlink': entry.symlink_to(outside)
                with self.assertRaisesRegex(ValueError, 'agentd.*agentd_launcher.py'):
                    build_components.write_manifests(self.stage, [component])
                self.assertFalse((payload.parent / 'component.json').exists())


if __name__ == '__main__': unittest.main()
