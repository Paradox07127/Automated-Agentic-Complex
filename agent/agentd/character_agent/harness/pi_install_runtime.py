"""Build-only helper: install the locked Pi npm tree without lifecycle scripts and bundle it.

This never installs global packages, locates credentials, or downloads Node.
The caller supplies an absolute npm executable. A release builder must separately
provide a self-contained Node distribution (not a Homebrew launcher) and its
license, then copy this destination to the harness.pi component's pi-runtime.
The locked esbuild bundles the installed tree into Pi's own package directory;
the rest of node_modules goes, and its license files are joined into one file.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

PRUNED_SCOPES = ('@aws-sdk', '@smithy', '@google')
PI = 'node_modules/@earendil-works/pi-coding-agent'
AI = 'node_modules/@earendil-works/pi-ai'
# What Pi reads from its package directory, which its dist/config.js finds by the package.json above dist/: the
# version, README.md, CHANGELOG.md and docs/, and the examples/ its system prompt points the model to.
PI_OWN = ('package.json', 'README.md', 'CHANGELOG.md', 'docs', 'examples')
# What pi_runner.mjs imports, by bundle entry name.
ENTRIES = {'index': PI + '/dist/index.js', 'auth-storage': PI + '/dist/core/auth-storage.js',
           'tools-manager': PI + '/dist/utils/tools-manager.js', 'extension-loader': PI + '/dist/core/extensions/loader.js',
           'mcp-config': PI + '/dist/extensions/mcp/config.js', 'pi-ai': AI + '/dist/index.js'}
# Modules Pi loads by a URL relative to the importing module; every bundle file sits in one directory.
RELATIVE = {**{name: AI + '/dist/auth/oauth/' + name + '.js' for name in ('anthropic', 'openai-codex', 'openai-chatgpt',
               'github-copilot', 'openrouter', 'kimi-coding', 'meta', 'xai', 'radius')},
            'image-resize-worker': PI + '/dist/utils/image-resize-worker.js'}
# Pi's config.js runs this worker from a data: URL, so it is built alone, with no imports of other chunks.
CODEMODE_WORKER = PI + '/dist/extensions/codemode/worker.js'
# Packages that stay files Node resolves by name: Pi finds quickjs-wasi's wasm by package name (its config.js
# getQuickJSWasmPath), and photon-node reads its wasm by __dirname and needs Node's named exports of CommonJS in
# Pi's import() of it, which a bundled import() does not give.
PHOTON = 'node_modules/@silvia-odwyer/photon-node'
KEPT = ('node_modules/quickjs-wasi/package.json', 'node_modules/quickjs-wasi/quickjs.wasm',
        *(PHOTON + '/' + name for name in ('package.json', 'photon_rs.js', 'photon_rs_bg.wasm')))
ESBUILD = {'darwin-arm64': 'node_modules/@esbuild/darwin-arm64/bin/esbuild', 'win32-x64': 'node_modules/@esbuild/win32-x64/esbuild.exe'}
HOSTS = {'darwin': 'darwin-arm64', 'win32': 'win32-x64'}  # sys.platform -> the ESBUILD key of a build on that host
# CommonJS dependencies call require() inside the ESM bundle.
BANNER = 'import { createRequire as __endfieldRequire } from "node:module"; const require = __endfieldRequire(import.meta.url);'
LICENSES = 'THIRD-PARTY-LICENSES.txt'


def install_runtime(destination, npm, *, platform, source=None, node=None):
    # platform: 'darwin-arm64' or 'win32-x64', the host the caller builds on (a key of ESBUILD).
    source = Path(source or Path(__file__).parent.parent / 'pi-runtime').resolve()
    destination = Path(destination).resolve()
    npm = Path(npm)
    if not npm.is_absolute() or not npm.is_file():
        raise ValueError('npm_executable_required')
    if source == destination or source in destination.parents:
        raise ValueError('runtime_destination_must_be_separate')
    destination.mkdir(mode=0o755, parents=True, exist_ok=True)
    for name in ('package.json', 'package-lock.json', 'dependencies.json', 'RUNTIME.md'):
        shutil.copy2(source / name, destination / name)
    # Windows lists os.environ keys in upper case; node aborts at start without SYSTEMROOT.
    keep = {'PATH', 'HOME', 'TMPDIR', 'LANG', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
            'SYSTEMROOT', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'USERPROFILE'}
    env = {key: value for key, value in os.environ.items() if key.upper() in keep}
    env['npm_config_ignore_scripts'] = 'true'
    # --ignore-scripts also prevents a dependency from running postinstall code.
    with tempfile.TemporaryDirectory(prefix='endfield-npm-config-') as temporary:
        for kind in ('user', 'global'):
            config = Path(temporary) / (kind + '.npmrc'); config.write_text('', encoding='utf-8')
            env['npm_config_' + kind + 'config'] = str(config)
        command = [str(node), str(npm)] if node else [str(npm)]
        subprocess.run([*command, 'ci', '--prefix', str(destination), '--ignore-scripts', '--no-audit', '--no-fund',
                        '--registry', 'https://registry.npmjs.org/'],
                       env=env, check=True, timeout=180)
    lock = json.loads((source / 'package-lock.json').read_text(encoding='utf-8'))
    packages, notices = [], []
    for relative, info in lock['packages'].items():
        if not relative: continue
        # Bedrock and Gemini/Vertex SDKs; pi_config only accepts OpenAI and Anthropic APIs.
        if relative.startswith(tuple('node_modules/' + scope + '/' for scope in PRUNED_SCOPES)): continue
        directory = destination / relative
        if not directory.exists() and info.get('optional'): continue
        actual = json.loads((directory / 'package.json').read_text(encoding='utf-8'))
        if actual['version'] != info['version']:
            raise ValueError('installed_dependency_version_mismatch')
        # The bundler does not ship.
        if info.get('dev'): continue
        # The original notice files, byte for byte, under each package's name and version; the inventory keeps their hashes.
        licenses = []
        notices.append(f"{'=' * 79}\n{actual.get('name')} {actual['version']} (license: {actual.get('license')})\n".encode())
        for candidate in sorted(directory.iterdir()):
            if candidate.is_file() and candidate.name.lower().startswith(('license', 'licence', 'copying', 'notice')):
                data = candidate.read_bytes()
                licenses.append({'name': candidate.name, 'sha256': hashlib.sha256(data).hexdigest()})
                notices.append(f"\n--- {candidate.name}\n\n".encode() + data + b"\n")
        notices.append(b'\n')
        packages.append({'name': actual.get('name'), 'version': actual['version'], 'path': relative,
                         'license': actual.get('license'), 'license_files': licenses})
    (destination / LICENSES).write_bytes(b''.join(notices))
    bundle_runtime(destination, platform)
    manifest = {'pi_version': '1.4.0', 'entry_kind': 'node_sdk', 'node_minimum': '22.19.0',
                'lock_sha256': hashlib.sha256((source / 'package-lock.json').read_bytes()).hexdigest(),
                'licenses': LICENSES, 'packages': packages}
    (destination / 'runtime-manifest.json').write_text(json.dumps(manifest, indent=2)+'\n', encoding='utf-8')
    return manifest


def bundle_runtime(destination, platform):
    """Bundle the installed tree into Pi's package directory's dist/ and remove the rest of node_modules."""
    modules = destination / 'node_modules'
    out, kept = destination / '.bundle', destination / '.kept'
    # What an interrupted run left: esbuild adds to an existing outdir, and copytree refuses one.
    for scratch in (out, kept):
        if scratch.exists():
            shutil.rmtree(scratch)
    esbuild = str(destination / ESBUILD[platform])
    common = ['--bundle', '--format=esm', '--platform=node', '--target=node22', '--log-level=warning', '--outdir=' + str(out),
              # The pruned SDKs fail on import, as they do unbundled.
              *('--external:' + scope + '/*' for scope in PRUNED_SCOPES), '--external:' + PHOTON[len('node_modules/'):]]
    entries = [name + '=' + relative for name, relative in {**ENTRIES, **RELATIVE}.items()]
    # PI_BUNDLED_NODE is Pi's own bundled-Node build: the codemode worker beside config.js, embedded extension modules.
    subprocess.run([esbuild, *entries, *common, '--splitting', '--entry-names=[name]', '--chunk-names=chunk-[hash]',
                    '--define:PI_BUNDLED_NODE=true', '--banner:js=' + BANNER], cwd=destination, check=True, timeout=180)
    subprocess.run([esbuild, 'codemode-worker=' + CODEMODE_WORKER, *common], cwd=destination, check=True, timeout=180)
    # pi-tui's native helpers, where its native-module-path.js looks beside the bundle.
    tui = modules / '@earendil-works/pi-tui'
    for prebuilt in tui.glob('native/*/prebuilds/' + platform):
        shutil.copytree(prebuilt, out / prebuilt.relative_to(tui))
    for relative in [*(PI + '/' + name for name in PI_OWN), *KEPT]:
        (kept / relative).parent.mkdir(parents=True, exist_ok=True)
        shutil.move(destination / relative, kept / relative)
    shutil.rmtree(modules)
    shutil.move(kept / 'node_modules', modules)
    kept.rmdir()
    shutil.move(out, destination / PI / 'dist')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--destination', required=True)
    parser.add_argument('--npm', required=True)
    parser.add_argument('--node')
    parser.add_argument('--platform', choices=sorted(ESBUILD), default=HOSTS.get(sys.platform),
                        required=sys.platform not in HOSTS)
    args = parser.parse_args()
    result = install_runtime(args.destination, args.npm, platform=args.platform, node=args.node)
    print(json.dumps({'pi_version': result['pi_version'], 'package_count': len(result['packages']), 'lock_sha256': result['lock_sha256']}))
