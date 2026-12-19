import json
import os
from pathlib import Path
import plistlib
import shutil
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from package_app import stage
import component_manifest
import package_app
import package_windows
from test_package_app import ELECTRON_HELPERS
import test_package_portable


class ElectronHostStageTests(unittest.TestCase):
    setUp = test_package_portable.PortableComponentStageTests.setUp

    def test_host_manifest_and_lock_hash_the_fused_framework(self):
        stage(self.args)
        host = json.loads((self.components / 'host/component.json').read_text(encoding='utf-8'))
        payload = self.root / 'unsigned-host'
        for source, placed in host['placed'].items():
            path = self.contents / placed
            target = payload / source
            target.parent.mkdir(parents=True, exist_ok=True)
            if path.is_dir(): shutil.copytree(path, target, symlinks=True)
            else: shutil.copy2(path, target)
        framework = 'Frameworks/Electron Framework.framework/Electron Framework'
        (payload / framework).write_bytes(b'fused')
        expected = component_manifest.tree_sha256(payload)
        lock = json.loads((self.resources / 'composition.lock.json').read_text(encoding='utf-8'))
        self.assertEqual(host['tree_sha256'], expected)
        self.assertEqual(lock['host']['tree_sha256'], expected)
        self.assertEqual((self.contents / framework).read_bytes(), b'fused')
        self.assertEqual((self.args.electron_app / 'Contents' / framework).read_bytes(), b'synthetic library')

    def test_electron_host_layout_takes_the_locked_app_the_main_process_and_the_helper(self):
        stage(self.args)
        contents = self.contents
        self.assertEqual(sorted(p.name for p in (contents / 'MacOS').iterdir()),
                         ['AgenticComplex', 'AgenticComplexMetalAvatar', 'ac-helper'])
        self.assertEqual((contents / 'MacOS/AgenticComplex').read_bytes(), b'synthetic electron')
        self.assertTrue(os.access(contents / 'MacOS/AgenticComplex', os.X_OK))
        self.assertEqual((contents / 'MacOS/ac-helper').read_bytes(), b'synthetic helper tool')
        # The TTS tunnel's watcher, which the shell runs from the app's Resources.
        self.assertEqual((contents / 'Resources/parent_watch.py').read_bytes(), (package_app.ROOT / 'app/Resources/parent_watch.py').read_bytes())
        self.assertTrue(os.access(contents / 'MacOS/ac-helper', os.X_OK))
        app = self.resources / 'app'
        self.assertEqual(sorted(p.relative_to(app).as_posix() for p in app.rglob('*') if p.is_file()),
                         ['dist/main.mjs', 'dist/native/preview.node', 'dist/preload.cjs',
                          'node_modules/@neon-rs/load/LICENSE', 'node_modules/@neon-rs/load/dist/index.js', 'node_modules/@neon-rs/load/package.json',
                          'node_modules/velopack/lib/index.js', 'node_modules/velopack/lib/load.js',
                          'node_modules/velopack/lib/native/velopack_nodeffi_osx.node', 'node_modules/velopack/package.json', 'package.json'])
        self.assertEqual(package_app.VELOPACK_SDK_FILES, package_windows.velopack_sdk_files('velopack_nodeffi_osx.node'))
        self.assertEqual(json.loads((app / 'package.json').read_text(encoding='utf-8')), dict(name='agentic-complex-electron',
            productName='Agentic Complex', version='0.3.0', private=True, type='module', main='dist/main.mjs'))
        for dropped in ['default_app.asar', 'electron.icns']: self.assertFalse((self.resources / dropped).exists(), dropped)
        self.assertEqual((self.resources / 'AppIcon.icns').read_bytes(), b'icon')
        self.assertTrue((self.resources / 'en.lproj/locale.pak').is_file())
        self.assertEqual((contents / 'PkgInfo').read_bytes(), b'APPL????')
        framework = contents / 'Frameworks/Electron Framework.framework'
        self.assertEqual(os.readlink(framework / 'Versions/Current'), 'A')
        self.assertEqual(os.readlink(framework / 'Electron Framework'), 'Versions/Current/Electron Framework')
        helpers = {p.name: plistlib.loads((p / 'Contents/Info.plist').read_bytes())['CFBundleIdentifier']
                   for p in (contents / 'Frameworks').glob('*.app')}
        self.assertEqual(helpers, {name + '.app': package_app.build_components.DEFAULT_ID + suffix for name, suffix in ELECTRON_HELPERS.items()})
        self.assertFalse((contents / 'XPCServices').exists())
        receipt = json.loads((self.args.output / 'staging-manifest.json').read_text(encoding='utf-8'))
        self.assertEqual(receipt['companion_sha256'], package_app.digest(contents / 'MacOS/AgenticComplex'))

    def test_only_the_kept_languages_and_stripped_binaries_are_staged(self):
        framework = 'Frameworks/Electron Framework.framework/Versions/A/Resources/'
        kept = ['Resources/zh_CN.lproj', 'Resources/ja.lproj', framework + 'en.lproj', framework + 'zh_TW_FEMININE.lproj']
        dropped = ['Resources/de.lproj', 'Resources/en_GB.lproj', framework + 'de.lproj', framework + 'en_GB_NEUTER.lproj', framework + 'fr_MASCULINE.lproj']
        for relative in kept + dropped:
            path = self.args.electron_app / 'Contents' / relative / 'locale.pak'
            path.parent.mkdir(parents=True, exist_ok=True); path.write_bytes(b'synthetic locale')
        staged = []
        self.strip.side_effect = lambda binary: (staged.append(Path(binary).name), Path(binary).write_bytes(b'stripped'))
        stage(self.args)
        for relative in kept + ['Resources/en.lproj']: self.assertTrue((self.contents / relative / 'locale.pak').is_file(), relative)
        for relative in dropped: self.assertFalse((self.contents / relative).exists(), relative)
        self.assertEqual(sorted(staged), ['AgenticComplexMetalAvatar', 'ac-helper', 'node'])
        for binary in (self.contents / 'MacOS/AgenticComplexMetalAvatar', self.contents / 'MacOS/ac-helper',
                       self.components / 'harness.pi/payload/node/bin/node'):
            self.assertEqual(binary.read_bytes(), b'stripped', binary)
        self.assertEqual(self.args.host.read_bytes(), b'synthetic executable')

    def test_electron_info_plist_is_the_host_identity_without_electron_defaults(self):
        stage(self.args)
        info = plistlib.loads((self.contents / 'Info.plist').read_bytes())
        source = json.loads((self.args.output / 'source-manifest.json').read_text(encoding='utf-8'))
        self.assertEqual({key: info[key] for key in ['CFBundleIdentifier', 'CFBundleName', 'CFBundleDisplayName', 'CFBundleExecutable',
                'CFBundleIconFile', 'CFBundlePackageType', 'CFBundleShortVersionString', 'CFBundleVersion', 'LSMinimumSystemVersion',
                'LSUIElement', 'AgenticComplexBuildFingerprint']},
            dict(CFBundleIdentifier=package_app.build_components.DEFAULT_ID, CFBundleName='Agentic Complex', CFBundleDisplayName='Agentic Complex',
                 CFBundleExecutable='AgenticComplex', CFBundleIconFile='AppIcon', CFBundlePackageType='APPL',
                 CFBundleShortVersionString='0.3.0', CFBundleVersion=self.args.build_version, LSMinimumSystemVersion='15.0',
                 LSUIElement=True, AgenticComplexBuildFingerprint=source['fingerprint']))
        self.assertEqual({key for key in info if key.endswith('UsageDescription')},
                         {'NSAppleEventsUsageDescription', 'NSMicrophoneUsageDescription', 'NSSpeechRecognitionUsageDescription'})
        self.assertEqual(info['NSMicrophoneUsageDescription'], '按住语音输入时采集语音并转换为文字。')
        prompts = {language: plistlib.loads((self.resources / f'{language}.lproj/InfoPlist.strings').read_bytes())
                   for language in ('en', 'ja')}
        self.assertEqual(prompts['en']['NSMicrophoneUsageDescription'], 'Turns your voice into text while you hold to talk.')
        self.assertEqual(prompts['ja']['NSMicrophoneUsageDescription'], '長押しで話している間、音声を文字に変換します。')
        for prompt in prompts.values(): self.assertEqual(prompt.keys(), {key for key in info if key.endswith('UsageDescription')})
        self.assertNotIn('ElectronAsarIntegrity', info)
        for kept in ['NSPrincipalClass', 'NSMainNibFile', 'LSEnvironment', 'NSHighResolutionCapable']:
            self.assertIn(kept, info)
        self.args.output = self.root / 'no-art'; self.args.ui_art = None
        stage(self.args)
        self.assertNotIn('CFBundleIconFile', plistlib.loads((self.args.output / 'Agentic Complex.app/Contents/Info.plist').read_bytes()))

    def test_the_app_has_no_empty_directory_and_every_kept_language_its_prompts(self):
        # Velopack's macOS update leaves empty directories out, and a placed path that is missing makes the host unusable.
        stage(self.args)
        self.assertEqual([p for p in self.contents.rglob('*') if p.is_dir() and not p.is_symlink() and not any(p.iterdir())], [])
        self.assertFalse((self.resources / 'de.lproj').exists())
        for language in ('zh_CN', 'zh_TW'):
            prompt = plistlib.loads((self.resources / f'{language}.lproj/InfoPlist.strings').read_bytes())
            self.assertEqual(prompt['NSMicrophoneUsageDescription'], '按住语音输入时采集语音并转换为文字。')

    def test_an_empty_directory_in_the_host_is_refused(self):
        (self.args.electron_app / 'Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/ja.lproj').mkdir()
        with self.assertRaisesRegex(ValueError, '^empty_directory: Frameworks/Electron Framework.framework/Versions/A/Resources/ja.lproj$'):
            stage(self.args)

    def test_a_helper_id_outside_electrons_own_is_refused(self):
        plist = self.args.electron_app / 'Contents/Frameworks/Electron Helper (GPU).app/Contents/Info.plist'
        plist.write_bytes(plistlib.dumps(dict(CFBundleIdentifier='org.example.gpu')))
        with self.assertRaisesRegex(ValueError, '^electron_helper_id_unexpected: org.example.gpu$'):
            stage(self.args)
        self.assertFalse((self.args.output / 'staging-manifest.json').exists())
