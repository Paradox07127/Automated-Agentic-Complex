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
import tempfile

PRUNED_SCOPES = ('@aws-sdk', '@smithy', '@google')
PI = 'node_modules/@earendil-works/pi-coding-agent'
AI = 'node_modules/@earendil-works/pi-ai'
# What Pi reads from its package directory, which its dist/config.js finds by the package.json above dist/: the
# version, and the script reference its codemode tool's description points the model to.
PI_OWN = ('package.json', 'docs/codemode.md')
# The names pi_runner.mjs uses, by the module that has them: dist/index.js exports these and nothing else.
EXPORTS = {PI + '/dist/core/auth-storage.js': 'AuthStorage, FileAuthStorageBackend',
           PI + '/dist/core/event-bus.js': 'createEventBus',
           PI + '/dist/core/extensions/loader.js': 'createExtensionRuntime, loadExtensionFromFactory',
           PI + '/dist/core/model-runtime.js': 'ModelRuntime',
           PI + '/dist/core/sdk.js': 'createAgentSession',
           PI + '/dist/core/resource-loader.js': 'DefaultResourceLoader',
           PI + '/dist/core/session-manager.js': 'SessionManager',
           PI + '/dist/core/settings-manager.js': 'SettingsManager',
           PI + '/dist/core/source-info.js': 'createSyntheticSourceInfo',
           PI + '/dist/core/tools/path-utils.js': 'resolveReadPath, resolveToCwd',
           PI + '/dist/extensions/codemode/index.js': 'createCodemodeExtension',
           PI + '/dist/extensions/mcp/config.js': 'loadMcpConfig',
           PI + '/dist/extensions/mcp/index.js': 'createMcpExtension',
           PI + '/dist/extensions/mcp/runtime.lazy.js': 'loadMcpRuntime',
           PI + '/dist/extensions/tool-search/index.js': 'createToolSearchExtension',
           PI + '/dist/utils/shell.js': 'getPowerShellConfig, getShellConfig',
           PI + '/dist/utils/tools-manager.js': 'getToolPath',
           AI + '/dist/index.js': 'getSupportedThinkingLevels'}
# Modules Pi loads by a URL relative to the importing module; every bundle file sits in one directory.
RELATIVE = {**{name: AI + '/dist/auth/oauth/' + name + '.js' for name in ('anthropic', 'openai-codex', 'openai-chatgpt',
               'github-copilot', 'google-ai-ultra', 'openrouter', 'kimi-coding', 'meta', 'xai', 'radius')},
            'image-resize-worker': PI + '/dist/utils/image-resize-worker.js'}
# Pi's config.js runs this worker from a data: URL, so it is built alone, with no imports of other chunks.
CODEMODE_WORKER = PI + '/dist/extensions/codemode/worker.js'
# Packages that stay files Node resolves by name: Pi finds quickjs-wasi's wasm by package name (its config.js
# getQuickJSWasmPath), and photon-node reads its wasm by __dirname and needs Node's named exports of CommonJS in
# Pi's import() of it, which a bundled import() does not give.
PHOTON = 'node_modules/@silvia-odwyer/photon-node'
KEPT = ('node_modules/quickjs-wasi/package.json', 'node_modules/quickjs-wasi/quickjs.wasm',
        *(PHOTON + '/' + name for name in ('package.json', 'photon_rs.js', 'photon_rs_bg.wasm')))
# Modules Pi imports only to load an extension file, which pi_runner.mjs never does (such an import fails with
# ERR_MODULE_NOT_FOUND), and the highlighting grammars only its interactive mode loads.
UNUSED = ('./jiti-*', './virtual-modules.js', 'highlight.js/lib/index.js')
# Only Pi's command line calls into undici, which would also take the place of Node's own fetch dispatcher on import.
NO_UNDICI = '--alias:undici=data:text/javascript,module.exports={}'
ESBUILD = {'darwin-arm64': 'node_modules/@esbuild/darwin-arm64/bin/esbuild', 'win32-x64': 'node_modules/@esbuild/win32-x64/esbuild.exe'}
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
    for name in ('package.json', 'package-lock.json', 'RUNTIME.md'):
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
    manifest = {'pi_version': lock['packages'][PI]['version'], 'entry_kind': 'node_sdk', 'node_minimum': '22.19.0',
                'lock_sha256': hashlib.sha256((source / 'package-lock.json').read_bytes()).hexdigest(),
                'licenses': LICENSES, 'packages': packages}
    (destination / 'runtime-manifest.json').write_text(json.dumps(manifest, indent=2)+'\n', encoding='utf-8')
    return manifest


def bundle_runtime(destination, platform):
    """Bundle the installed tree into Pi's package directory's dist/ and remove the rest of node_modules."""
    modules = destination / 'node_modules'
    out, kept = destination / '.bundle', destination / '.kept'
    # What an interrupted run left: esbuild adds to an existing outdir.
    for scratch in (out, kept):
        if scratch.exists():
            shutil.rmtree(scratch)
    esbuild = str(destination / ESBUILD[platform])
    common = ['--bundle', '--format=esm', '--platform=node', '--target=node22', '--log-level=warning', '--outdir=' + str(out),
              '--minify-whitespace', '--minify-syntax',
              # The pruned SDKs fail on import, as they do unbundled.
              *('--external:' + scope + '/*' for scope in PRUNED_SCOPES), '--external:' + PHOTON[len('node_modules/'):]]
    # Inside node_modules, which goes below.
    entry = modules / 'entry.mjs'
    entry.write_text(''.join(f'export {{ {names} }} from "../{module}";\n' for module, names in EXPORTS.items()), encoding='utf-8')
    entries = [name + '=' + relative for name, relative in {'index': 'node_modules/entry.mjs', **RELATIVE}.items()]
    # PI_BUNDLED_NODE is Pi's own bundled-Node build: the codemode worker beside config.js.
    subprocess.run([esbuild, *entries, *common, '--splitting', '--entry-names=[name]', '--chunk-names=chunk-[hash]',
                    '--define:PI_BUNDLED_NODE=true', '--banner:js=' + BANNER, NO_UNDICI,
                    *('--external:' + module for module in UNUSED)], cwd=destination, check=True, timeout=180)
    subprocess.run([esbuild, 'codemode-worker=' + CODEMODE_WORKER, *common], cwd=destination, check=True, timeout=180)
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
    parser.add_argument('--platform', required=True, choices=sorted(ESBUILD))
    args = parser.parse_args()
    result = install_runtime(args.destination, args.npm, platform=args.platform, node=args.node)
    print(json.dumps({'pi_version': result['pi_version'], 'package_count': len(result['packages']), 'lock_sha256': result['lock_sha256']}))
