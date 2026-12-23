// What the first-run guide may save, and the session hook commands and `<support>/bin` scripts the shell gives the settings.
import type { ShellPlatform } from '../../../../protocol/ui-bridge/shell.mts';

/** The setting ids the guide's rows save through `settings.save`; it refuses the others. */
export const GUIDE_SETTINGS: ReadonlySet<string> = new Set(['rnd.quality', 'plugins.light_ai', 'plugins.harness_bridge', 'mute', 'hk_ptt']);

/** The one service the guide reads and saves through `services.*`: the model service, by its address alone (mode `url` or
 *  `off`), never a command, ssh host or start script it would run. */
export const GUIDE_SERVICE = 'llm';
export const GUIDE_SERVICE_MODES: ReadonlySet<string> = new Set(['url', 'off']);

const WINDOWS_HOOK = 'agentic-complex-hook.cmd';

/** The hook installer's command, with `flags` before the script; on Windows a cmd.exe line of double-quoted paths, as
 *  open.runInTerminal runs it with cmd.exe. The hooks post to this launch's agentd (its port and hook.token), which
 *  /diag/state counts as installed. */
export function hookCommand(python: string, agentdDir: string, supportDir: string, agentd: { port: number; stateDir: string },
  platform: ShellPlatform, flags: string[]): string {
  const url = `http://127.0.0.1:${agentd.port}`;
  if (platform === 'windows') {
    const quoted = (s: string) => `"${s}"`;
    return [quoted(python), ...flags, quoted(`${agentdDir}\\tools\\install_hooks.py`), '--hook-script',
      quoted(`${supportDir}\\bin\\${WINDOWS_HOOK}`), '--url', url, '--token-file', quoted(`${agentd.stateDir}\\hook.token`)].join(' ');
  }
  const script = `${agentdDir}/tools/install_hooks.py`;
  const quoted = script.includes(' ') ? `'${script}'` : script;
  return [`'${python}'`, ...flags, quoted, '--hook-script', `'${supportDir}/bin/agentic-complex-hook'`, '--url', url,
    '--token-file', `'${agentd.stateDir}/hook.token'`].join(' ');
}

/** `<support>/bin/<name>`, a fixed path users' settings run: `python flags script ...args` and then its own arguments, by
 *  `/bin/sh` on macOS and as a `.cmd` (name and `.cmd`) on Windows. */
function binScript(name: string, python: string, flags: string[], script: string, args: string[], platform: ShellPlatform): { name: string; text: string } {
  if (platform === 'windows') {
    const quoted = (s: string) => `"${s.replaceAll('%', '%%')}"`;
    const line = [quoted(python), ...flags, ...[script, ...args].map(quoted), '%*'].join(' ');
    if (!/[^ -~]/.test(line)) return { name: `${name}.cmd`, text: `@echo off\r\n${line}\r\n` };
    // cmd decodes each batch line in the console's code page, so the paths go to PowerShell as UTF-16 and the
    // arguments cmd was given follow as they came; the child shares the console and its standard handles.
    const literal = (s: string) => `'${s.replaceAll("'", "''")}'`;
    const target = [...flags, ...[script, ...args].map((s) => `"${s}"`)].join(' ');
    // Progress records (module set-up) would reach a redirected stderr as CLIXML.
    const command = `$ProgressPreference='SilentlyContinue';$p=[System.Diagnostics.Process]::new();$p.StartInfo.FileName=${literal(python)};`
      + `$p.StartInfo.Arguments=${literal(`${target} `)}+$env:AGENTIC_COMPLEX_ARGS;$p.StartInfo.UseShellExecute=$false;`
      + '[void]$p.Start();$p.WaitForExit();exit $p.ExitCode';
    const powershell = '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoLogo -NoProfile -NonInteractive';
    return { name: `${name}.cmd`, text: `@echo off\r\nset "AGENTIC_COMPLEX_ARGS=%*"\r\n${powershell} -EncodedCommand ${
      Buffer.from(command, 'utf16le').toString('base64')}\r\n` };
  }
  const quoted = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  return { name, text: `#!/bin/sh\nexec ${[python, ...flags, script, ...args].map(quoted).join(' ')} "$@"\n` };
}

/** The hook settings' script: it runs `<agentdDir>/codex_hook_forward.py` with the hook's arguments. */
export function hookScript(python: string, flags: string[], agentdDir: string, platform: ShellPlatform): { name: string; text: string } {
  const forwarder = platform === 'windows' ? `${agentdDir}\\codex_hook_forward.py` : `${agentdDir}/codex_hook_forward.py`;
  return binScript('agentic-complex-hook', python, flags, forwarder, [], platform);
}

/** `agentic-complex`, the CLI and MCP server outside agents run: `<agentdDir>/tools/agentic_complex.py` on this launch's
 *  agentd state dir, told its own path in `binDir` so `install-mcp` writes it into the agents' settings. */
export function cliScript(python: string, flags: string[], agentdDir: string, stateDir: string, binDir: string,
  platform: ShellPlatform): { name: string; text: string } {
  const windows = platform === 'windows', sep = windows ? '\\' : '/';
  const self = `${binDir}${sep}agentic-complex${windows ? '.cmd' : ''}`;
  return binScript('agentic-complex', python, flags, `${agentdDir}${sep}tools${sep}agentic_complex.py`,
    ['--state-dir', stateDir, '--launcher', self], platform);
}

/** `native-host` (`.cmd` on Windows), the browser extension's native messaging host: `script` (agent/browser/native_host.py)
 *  on agentd's state dir, with the arguments the browser adds. */
export function nativeHostScript(python: string, flags: string[], script: string, stateDir: string, platform: ShellPlatform): { name: string; text: string } {
  return binScript('native-host', python, flags, script, ['--state-dir', stateDir], platform);
}
