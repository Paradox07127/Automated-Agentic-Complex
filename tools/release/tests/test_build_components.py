import hashlib
import json
import re
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import build_components
from test_harness_runtime import prepared_fixture

# voice/gsv/build_mac.sh's interface: it writes OUT_DIR/gsv_server. This one also counts its runs beside itself.
FAKE_GSV_BUILD = ('#!/bin/bash\nset -e\necho built >> "$(dirname "$0")/builds"\n'
                  'printf \'#!/bin/sh\\necho "gsv_server 0.1.3"\\n\' > "$1/gsv_server"\nchmod 755 "$1/gsv_server"\n')
# voice/gsv/build_windows.py's interface: it writes OUT_DIR/gsv_server.exe and the ggml DLLs.
FAKE_GSV_WINDOWS_BUILD = ('import pathlib, sys\nout = pathlib.Path(sys.argv[1])\n'
                          'for name in ' + repr(build_components.GSV_WINDOWS_FILES) + ': (out / name).write_text("built " + name)\n')
# voice/gsv/stage_frontend.py's interface: it writes <out_dir>/tools/text_sidecar.py, frontend/ and LICENSES/.
FAKE_GSV_FRONTEND = ('import pathlib, sys\nout = pathlib.Path(sys.argv[1])\n'
                     'for name in ("tools/text_sidecar.py", "frontend/__init__.py", "LICENSES/gsv.cpp-LICENSE"):\n'
                     '    (out / name).parent.mkdir(parents=True, exist_ok=True); (out / name).write_text("frontend " + name)\n')
VC_RUNTIME = ('Microsoft.VC143.CRT/msvcp140.dll', 'Microsoft.VC143.CRT/vcruntime140.dll', 'Microsoft.VC143.CRT/vcruntime140_1.dll',
              'Microsoft.VC143.OpenMP/vcomp140.dll')
# voice/breeze/build_mac.sh's interface: it writes OUT_DIR/breeze-server.
FAKE_BREEZE_BUILD = ('#!/bin/bash\nset -e\n'
                     'printf \'#!/bin/sh\\necho "breeze-server"\\n\' > "$1/breeze-server"\nchmod 755 "$1/breeze-server"\n')
# voice/breeze/build_windows.py's interface: it writes OUT_DIR/breeze-server.exe alone.
FAKE_BREEZE_WINDOWS_BUILD = ('import pathlib, sys\n'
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
        self.art = self.root / 'art'; (self.art / 'brand').mkdir(parents=True)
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
        build_components.stage_gsv(self.stage / 'gsv', 'windows-x64', '3.12.10', prepared, sys.executable)
        build_components.stage_breeze(self.stage / 'breeze', 'windows-x64', '20261121.1')
        runtime = {Path(name).name for name in VC_RUNTIME}
        for name, files in (('gsv', {*build_components.GSV_WINDOWS_FILES, *runtime}), ('breeze', {'breeze-server.exe', *runtime})):
            with self.subTest(name):
                self.assertEqual({path.name for path in (self.stage / name / 'bin').iterdir()}, files)

    def test_a_failed_windows_build_or_a_vc_runtime_off_its_pin_is_refused(self):
        build = self.gsv / 'build_windows.py'
        prepared = prepared_fixture(self.root / 'windows', 'win32-x64')
        dll = self.root / 'Visual Studio/VC/Redist/MSVC/14.44.1/x64/Microsoft.VC143.OpenMP/vcomp140.dll'
        for damage, change, error in (
                ('build fails', lambda: build.write_text('raise SystemExit(3)\n', encoding='utf-8'), 'voice_gsv_build_failed: .*build_windows.py exited 3'),
                ('runtime bytes', lambda: dll.write_text('other', encoding='utf-8'), 'voice_gsv_vc_runtime_mismatch: .*vcomp140.dll'),
                ('no redist', lambda: shutil.rmtree(self.root / 'Visual Studio'), 'voice_gsv_vc_runtime_missing: 14.44.1')):
            with self.subTest(damage):
                saved = {path: path.read_bytes() for path in (build, dll)}
                change()
                with self.assertRaisesRegex(ValueError, error):
                    build_components.stage_gsv(self.root / damage, 'windows-x64', '3.12.10', prepared, sys.executable)
                for path, data in saved.items(): path.parent.mkdir(parents=True, exist_ok=True); path.write_bytes(data)
                shutil.rmtree(self.root / 'gsv cache', ignore_errors=True)

    def test_ui_art_naming_a_file_outside_the_art_directory_is_refused(self):
        outside = self.root / 'outside.png'; outside.write_bytes(b'outside')
        (self.art / 'link.png').symlink_to(outside)
        for name in ('../outside.png', str(outside), 'brand/../../outside.png', 'link.png'):
            with self.subTest(name=name):
                (self.art / 'art-manifest.json').write_text(json.dumps(dict(files=[dict(file=name)])), encoding='utf-8')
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
