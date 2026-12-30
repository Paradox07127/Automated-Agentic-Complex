#!/usr/bin/env python3
"""Which files the release is built from (shipping_path), and their fingerprint: the value release.py writes to
source-manifest.json.

Stdlib only, so gate runners can import it without the agentd tree.
"""
import hashlib
import json
import os
from pathlib import Path, PurePosixPath

# The renderer's sources: a local checkout has them, a public one does not and builds an app without the renderer.
RENDERER = 'private/renderer'
RENDERER_LIBRARIES = [f'{RENDERER}/core/src', f'{RENDERER}/core/include', f'{RENDERER}/core/shaders', f'{RENDERER}/core/third_party',
    f'{RENDERER}/common/src', f'{RENDERER}/common/include', f'{RENDERER}/common/third_party']
CONTENT_SOURCES = ('characters/agentic_complex_build/import_vmd.py', 'characters/agentic_complex_build/import_stage.py',
    'characters/agentic_complex_build/common.py',
    'characters/agentic_complex_build/stance.py', 'characters/packaging/container.py',
    'characters/packaging/package_format.py', 'characters/packaging/neutral_package.py', 'characters/packaging/vulkan_frame.py',
    'characters/packaging/vulkan_producers.py',
    'characters/agentic_complex_build/import_generated.py', 'characters/agentic_complex_build/secondary_fit.py',
    'characters/agentic_complex_build/keys_v2.py', 'characters/agentic_complex_build/native_library.py', 'characters/agentic_complex_build/live_motion.py',
    'characters/agentic_complex_build/mocap_retarget.py',
    'characters/agentic_complex_build/style_retarget.py', 'characters/agentic_complex_build/stand_reference.json',
    'characters/agentic_complex_build/efmi_mod.py', 'characters/agentic_complex_build/eff_mod.py',
    'characters/agentic_complex_build/material_look.py', 'characters/agentic_complex_build/outfit_compose.py', 'characters/agentic_complex_build/outfit_cloth.py', 'characters/agentic_complex_build/import_outfit.py',
    'characters/agentic_complex_build/motion_graph.py', 'characters/agentic_complex_build/pose_family.py',
    'characters/agentic_complex_build/motion_families.py', 'characters/agentic_complex_build/mesh_codec.py',
    'characters/agentic_complex_build/efmi_geometry.py', 'characters/agentic_complex_build/mod_settings.py',
    'characters/agentic_complex_build/texture_mips.py', 'characters/agentic_complex_build/texture_dhash.py',
    'characters/agentic_complex_build/package_copy.py', 'characters/agentic_complex_build/clip_measure.py',
    'characters/agentic_complex_build/motion_figure.py')
CONTENT_PACKAGES = ('characters/agentic_complex_build/mmd/', 'characters/agentic_complex_build/motion_import/',
    'characters/agentic_complex_build/model_import/')
# What build_components' stage_mocap and stage_motion copy: each directory's own .py files but those that begin so.
SERVICES = {'mocap': ('setup_',), 'motion': ('setup_', 'bench', 'eval_')}
# What build_components' stage_docs copies: these directories' .md and .json files, and DOCS_FILES.
DOCS_DIRECTORIES = ('docs/manual', 'docs/guides')
DOCS_PREFIXES = tuple(directory + '/' for directory in DOCS_DIRECTORIES)
DOCS_FILES = tuple(f'docs/{name}' for name in ('product.md', 'product.en.md', 'troubleshooting.md', 'troubleshooting.en.md'))
# What the web build and the Electron main process import from outside web/ and app/electron/.
BUNDLED_DIRECTORIES = ('docs/notices', 'docs/images', 'protocol/errors', 'protocol/plugins', 'protocol/settings',
    'protocol/C6-agentd-api/schemas')
BUNDLED_FILES = ('protocol/ids.json', 'protocol/C12-platform-helper/ops.json')
# The directories whose every file ships, but those under UNSHIPPED_PARTS and ELECTRON_TESTS.
SCOPES = ['app/electron', 'app/helpers/mac', 'app/helpers/windows/licenses', 'app/Resources', 'app/packaging', 'agent/agentd',
    *(package.rstrip('/') for package in CONTENT_PACKAGES), f'{RENDERER}/host/Sources', f'{RENDERER}/runtime/Sources',
    f'{RENDERER}/preview/Sources', *RENDERER_LIBRARIES, 'web', 'protocol/ui-bridge', 'protocol/i18n', 'voice/gsv',
    'voice/breeze', *SERVICES, *DOCS_DIRECTORIES, *BUNDLED_DIRECTORIES]
ELECTRON_TESTS = ('app', 'electron', 'test')
EXCLUDED_PARTS = ('.build', '__pycache__', '.swiftpm', 'node_modules', 'dist', 'test-results', '.shots', 'playwright-report')
UNSHIPPED_PARTS = (*EXCLUDED_PARTS, 'build', 'tests', 'Tests')
# Vite copies this directory whole into the web build, whatever its folders are named.
WEB_PUBLIC = 'web/public/'
RELEASE_TOOLS = ['tools/release/' + name for name in (
    'release.py', 'package_app.py', 'package_windows.py', 'windows_exe.py', 'build_components.py',
    'component_manifest.py', 'electron_runtime.py', 'harness_runtime.py',
    'notarize.py', 'flip_fuses.mjs', 'gate_receipt.py', 'source_fingerprint.py', 'publish_github.py',
    'component_index.py', 'meaning_model.py')] + [
    'voice/engine_build.py', 'tools/qa/gate.py', 'tools/qa/artifact_smoke.py',
    'tools/platform/agentd-python.sh', 'tools/platform/fifo_lock.py', 'tools/platform/npm_ci.py',
    'tools/platform/sign_bundle.sh',
    'app/electron/build.mjs', 'app/electron/native/mac/build.mjs', 'web/vite.config.ts',
    'app/build_app.sh', 'characters/agentic_complex_build/motion_import/native/build.sh']
PROFILE_KEY = '@release-profile'
# The single files the release is built from; each must exist but the renderer's.
EXTRA_FILES = [f'{RENDERER}/host/Package.swift', f'{RENDERER}/runtime/Package.swift', f'{RENDERER}/preview/Package.swift',
               f'{RENDERER}/Makefile', f'{RENDERER}/windows/src/host_table.cpp',
               *CONTENT_SOURCES, *DOCS_FILES, *BUNDLED_FILES, *RELEASE_TOOLS]
# The profile's directories whose every file the app ships; props and game_materials name a single file.
PROFILE_DIRECTORIES = {'ui_art': '@ui-art/', 'game_ui': '@game-ui/', 'props': '@props/',
                       'game_materials': '@game-materials/'}


def digest(path):
    result = hashlib.sha256()
    with Path(path).open('rb') as stream:
        while chunk := stream.read(4 * 1024 * 1024):
            result.update(chunk)
    return result.hexdigest()


def profile_inputs(root, directories=True):
    # Imported here: release imports this module.
    from release import default_profile
    profile = default_profile(Path(root))
    if not profile.is_file():
        return {}
    data = profile.read_bytes()
    document = json.loads(data)
    inputs = {PROFILE_KEY: hashlib.sha256(data).hexdigest()}
    for key, prefix in PROFILE_DIRECTORIES.items():
        if not directories or document.get(key) is None: continue
        directory = Path(root) / document[key]
        if directory.is_file(): inputs[prefix + directory.name] = digest(directory)
        for path in sorted(directory.rglob('*')):
            if path.is_file(): inputs[prefix + path.relative_to(directory).as_posix()] = digest(path)
    return inputs


def shipping_path(path):
    parts = PurePosixPath(path).parts
    if path in EXTRA_FILES: return True
    # Git ignores .DS_Store, so a copy made from git has none.
    if parts[-1] == '.DS_Store': return False
    # Not in git: a type check writes it.
    if path.startswith('protocol/i18n/resources.d.ts'): return False
    if path.startswith(WEB_PUBLIC): return True
    if path.startswith(DOCS_PREFIXES): return PurePosixPath(path).suffix in ('.md', '.json')
    if any(part in UNSHIPPED_PARTS for part in parts) or parts[:3] == ELECTRON_TESTS: return False
    if parts[0] in SERVICES: return len(parts) == 2 and parts[1].endswith('.py') and not parts[1].startswith(SERVICES[parts[0]])
    return path.startswith(tuple(scope + '/' for scope in SCOPES))


def remembered(digests):
    """digest, which with digests ({path: sha256}) given reads only the paths not in it and adds them."""
    if digests is None:
        return digest
    def read(path):
        if path not in digests:
            digests[path] = digest(path)
        return digests[path]
    return read


def source_files(root, profile_dirs=True, digests=None):
    """SHA-256 by checkout-relative path of every shipping_path file. digests: see remembered."""
    root = Path(root)
    digest = remembered(digests)
    files = profile_inputs(root, profile_dirs)
    for scope in SCOPES:
        # followlinks=False matches rglob('*'): symlinked directories are not entered, symlinked files are hashed.
        for directory, dirnames, filenames in os.walk(root / scope):
            public = (Path(directory).relative_to(root).as_posix() + '/').startswith((WEB_PUBLIC, *DOCS_PREFIXES))
            dirnames[:] = sorted(name for name in dirnames if public or name not in UNSHIPPED_PARTS)
            for name in sorted(filenames):
                path = Path(directory, name)
                relative = path.relative_to(root).as_posix()
                if shipping_path(relative) and path.is_file():
                    files[relative] = digest(path)
    for relative in EXTRA_FILES:
        if relative.startswith(RENDERER + '/') and not (root / relative).is_file(): continue
        files[relative] = digest(root / relative)
    return files


def fingerprint(files):
    return hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()


def compute(root, profile_dirs=True, digests=None):
    """(files, fingerprint); without profile_dirs a checkout and a copy made from git hash the same files."""
    files = source_files(root, profile_dirs, digests)
    return files, fingerprint(files)
