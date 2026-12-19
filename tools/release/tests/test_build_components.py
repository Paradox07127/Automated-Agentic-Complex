import csv
import hashlib
from importlib import metadata
import importlib.util
import io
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
from harness_runtime import inventory_tree, normalized, pi_version, python_pins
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
            build_version='20261106.1', fbx_tool=self.fbx_tool, lzfse_lib=self.lzfse_lib)

    def files(self, root):
        return {path.relative_to(root).as_posix(): path.read_bytes()
                for path in root.rglob('*') if path.is_file()}

    def test_payload_layout_and_runtime_python_distribution_inventory(self):
        with patch.object(component_manifest, '_tree', side_effect=AssertionError('stage computed a tree hash')), \
                patch.object(component_manifest, 'write_component', side_effect=AssertionError('stage wrote a manifest')):
            components = self.stage_components()
        ids = {'runtime.python', 'harness.pi', 'agentd', 'voice.gsv', 'voice.breeze', 'web-ui'}
        self.assertEqual({entry['id'] for entry in components}, ids)
        self.assertEqual({path.name for path in self.stage.iterdir()}, ids)
        self.assertEqual(list(self.stage.rglob('component.json')), [])
        specs = {entry['id']: entry for entry in components}
        expected_entries = {
            'runtime.python': {'python': 'bin/agentic-complex-python'},
            'harness.pi': {'node': 'node/bin/node'},
            'agentd': {'launcher': 'agentd_launcher.py', 'hook_forwarder': 'agentd/codex_hook_forward.py',
                      'character_tool': 'agentd/character_tool.py', 'motion_tool': 'agentd/motion_tool.py',
                       'install_hooks': 'agentd/tools/install_hooks.py',
                       'fbx_tool': 'tools/fbx-motion', 'lzfse_lib': 'tools/liblzfse-decode.dylib'},
            # app/electron/src/main/components.ts reads these two.
            'voice.gsv': {'server': 'bin/gsv_server', 'sidecar': 'text-frontend/tools/text_sidecar.py'},
            # It passes this one to agentd as --breeze-server.
            'voice.breeze': {'server': 'bin/breeze-server'},
            'web-ui': {'index': 'ui/main.html'}}
        versions = {'runtime.python': '3.12.99', 'harness.pi': pi_version(), 'agentd': '20261106.1', 'voice.gsv': '0.1.3',
                    'voice.breeze': '20261106.1', 'web-ui': '20261106.1'}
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
        self.assertEqual(wrapper.read_text(encoding='utf-8'), '#!/bin/sh\nexec "$(dirname "$0")/python3" -I -B "$@"\n')
        self.assertTrue(wrapper.stat().st_mode & 0o111)
        self.assertEqual((runtime / 'licenses/numpy/LICENSE.txt').read_text(encoding='utf-8'), 'synthetic numpy notice')
        runtime_site = runtime / 'lib/python3.12/site-packages'
        self.assertEqual((runtime_site / 'pydantic/__init__.py').read_text(encoding='utf-8'), "'locked pydantic'")
        self.assertEqual((runtime_site / 'shared/dependency.py').read_text(encoding='utf-8'), "'shared dependency'")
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
        self.assertEqual(sorted(p.name for p in (service / 'tools').iterdir()), ['fbx-motion', 'liblzfse-decode.dylib'])
        self.assertEqual((service / 'tools/liblzfse-decode.dylib').read_bytes(), b'library')
        self.assertEqual((service / 'licenses/ufbx').read_bytes(), build_components.UFBX_LICENSE.read_bytes())
        self.assertEqual((service / 'licenses/lzfse').read_bytes(), build_components.LZFSE_LICENSE.read_bytes())
        self.assertEqual((service / 'licenses/meshoptimizer').read_bytes(), b'meshoptimizer MIT')
        self.assertEqual((service / 'agentd_launcher.py').read_bytes(), (ROOT / 'app/Resources/agentd_launcher.py').read_bytes())
        self.assertTrue((service / 'content/mmd/rotation.py').is_file())
        self.assertFalse((service / 'agentd/tests').exists())
        self.assertFalse([path for path in (service / 'agentd').rglob('*.pyc') if str(ROOT).encode() in path.read_bytes()])
        ui = self.stage / 'web-ui/payload'
        self.assertEqual((ui / 'ui/main.html').read_bytes(), (self.web / 'main.html').read_bytes())
        self.assertEqual((ui / 'ui/art/brand/AppIcon.icns').read_bytes(), b'icon')
        self.assertEqual((ui / 'ui-bridge/routes.json').read_bytes(), (ROOT / 'protocol/ui-bridge/routes.json').read_bytes())

    def test_voice_gsv_holds_the_built_server_the_text_sidecar_and_the_licenses(self):
        self.stage_components()
        payload = self.stage / 'voice.gsv/payload'
        self.assertEqual(self.files(payload), {
            'bin/gsv_server': b'#!/bin/sh\necho "gsv_server 0.1.3"\n',
            'text-frontend/tools/text_sidecar.py': b'frontend tools/text_sidecar.py',
            'text-frontend/frontend/__init__.py': b'frontend frontend/__init__.py',
            'text-frontend/LICENSES/gsv.cpp-LICENSE': b'frontend LICENSES/gsv.cpp-LICENSE',
            'LICENSES/gsv.cpp-MIT.txt': b'gsv.cpp MIT'})
        run = subprocess.run([str(payload / 'bin/gsv_server'), '--version'], capture_output=True, text=True, encoding='utf-8', errors='replace')
        self.assertEqual(run.stdout, 'gsv_server 0.1.3\n')

    def test_the_macos_server_is_built_once_per_lock_and_build_script(self):
        first = build_components.gsv_server_macos()
        self.assertEqual(build_components.gsv_server_macos(), first)
        self.assertEqual((self.gsv / 'builds').read_text(encoding='utf-8'), 'built\n')
        for name in ('lock.json', 'build_mac.sh'):
            with self.subTest(changed=name):
                (self.gsv / name).write_text((self.gsv / name).read_text(encoding='utf-8') + '\n', encoding='utf-8')
                self.assertNotEqual(build_components.gsv_server_macos(), first)
        self.assertEqual((self.gsv / 'builds').read_text(encoding='utf-8'), 'built\n' * 3)
        # Only the finished builds stay in the cache.
        self.assertEqual(len(list((self.root / 'gsv cache').iterdir())), 3)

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
        # The server is built once per lock and build script.
        build_components.stage_gsv(self.root / 'again', 'windows-x64', '3.12.10')
        self.assertEqual(self.files(self.root / 'again'), files)
        self.assertEqual((self.gsv / 'windows-builds').read_text(encoding='utf-8'), 'built\n')
        (self.gsv / 'build_windows.py').write_text(FAKE_GSV_WINDOWS_BUILD + '\n', encoding='utf-8')
        build_components.stage_gsv(self.root / 'changed', 'windows-x64', '3.12.10')
        self.assertEqual((self.gsv / 'windows-builds').read_text(encoding='utf-8'), 'built\n' * 2)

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

    def test_without_its_frontend_stager_or_server_build_the_stage_fails_and_names_it(self):
        (self.gsv / 'stage_frontend.py').unlink()
        with self.assertRaisesRegex(ValueError, 'voice_gsv_frontend_missing: .*stage_frontend.py'):
            self.stage_components()
        shutil.rmtree(self.stage); self.stage.mkdir()
        (self.gsv / 'stage_frontend.py').write_text(FAKE_GSV_FRONTEND, encoding='utf-8')
        (self.gsv / 'build_mac.sh').write_text('#!/bin/bash\nexit 3\n', encoding='utf-8')
        with self.assertRaisesRegex(ValueError, 'voice_gsv_build_failed: .*build_mac.sh exited 3'):
            self.stage_components()

    def test_the_lock_pins_the_vc_runtime_and_the_licenses_cover_what_gsv_server_embeds(self):
        gsv = ROOT / 'voice/gsv'
        lock = json.loads((gsv / 'lock.json').read_text(encoding='utf-8'))
        # Windows builds gsv_server from the same sources and patches as macOS; no release zip is pinned.
        self.assertNotIn('windows', lock)
        self.assertRegex(lock['vulkan_sdk'], r'^\d+\.\d+\.\d+\.\d+$')
        for patch_entry in [*lock['patches']['llama.cpp'], *lock['patches']['gsv.cpp']]:
            self.assertEqual(sha256(gsv / patch_entry['file']), patch_entry['sha256'], patch_entry['file'])
        self.assertEqual(sorted(lock['vc_runtime']['files']), sorted(VC_RUNTIME))
        for sha in lock['vc_runtime']['files'].values(): self.assertRegex(sha, '^[0-9a-f]{64}$')
        self.assertEqual({path.name for path in (gsv / 'LICENSES').iterdir() if path.is_file()},
                         {'gsv.cpp-MIT.txt', 'ggml-llama.cpp-MIT.txt', 'cpp-httplib-MIT.txt', 'nlohmann-json-MIT.txt',
                          'pocketfft-BSD-3-Clause.txt', 'xxHash-BSD-2-Clause.txt'})
        self.assertEqual([path.name for path in (gsv / 'LICENSES/windows').iterdir()], ['Microsoft-VC-Runtime.txt'])

    def test_voice_breeze_holds_the_built_server_and_its_licenses_and_no_file_of_voice_gsv(self):
        self.stage_components()
        payload = self.stage / 'voice.breeze/payload'
        self.assertEqual(self.files(payload), {
            'bin/breeze-server': b'#!/bin/sh\necho "breeze-server"\n',
            'LICENSES/Breeze-TTS-2.cpp-Apache-2.0.txt': b'Breeze-TTS-2.cpp Apache-2.0'})
        run = subprocess.run([str(payload / 'bin/breeze-server')], capture_output=True, text=True, encoding='utf-8', errors='replace')
        self.assertEqual(run.stdout, 'breeze-server\n')

    def test_the_macos_breeze_server_is_built_once_per_lock_and_build_script(self):
        first = build_components.breeze_server_macos()
        self.assertEqual(build_components.breeze_server_macos(), first)
        self.assertEqual((self.breeze / 'builds').read_text(encoding='utf-8'), 'built\n')
        for name in ('lock.json', 'build_mac.sh'):
            with self.subTest(changed=name):
                (self.breeze / name).write_text((self.breeze / name).read_text(encoding='utf-8') + '\n', encoding='utf-8')
                self.assertNotEqual(build_components.breeze_server_macos(), first)
        self.assertEqual((self.breeze / 'builds').read_text(encoding='utf-8'), 'built\n' * 3)
        # Only the finished builds stay in the cache, apart from gsv_server's.
        self.assertEqual(len(list((self.root / 'breeze cache').iterdir())), 3)
        self.assertFalse((self.root / 'gsv cache').exists())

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
        # The server is built once per lock and build script.
        build_components.stage_breeze(self.root / 'again', 'windows-x64', '20261121.1')
        self.assertEqual(self.files(self.root / 'again'), files)
        self.assertEqual((self.breeze / 'windows-builds').read_text(encoding='utf-8'), 'built\n')
        (self.breeze / 'build_windows.py').write_text(FAKE_BREEZE_WINDOWS_BUILD + '\n', encoding='utf-8')
        build_components.stage_breeze(self.root / 'changed', 'windows-x64', '20261121.1')
        self.assertEqual((self.breeze / 'windows-builds').read_text(encoding='utf-8'), 'built\n' * 2)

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

    def test_the_breeze_lock_pins_the_vc_runtime_stage_breeze_ships_with_its_terms(self):
        breeze = ROOT / 'voice/breeze'
        lock = json.loads((breeze / 'lock.json').read_text(encoding='utf-8'))
        self.assertEqual(sorted(lock['vc_runtime']['files']), sorted(VC_RUNTIME))
        self.assertEqual([path.name for path in (breeze / 'LICENSES/windows').iterdir()], ['Microsoft-VC-Runtime.txt'])

    def test_the_windows_release_content_checks_name_their_encoding(self):
        # package_windows.py runs with -I, so PYTHONUTF8 is ignored and an unnamed encoding is the host's code page.
        probe = ('import sys; from pathlib import Path; sys.path.insert(0, sys.argv[1]); import build_components; '
                 'build_components.stage_content(Path(sys.argv[2]))')
        run = subprocess.run([sys.executable, '-I', '-X', 'warn_default_encoding', '-W', 'error::EncodingWarning', '-c', probe,
                              str(Path(build_components.__file__).parent), str(self.root / 'content')],
                             capture_output=True, text=True, encoding='utf-8', errors='replace')
        self.assertEqual(run.returncode, 0, run.stderr)

    def test_runtime_python_leaves_out_libpython_tk_ensurepip_and_tests(self):
        dropped = ['include/Python.h', 'share/man/python.1', 'lib/libpython3.12.dylib', 'lib/libtcl9.0.dylib', 'lib/tcl9.0/init.tcl',
                   'lib/tk9.0/tk.tcl', 'lib/itcl4.3.8/itcl.tcl', 'lib/thread3.0.6/x', 'lib/pkgconfig/python3.pc', 'bin/pip3', 'bin/idle3.12',
                   'bin/2to3', 'bin/python3.12-config', 'lib/python3.12/tkinter/__init__.py', 'lib/python3.12/idlelib/idle.py',
                   'lib/python3.12/ensurepip/__init__.py', 'lib/python3.12/lib2to3/main.py', 'lib/python3.12/test/x.py',
                   'lib/python3.12/config-3.12-darwin/Makefile', 'lib/python3.12/lib-dynload/_tkinter.cpython-312-darwin.so']
        kept = ['lib/python3.12/os.py', 'lib/python3.12/lib-dynload/_ssl.cpython-312-darwin.so']
        for relative in dropped + kept:
            (self.python / relative).parent.mkdir(parents=True, exist_ok=True); (self.python / relative).write_text(relative, encoding='utf-8')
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
            f"build_time_vars = {{'BINDIR': '{self.python.resolve()}/bin', 'CC': 'clang'}}\n", encoding='utf-8')
        build_components.stage_runtime_python(self.stage, python=self.python,
                                              prepared_site=self.prepared / 'python-site', pins=self.pins)
        runtime = self.stage / 'runtime.python/payload'
        self.assertFalse((runtime / 'lib/python3.12/__pycache__').exists())
        self.assertFalse([path for path in runtime.rglob('*.pyc') if str(self.root).encode() in path.read_bytes()])
        self.assertEqual((runtime / 'lib/python3.12/_sysconfigdata__darwin_darwin.py').read_text(encoding='utf-8'),
                         "build_time_vars = {'BINDIR': '/install/bin', 'CC': 'clang'}\n")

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

    def test_game_ui_art_ships_as_the_pages_game_ui_and_a_missing_directory_only_leaves_it_out(self):
        game_ui = self.root / 'game-ui'; (game_ui / 'cardtable/hud').mkdir(parents=True)
        (game_ui / 'cardtable/hud/deco.png').write_bytes(b'deco')
        build_components.stage_ui(self.web, None, self.root / 'with', game_ui=game_ui)
        self.assertEqual((self.root / 'with/ui/game-ui/cardtable/hud/deco.png').read_bytes(), b'deco')
        with patch('sys.stdout', new_callable=io.StringIO) as out:
            build_components.stage_ui(self.web, None, self.root / 'without', game_ui=self.root / 'no-game-ui')
        self.assertIn('no game UI art at ' + str(self.root / 'no-game-ui'), out.getvalue())
        self.assertTrue((self.root / 'without/ui/main.html').is_file())
        self.assertFalse((self.root / 'without/ui/game-ui').exists())

    def test_the_props_package_ships_as_the_props_cardtable_component_and_a_missing_file_only_leaves_it_out(self):
        props = self.root / 'built.acchar'; props.write_bytes(b'props zip')
        components = build_components.stage_components(self.stage, python=self.python, harness_runtime=self.prepared,
            web_dist=self.web, ui_art=self.art, build_version='20261106.1', fbx_tool=self.fbx_tool, lzfse_lib=self.lzfse_lib,
            props=props)
        self.assertEqual(components[-1], dict(id='props.cardtable', version='20261106.1',
                                              entrypoints={'package': 'cardtable.acchar'}, provides={}, requires={}))
        self.assertEqual(self.files(self.stage / 'props.cardtable/payload'), {'cardtable.acchar': b'props zip'})
        with patch('sys.stdout', new_callable=io.StringIO) as out:
            self.assertIsNone(build_components.stage_props(self.root / 'none.acchar', self.root / 'without', '1'))
        self.assertIn('no props package at ' + str(self.root / 'none.acchar'), out.getvalue())
        self.assertFalse((self.root / 'without').exists())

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
                doc = json.loads(path.read_text(encoding='utf-8'))
                self.assertEqual(ref, {key: doc[key] for key in ('id', 'version', 'tree_sha256')})
                self.assertEqual({key: doc[key] for key in entry}, entry)
                self.assertEqual(doc['tree_sha256'], component_manifest.tree_sha256(path.parent / 'payload'))
                if entry['id'] == 'runtime.python': self.assertNotEqual(doc['tree_sha256'], before)
                result = subprocess.run(['python3', '-I', str(ROOT / 'protocol/C11-components/validate.py'), str(path)],
                                        capture_output=True, text=True, encoding='utf-8', errors='replace')
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertFalse((path.parent / 'payload/component.json').exists())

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
