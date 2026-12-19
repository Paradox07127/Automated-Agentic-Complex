import contextlib
import ctypes
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from package_app import stage
import build_components
import component_manifest
import package_app
import release
import source_fingerprint
from source_fingerprint import CONTENT_SOURCES, shipping_path
from test_harness_runtime import prepared_fixture
from test_build_components import fake_breeze, fake_gsv, fake_meshoptimizer_license

sys.path.insert(0, str(package_app.ROOT / 'agent/agentd/tests'))
import character_library


def synthetic_fbx_tool(directory):
    tool = Path(directory) / 'fbx-motion'
    tool.write_text('#!/bin/sh\necho \'{"tool":"fbx-motion/1","ufbx":"0.23.1"}\'\n', encoding='utf-8'); tool.chmod(0o755)
    return tool


def synthetic_lzfse_lib(directory):
    library = Path(directory) / 'liblzfse-decode.dylib'
    library.write_bytes(b'synthetic library')
    return library


def electron_fields(test, directory):
    """package_app's Electron inputs under directory, with a node on PATH that answers --version and flips the fuses."""
    directory = Path(directory)
    helper = directory / 'ac-helper'; helper.write_bytes(b'synthetic helper tool'); helper.chmod(0o755)
    node = directory / 'node'
    node.write_text('#!/bin/sh\nif [ "$1" = --version ]; then echo v24; exit 0; fi\n'
        'case "$1" in */flip_fuses.mjs) ;; *) exit 1;; esac\n'
        'printf fused > "$2/Contents/Frameworks/Electron Framework.framework/Electron Framework" || exit 1\n'
        'echo \'{"file":"Contents/Frameworks/Electron Framework.framework/Electron Framework","fuses":{"RunAsNode":"disabled"}}\'\n', encoding='utf-8')
    node.chmod(0o755)
    test.enterContext(patch.dict(os.environ, PATH=str(directory) + os.pathsep + os.environ['PATH']))
    return dict(electron_app=synthetic_electron_app(directory), electron_dir=synthetic_electron_dir(directory), helper=helper,
                product_name='Agentic Complex', app_version='0.3.0')


class SingleAppStageTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(package_app, 'sign_payload', create=True))
        self.enterContext(patch.object(package_app, 'strip_local_symbols'))
        fixtures = self.enterContext(tempfile.TemporaryDirectory())
        fake_gsv(self, fixtures)
        fake_breeze(self, fixtures)
        fake_meshoptimizer_license(self, fixtures)

    def test_stage_keeps_identity_and_embeds_every_runtime(self):
        library = Path(__file__).resolve().parents[3] / 'protocol/character-library/fixtures/library'
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            binaries = root / 'binaries'; binaries.mkdir()
            (binaries / 'metal-avatar-host').write_bytes(b'synthetic executable')
            fbx_tool = synthetic_fbx_tool(binaries)
            runtime = root / 'python'; (runtime / 'bin').mkdir(parents=True)
            (runtime / 'bin/python3').write_text('#!/bin/sh\nprintf "3.12.99\\n"\n', encoding='utf-8'); (runtime / 'lib/python3.12').mkdir(parents=True, exist_ok=True)
            (runtime / 'bin/python3').chmod(0o755)
            web = root / 'web-dist'; (web / 'assets').mkdir(parents=True)
            for name in ['main.html', 'stack.html', 'assets/main.js']:
                (web / name).write_text('synthetic ' + name, encoding='utf-8')
            harness = prepared_fixture(root / 'harness')
            with contextlib.redirect_stdout(io.StringIO()):
                out = root / 'out'
                args = SimpleNamespace(output=out, library=library, python=runtime,
                    harness_runtime=harness,
                    host=binaries / 'metal-avatar-host', build_version='1', web_dist=web, fbx_tool=fbx_tool, lzfse_lib=synthetic_lzfse_lib(binaries),
                    **electron_fields(self, binaries))
                stage(args)
                app = out / 'Agentic Complex.app'
                info = plistlib.loads((app / 'Contents/Info.plist').read_bytes())
                self.assertEqual(info['CFBundleName'], 'Agentic Complex')
                self.assertEqual(info['CFBundleIdentifier'], 'local.agenticcomplex.companion')
                self.assertNotIn('CFBundleIconFile', info)
                self.assertEqual(sorted(p.name for p in (app / 'Contents/MacOS').iterdir()),
                                 ['AgenticComplex', 'AgenticComplexMetalAvatar', 'ac-helper'])
                self.assertEqual(sorted(p.name for p in app.rglob('*.app')), sorted(name + '.app' for name in ELECTRON_HELPERS))
                resources = app / 'Contents/Resources'
                components = resources / 'components'
                service = components / 'agentd/payload'
                runtime_payload = components / 'runtime.python/payload'
                pi = components / 'harness.pi/payload'
                web_payload = components / 'web-ui/payload'
                self.assertTrue((service / 'agentd/server.py').is_file())
                self.assertTrue((service / 'agentd/character_agent/harness/pi_runner.mjs').is_file())
                self.assertTrue((service / 'agentd_launcher.py').is_file())
                self.assertTrue((pi / 'node/bin/node').is_file())
                self.assertTrue((pi / 'licenses/Node-LICENSE').is_file())
                self.assertEqual((runtime_payload / 'licenses/numpy/LICENSE.txt').read_text(encoding='utf-8'), 'synthetic numpy notice')
                self.assertTrue((service / 'content/import_vmd.py').is_file())
                self.assertTrue((service / 'content/mmd/rotation.py').is_file())
                self.assertFalse((components / 'harness.claude').exists())
                self.assertFalse((components / 'harness.codex').exists())
                self.assertTrue((pi / 'pi-runtime/node_modules/@earendil-works/pi-coding-agent/package.json').is_file())
                receipt = json.loads((out / 'staging-manifest.json').read_text(encoding='utf-8'))
                self.assertEqual(receipt['personal_agent_runtime']['node_version'], '24.22.1')
                source_document = json.loads((out / 'source-manifest.json').read_text(encoding='utf-8'))
                self.assertEqual(source_fingerprint.compute(package_app.ROOT)[1], source_document['fingerprint'])
                source_manifest = source_document['files']
                self.assertIn('agent/agentd/character_agent/harness/pi_runner.mjs', source_manifest)
                self.assertIn('agent/agentd/requirements-character-agent.lock', source_manifest)
                self.assertIn('app/packaging/requirements-content.lock', source_manifest)
                for relative in CONTENT_SOURCES + ('characters/agentic_complex_build/mmd/rotation.py',):
                    self.assertIn(relative, source_manifest)
                self.assertTrue((web_payload / 'ui/main.html').is_file())
                self.assertTrue((web_payload / 'ui/stack.html').is_file())
                self.assertEqual((web_payload / 'ui-bridge/routes.json').read_bytes(),
                                 (package_app.ROOT / 'protocol/ui-bridge/routes.json').read_bytes())
                self.assertRegex(receipt['ui_sha256'], r'^[0-9a-f]{64}$')
                self.assertIn('protocol/ui-bridge/routes.json', source_manifest)
                self.assertIn('web/src/main.tsx', source_manifest)
                self.assertIn('web/src/design/tokens.json', source_manifest)
                self.assertIn('web/package-lock.json', source_manifest)
                self.assertFalse([p for p in source_manifest if '/node_modules/' in p])
                self.assertFalse((resources / 'characters').exists())
                manifest = json.loads((resources / 'distribution.json').read_text(encoding='utf-8'))
                self.assertEqual(manifest['schema'], 'endfield-distribution/v3')
                self.assertEqual(manifest['layout'], 'portable')
                self.assertEqual(manifest['defaultCharacter'], 'fixture')
                host = json.loads((components / 'host/component.json').read_text(encoding='utf-8'))
                self.assertNotIn('Resources/AppIcon.icns', host['placed'])
                self.assertEqual([p.name for p in out.iterdir() if p.suffix != '.json'], ['Agentic Complex.app'])

    def test_ui_art_is_shipped_inside_the_hashed_ui_tree(self):
        library = Path(__file__).resolve().parents[3] / 'protocol/character-library/fixtures/library'
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            binaries = root / 'binaries'; binaries.mkdir()
            (binaries / 'metal-avatar-host').write_bytes(b'synthetic executable')
            fbx_tool = synthetic_fbx_tool(binaries)
            runtime = root / 'python'; (runtime / 'bin').mkdir(parents=True)
            (runtime / 'bin/python3').write_text('#!/bin/sh\nprintf "3.12.99\\n"\n', encoding='utf-8'); (runtime / 'lib/python3.12').mkdir(parents=True, exist_ok=True)
            (runtime / 'bin/python3').chmod(0o755)
            web = root / 'web-dist'; web.mkdir()
            for name in ['main.html', 'stack.html']:
                (web / name).write_text('synthetic ' + name, encoding='utf-8')
            props = root / 'built.acchar'; props.write_bytes(b'props zip')
            art = root / 'art'
            files = {'pages/overview/complete-halo.png': b'halo', 'common/contour.png': b'contour', 'brand/AppIcon.icns': b'icns'}
            for name, data in files.items():
                (art / name).parent.mkdir(parents=True, exist_ok=True); (art / name).write_bytes(data)
            manifest = dict(schema='endfield-ui-art/v1', files=[dict(key=name[:-4], file=name, sha256=package_app.digest(art / name))
                                                               for name in files])
            (art / 'art-manifest.json').write_text(json.dumps(manifest), encoding='utf-8')
            args = SimpleNamespace(output=root / 'out', library=library, python=runtime,
                harness_runtime=prepared_fixture(root / 'harness'),
                host=binaries / 'metal-avatar-host', build_version='1', web_dist=web, ui_art=art, fbx_tool=fbx_tool,
                lzfse_lib=synthetic_lzfse_lib(binaries), props=props,
                **electron_fields(self, binaries))
            with contextlib.redirect_stdout(io.StringIO()), \
                 patch.object(source_fingerprint, 'compute', return_value=({'x': 'y'}, 'sentinel')) as compute:
                stage(args)
            compute.assert_called_once_with(package_app.ROOT)
            source_document = json.loads((args.output / 'source-manifest.json').read_text(encoding='utf-8'))
            self.assertEqual((source_document['files'], source_document['fingerprint']), ({'x': 'y'}, 'sentinel'))
            ui = args.output / 'Agentic Complex.app/Contents/Resources/components/web-ui/payload/ui'
            for name, data in files.items():
                self.assertEqual((ui / 'art' / name).read_bytes(), data)
            shipped = {p.relative_to(ui).as_posix(): package_app.digest(p) for p in sorted(ui.rglob('*')) if p.is_file()}
            self.assertIn('art/pages/overview/complete-halo.png', shipped)
            receipt = json.loads((args.output / 'staging-manifest.json').read_text(encoding='utf-8'))
            self.assertEqual(receipt['ui_sha256'], component_manifest.tree_sha256(ui))
            self.assertEqual(receipt['ui_art'], dict(files=3, manifest_sha256=package_app.digest(art / 'art-manifest.json')))
            contents = args.output / 'Agentic Complex.app/Contents'
            self.assertEqual((contents / 'Resources/AppIcon.icns').read_bytes(), b'icns')
            self.assertEqual((contents / 'Resources/components/props.cardtable/payload/cardtable.acchar').read_bytes(), b'props zip')
            self.assertEqual(plistlib.loads((contents / 'Info.plist').read_bytes())['CFBundleIconFile'], 'AppIcon')
            self.assertEqual(plistlib.loads((contents / 'Info.plist').read_bytes())['AgenticComplexBuildFingerprint'], 'sentinel')

    def test_importer_sources_ship_and_other_pipeline_tools_do_not(self):
        for relative in CONTENT_SOURCES + ('characters/agentic_complex_build/mmd/rotation.py',
                                           'characters/agentic_complex_build/motion_import/take.py'):
            self.assertTrue(shipping_path(relative), relative)
        self.assertFalse(shipping_path('characters/agentic_complex_build/assemble.py'))
        self.assertFalse(shipping_path('characters/agentic_complex_build/__init__.py'))

    def test_staged_content_imports_the_importer_without_the_repo(self):
        with tempfile.TemporaryDirectory() as tmp:
            content = build_components.stage_content(Path(tmp) / 'runtime/content')
            # Without numpy the probe stubs it, which still proves the importer's import closure; the artifact smoke imports real numpy.
            probe = '\n'.join([
                'import importlib, importlib.util, json, sys, types',
                'sys.path[:0] = sys.argv[1:4]',
                'names = ["native_bundle", "content.import_vmd"]',
                'if importlib.util.find_spec("numpy"): names += ["content.mmd.retarget", "content.mmd.rig_math", "content.mmd.reference",',
                '    "content.live_motion", "content.mocap_retarget"]',
                'else: sys.modules["numpy"] = types.ModuleType("numpy")',
                'for name in names: importlib.import_module(name)',
                'print(json.dumps({k: m.__file__ for k, m in sys.modules.items() if getattr(m, "__file__", None)}))'])
            run = subprocess.run([sys.executable, '-I', '-B', '-c', probe, tmp + '/runtime', str(content),
                                  str(package_app.ROOT / 'agent/agentd')], capture_output=True, text=True, encoding='utf-8', errors='replace')
            self.assertEqual(run.returncode, 0, run.stderr)
            files = json.loads(run.stdout)
            self.assertTrue(Path(files['content.import_vmd']).is_relative_to(content))
            self.assertEqual(Path(files['native_bundle']), content / 'native_bundle.py')
            self.assertEqual(Path(files['character_library']), package_app.ROOT / 'agent/agentd/character_library.py')
            self.assertFalse([f for f in files.values() if Path(f).is_relative_to(package_app.ROOT / 'pipeline')])

    def test_staged_motion_import_imports_under_the_content_name(self):
        if importlib.util.find_spec('numpy') is None: self.skipTest('numpy is not installed')
        with tempfile.TemporaryDirectory() as tmp:
            runtime = Path(tmp) / 'runtime'
            content = build_components.stage_content(runtime / 'content')
            names = [p.stem for p in (content / 'motion_import').glob('*.py') if p.stem != '__init__']
            self.assertIn('take', names)
            # Same import roots as motion_tool.importer() in the app.
            code = '\n'.join([
                'import importlib, sys',
                'sys.path[:0] = sys.argv[1:4]',
                'for name in sys.argv[4:]: importlib.import_module("content.motion_import." + name)',
                'print("ok")'])
            run = subprocess.run([sys.executable, '-I', '-c', code, str(runtime), str(content),
                                  str(package_app.ROOT / 'agent/agentd')] + names, capture_output=True, text=True, encoding='utf-8', errors='replace')
            self.assertEqual(run.returncode, 0, run.stderr)
            self.assertEqual(run.stdout.splitlines()[-1], 'ok')

    def test_native_tool_sources_ship_and_enter_the_fingerprint(self):
        files = source_fingerprint.source_files(package_app.ROOT)
        for name in ('build.sh', 'fbx_motion.c', 'ufbx.c', 'ufbx.h', 'build_music.bat', 'music_decode.cpp', 'build_lzfse.sh',
                     'build_lzfse.bat', 'lzfse/lzfse_decode.c', 'lzfse/LICENSE'):
            relative = 'characters/agentic_complex_build/motion_import/native/' + name
            self.assertTrue(shipping_path(relative), relative)
            self.assertIn(relative, files)

    def test_stage_fbx_tool_copies_an_executable_and_the_ufbx_license(self):
        with tempfile.TemporaryDirectory() as tmp:
            service = Path(tmp) / 'payload'; service.mkdir()
            build_components.stage_fbx_tool(synthetic_fbx_tool(tmp), service)
            tool = service / 'tools/fbx-motion'
            self.assertTrue(tool.is_file())
            self.assertTrue(os.access(tool, os.X_OK))
            self.assertEqual((service / 'licenses/ufbx').read_bytes(), (package_app.ROOT /
                'characters/agentic_complex_build/motion_import/native/UFBX-LICENSE').read_bytes())

    def test_stage_lzfse_lib_copies_the_library_and_the_lzfse_license(self):
        with tempfile.TemporaryDirectory() as tmp:
            service = Path(tmp) / 'payload'; service.mkdir()
            build_components.stage_fbx_tool(synthetic_fbx_tool(tmp), service)
            build_components.stage_lzfse_lib(synthetic_lzfse_lib(tmp), service, 'liblzfse-decode.dylib')
            self.assertEqual((service / 'tools/liblzfse-decode.dylib').read_bytes(), b'synthetic library')
            self.assertEqual((service / 'licenses/lzfse').read_bytes(), (package_app.ROOT /
                'characters/agentic_complex_build/motion_import/native/lzfse/LICENSE').read_bytes())

    def test_motion_tool_names_the_shipped_or_the_dev_fbx_tool(self):
        sys.path.insert(0, str(package_app.ROOT / 'agent/agentd'))
        import motion_tool
        sha = hashlib.sha256()
        for name in ('build.sh', 'fbx_motion.c', 'ufbx.c', 'ufbx.h'):
            sha.update((package_app.ROOT / 'characters/agentic_complex_build/motion_import/native' / name).read_bytes())
        dev = package_app.ROOT / 'characters/.build/fbx-motion' / sha.hexdigest()[:16] / 'fbx-motion'
        with tempfile.TemporaryDirectory() as tmp:
            app = Path(tmp) / 'payload'; (app / 'content').mkdir(parents=True); (app / 'content/import_vmd.py').write_text('', encoding='utf-8')
            for agentd, expected in ((motion_tool.AGENTD, dev), (app / 'agentd', app / 'tools/fbx-motion')):
                with self.subTest(agentd=agentd), patch.dict(os.environ), patch.object(sys, 'path', list(sys.path)), \
                        patch.object(motion_tool, 'AGENTD', agentd):
                    os.environ.pop('AAC_FBX_TOOL', None)
                    motion_tool.importer.cache_clear()
                    motion_tool.importer()
                    self.assertEqual(os.environ['AAC_FBX_TOOL'], str(expected))
            with patch.dict(os.environ, {'AAC_FBX_TOOL': '/elsewhere/fbx-motion'}), patch.object(sys, 'path', list(sys.path)):
                motion_tool.importer.cache_clear()
                motion_tool.importer()
                self.assertEqual(os.environ['AAC_FBX_TOOL'], '/elsewhere/fbx-motion')

    def test_motion_tool_names_the_shipped_lzfse_lib_and_a_checkout_builds_its_own(self):
        sys.path.insert(0, str(package_app.ROOT / 'agent/agentd'))
        sys.path.insert(0, str(package_app.ROOT / 'characters'))
        import motion_tool
        from agentic_complex_build import keys_v2
        self.assertTrue(ctypes.CDLL(str(keys_v2.dev_library())).lzfse_decode_buffer)
        with tempfile.TemporaryDirectory() as tmp:
            app = Path(tmp) / 'payload'; (app / 'content').mkdir(parents=True); (app / 'content/import_vmd.py').write_text('', encoding='utf-8')
            for agentd, expected in ((motion_tool.AGENTD, None), (app / 'agentd', str(app / 'tools/liblzfse-decode.dylib'))):
                with self.subTest(agentd=agentd), patch.dict(os.environ), patch.object(sys, 'path', list(sys.path)), \
                        patch.object(motion_tool, 'AGENTD', agentd):
                    os.environ.pop('AAC_LZFSE_LIB', None)
                    motion_tool.importer.cache_clear()
                    motion_tool.importer()
                    self.assertEqual(os.environ.get('AAC_LZFSE_LIB'), expected)
            with patch.dict(os.environ, {'AAC_LZFSE_LIB': '/elsewhere/liblzfse-decode.dylib'}), patch.object(sys, 'path', list(sys.path)):
                motion_tool.importer.cache_clear()
                motion_tool.importer()
                self.assertEqual(os.environ['AAC_LZFSE_LIB'], '/elsewhere/liblzfse-decode.dylib')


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
    for relative in ['dist/main.mjs', 'dist/main.mjs.map', 'dist/preload.cjs', 'dist/native/preview.node', *package_app.VELOPACK_SDK_FILES,
                     'node_modules/velopack/lib/index.d.ts', 'node_modules/velopack/lib/native/velopack_nodeffi_win_x64_msvc.node',
                     'node_modules/esbuild/package.json']:
        (electron / relative).parent.mkdir(parents=True, exist_ok=True)
        (electron / relative).write_text('synthetic ' + relative, encoding='utf-8')
    (electron / 'package.json').write_text(json.dumps(dict(name='agentic-complex-electron', version='0.0.0', private=True,
        type='module', main='dist/main.mjs', scripts=dict(build='node build.mjs'), devDependencies=dict(electron='45.4.1'))), encoding='utf-8')
    return electron
