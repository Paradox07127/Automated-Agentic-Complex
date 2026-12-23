// Running a command in the user's terminal: only after the user's yes, and exactly the command they were shown.
import assert from 'node:assert/strict';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { handle, type Reply } from '../src/common/bridge.ts';
import { PageSession } from '../src/common/page.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { registry } from '../src/main/ops/index.ts';
import { windowsTerminalLaunch } from '../src/main/platform/index.ts';
import { opsContext } from './ops-context.ts';

function setup(platform: 'mac' | 'windows', confirm: boolean) {
  const calls: string[] = [], none = join(tmpdir(), 'helper-ops-none');
  const ops = registry(opsContext(none, {
    surface: 'main', config: { path: join(none, 'config.json'), supportDir: null, devResources: null }, platform,
    confirm: async (text) => { calls.push(`confirm ${text}`); return confirm; },
    commands: {
      executable: () => null,
      run: async (file, args) => { calls.push(`run ${file} ${args.join(' ')}`); return { ok: true, stdout: '' }; },
    },
  }));
  const call = (command: unknown) => handle('main', { mainFrame: true, origin: ORIGIN }, { op: 'open.runInTerminal', args: [command] }, ops,
    new PageSession(() => {})) as Promise<Reply>;
  return { calls, call };
}

test('open.runInTerminal shows the command and runs it only after a yes', async () => {
  const mac = setup('mac', true), command = 'echo "a\\b"';
  assert.ok((await mac.call(command)).ok);
  assert.ok(mac.calls[0]!.startsWith('confirm ') && mac.calls[0]!.endsWith(command), mac.calls[0]);
  assert.deepEqual(mac.calls.slice(1), ['run /usr/bin/osascript -e tell application "Terminal"\nactivate\ndo script "echo \\"a\\\\b\\""\nend tell']);
  const windows = setup('windows', true);
  assert.ok((await windows.call('dir')).ok);
  assert.ok(windows.calls[0]!.startsWith('confirm ') && windows.calls[1]!.startsWith(`run ${windowsTerminalLaunch('dir', homedir(), null).file} `));
  for (const platform of ['mac', 'windows'] as const) {
    const no = setup(platform, false), reply = await no.call('dir');
    assert.deepEqual([reply.ok || reply.error.code, no.calls.length], ['declined', 1], platform);
  }
  // A line break or a direction mark could hide part of the command from the user.
  for (const bad of ['', 'a\nb', 'a\u202eb', 'a\u2028b', 'x'.repeat(4097), 42]) {
    const reply = await mac.call(bad);
    assert.equal(reply.ok || reply.error.code, 'invalid_args', String(bad));
  }
  assert.equal(mac.calls.length, 2);
});

test('a Windows Terminal tab gets the command as one argument cmd.exe /s /k runs as typed; wt\'s own ; is escaped', () => {
  const env = { SystemRoot: 'C:\\Windows' }, cwd = 'C:\\Users\\张 三\\项目;x';
  const command = 'cd "C:\\Program Files\\工具\\" && echo "a b" & echo 1;2 \\; it\'s 100% \\';
  assert.deepEqual(windowsTerminalLaunch(command, cwd, 'C:\\WindowsApps\\wt.exe', env), { file: 'C:\\WindowsApps\\wt.exe',
    args: ['-w', '0', 'new-tab', '-d', 'C:\\Users\\张 三\\项目\\;x', 'C:\\Windows\\System32\\cmd.exe', '/s', '/k',
      ' cd "C:\\Program Files\\工具\\" && echo "a b" & echo 1\\;2 \\\\; it\'s 100% \\'] });
});

test('without Windows Terminal, Windows PowerShell starts cmd.exe /s /k in a window of its own, each string a quoted literal', () => {
  const env = { SystemRoot: 'D:\\Win' }, cwd = 'C:\\Users\\O\'Brien\\项目';
  const launch = windowsTerminalLaunch('echo "it\'s" ‘ok’ & dir', cwd, null, env);
  assert.equal(launch.file, 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(launch.args.slice(0, -1), ['-NoProfile', '-NonInteractive', '-EncodedCommand']);
  assert.equal(Buffer.from(launch.args.at(-1)!, 'base64').toString('utf16le'),
    "$i = New-Object System.Diagnostics.ProcessStartInfo 'D:\\Win\\System32\\cmd.exe', '/s /k \" echo \"it''s\" ‘‘ok’’ & dir\"'\n"
    + "$i.WorkingDirectory = 'C:\\Users\\O''Brien\\项目'\n$i.UseShellExecute = $true\n[void][System.Diagnostics.Process]::Start($i)");
});
