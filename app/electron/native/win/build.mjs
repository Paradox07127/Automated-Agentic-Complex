// Compiles preview.cpp into a Node-API addon with MSVC, from the Visual Studio with the C++ x64 tools that vswhere finds (as
// app/helpers/windows/build.bat does). The headers and node.exe's import library come from node-api-headers; node.exe is
// delay-loaded and preview.cpp's hook binds it to the process that loads the addon, Electron's main process or Node.
// NAPI_VERSION holds the addon to what Electron 45's Node 24 has.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

/** vcvars64.bat of the newest Visual Studio with the C++ x64 tools. */
export function vcvars() {
  const vswhere = join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  const vs = execFileSync(vswhere, ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
    '-property', 'installationPath'], { encoding: 'utf8' }).trim();
  if (!vs) throw new Error('no Visual Studio with the C++ x64 tools');
  return join(vs, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
}

export function buildPreviewAddonWin(out) {
  const target = resolve(out);
  const headers = createRequire(import.meta.url)('node-api-headers');
  mkdirSync(dirname(target), { recursive: true });
  const work = mkdtempSync(join(tmpdir(), 'preview-addon-'));
  try {
    const lib = join(work, 'node.lib');
    // Through a file: cmd /c would drop the quotes around a path with (x86) in it. The paths go in the environment, as cmd reads
    // the file in the console's code page.
    const script = join(work, 'build.bat');
    const paths = { AAC_VCVARS: vcvars(), AAC_DEF: headers.def_paths.node_api_def, AAC_NODE_LIB: lib, AAC_INCLUDE: headers.include_dir,
      AAC_SOURCE: join(import.meta.dirname, 'preview.cpp'), AAC_WORK: work, AAC_TARGET: target, AAC_IMPLIB: join(work, 'preview.lib') };
    writeFileSync(script, ['@echo off',
      'call "%AAC_VCVARS%" >nul || exit /b 1',
      'lib /nologo /def:"%AAC_DEF%" /name:node.exe /machine:x64 /out:"%AAC_NODE_LIB%" || exit /b 1',
      'cl /nologo /std:c++17 /O2 /MT /EHsc /W4 /WX /utf-8 /DUNICODE /D_UNICODE /DWINVER=0x0A00 /D_WIN32_WINNT=0x0A00 /DNAPI_VERSION=8'
        + ' /I"%AAC_INCLUDE%" "%AAC_SOURCE%" /Fo"%AAC_WORK%\\\\" /LD /Fe"%AAC_TARGET%"'
        + ' /link /IMPLIB:"%AAC_IMPLIB%" "%AAC_NODE_LIB%" delayimp.lib /DELAYLOAD:node.exe advapi32.lib dxgi.lib user32.lib || exit /b 1',
    ].join('\r\n') + '\r\n');
    execFileSync('cmd.exe', ['/d', '/c', script], { cwd: work, stdio: 'inherit', env: { ...process.env, ...paths } });
  } finally {
    // The compiler that just exited may still hold its files for a moment (EPERM, EBUSY).
    rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}
