"""Stage Agentic Complex.app, and beside it in components/ the archives of the components it leaves to download."""
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(ROOT / 'agent/agentd'))
from character_library import write_json
import build_components
from package_windows import flip_fuses, HELPER_LICENSES, velopack_sdk_files


def sign(identity, *target):
    """sign_bundle.sh of an app, or of --payload and a directory, as identity."""
    subprocess.run(['bash', str(ROOT / 'tools/platform/sign_bundle.sh'), *map(str, target)], check=True,
                   env=os.environ | dict(AAC_SIGN_IDENTITY=identity))


def slim_binaries(root):
    """Keep only the arm64 code, without local and debug symbols, of root, a staged Mach-O, or of each one below it; the
    build's dSYM stays outside the app."""
    for path in [root, *root.rglob('*')]:
        if path.is_symlink() or not path.is_file(): continue
        with path.open('rb') as file: magic = file.read(4)
        if magic == b'\xca\xfe\xba\xbe': subprocess.run(['lipo', str(path), '-thin', 'arm64', '-output', str(path)], check=True)
        elif magic != b'\xcf\xfa\xed\xfe': continue
        subprocess.run(['strip', '-x', str(path)], check=True)


def usage_descriptions(language):
    """The permission prompts' texts in a display language, from the shell's own table."""
    return json.loads((ROOT / 'protocol/i18n' / language / 'appMain.json').read_text(encoding='utf-8'))['permissions']['usage']


# Info.plist holds zh-Hans; <language>.lproj/InfoPlist.strings overrides it, and other languages get en (the default region).
USAGE_DESCRIPTIONS = usage_descriptions('zh-Hans')
# Each kept Resources/<language>.lproj and the display language of its prompts; Electron ships those directories empty.
USAGE_LANGUAGES = dict(en='en', ja='ja', zh_CN='zh-Hans', zh_TW='zh-Hans')
# The velopack SDK with its macOS module, which sign_bundle.sh signs with the app.
VELOPACK_SDK_FILES = velopack_sdk_files('velopack_nodeffi_osx.node')
# The speech runtime ac-helper loads on macOS 15 to 25 (app/helpers/mac/third_party.sh), in Resources/speech with its licence
# texts, which are those of the Windows helper's: both pin the same releases.
SPEECH_FILES = ('libsherpa-onnx-c-api.dylib', 'libonnxruntime.dylib', 'silero_vad.onnx')
# Electron's own app (loaded when Resources/app is missing) and its icon.
ELECTRON_DROPPED = ('Resources/default_app.asar', 'Resources/electron.icns')
# The .lproj languages kept in the app and in Electron Framework; Chromium names its gendered variants <language>_<GENDER>.
ELECTRON_LANGUAGES = ('en', 'zh_CN', 'zh_TW', 'ja')


def stage_electron_host(host, electron_app, electron_dir, helper, identity, product_name, app_version):
    """Write host, the app's new Contents, from the locked Electron.app, the built main process and the platform helper."""
    shutil.copytree(Path(electron_app) / 'Contents', host, symlinks=True)
    main = plistlib.loads((host / 'Info.plist').read_bytes()); electron_id = main['CFBundleIdentifier']
    (host / 'MacOS' / main['CFBundleExecutable']).rename(host / 'MacOS/AgenticComplex')
    for relative in ELECTRON_DROPPED: (host / relative).unlink()
    for resources in (host / 'Resources', host / 'Frameworks/Electron Framework.framework/Versions/A/Resources'):
        for lproj in sorted(resources.glob('*.lproj')):
            if re.sub('_(FEMININE|MASCULINE|NEUTER)$', '', lproj.stem) not in ELECTRON_LANGUAGES: shutil.rmtree(lproj)
    for lproj, language in USAGE_LANGUAGES.items():
        (host / f'Resources/{lproj}.lproj').mkdir(exist_ok=True)
        (host / f'Resources/{lproj}.lproj/InfoPlist.strings').write_bytes(plistlib.dumps(usage_descriptions(language)))
    # Velopack's macOS update leaves empty directories out, and the host needs all of its own.
    for path in sorted(host.rglob('*')):
        if path.is_dir() and not path.is_symlink() and not any(path.iterdir()):
            raise ValueError('empty_directory: ' + path.relative_to(host).as_posix())
    # Electron's helper ids extend its own; they take the distribution id in its place.
    for plist in sorted((host / 'Frameworks').glob('*.app/Contents/Info.plist')):
        info = plistlib.loads(plist.read_bytes())
        if not info['CFBundleIdentifier'].startswith(electron_id + '.'):
            raise ValueError('electron_helper_id_unexpected: ' + info['CFBundleIdentifier'])
        info['CFBundleIdentifier'] = identity + info['CFBundleIdentifier'][len(electron_id):]
        plist.write_bytes(plistlib.dumps(info))
    build_components.stage_electron_app(host / 'Resources/app', electron_dir, VELOPACK_SDK_FILES, product_name, app_version)
    shutil.copy2(helper, host / 'MacOS/ac-helper')
    shutil.copytree(HELPER_LICENSES, host / 'Resources/speech/licenses')
    for name in SPEECH_FILES: shutil.copy2(Path(helper).parent / 'speech' / name, host / 'Resources/speech' / name)
    for path in ('MacOS/ac-helper', 'Resources/speech', 'Resources/app'): slim_binaries(host / path)
    shutil.copy2(ROOT / 'app/Resources/parent_watch.py', host / 'Resources/parent_watch.py')


def electron_info(info, identity, product_name, app_version, common, icon):
    """Electron's Info.plist as the host's: without its usage strings and its default app's asar integrity."""
    kept = {key: value for key, value in info.items()
            if key not in ('ElectronAsarIntegrity', 'CFBundleIconFile') and not key.endswith('UsageDescription')}
    return {**kept, **common, 'CFBundleShortVersionString': app_version, 'CFBundleIdentifier': identity,
            'CFBundleName': product_name, 'CFBundleDisplayName': product_name, 'CFBundleExecutable': 'AgenticComplex',
            **USAGE_DESCRIPTIONS, **(dict(CFBundleIconFile='AppIcon') if icon else {})}


def stage(output, *, python, harness_runtime, web_dist, host, electron_app, electron_dir, helper, fbx_tool, image_lib,
          build_version, commit, fingerprint, sign_identity, product_name=None, app_version=None, ui_art=None, game_ui=None, props=None,
          game_materials=None):
    """Write output/Agentic Complex.app, its components signed as sign_identity and itself not, and output/components/. host is
    the built metal-avatar-host: without it (a public checkout has no renderer) the app has no renderer component and runs
    text-only characters. Returns what the release receipt says of them."""
    product_name = product_name or 'Agentic Complex'
    app_version = app_version or build_components.DEFAULT_APP_VERSION
    app = output / 'Agentic Complex.app'
    contents = app / 'Contents'; resources = contents / 'Resources'
    with tempfile.TemporaryDirectory(prefix='.components-', dir=output) as temporary:
        component_stage = Path(temporary)
        components, downloads = build_components.stage_components(component_stage, python=python,
            harness_runtime=harness_runtime, web_dist=web_dist, ui_art=ui_art, build_version=build_version,
            fbx_tool=fbx_tool, image_lib=image_lib, game_ui=game_ui, props=props, game_materials=game_materials)
        slim_binaries(component_stage)
        stage_electron_host(contents, electron_app, electron_dir, helper, build_components.DEFAULT_ID, product_name, app_version)
        # The release entry refuses UI art without its icon.
        if ui_art: shutil.copy2(ui_art / 'brand/AppIcon.icns', resources / 'AppIcon.icns')
        if host:
            shutil.copy2(host, contents / 'MacOS/AgenticComplexMetalAvatar')
            slim_binaries(contents / 'MacOS/AgenticComplexMetalAvatar')
        common = dict(CFBundlePackageType='APPL', LSMinimumSystemVersion='15.0', LSUIElement=True, CFBundleVersion=build_version,
                      AgenticComplexGitCommit=commit, AgenticComplexBuildFingerprint=fingerprint)
        (contents / 'Info.plist').write_bytes(plistlib.dumps(electron_info(plistlib.loads((contents / 'Info.plist').read_bytes()),
            build_components.DEFAULT_ID, product_name, app_version, common, ui_art)))
        fuses = flip_fuses(app)
        for component in [*components, *downloads]: sign(sign_identity, '--payload', component_stage / component['id'] / 'payload')
        write_json(resources / 'distribution.json', build_components.distribution(build_version))
        downloads = build_components.write_downloads(component_stage, downloads, output / 'components')
        references = build_components.write_manifests(component_stage, components)
        build_components.place_components(component_stage, components, resources, build_version, renderer=bool(host))
        return dict(app=app.name, electron_fuses=fuses, components=references, downloads=downloads,
                    accepts=build_components.accepts(resources / 'components'),
                    personal_agent_runtime=json.loads((harness_runtime / 'manifest.json').read_text(encoding='utf-8')))
