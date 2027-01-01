// The hook install command and hook script (common/onboarding.ts), run for real.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { hookCommand, hookScript } from '../src/common/onboarding.ts';

const REPO = resolve(import.meta.dirname, '../../..');

test('the hook install command writes hooks /diag/state counts as installed: this launch\'s agentd port and hook.token',
  { skip: process.platform === 'win32' && 'runs the command with /bin/sh', timeout: 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "hooks 'q' & $x-")), settings = join(dir, 'claude', 'settings.json');
    try {
      mkdirSync(join(dir, 'claude'));
      // A path without a space is quoted as well.
      symlinkSync(join(REPO, 'agent/agentd'), join(dir, 'a&b'));
      const command = `cd "$1" && ${hookCommand('/usr/bin/python3', 'a&b', join(dir, 'support dir'),
        { port: 48790, stateDir: join(dir, 'agentd state') }, 'mac', ['-I'])} --claude-settings "$2"`;
      const code = await new Promise((done) => spawn('/bin/sh', ['-c', command, 'sh', dir, settings], { stdio: 'ignore' }).on('exit', done));
      assert.equal(code, 0, command);
      const check = ['-I', '-c', 'import json,sys; sys.path.insert(0, sys.argv[1]); from tools import install_hooks as h; '
        + 'print(json.dumps(h.owned(h.load(sys.argv[2]), sys.argv[3])))',
      join(REPO, 'agent/agentd'), settings, 'http://127.0.0.1:48790'];
      const out = await new Promise<string>((done) => {
        let text = '';
        spawn('/usr/bin/python3', check).stdout.on('data', (b: Buffer) => { text += b.toString(); }).on('end', () => done(text));
      });
      const hooks = Object.values(JSON.parse(out) as Record<string, Array<{ hooks: Array<{ command: string }> }>>);
      assert.ok(hooks.length > 0, `no hook for http://127.0.0.1:48790 in ${settings}`);
      for (const [group] of hooks) assert.ok(group!.hooks[0]!.command.includes(`'${join(dir, 'agentd state', 'hook.token').replaceAll("'", `'"'"'`)}'`), group!.hooks[0]!.command);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

test('run by cmd.exe /s as 在终端运行 runs it, the Windows hook install command writes the hook into the settings it is pointed at',
  { skip: process.platform !== 'win32' && 'runs cmd.exe and the host\'s Python', timeout: 60_000 }, async () => {
    const python = process.env.AGENTD_PYTHON;
    assert.ok(python, 'AGENTD_PYTHON');
    const dir = mkdtempSync(join(tmpdir(), "hook 'q' & $x-")), settings = join(dir, 'claude', 'settings.json');
    try {
      mkdirSync(join(dir, 'claude'));
      const support = join(dir, 'support dir');
      const command = `${hookCommand(python, join(REPO, 'agent', 'agentd'), support, { port: 48790, stateDir: join(dir, 'agentd state') },
        'windows', ['-I'])} --claude-settings "${settings}"`;
      const code = await new Promise((done) => spawn('cmd.exe', ['/d', '/s', '/c', `" ${command}"`],
        { windowsHide: true, windowsVerbatimArguments: true, stdio: 'ignore' }).on('exit', done));
      assert.equal(code, 0, command);
      // The Claude Code entry is PowerShell too: its quote doubled.
      const hook = JSON.stringify(join(support, 'bin', 'agentic-complex-hook.cmd').replaceAll("'", "''")).slice(1, -1);
      assert.ok(readFileSync(settings, 'utf8').includes(hook), settings);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

test('the generated Windows hook script posts the hook to a fake agentd from a directory with a space, an ampersand and curly quotes, run by cmd and by PowerShell as Claude Code runs it',
  { skip: process.platform !== 'win32' && 'runs cmd.exe and the host\'s Python', timeout: 60_000 }, async () => {
    const python = process.env.AGENTD_PYTHON;
    assert.ok(python, 'AGENTD_PYTHON');
    const dir = mkdtempSync(join(tmpdir(), 'hook 测试-')), root = join(dir, 'Agentic & ’Complex’');
    const agentd = join(root, 'agentd'), bin = join(root, 'bin'), token = join(root, 'hook.token');
    mkdirSync(agentd, { recursive: true });
    mkdirSync(bin);
    copyFileSync(join(REPO, 'agent/agentd/codex_hook_forward.py'), join(agentd, 'codex_hook_forward.py'));
    writeFileSync(token, 'hook-token\n');
    const { name, text } = hookScript(python, ['-I', '-B'], agentd, 'windows');
    writeFileSync(join(bin, name), text);
    const posts: { url: string; auth: string; body: Record<string, unknown> }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (b: Buffer) => chunks.push(b));
      req.on('end', () => {
        posts.push({ url: req.url ?? '', auth: String(req.headers.authorization),
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> });
        res.end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, settings = join(root, 'settings.json');
      execFileSync(python, ['-I', join(REPO, 'agent/agentd/tools/install_hooks.py'), '--hook-script', join(bin, name), '--url', url,
        '--token-file', token, '--claude-settings', settings], { windowsHide: true, stdio: 'ignore' });
      const { hooks } = JSON.parse(readFileSync(settings, 'utf8')) as { hooks: { PermissionRequest: { hooks: { command: string }[] }[] } };
      const options = { cwd: root, windowsHide: true };
      const runs = {
        cmd: () => spawn(`"${join(bin, name)}" --endpoint /hook/claude --timeout 5 --url ${url} --token-file "${token}"`, { ...options, shell: true }),
        powershell: () => spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', hooks.PermissionRequest[0]!.hooks[0]!.command], options),
      };
      for (const [shell, run] of Object.entries(runs)) {
        posts.length = 0;
        const child = run();
        let output = '';
        child.stdout.on('data', (b: Buffer) => { output += b.toString('utf8'); });
        child.stderr.on('data', (b: Buffer) => { output += b.toString('utf8'); });
        child.stdin.end(JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'hook-session' }));
        const code = await new Promise<number | null>((r) => child.once('close', r));
        const p = posts[0];
        // PowerShell passes the reply on as a line.
        assert.deepEqual([code, posts.length, p?.url, p?.auth, p?.body.session_id, output.trim()],
          [0, 1, '/hook/claude', 'Bearer hook-token', 'hook-session', '{}'], shell);
        assert.equal(typeof p?.body.agentd_origin, 'object');
      }
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
