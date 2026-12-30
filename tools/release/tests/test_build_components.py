import hashlib
import json
import os
import shutil
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import build_components
from test_harness_runtime import prepared_fixture

# voice/gsv/build.py's interface: it writes OUT_DIR/gsv_server, or on Windows gsv_server.exe and the ggml DLLs. This one
# writes both and counts its runs beside itself.
FAKE_GSV_BUILD = ('import pathlib, sys\nout = pathlib.Path(sys.argv[1])\n'
                  'with open(pathlib.Path(__file__).with_name("builds"), "a") as runs: print("built", file=runs)\n'
                  'for name in ' + repr(('gsv_server', *build_components.GSV_WINDOWS_FILES)) + ':\n'
                  '    (out / name).write_text("#!/bin/sh\\necho gsv_server 0.1.3\\n"); (out / name).chmod(0o755)\n')
# voice/gsv/stage_frontend.py's interface: it writes <out_dir>/tools/text_sidecar.py, frontend/ and LICENSES/.
FAKE_GSV_FRONTEND = ('import pathlib, sys\nout = pathlib.Path(sys.argv[1])\n'
                     'for name in ("tools/text_sidecar.py", "frontend/__init__.py", "LICENSES/gsv.cpp-LICENSE"):\n'
                     '    (out / name).parent.mkdir(parents=True, exist_ok=True); (out / name).write_text("frontend " + name)\n')
VC_RUNTIME = ('Microsoft.VC143.CRT/msvcp140.dll', 'Microsoft.VC143.CRT/vcruntime140.dll', 'Microsoft.VC143.CRT/vcruntime140_1.dll',
              'Microsoft.VC143.OpenMP/vcomp140.dll')
# voice/breeze/build.py's interface: it writes OUT_DIR/breeze-server, or on Windows breeze-server.exe.
FAKE_BREEZE_BUILD = ('import pathlib, sys\nout = pathlib.Path(sys.argv[1])\nfor name in ("breeze-server", "breeze-server.exe"):\n'
                     '    (out / name).write_text("#!/bin/sh\\necho breeze-server\\n"); (out / name).chmod(0o755)\n')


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
    """Points build_components at a synthetic voice/gsv under root (the build script and the frontend stager above and
    licenses), a Visual Studio redist under root and a gsv cache under root; returns the synthetic voice/gsv."""
    gsv = Path(root) / 'gsv'; (gsv / 'LICENSES/windows').mkdir(parents=True)
    (gsv / 'build.py').write_text(FAKE_GSV_BUILD, encoding='utf-8')
    (gsv / 'stage_frontend.py').write_text(FAKE_GSV_FRONTEND, encoding='utf-8')
    (gsv / 'LICENSES/gsv.cpp-MIT.txt').write_text('gsv.cpp MIT', encoding='utf-8')
    (gsv / 'LICENSES/windows/Microsoft-VC-Runtime.txt').write_text('vc runtime terms', encoding='utf-8')
    (gsv / 'frontend.lock.json').write_text('{}', encoding='utf-8')
    lock = dict(version='0.1.3', vc_runtime=fake_studio(test, root))
    (gsv / 'lock.json').write_text(json.dumps(lock), encoding='utf-8')
    test.enterContext(patch.object(build_components, 'GSV', gsv))
    (gsv / 'lock.json').write_text(json.dumps(dict(lock, inputs=build_components.gsv_inputs())), encoding='utf-8')
    test.enterContext(patch.object(build_components, 'GSV_CACHE', Path(root) / 'gsv cache'))
    return gsv


def fake_breeze(test, root):
    """Points build_components at a synthetic voice/breeze under root (the build script above and licenses), a Visual
    Studio redist under root and a breeze cache under root; returns the synthetic voice/breeze."""
    breeze = Path(root) / 'breeze'; (breeze / 'LICENSES/windows').mkdir(parents=True)
    (breeze / 'build.py').write_text(FAKE_BREEZE_BUILD, encoding='utf-8')
    (breeze / 'LICENSES/Breeze-TTS-2.cpp-Apache-2.0.txt').write_text('Breeze-TTS-2.cpp Apache-2.0', encoding='utf-8')
    (breeze / 'LICENSES/windows/Microsoft-VC-Runtime.txt').write_text('vc runtime terms', encoding='utf-8')
    (breeze / 'lock.json').write_text(json.dumps(dict(vc_runtime=fake_studio(test, root))), encoding='utf-8')
    test.enterContext(patch.object(build_components, 'BREEZE', breeze))
    test.enterContext(patch.object(build_components, 'BREEZE_CACHE', Path(root) / 'breeze cache'))
    return breeze


def fake_meaning(test, root):
    """A synthetic word table in place of the one meaning_model.py downloads."""
    model = Path(root) / 'meaning model'; model.mkdir()
    for name in ('words.txt', 'words.npy'): (model / name).write_text('synthetic ' + name, encoding='utf-8')
    test.enterContext(patch.object(build_components, 'meaning_model', return_value=model))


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
        self.gsv = fake_gsv(self, self.root)
        fake_breeze(self, self.root)

    def test_a_left_out_path_that_a_new_package_version_moved_fails_the_build(self):
        prepared = prepared_fixture(self.root / 'prepared') / 'voice-site'
        (prepared / 'jieba/analyse').unlink()
        with self.assertRaisesRegex(ValueError, 'site_unused_path_missing: jieba/analyse'):
            build_components.stage_site(prepared, self.stage / 'site', 'macos-arm64')

    def test_a_changed_patch_builds_the_engine_again(self):
        patch_file = self.gsv / 'patches/0001-fix.patch'; patch_file.parent.mkdir()
        patch_file.write_text('one', encoding='utf-8')
        build_components.gsv_server_macos(); build_components.gsv_server_macos()
        self.assertEqual((self.gsv / 'builds').read_text(encoding='utf-8'), 'built\n')
        patch_file.write_text('two', encoding='utf-8')
        build_components.gsv_server_macos()
        self.assertEqual((self.gsv / 'builds').read_text(encoding='utf-8'), 'built\n' * 2)

    def test_the_windows_voice_servers_have_their_dlls_beside_them(self):
        prepared = prepared_fixture(self.root / 'windows', 'win32-x64')
        build_components.stage_gsv(self.stage / 'gsv', 'windows-x64', prepared, sys.executable)
        build_components.stage_breeze(self.stage / 'breeze', 'windows-x64', '20261121.1')
        runtime = {Path(name).name for name in VC_RUNTIME}
        for name, files in (('gsv', {*build_components.GSV_WINDOWS_FILES, *runtime}), ('breeze', {'breeze-server.exe', *runtime})):
            with self.subTest(name):
                self.assertEqual({path.name for path in (self.stage / name / 'bin').iterdir()}, files)

    def test_a_failed_windows_build_or_a_vc_runtime_off_its_pin_is_refused(self):
        build, frontend = self.gsv / 'build.py', self.gsv / 'frontend.lock.json'
        prepared = prepared_fixture(self.root / 'windows', 'win32-x64')
        dll = self.root / 'Visual Studio/VC/Redist/MSVC/14.44.1/x64/Microsoft.VC143.OpenMP/vcomp140.dll'
        for damage, change, error in (
                ('new inputs, old version', lambda: frontend.write_text('[1]', encoding='utf-8'), 'voice_gsv_version_unchanged'),
                ('build fails', lambda: build.write_text('raise SystemExit(3)\n', encoding='utf-8'), 'voice_gsv_build_failed: .*build.py exited 3'),
                ('runtime bytes', lambda: dll.write_text('other', encoding='utf-8'), 'voice_gsv_vc_runtime_mismatch: .*vcomp140.dll'),
                ('no redist', lambda: shutil.rmtree(self.root / 'Visual Studio'), 'voice_gsv_vc_runtime_missing: 14.44.1')):
            with self.subTest(damage):
                saved = {path: path.read_bytes() for path in (build, dll, frontend)}
                change()
                with self.assertRaisesRegex(ValueError, error):
                    build_components.stage_gsv(self.root / damage, 'windows-x64', prepared, sys.executable)
                for path, data in saved.items(): path.parent.mkdir(parents=True, exist_ok=True); path.write_bytes(data)
                shutil.rmtree(self.root / 'gsv cache', ignore_errors=True)

    def test_a_kept_source_map_names_its_sources_from_the_repository_wherever_the_pages_were_built(self):
        with tempfile.TemporaryDirectory() as folder:
            ui = Path(folder) / 'ui'  # by its own name, which is a link's on macOS: vite counts the way out from that name
            (ui / 'assets').mkdir(parents=True)
            layout = os.path.relpath(build_components.ROOT / 'web/src/shell/Layout.tsx', ui / 'assets')
            (ui / 'assets/a~b.js.map').write_text(json.dumps({'version': 3, 'mappings': '', 'sources': [layout, '\0vite/preload-helper.js']}), encoding='utf-8')
            build_components.keep_maps(ui, Path(folder), Path(folder) / 'symbols')
            kept = json.loads((Path(folder) / 'symbols/assets/a~b.js.map').read_text(encoding='utf-8'))
        self.assertEqual(kept['sources'], ['web/src/shell/Layout.tsx', '\0vite/preload-helper.js'])

    def test_agentd_ships_only_the_files_git_tracks(self):
        root = self.root / 'checkout'; agentd = root / 'agent/agentd'
        for name, text in {'a.py': 'tracked', 'tests/t.py': 'tests', 'credentials.json': 'secret', 'brain/x.json': '{}', 'brain/net.npz': ''}.items():
            (agentd / name).parent.mkdir(parents=True, exist_ok=True); (agentd / name).write_text(text, encoding='utf-8')
        subprocess.run(['git', 'init', '-q'], cwd=root, check=True)
        subprocess.run(['git', 'add', '--', 'agent/agentd/a.py', 'agent/agentd/tests/t.py', 'agent/agentd/brain'], cwd=root, check=True)
        service = self.root / 'service'
        with patch.object(build_components, 'ROOT', root):
            build_components.stage_agentd(service)
        self.assertEqual({path.relative_to(service).as_posix() for path in service.rglob('*') if path.is_file()},
                         {'a.py', 'brain/x.json', 'brain/net.npz'})

    def test_the_app_accepts_what_meets_it_and_is_not_older_than_the_shell_runs_with(self):
        oldest = build_components.oldest()['voice.gsv']
        app = dict(provides={'runtime.python': '3.12.9'}, oldest={'voice.gsv': '0.1.10'})
        for version, python, runs in (('0.1.10', '3.12', True), ('0.1.9', '3.12', False), ('0.2', '3.13', False)):
            self.assertIs(build_components.accepted(dict(id='voice.gsv', version=version, requires={'runtime.python': python}), app), runs)
        source = self.root / 'components.mts'
        source.write_text("export const OLDEST: X = { [VOICE]: '1.0' };", encoding='utf-8')
        with patch.object(build_components, 'OLDEST_VERSIONS', source), self.assertRaisesRegex(ValueError, 'oldest_versions_unreadable'):
            build_components.oldest()
        self.assertRegex(oldest, r'^\d')

    def test_manifest_rejects_missing_or_escaping_entry(self):
        payload = self.stage / 'agentd/payload'; payload.mkdir(parents=True)
        outside = self.root / 'outside.py'; outside.write_text('outside', encoding='utf-8')
        entry = payload / 'server.py'
        component = dict(id='agentd', version='1', entrypoints={'server': entry.name}, provides={}, requires={})
        for damage in ('missing', 'symlink'):
            with self.subTest(entry=damage):
                if damage == 'symlink': entry.symlink_to(outside)
                with self.assertRaisesRegex(ValueError, 'agentd.*server.py'):
                    build_components.write_manifests(self.stage, [component])
                self.assertFalse((payload.parent / 'component.json').exists())

    def test_a_download_counts_its_files_without_which_released_apps_call_it_broken(self):
        payload = self.stage / 'voice.gsv/payload'
        for name in ('bin/server', 'side.py', '__pycache__/side.pyc'):
            (payload / name).parent.mkdir(parents=True, exist_ok=True); (payload / name).write_text('four', encoding='utf-8')
        build_components.write_manifests(self.stage, [dict(id='voice.gsv', version='1', entrypoints={}, provides={}, requires={})])
        manifest = json.loads((payload.parent / 'component.json').read_text(encoding='utf-8'))
        self.assertEqual((manifest.get('files'), manifest['bytes']), (2, 8))

    def test_the_importer_has_what_it_gives_a_model_of_its_own(self):
        content = build_components.stage_content(self.stage / 'content') / 'model_import'
        self.assertLessEqual({'own_motions/motions.npz', 'own_motions/LICENSE', 'own_voice/reference.json', 'own_voice/reference.wav'}, {p.relative_to(content).as_posix() for p in content.rglob('*')})

    def test_the_app_has_each_content_module_agentd_loads_by_name(self):
        content, agentd = build_components.stage_content(self.stage / 'content'), build_components.ROOT / 'agent/agentd'
        names = {name for path in agentd.rglob('*.py') if 'tests' not in path.parts
                 for name in re.findall(r"""content_module\(['"]([\w.]+)['"]""", path.read_text(encoding='utf-8'))}
        self.assertIn('import_vmd', names)
        missing = {name for name in names if not (file := content / name.replace('.', '/')).is_dir() and not file.with_suffix('.py').is_file()}
        self.assertEqual(missing, set(), 'add them to CONTENT_SOURCES')


if __name__ == '__main__': unittest.main()
