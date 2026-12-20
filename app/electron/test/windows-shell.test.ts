// The shell's Windows forms with the platform passed in: the hook install command and hook script (common/onboarding.ts),
// the diagnostics' build (ops/app.ts) and the hot key defaults (common/settings.ts); on Windows the hook script also runs for real.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { hookCommand, hookScript } from '../src/common/onboarding.ts';

const REPO = resolve(import.meta.dirname, '../../..');

test('the hook install command writes hooks /diag/state counts as installed: this launch\'s agentd port and hook.token',
  { skip: process.platform === 'win32' && 'runs the command with /bin/sh', timeout: 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hooks-')), settings = join(dir, 'claude', 'settings.json');
    try {
      mkdirSync(join(dir, 'claude'));
      const command = `${hookCommand('/usr/bin/python3', join(REPO, 'agent/agentd'), join(dir, 'support dir'),
        { port: 48790, stateDir: join(dir, 'agentd state') }, 'mac', ['-I'])} --claude-settings '${settings}'`;
      const code = await new Promise((done) => spawn('/bin/sh', ['-c', command], { stdio: 'ignore' }).on('exit', done));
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
      for (const [group] of hooks) assert.ok(group!.hooks[0]!.command.includes(`'${join(dir, 'agentd state', 'hook.token')}'`), group!.hooks[0]!.command);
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

test('a .cmd whose paths are not ASCII leaves the console code page alone: PowerShell starts the target from UTF-16 text', () => {
  const { name, text } = hookScript("C:\\100%\\it's\\python.exe", ['-I'], 'C:\\用户\\agentd', 'windows');
  assert.equal(name, 'agentic-complex-hook.cmd');
  assert.doesNotMatch(text, /chcp/i);
  assert.match(text, /^[\x20-\x7e\r\n]*$/, 'the .cmd itself is ASCII');
  const lines = text.split('\r\n');
  assert.deepEqual(lines.slice(0, 2), ['@echo off', 'set "AGENTIC_COMPLEX_ARGS=%*"']);
  const m = /^"%SystemRoot%\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe" -NoLogo -NoProfile -NonInteractive -EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(lines[2]!);
  assert.ok(m, lines[2]);
  const command = Buffer.from(m[1]!, 'base64').toString('utf16le');
  assert.ok(command.includes("FileName='C:\\100%\\it''s\\python.exe'"), command);
  assert.ok(command.includes(`Arguments='-I "C:\\用户\\agentd\\codex_hook_forward.py" '+$env:AGENTIC_COMPLEX_ARGS`), command);
  assert.equal(lines.slice(3).join(''), '');
});

test('the generated Windows hook script posts the hook to a fake agentd from a directory with a space',
  { skip: process.platform !== 'win32' && 'runs cmd.exe and the host\'s Python', timeout: 60_000 }, async () => {
    const python = process.env.AGENTD_PYTHON;
    assert.ok(python, 'AGENTD_PYTHON');
    const dir = mkdtempSync(join(tmpdir(), 'hook 测试-')), root = join(dir, 'Agentic Complex');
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
      const port = (server.address() as AddressInfo).port;
      const command = `"${join(bin, name)}" --endpoint /hook/claude --timeout 5 --url http://127.0.0.1:${port} --token-file "${token}"`;
      const child = spawn(command, { shell: true, cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let output = '';
      child.stdout.on('data', (b: Buffer) => { output += b.toString('utf8'); });
      child.stderr.on('data', (b: Buffer) => { output += b.toString('utf8'); });
      child.stdin.end(JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'hook-session' }));
      const code = await new Promise<number | null>((r) => child.once('close', r));
      const p = posts[0];
      console.log(`hook run: cwd="${root}" exit=${code} posts=${posts.length} url=${p?.url} auth=${p?.auth}`
        + ` session=${String(p?.body.session_id)} origin=${typeof p?.body.agentd_origin === 'object'} output=${JSON.stringify(output)}`);
      assert.deepEqual([code, posts.length, p?.url, p?.auth, p?.body.session_id, output],
        [0, 1, '/hook/claude', 'Bearer hook-token', 'hook-session', '{}']);
      assert.equal(typeof p?.body.agentd_origin, 'object');
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
