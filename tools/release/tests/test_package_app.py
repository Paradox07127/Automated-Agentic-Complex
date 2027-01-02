import contextlib
import io
import json
import os
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import package_app
from test_harness_runtime import prepared_fixture
from test_build_components import fake_breeze, fake_gsv, fake_meaning
from test_package_windows import card_table_inputs, check_card_table, check_downloads, check_material_table, material_table


def synthetic_fbx_tool(directory):
    tool = Path(directory) / 'fbx-tool'
    tool.write_text('#!/bin/sh\nexit 0\n', encoding='utf-8'); tool.chmod(0o755)
    return tool


def synthetic_library(directory, name):
    library = Path(directory) / name
    library.write_bytes(b'synthetic library')
    return library


def electron_fields(test, directory):
    """package_app's Electron inputs under directory, with a node on PATH that answers --version and flips the fuses."""
    directory = Path(directory)
    helper = directory / 'ac-helper'; helper.write_bytes(b'synthetic helper tool'); helper.chmod(0o755)
    (directory / 'speech').mkdir()
    for name in (*package_app.SPEECH_FILES, 'release'): (directory / 'speech' / name).write_bytes(b'synthetic speech runtime')
    node = directory / 'node'
    node.write_text('#!/bin/sh\nif [ "$1" = --version ]; then echo v24; exit 0; fi\n'
        'case "$1" in */flip_fuses.mjs) ;; *) exit 1;; esac\n'
        'printf fused > "$2/Contents/Frameworks/Electron Framework.framework/Electron Framework" || exit 1\n'
        'echo \'{"file":"Contents/Frameworks/Electron Framework.framework/Electron Framework","fuses":{"RunAsNode":"disabled"}}\'\n', encoding='utf-8')
    node.chmod(0o755)
    test.enterContext(patch.dict(os.environ, PATH=str(directory) + os.pathsep + os.environ['PATH']))
    return dict(electron_app=synthetic_electron_app(directory), electron_dir=synthetic_electron_dir(directory), helper=helper)


class SingleAppStageTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(contextlib.redirect_stdout(io.StringIO()))
        self.sign = self.enterContext(patch.object(package_app, 'sign'))
        self.enterContext(patch.object(package_app, 'slim_binaries'))
        fake_gsv(self, self.root)
        fake_breeze(self, self.root)
        fake_meaning(self, self.root)
        binaries = self.root / 'binaries'; binaries.mkdir()
        (binaries / 'metal-avatar-host').write_bytes(b'synthetic executable'); (binaries / 'metal-avatar-host').chmod(0o755)
        python = self.root / 'python'; (python / 'bin').mkdir(parents=True)
        (python / 'bin/python3.12').write_text('#!/bin/sh\nexec "' + sys.executable + '" "$@"\n', encoding='utf-8')
        (python / 'bin/python3.12').chmod(0o751)
        (python / 'bin/python3').symlink_to('python3.12')
        (python / 'lib/python3.12').mkdir(parents=True)
        web = self.root / 'web'
        web.mkdir()
        for page in ('main.html', 'stack.html'):
            (web / page).write_text('synthetic web', encoding='utf-8')
        art = self.root / 'art'; (art / 'brand').mkdir(parents=True)
        (art / 'brand/AppIcon.icns').write_bytes(b'icon')
        (art / 'brand/emblem.png').write_bytes(b'emblem')
        self.output = self.root / 'out'; self.output.mkdir()
        self.args = dict(commit='c' * 40, fingerprint='F' * 64, sign_identity='-',
            python=python, harness_runtime=prepared_fixture(self.root / 'harness'),
            host=binaries / 'metal-avatar-host', build_version='20261106.5', web_dist=web, ui_art=art,
            fbx_tool=synthetic_fbx_tool(binaries), image_lib=synthetic_library(binaries, 'libimage-decode.dylib'),
            game_ui=None, props=None, game_materials=None,
            **electron_fields(self, binaries))
        self.contents = self.output / 'Agentic Complex.app/Contents'
        self.resources = self.contents / 'Resources'
        self.components = self.resources / 'components'

    def test_the_staged_app_has_its_runtime_and_can_start_without_characters(self):
        self.sign.side_effect = lambda identity, option, payload: (payload / 'signed').write_bytes(b'synthetic signature')
        self.args['props'], self.args['game_ui'] = card_table_inputs(self.root)
        self.args['game_materials'] = material_table(self.root)
        package_app.stage(self.output, **self.args)
        store = check_downloads(self, self.output, self.resources)
        check_card_table(self, self.components, store)
        check_material_table(self, self.components)
        self.assertTrue((store.payload('voice.gsv') / 'signed').is_file())
        info = plistlib.loads((self.contents / 'Info.plist').read_bytes())
        self.assertEqual(info['CFBundleIdentifier'], 'local.agenticcomplex.companion')
        self.assertEqual(info['AgenticComplexBuildFingerprint'], 'F' * 64)
        for binary in (info['CFBundleExecutable'], 'AgenticComplexMetalAvatar', 'ac-helper'):
            self.assertTrue(os.access(self.contents / 'MacOS' / binary, os.X_OK), binary)
        for lang in ('en', 'ja', 'zh_CN', 'zh_TW'):
            prompt = plistlib.loads((self.resources / f'{lang}.lproj/InfoPlist.strings').read_bytes())
            for key in ('NSMicrophoneUsageDescription', 'NSSpeechRecognitionUsageDescription', 'NSAppleEventsUsageDescription'):
                self.assertTrue(info[key] and prompt[key], (lang, key))
        speech = self.resources / 'speech'
        self.assertEqual(sorted(p.name for p in speech.iterdir()), sorted((*package_app.SPEECH_FILES, 'licenses')))
        for text in ('sherpa-onnx-LICENSE.txt', 'onnxruntime-LICENSE.txt', 'onnxruntime-ThirdPartyNotices.txt', 'silero-vad-LICENSE.txt'):
            self.assertTrue((speech / 'licenses' / text).is_file(), text)
        # NOTICE sends readers to the second for the licences of Chromium and what it bundles.
        for text in ('LICENSE', 'LICENSES.chromium.html'):
            self.assertEqual((self.resources / 'electron' / text).read_text(encoding='utf-8'), 'synthetic ' + text)
        # The updater omits empty directories. A missing directory would make the updated host unusable.
        self.assertFalse([p for p in self.contents.rglob('*') if p.is_dir() and not p.is_symlink() and not any(p.iterdir())])
        framework = 'Frameworks/Electron Framework.framework/Electron Framework'
        self.assertEqual((self.contents / framework).read_bytes(), b'fused')
        self.assertEqual((self.args['electron_app'] / 'Contents' / framework).read_bytes(), b'synthetic library')
        app = self.resources / 'app'
        entry = json.loads((app / 'package.json').read_text(encoding='utf-8'))['main']
        for path in (entry, 'dist/preload.cjs', 'dist/native/preview.node', 'tray/wide-normal.png',
                     'node_modules/velopack/lib/native/velopack_nodeffi_osx.node'):
            self.assertTrue((app / path).is_file(), path)

        for component in ('runtime.python', 'harness.pi', 'agentd', 'voice.breeze', 'web-ui'):
            with self.subTest(component=component):
                folder = self.components / component
                doc = json.loads((folder / 'component.json').read_text(encoding='utf-8'))
                payload = folder / 'payload'
                self.assertTrue((payload / 'signed').is_file())
                for path in doc['entrypoints'].values():
                    self.assertTrue((payload / path).is_file(), (component, path))
        for tool in ('rg', 'fd'):
            self.assertTrue(os.access(self.components / 'harness.pi/payload/pi-runtime/bin' / tool, os.X_OK), tool)
        for path in ('web-ui/payload/ui/stack.html', 'web-ui/payload/ui-bridge/routes.json',
                     'agentd/payload/meaning/words.txt', 'agentd/payload/meaning/words.npy',
                     'harness.pi/payload/licenses/Node-LICENSE', 'harness.pi/payload/licenses/fd-LICENSE-MIT'):
            self.assertTrue((self.components / path).is_file(), path)

        distribution = json.loads((self.resources / 'distribution.json').read_text(encoding='utf-8'))
        python = self.components / 'runtime.python'
        agentd = self.components / 'agentd'
        python_entry = json.loads((python / 'component.json').read_text(encoding='utf-8'))['entrypoints']['python']
        tool_entry = json.loads((agentd / 'component.json').read_text(encoding='utf-8'))['entrypoints']['character_tool']
        composed = self.root / 'composed'
        result = subprocess.run([str(python / 'payload' / python_entry), str(agentd / 'payload' / tool_entry), 'compose',
                                 '--output', str(composed)], capture_output=True, text=True, encoding='utf-8', errors='replace')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(distribution['buildVersion'], self.args['build_version'])
        self.assertEqual(json.loads((composed / 'current.json').read_text(encoding='utf-8'))['characters'], [])

        # Load the staged importers with the same roots as motion_tool, without a checkout on sys.path.
        payload = agentd / 'payload'
        probe = """
import importlib
import importlib.util
import os
from pathlib import Path
import sys
import types
root = Path(sys.argv[1]).resolve()
sys.path[:0] = [str(root), str(root / 'content'), str(root / 'agentd')]
names = ['motion_tool', 'content.import_vmd', 'character_library']
if importlib.util.find_spec('numpy'):
    names += ['content.mmd.retarget', 'content.live_motion', 'content.mocap_retarget', 'content.motion_import.take',
              'content.model_import.formats', 'content.model_import.build', 'content.garments']
else:
    sys.modules['numpy'] = types.ModuleType('numpy')
for name in names:
    module = importlib.import_module(name)
    if not Path(module.__file__).resolve().is_relative_to(root):
        raise RuntimeError(module.__file__)
sys.modules['motion_tool'].importer()
for name in ('AAC_FBX_TOOL', 'AAC_IMAGE_LIB'):
    tool = Path(os.environ[name]).resolve()
    if not tool.is_file() or not tool.is_relative_to(root):
        raise RuntimeError(name + '=' + str(tool))
if not os.access(os.environ['AAC_FBX_TOOL'], os.X_OK):
    raise RuntimeError('AAC_FBX_TOOL is not executable')
"""
        # motion_tool keeps an AAC_* tool path it inherits, so the developer's own must not reach the probe.
        run = subprocess.run([str(python / 'payload' / python_entry), '-I', '-B', '-c', probe, str(payload)],
                             cwd=self.root, capture_output=True, encoding='utf-8', errors='replace',
                             env={key: value for key, value in os.environ.items() if not key.startswith('AAC_')})
        self.assertEqual(run.returncode, 0, run.stderr)


ELECTRON_ID = 'com.github.Electron'
# Synthetic helper ids; the host keeps whatever Electron appends to its own id.
ELECTRON_HELPERS = {'Electron Helper': '.helper', 'Electron Helper (GPU)': '.helper.GPU',
                    'Electron Helper (Renderer)': '.helper.Renderer', 'Electron Helper (Plugin)': '.helper.Plugin'}


def synthetic_electron_app(directory):
    """The official Electron.app in miniature: the main plist keys the host rewrites, framework links, four helper apps."""
    contents = Path(directory) / 'Electron.app/Contents'
    def write(relative, data, mode=0o644):
        path = contents / relative; path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data); path.chmod(mode)
    for name in ('LICENSE', 'LICENSES.chromium.html'): (Path(directory) / name).write_text('synthetic ' + name, encoding='utf-8')
    write('MacOS/Electron', b'synthetic electron', 0o755)
    write('PkgInfo', b'APPL????')
    write('Resources/default_app.asar', b'synthetic default app')
    write('Resources/electron.icns', b'synthetic electron icon')
    write('Resources/en.lproj/locale.pak', b'synthetic locale')
    # Electron's own Resources/<language>.lproj are empty, as in the official app.
    for language in ('de', 'zh_CN', 'zh_TW'): (contents / f'Resources/{language}.lproj').mkdir(parents=True)
    framework = contents / 'Frameworks/Electron Framework.framework'
    write('Frameworks/Electron Framework.framework/Versions/A/Electron Framework', b'synthetic library', 0o755)
    write('Frameworks/Electron Framework.framework/Versions/A/Resources/Info.plist',
          plistlib.dumps(dict(CFBundleIdentifier=ELECTRON_ID + '.framework')))
    (framework / 'Versions/Current').symlink_to('A')
    (framework / 'Electron Framework').symlink_to('Versions/Current/Electron Framework')
    (framework / 'Resources').symlink_to('Versions/Current/Resources')
    for name, suffix in ELECTRON_HELPERS.items():
        write(f'Frameworks/{name}.app/Contents/MacOS/{name}', b'synthetic helper', 0o755)
        write(f'Frameworks/{name}.app/Contents/Info.plist', plistlib.dumps(dict(
            CFBundleIdentifier=ELECTRON_ID + suffix, CFBundleExecutable=name, CFBundleName=name, CFBundlePackageType='APPL')))
    write('Info.plist', plistlib.dumps(dict(CFBundleDisplayName='Electron', CFBundleExecutable='Electron',
        CFBundleIconFile='electron.icns', CFBundleIdentifier=ELECTRON_ID, CFBundleName='Electron', CFBundlePackageType='APPL',
        CFBundleShortVersionString='45.4.1', CFBundleVersion='45.4.1', LSMinimumSystemVersion='12.0',
        LSEnvironment=dict(MallocNanoZone='0'), NSMainNibFile='MainMenu', NSPrincipalClass='AtomApplication',
        NSHighResolutionCapable=True, NSSupportsAutomaticGraphicsSwitching=True,
        NSCameraUsageDescription='This app needs access to the camera',
        NSMicrophoneUsageDescription='This app needs access to the microphone',
        NSBluetoothAlwaysUsageDescription='This app needs access to Bluetooth',
        NSBluetoothPeripheralUsageDescription='This app needs access to Bluetooth',
        NSAudioCaptureUsageDescription='This app needs access to audio capture',
        ElectronAsarIntegrity={'Resources/default_app.asar': dict(algorithm='SHA256', hash='0' * 64)})))
    return contents.parent


def synthetic_electron_dir(directory):
    """app/electron after `npm run build`: package.json and dist/ with a source map that stays out of the app."""
    electron = Path(directory) / 'electron'
    # With npm ci's velopack, its native modules of every platform, and its loader.
    for relative in ['dist/main.mjs', 'dist/main.mjs.map', 'dist/preload.cjs', 'dist/native/preview.node', 'tray/wide-normal.png', *package_app.VELOPACK_SDK_FILES,
                     'node_modules/velopack/lib/index.d.ts', 'node_modules/velopack/lib/native/velopack_nodeffi_win_x64_msvc.node',
                     'node_modules/esbuild/package.json']:
        (electron / relative).parent.mkdir(parents=True, exist_ok=True)
        (electron / relative).write_text('synthetic ' + relative, encoding='utf-8')
    (electron / 'package.json').write_text(json.dumps(dict(name='agentic-complex-electron', version='0.0.0', private=True,
        type='module', main='dist/main.mjs', scripts=dict(build='node build.mjs'), devDependencies=dict(electron='45.4.1'))), encoding='utf-8')
    return electron
