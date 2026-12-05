import csv
import hashlib
from importlib import metadata
import importlib.util
import json
import marshal
import os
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
import component_manifest
from harness_runtime import inventory_tree, normalized, python_pins
from test_harness_runtime import prepared_fixture

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / 'agent/agentd/tests'))
from test_character_library import fixture as character_fixture
from character_library import Package
import pool_codec
LIBRARY = ROOT / 'protocol/character-library/fixtures/library'
FAKE_PYTHON = '#!/bin/sh\ncase "$*" in *python_version*) printf "3.12.99\\n";; *) exec "' + sys.executable + '" "$@";; esac\n'
# voice/gsv/build_mac.sh's interface: it writes OUT_DIR/gsv_server. This one also counts its runs beside itself.
FAKE_GSV_BUILD = ('#!/bin/bash\nset -e\necho built >> "$(dirname "$0")/builds"\n'
                  'printf \'#!/bin/sh\\necho "gsv_server 0.1.3"\\n\' > "$1/gsv_server"\nchmod 755 "$1/gsv_server"\n')
# voice/gsv/stage_frontend.py's interface: it writes <out_dir>/tools/text_sidecar.py, frontend/ and LICENSES/.
FAKE_GSV_FRONTEND = ('import pathlib, sys\nout = pathlib.Path(sys.argv[1])\n'
                     'for name in ("tools/text_sidecar.py", "frontend/__init__.py", "LICENSES/gsv.cpp-LICENSE"):\n'
                     '    (out / name).parent.mkdir(parents=True, exist_ok=True); (out / name).write_text("frontend " + name)\n')
VC_RUNTIME = ('Microsoft.VC143.CRT/msvcp140.dll', 'Microsoft.VC143.CRT/vcruntime140.dll', 'Microsoft.VC143.CRT/vcruntime140_1.dll',
              'Microsoft.VC143.OpenMP/vcomp140.dll')


def sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def fake_gsv(test, root):
    """Points build_components at a synthetic voice/gsv under root (the build script and the frontend stager above,
    licenses, the Windows release as a file: URL), a Visual Studio redist under root and a gsv cache under root; returns
    the synthetic voice/gsv."""
    gsv = Path(root) / 'gsv'; (gsv / 'LICENSES/windows').mkdir(parents=True)
    (gsv / 'build_mac.sh').write_text(FAKE_GSV_BUILD)
    (gsv / 'stage_frontend.py').write_text(FAKE_GSV_FRONTEND)
    (gsv / 'LICENSES/gsv.cpp-MIT.txt').write_text('gsv.cpp MIT')
    (gsv / 'LICENSES/windows/Microsoft-VC-Runtime.txt').write_text('vc runtime terms')
    release = Path(root) / 'gsv release.zip'
    with zipfile.ZipFile(release, 'w') as packed:
        for name in build_components.GSV_WINDOWS_FILES: packed.writestr(name, 'release ' + name)
    studio = Path(root) / 'Visual Studio'
    for relative in VC_RUNTIME:
        path = studio / 'VC/Redist/MSVC/14.44.1/x64' / relative
        path.parent.mkdir(parents=True, exist_ok=True); path.write_text('vc ' + relative)
    lock = dict(version='0.1.3', windows=dict(url=release.as_uri(), sha256=sha256(release)),
                vc_runtime=dict(redist='14.44.1', files={relative: sha256(studio / 'VC/Redist/MSVC/14.44.1/x64' / relative)
                                                         for relative in VC_RUNTIME}))
    (gsv / 'lock.json').write_text(json.dumps(lock))
    test.enterContext(patch.object(build_components, 'GSV', gsv))
    test.enterContext(patch.object(build_components, 'GSV_CACHE', Path(root) / 'gsv cache'))
    test.enterContext(patch.object(build_components, 'visual_studios', return_value=[Path(root) / 'Other Studio', studio]))
    return gsv


class BuildComponentsTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.stage = self.root / 'stage'; self.stage.mkdir()
        self.python = self.root / 'python'; (self.python / 'bin').mkdir(parents=True)
        # The test's own interpreter compiles the standard library zip.
        (self.python / 'bin/python3.12').write_text(FAKE_PYTHON)
        (self.python / 'bin/python3.12').chmod(0o755)
        (self.python / 'bin/python3').symlink_to('python3.12')
        inherited = self.python / 'lib/python3.12/site-packages'; inherited.mkdir(parents=True)
        (inherited / 'inherited.py').write_text('must be replaced')
        self.prepared = prepared_fixture(self.root / 'prepared')
        self.pins = python_pins()
        site = self.prepared / 'python-site'
        self.add_files(site, 'pydantic', {'pydantic/__init__.py': 'locked pydantic',
                                        'shared/dependency.py': 'shared dependency'})
        self.web = self.root / 'web'; (self.web / 'assets').mkdir(parents=True)
        for name in ('main.html', 'stack.html', 'assets/main.js'):
            (self.web / name).write_text('web ' + name)
        self.art = self.root / 'art'; (self.art / 'brand').mkdir(parents=True)
        icon = self.art / 'brand/AppIcon.icns'; icon.write_bytes(b'icon')
        (self.art / 'art-manifest.json').write_text(json.dumps(dict(files=[
            dict(file='brand/AppIcon.icns', sha256=hashlib.sha256(icon.read_bytes()).hexdigest())])))
        self.fbx_tool = self.root / 'fbx-motion'; self.fbx_tool.write_text('#!/bin/sh\n'); self.fbx_tool.chmod(0o755)
        self.gsv = fake_gsv(self, self.root)
        self.update_prepared_manifest()

    def add_files(self, site, name, files):
        info = site / (name.replace('-', '_') + '-' + self.pins[name] + '.dist-info')
        with (info / 'RECORD').open('a', newline='') as stream:
            writer = csv.writer(stream)
            for relative, text in files.items():
                target = site / relative; target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(text)
                writer.writerow([relative, '', ''])

    def update_prepared_manifest(self):
        path = self.prepared / 'manifest.json'
        manifest = json.loads(path.read_text())
        manifest['files'] = inventory_tree(self.prepared)
        path.write_text(json.dumps(manifest))

    def stage_components(self, library=LIBRARY):
        return build_components.stage_components(self.stage, python=self.python,
            harness_runtime=self.prepared, web_dist=self.web, ui_art=self.art, library=library,
            build_version='20261106.1', fbx_tool=self.fbx_tool)

    def files(self, root):
        return {path.relative_to(root).as_posix(): path.read_bytes()
                for path in root.rglob('*') if path.is_file()}

    def test_catalog_definition_is_checked_before_character_staging(self):
        library = self.root / 'library'
        shutil.copytree(LIBRARY, library)
        definition = library / json.loads((library / 'current.json').read_text())['characters'][0]['definition']['file']
        definition.write_bytes(definition.read_bytes() + b' ')
        with self.assertRaisesRegex(ValueError, 'definition_sha_mismatch'):
            self.stage_components(library)

    def test_staged_definition_matches_the_verified_catalog_bytes(self):
        library = self.root / 'library'
        shutil.copytree(ROOT / 'characters/sample-library', library)
        package = build_components.Library(library).packages()[0]
        definition = package.root / 'character.json'
        definition.write_bytes(definition.read_bytes() + b' ')
        with self.assertRaisesRegex(ValueError, 'definition_sha_mismatch'):
            build_components.stage_character(package, self.root / 'character', 'macos-arm64')

    def test_character_payload_contains_only_the_definition_and_inventory(self):
        library = self.root / 'library'
        shutil.copytree(ROOT / 'characters/sample-library', library)
        package = build_components.Library(library).packages()[0]
        (package.root / 'release-note.txt').write_text('unlisted')
        target = self.root / 'character'
        build_components.stage_character(package, target, 'macos-arm64')
        self.assertEqual(set(self.files(target)), {'character.json', *package.inventory})

    def test_payload_layout_and_runtime_python_distribution_inventory(self):
        with patch.object(component_manifest, '_tree', side_effect=AssertionError('stage computed a tree hash')), \
                patch.object(component_manifest, 'write_component', side_effect=AssertionError('stage wrote a manifest')):
            components = self.stage_components()
        ids = {'runtime.python', 'harness.pi', 'agentd', 'voice.gsv', 'web-ui', 'characters.fixture'}
        self.assertEqual({entry['id'] for entry in components}, ids)
        self.assertEqual({path.name for path in self.stage.iterdir()}, ids)
        self.assertEqual(list(self.stage.rglob('component.json')), [])
        specs = {entry['id']: entry for entry in components}
        expected_entries = {
            'runtime.python': {'python': 'bin/agentic-complex-python'},
            'harness.pi': {'node': 'node/bin/node'},
            'agentd': {'launcher': 'agentd_launcher.py', 'hook_forwarder': 'agentd/codex_hook_forward.py',
                      'character_tool': 'agentd/character_tool.py', 'motion_tool': 'agentd/motion_tool.py',
                      'install_hooks': 'agentd/tools/install_hooks.py', 'distribution_seed': 'agentd/distribution_seed.py',
                      'fbx_tool': 'tools/fbx-motion'},
            # app/electron/src/main/components.ts reads these two.
            'voice.gsv': {'server': 'bin/gsv_server', 'sidecar': 'text-frontend/tools/text_sidecar.py'},
            'web-ui': {'index': 'ui/main.html'}, 'characters.fixture': {}}
        versions = {'runtime.python': '3.12.99', 'harness.pi': '1.4.0', 'agentd': '20261106.1', 'voice.gsv': '0.1.3',
                    'web-ui': '20261106.1', 'characters.fixture': '1.0.0'}
        for id, entry in specs.items():
            with self.subTest(component=id):
                payload = self.stage / id / 'payload'
                self.assertEqual(entry, dict(id=id, version=versions[id], entrypoints=expected_entries[id],
                    provides={'C6': '1', 'C9': '1'} if id == 'agentd' else {},
                    requires={'runtime.python': '3.12.99'} if id in ('agentd', 'voice.gsv') else {}))
                for relative in entry['entrypoints'].values(): self.assertTrue((payload / relative).is_file(), relative)
        runtime = self.stage / 'runtime.python/payload'
        self.assertTrue((runtime / 'bin/python3').is_symlink())
        wrapper = runtime / 'bin/agentic-complex-python'
        self.assertEqual(wrapper.read_text(), '#!/bin/sh\nexec "$(dirname "$0")/python3" -I -B "$@"\n')
        self.assertTrue(wrapper.stat().st_mode & 0o111)
        self.assertEqual((runtime / 'licenses/numpy/LICENSE.txt').read_text(), 'synthetic numpy notice')
        runtime_site = runtime / 'lib/python3.12/site-packages'
        self.assertEqual((runtime_site / 'pydantic/__init__.py').read_text(), 'locked pydantic')
        self.assertEqual((runtime_site / 'shared/dependency.py').read_text(), 'shared dependency')
        self.assertFalse((runtime_site / 'inherited.py').exists())
        self.assertEqual(list(runtime_site.rglob('obsolete.py')), [])
        actual = {normalized(dist.metadata['Name']): dist.version for dist in metadata.distributions(path=[str(runtime_site)])}
        self.assertEqual(actual, self.pins)
        pi = self.stage / 'harness.pi/payload'
        self.assertEqual((pi / 'node/bin/node').read_bytes(), (self.prepared / 'node/bin/node').read_bytes())
        self.assertEqual((pi / 'licenses/Node-LICENSE').read_bytes(), (self.prepared / 'node/LICENSE').read_bytes())
        self.assertEqual(self.files(pi / 'pi-runtime'), self.files(self.prepared / 'pi-runtime'))
        service = self.stage / 'agentd/payload'
        self.assertEqual({p.name for p in service.iterdir()}, {'agentd', 'browser', 'content', 'agentd_launcher.py', 'tools', 'licenses'})
        self.assertEqual((service / 'tools/fbx-motion').read_bytes(), self.fbx_tool.read_bytes())
        self.assertTrue((service / 'tools/fbx-motion').stat().st_mode & 0o111)
        # macOS decodes imported music with its own afconvert: no music-decode.
        self.assertEqual([p.name for p in (service / 'tools').iterdir()], ['fbx-motion'])
        self.assertEqual((service / 'licenses/ufbx').read_bytes(), build_components.UFBX_LICENSE.read_bytes())
        self.assertEqual((service / 'agentd_launcher.py').read_bytes(), (ROOT / 'app/Resources/agentd_launcher.py').read_bytes())
        self.assertTrue((service / 'content/mmd/rotation.py').is_file())
        self.assertFalse((service / 'agentd/tests').exists())
        self.assertFalse(list((service / 'agentd').rglob('__pycache__')))
        ui = self.stage / 'web-ui/payload'
        self.assertEqual((ui / 'ui/main.html').read_bytes(), (self.web / 'main.html').read_bytes())
        self.assertEqual((ui / 'ui/art/brand/AppIcon.icns').read_bytes(), b'icon')
        self.assertEqual((ui / 'ui-bridge/routes.json').read_bytes(), (ROOT / 'protocol/ui-bridge/routes.json').read_bytes())
        catalog = json.loads((LIBRARY / 'current.json').read_text())
        package = (LIBRARY / catalog['characters'][0]['definition']['file']).parent
        self.assertEqual(self.files(self.stage / 'characters.fixture/payload'), self.files(package))

    def test_voice_gsv_holds_the_built_server_the_text_sidecar_and_the_licenses(self):
        self.stage_components()
        payload = self.stage / 'voice.gsv/payload'
        self.assertEqual(self.files(payload), {
            'bin/gsv_server': b'#!/bin/sh\necho "gsv_server 0.1.3"\n',
            'text-frontend/tools/text_sidecar.py': b'frontend tools/text_sidecar.py',
            'text-frontend/frontend/__init__.py': b'frontend frontend/__init__.py',
            'text-frontend/LICENSES/gsv.cpp-LICENSE': b'frontend LICENSES/gsv.cpp-LICENSE',
            'LICENSES/gsv.cpp-MIT.txt': b'gsv.cpp MIT'})
        run = subprocess.run([str(payload / 'bin/gsv_server'), '--version'], capture_output=True, text=True)
        self.assertEqual(run.stdout, 'gsv_server 0.1.3\n')

    def test_the_macos_server_is_built_once_per_lock_and_build_script(self):
        first = build_components.gsv_server_macos()
        self.assertEqual(build_components.gsv_server_macos(), first)
        self.assertEqual((self.gsv / 'builds').read_text(), 'built\n')
        for name in ('lock.json', 'build_mac.sh'):
            with self.subTest(changed=name):
                (self.gsv / name).write_text((self.gsv / name).read_text() + '\n')
                self.assertNotEqual(build_components.gsv_server_macos(), first)
        self.assertEqual((self.gsv / 'builds').read_text(), 'built\n' * 3)
        # Only the finished builds stay in the cache.
        self.assertEqual(len(list((self.root / 'gsv cache').iterdir())), 3)

    def test_windows_voice_gsv_takes_the_pinned_release_and_the_vc_runtime_beside_the_server(self):
        component = build_components.stage_gsv(self.stage / 'voice.gsv/payload', 'windows-x64', '3.12.10')
        self.assertEqual(component, dict(id='voice.gsv', version='0.1.3', provides={}, requires={'runtime.python': '3.12.10'},
            entrypoints={'server': 'bin/gsv_server.exe', 'sidecar': 'text-frontend/tools/text_sidecar.py'}))
        files = self.files(self.stage / 'voice.gsv/payload')
        self.assertEqual({name for name in files if name.startswith('bin/')},
                         {'bin/' + name for name in ('gsv_server.exe', 'ggml.dll', 'ggml-base.dll', 'ggml-cpu.dll', 'ggml-vulkan.dll',
                                                     'msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll', 'vcomp140.dll')})
        self.assertEqual(files['bin/ggml-vulkan.dll'], b'release ggml-vulkan.dll')
        self.assertEqual(files['bin/vcomp140.dll'], b'vc Microsoft.VC143.OpenMP/vcomp140.dll')
        self.assertEqual(files['LICENSES/Microsoft-VC-Runtime.txt'], b'vc runtime terms')
        self.assertIn('text-frontend/tools/text_sidecar.py', files)
        # The release is downloaded once.
        (self.root / 'gsv release.zip').unlink()
        build_components.stage_gsv(self.root / 'again', 'windows-x64', '3.12.10')
        self.assertEqual(self.files(self.root / 'again'), files)

    def test_a_windows_release_or_vc_runtime_off_its_pin_is_refused(self):
        lock_path = self.gsv / 'lock.json'; pinned = lock_path.read_text()
        release = self.root / 'gsv release.zip'
        dll = self.root / 'Visual Studio/VC/Redist/MSVC/14.44.1/x64/Microsoft.VC143.OpenMP/vcomp140.dll'

        def extra_member():
            with zipfile.ZipFile(release, 'a') as packed: packed.writestr('readme.txt', 'extra')
            lock = json.loads(pinned); lock['windows']['sha256'] = sha256(release); lock_path.write_text(json.dumps(lock))
        for damage, change, error in (
                ('release bytes', lambda: release.write_bytes(release.read_bytes() + b'x'), 'voice_gsv_release_sha256_mismatch: '),
                ('release files', extra_member, 'voice_gsv_release_files: .*readme.txt'),
                ('runtime bytes', lambda: dll.write_text('other'), 'voice_gsv_vc_runtime_mismatch: .*vcomp140.dll'),
                ('no redist', lambda: shutil.rmtree(self.root / 'Visual Studio'), 'voice_gsv_vc_runtime_missing: 14.44.1')):
            with self.subTest(damage):
                saved = {path: path.read_bytes() for path in (release, dll, lock_path)}
                change()
                with self.assertRaisesRegex(ValueError, error):
                    build_components.stage_gsv(self.root / damage, 'windows-x64', '3.12.10')
                for path, data in saved.items(): path.parent.mkdir(parents=True, exist_ok=True); path.write_bytes(data)
                shutil.rmtree(self.root / 'gsv cache', ignore_errors=True)

    def test_without_its_frontend_stager_or_server_build_the_stage_fails_and_names_it(self):
        (self.gsv / 'stage_frontend.py').unlink()
        with self.assertRaisesRegex(ValueError, 'voice_gsv_frontend_missing: .*stage_frontend.py'):
            self.stage_components()
        shutil.rmtree(self.stage); self.stage.mkdir()
        (self.gsv / 'stage_frontend.py').write_text(FAKE_GSV_FRONTEND)
        (self.gsv / 'build_mac.sh').write_text('#!/bin/bash\nexit 3\n')
        with self.assertRaisesRegex(ValueError, 'voice_gsv_build_failed: .*build_mac.sh exited 3'):
            self.stage_components()

    def test_the_lock_pins_the_vc_runtime_and_the_licenses_cover_what_gsv_server_embeds(self):
        gsv = ROOT / 'voice/gsv'
        lock = json.loads((gsv / 'lock.json').read_text(encoding='utf-8'))
        self.assertEqual(sorted(lock['vc_runtime']['files']), sorted(VC_RUNTIME))
        for sha in lock['vc_runtime']['files'].values(): self.assertRegex(sha, '^[0-9a-f]{64}$')
        self.assertEqual({path.name for path in (gsv / 'LICENSES').iterdir() if path.is_file()},
                         {'gsv.cpp-MIT.txt', 'ggml-llama.cpp-MIT.txt', 'cpp-httplib-MIT.txt', 'nlohmann-json-MIT.txt',
                          'pocketfft-BSD-3-Clause.txt', 'xxHash-BSD-2-Clause.txt'})
        self.assertEqual([path.name for path in (gsv / 'LICENSES/windows').iterdir()], ['Microsoft-VC-Runtime.txt'])

    def test_the_windows_release_content_checks_name_their_encoding(self):
        # package_windows.py runs with -I, so PYTHONUTF8 is ignored and an unnamed encoding is the host's code page.
        probe = ('import sys; from pathlib import Path; sys.path.insert(0, sys.argv[1]); import build_components; '
                 'build_components.check_no_imported_appearance(Path(sys.argv[2])); build_components.stage_content(Path(sys.argv[3]))')
        run = subprocess.run([sys.executable, '-I', '-X', 'warn_default_encoding', '-W', 'error::EncodingWarning', '-c', probe,
                              str(Path(build_components.__file__).parent), str(LIBRARY / 'current.json'), str(self.root / 'content')],
                             capture_output=True, text=True)
        self.assertEqual(run.returncode, 0, run.stderr)

    def test_runtime_python_leaves_out_libpython_tk_ensurepip_and_tests(self):
        dropped = ['include/Python.h', 'share/man/python.1', 'lib/libpython3.12.dylib', 'lib/libtcl9.0.dylib', 'lib/tcl9.0/init.tcl',
                   'lib/tk9.0/tk.tcl', 'lib/itcl4.3.8/itcl.tcl', 'lib/thread3.0.6/x', 'lib/pkgconfig/python3.pc', 'bin/pip3', 'bin/idle3.12',
                   'bin/2to3', 'bin/python3.12-config', 'lib/python3.12/tkinter/__init__.py', 'lib/python3.12/idlelib/idle.py',
                   'lib/python3.12/ensurepip/__init__.py', 'lib/python3.12/lib2to3/main.py', 'lib/python3.12/test/x.py',
                   'lib/python3.12/config-3.12-darwin/Makefile', 'lib/python3.12/lib-dynload/_tkinter.cpython-312-darwin.so']
        kept = ['lib/python3.12/os.py', 'lib/python3.12/lib-dynload/_ssl.cpython-312-darwin.so']
        for relative in dropped + kept:
            (self.python / relative).parent.mkdir(parents=True, exist_ok=True); (self.python / relative).write_text(relative)
        self.add_files(self.prepared / 'python-site', 'pydantic', {'tested/__init__.py': 'keep', 'tested/tests/test_x.py': 'drop',
                                                  'tested/sub/tests/data/x.txt': 'drop'})
        build_components.stage_runtime_python(self.stage, python=self.python,
                                              prepared_site=self.prepared / 'python-site', pins=self.pins)
        runtime = self.stage / 'runtime.python/payload'
        for relative in dropped: self.assertFalse((runtime / relative).exists(), relative)
        for relative in kept: self.assertTrue((runtime / relative).is_file(), relative)
        self.assertTrue((runtime / 'bin/python3.12').is_file())
        site = runtime / 'lib/python3.12/site-packages'
        self.assertTrue((site / 'tested/__init__.py').is_file())
        self.assertEqual(list(site.rglob('tests')), [])

    def test_runtime_python_carries_no_build_host_path(self):
        stdlib = self.python / 'lib/python3.12'
        (stdlib / '__pycache__').mkdir(parents=True)
        (stdlib / '__pycache__/os.cpython-312.pyc').write_bytes(str(stdlib / 'os.py').encode())
        (stdlib / '_sysconfigdata__darwin_darwin.py').write_text(
            f"build_time_vars = {{'BINDIR': '{self.python.resolve()}/bin', 'CC': 'clang'}}\n")
        build_components.stage_runtime_python(self.stage, python=self.python,
                                              prepared_site=self.prepared / 'python-site', pins=self.pins)
        runtime = self.stage / 'runtime.python/payload'
        self.assertEqual(list(runtime.rglob('*.pyc')), [])
        self.assertEqual((runtime / 'lib/python3.12/_sysconfigdata__darwin_darwin.py').read_text(),
                         "build_time_vars = {'BINDIR': '/install/bin', 'CC': 'clang'}\n")

    def write_stdlib(self, stdlib):
        """A standard library with a package, the modules kept out of the zip, an extension module and a data file."""
        for relative in ('json/__init__.py', 'json/decoder.py', 'os.py', 'venv/__init__.py', '_sysconfigdata__darwin_darwin.py',
                         'email/architecture.rst', 'lib-dynload/_ssl.cpython-312-darwin.so'):
            (stdlib / relative).parent.mkdir(parents=True, exist_ok=True)
            (stdlib / relative).write_text(f'NAME = {relative!r}\n')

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
            (info / name).parent.mkdir(exist_ok=True); (info / name).write_text(name)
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
        (python / 'python.exe').write_text(FAKE_PYTHON); (python / 'python.exe').chmod(0o755)
        (python / 'DLLs').mkdir(); (python / 'DLLs/_ssl.pyd').write_text('extension')
        info = self.write_typed_site()
        for relative in ('pythonwin/win32ui.pyd', 'PyWin32.chm'):
            (self.prepared / 'python-site' / relative).parent.mkdir(exist_ok=True)
            (self.prepared / 'python-site' / relative).write_text(relative)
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
                    dict(file=name, sha256=hashlib.sha256(outside.read_bytes()).hexdigest())])))
                target = self.root / 'ui-art'
                with self.assertRaisesRegex(ValueError, 'UI art file outside its directory: ' + re.escape(name)):
                    build_components.copy_ui_art(self.art, target)
                self.assertFalse(target.exists())

    def test_agentd_ships_only_the_files_git_tracks(self):
        root = self.root / 'checkout'; agentd = root / 'agent/agentd'
        for name, text in {'a.py': 'tracked', 'tests/t.py': 'tests', 'credentials.json': 'secret', 'brain/x.json': '{}'}.items():
            (agentd / name).parent.mkdir(parents=True, exist_ok=True); (agentd / name).write_text(text)
        subprocess.run(['git', 'init', '-q'], cwd=root, check=True)
        subprocess.run(['git', 'add', '--', 'agent/agentd/a.py', 'agent/agentd/tests/t.py', 'agent/agentd/brain'], cwd=root, check=True)
        service = self.root / 'service'
        with patch.object(build_components, 'ROOT', root):
            build_components.stage_agentd(service)
        self.assertEqual({path.relative_to(service).as_posix() for path in service.rglob('*') if path.is_file()},
                         {'a.py', 'brain/x.json'})

    def test_a_macos_character_payload_is_sealed_without_its_vulkan_files(self):
        source = self.root / 'role'; character_fixture(source, vulkan=True)
        package = Package(source)
        build_components.stage_character(package, self.root / 'mac', 'macos-arm64')
        build_components.stage_character(package, self.root / 'windows', 'windows-x64')
        self.assertEqual(self.files(self.root / 'windows'), self.files(source))
        mac = Package(self.root / 'mac')
        self.assertNotIn('vulkan_frame', mac.native_entry)
        self.assertFalse((mac.root / 'runtime/vulkan').exists())
        self.assertNotEqual(mac.sha256, package.sha256)
        self.assertEqual({key for key in mac.inventory}, {key for key in package.inventory} - {'runtime/vulkan/frame.bin'})
        self.assertEqual({ref['file'] for ref in mac.native['files']}, {ref['file'] for ref in package.native['files']} - {'vulkan/frame.bin'})
        self.assertEqual({key: value for key, value in mac.native_entry.items()},
                         {key: value for key, value in package.native_entry.items() if key != 'vulkan_frame'})
        plain = self.root / 'plain'; character_fixture(plain)
        build_components.stage_character(Package(plain), self.root / 'plain-mac', 'macos-arm64')
        self.assertEqual(self.files(self.root / 'plain-mac'), self.files(plain))

    def test_a_windows_character_payload_is_sealed_without_its_metal_artifacts(self):
        source = self.root / 'role'; character_fixture(source, metallib=True)
        package = Package(source)
        build_components.stage_character(package, self.root / 'mac', 'macos-arm64')
        build_components.stage_character(package, self.root / 'windows', 'windows-x64')
        self.assertTrue((self.root / 'mac/runtime/artifacts/program.metallib').is_file())
        self.assertEqual(list((self.root / 'windows').rglob('*.metallib')), [])
        windows = Package(self.root / 'windows')
        self.assertNotEqual(windows.sha256, package.sha256)
        self.assertEqual(set(windows.inventory), set(package.inventory) - {'runtime/artifacts/program.metallib'})
        self.assertEqual({ref['file'] for ref in windows.native['files']}, {ref['file'] for ref in package.native['files']} - {'artifacts/program.metallib'})
        self.assertEqual(windows.native_entry, package.native_entry)

    def test_a_macos_character_payload_stores_its_compressible_pool_files_as_containers(self):
        compressible, incompressible = b''.join(b'texel %d ' % (i % 89) for i in range(5000)), os.urandom(4096)
        sha = lambda data: hashlib.sha256(data).hexdigest()
        files = ['runtime/Files/' + sha(compressible) + '.bytes', 'runtime/Files/' + sha(incompressible) + '.bytes']
        for name, vulkan in (('framed', True), ('plain', False)):
            with self.subTest(name):
                source = self.root / name; character_fixture(source, vulkan=vulkan, pool=[compressible, incompressible])
                package = Package(source)
                build_components.stage_character(package, self.root / (name + '-mac'), 'macos-arm64')
                build_components.stage_character(package, self.root / (name + '-windows'), 'windows-x64')
                self.assertEqual(self.files(self.root / (name + '-windows')), self.files(source))
                mac = Package(self.root / (name + '-mac'))
                stored = (mac.root / files[0]).read_bytes()
                self.assertEqual(stored[:8], pool_codec.MAGIC)
                self.assertEqual(pool_codec.decode(stored), compressible)
                self.assertEqual((mac.root / files[1]).read_bytes(), incompressible)
                index = {ref['file']: ref for ref in mac.native['files']}
                for file in files + [mac.native_ref['file']]:
                    data = (mac.root / file).read_bytes(); identity = dict(sha256=sha(data), byte_count=len(data))
                    self.assertEqual({key: mac.inventory[file][key] for key in identity}, identity)
                    if file != mac.native_ref['file']:
                        self.assertEqual({key: index[file[len('runtime/'):]][key] for key in identity}, identity)
                self.assertEqual(mac.document['components']['render']['native_bundle'], mac.inventory[mac.native_ref['file']])
                self.assertEqual('vulkan_frame' in mac.native_entry, False)

    def test_a_pool_already_stored_as_containers_is_left_as_it_is(self):
        # A container of this pool file is itself compressible, so a second encode would nest it.
        pool = b'a' * 200000
        source = self.root / 'role'; character_fixture(source, pool=[pool])
        target = self.root / 'once'; shutil.copytree(source, target)
        self.assertEqual(build_components.compress_pool(target), 1)
        once = self.files(target)
        self.assertEqual(build_components.compress_pool(target), 0)
        self.assertEqual(self.files(target), once)
        Package(target)

    def test_manifests_hash_changed_payloads_and_pass_c11_validation(self):
        components = self.stage_components()
        self.assertEqual(list(self.stage.rglob('component.json')), [])
        payload = self.stage / 'runtime.python/payload'
        before = component_manifest.tree_sha256(payload)
        binary = payload / 'bin/python3.12'
        binary.write_bytes(binary.read_bytes() + b'# signed\n')
        references = build_components.write_manifests(self.stage, components)
        self.assertEqual([ref['id'] for ref in references], [entry['id'] for entry in components])
        for entry, ref in zip(components, references):
            with self.subTest(component=entry['id']):
                path = self.stage / entry['id'] / 'component.json'
                doc = json.loads(path.read_text())
                self.assertEqual(ref, {key: doc[key] for key in ('id', 'version', 'tree_sha256')})
                self.assertEqual({key: doc[key] for key in entry}, entry)
                self.assertEqual(doc['tree_sha256'], component_manifest.tree_sha256(path.parent / 'payload'))
                if entry['id'] == 'runtime.python': self.assertNotEqual(doc['tree_sha256'], before)
                result = subprocess.run(['python3', '-I', str(ROOT / 'protocol/C11-components/validate.py'), str(path)],
                                        capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertFalse((path.parent / 'payload/component.json').exists())

    def test_manifest_rejects_missing_or_escaping_entry(self):
        payload = self.stage / 'agentd/payload'; payload.mkdir(parents=True)
        outside = self.root / 'outside.py'; outside.write_text('outside')
        entry = payload / 'agentd_launcher.py'
        component = dict(id='agentd', version='1', entrypoints={'launcher': entry.name}, provides={}, requires={})
        for damage in ('missing', 'symlink'):
            with self.subTest(entry=damage):
                if damage == 'symlink': entry.symlink_to(outside)
                with self.assertRaisesRegex(ValueError, 'agentd.*agentd_launcher.py'):
                    build_components.write_manifests(self.stage, [component])
                self.assertFalse((payload.parent / 'component.json').exists())

    def test_content_overrides_replace_and_add_files_inside_their_component(self):
        payload = self.stage / 'agentd/payload'; (payload / 'agentd/brain').mkdir(parents=True)
        (payload / 'agentd/brain/table.json').write_text('stub')
        table = self.root / 'table.json'; table.write_text('local table')
        hints = self.root / 'hints.json'; hints.write_text('local hints')
        applied = build_components.apply_content_overrides(dict(agentd=payload), {
            'agentd/agentd/brain/table.json': table, 'agentd/content/efmi-slot-hints.json': hints})
        self.assertEqual(applied, [('agentd', 'agentd/brain/table.json'), ('agentd', 'content/efmi-slot-hints.json')])
        self.assertEqual(self.files(payload), {'agentd/brain/table.json': b'local table',
                                               'content/efmi-slot-hints.json': b'local hints'})

    def test_a_content_override_outside_its_component_is_refused(self):
        payload = self.stage / 'agentd/payload'; payload.mkdir(parents=True)
        source = self.root / 'source.json'; source.write_text('{}')
        for relative in ('agentd/../web-ui/payload/x.json', 'agentd/../../escaped.json', 'agentd/', 'agentd', 'web-ui/x.json',
                         '../agentd/x.json'):
            with self.subTest(relative=relative), self.assertRaisesRegex(ValueError, 'content_override_outside_component'):
                build_components.apply_content_overrides(dict(agentd=payload), {relative: source})
        self.assertEqual([p for name in ('x.json', 'escaped.json') for p in self.root.rglob(name)], [])

    def test_release_content_applies_its_overrides_and_refuses_a_library_with_local_paths(self):
        payload = self.stage / 'agentd/payload'; payload.mkdir(parents=True)
        hints = self.root / 'hints.json'; hints.write_text('local hints')
        overrides = {'agentd/content/efmi-slot-hints.json': hints}
        library = self.root / 'library'; shutil.copytree(LIBRARY, library)
        self.assertEqual(build_components.stage_release_content(dict(agentd=payload), overrides, library),
                         [('agentd', 'content/efmi-slot-hints.json')])
        (library / 'notes.txt').write_text('built in /Users/someone/library')
        with self.assertRaisesRegex(ValueError, 'release library holds 1 local absolute paths: notes.txt'):
            build_components.stage_release_content(dict(agentd=payload), overrides, library)


if __name__ == '__main__': unittest.main()
