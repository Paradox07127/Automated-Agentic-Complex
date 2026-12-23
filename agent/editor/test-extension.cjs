'use strict'
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const Module = require('node:module')
const { EventEmitter, once } = require('node:events')
const net = require('node:net')
const { createInterface } = require('node:readline')
const { setTimeout: schedule } = require('node:timers')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'live-settings-'))
const file = path.join(root, 'User', 'settings.json')
fs.mkdirSync(path.join(root, 'User', 'globalStorage', 'agentic-complex.live-settings'), { recursive: true })
fs.writeFileSync(file, '{}\n')
process.env.HOME = process.env.USERPROFILE = root
process.env.VSCODE_PID = '4242'

const deferred = () => {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}
const hooks = { open: null, edit: null }
let saves = 0
let content = fs.readFileSync(file, 'utf8')
const doc = {
  uri: { scheme: 'file', fsPath: file }, isDirty: false, isClosed: false, version: 1, eol: 1,
  getText: () => content,
  positionAt: offset => offset,
  save: async () => { saves++; fs.writeFileSync(file, content); return true }
}
const selection = { isEqual: other => other === selection }
const editor = {
  document: doc, selection, selections: [selection], options: { tabSize: 2, insertSpaces: true },
  edit: async build => {
    if (hooks.edit) await hooks.edit()
    build({ replace: (_, text) => { content = text; doc.version++ } })
    return true
  }
}
const disposable = () => ({ dispose() {} })
const vscode = {
  window: { activeTextEditor: editor, state: { focused: true }, onDidChangeActiveTextEditor: disposable },
  workspace: {
    isTrusted: true, onDidGrantWorkspaceTrust: disposable,
    openTextDocument: async () => {
      if (hooks.open) await hooks.open()
      return { getText: () => '  // Font size\n  "editor.fontSize": 12,' }
    },
    getConfiguration: () => ({ inspect: key => key === 'editor.fontSize' ? { defaultValue: 12 } : undefined })
  },
  extensions: { all: [] },
  Uri: { parse: value => value },
  Range: class { constructor(start, end) { Object.assign(this, { start, end }) } },
  EndOfLine: { LF: 1, CRLF: 2 }
}
const load = Module._load
Module._load = function (request, ...rest) {
  return request === 'vscode' ? vscode : load.call(this, request, ...rest)
}
const { activate } = require('./extension.js')
Module._load = load
test.after(() => fs.rmSync(root, { recursive: true, force: true }))

function start(t) {
  // Ticket expiry must not hold the process open once the last connection has closed.
  t.mock.method(globalThis, 'setTimeout', (...args) => schedule(...args).unref())
  const subscriptions = []
  t.after(() => subscriptions.forEach(item => item.dispose()))
  activate({ subscriptions, globalStorageUri: { scheme: 'file', fsPath: path.join(root, 'User', 'globalStorage', 'agentic-complex.live-settings') } })
}

function ticket(endpoint, key) {
  const name = `4242-${crypto.randomBytes(16).toString('hex')}.json`
  const file = path.join(root, '.agentic-complex-live', name)
  fs.writeFileSync(file + '.pending', JSON.stringify({ endpoint, key }))
  fs.renameSync(file + '.pending', file)
  return name
}

function captureNotification(t) {
  let notify
  t.mock.method(fs, 'watch', (_, onChange) => {
    notify = onChange
    return { on() {}, close() {} }
  })
  return name => notify('rename', name)
}

// Both paths use a real ticket and socket. The optional probe also waits for the operating system to deliver the event.
test('a local ticket returns setting definitions without editing the file', { timeout: 10000 }, async t => {
  const signalTicket = process.argv.includes('--watcher') ? null : captureNotification(t)
  start(t)
  const id = crypto.randomBytes(16).toString('hex')
  const folder = process.platform === 'win32' ? null : path.join('/tmp', 'aclive-' + id.slice(0, 12))
  const endpoint = folder ? path.join(folder, 'mcp.sock') : '\\\\.\\pipe\\aclive-' + id
  if (folder) fs.mkdirSync(folder, { mode: 0o700 })
  const server = net.createServer()
  t.after(() => {
    server.close()
    if (folder) fs.rmSync(folder, { recursive: true, force: true })
  })
  server.listen(endpoint)
  await once(server, 'listening')
  const key = crypto.randomBytes(32).toString('hex')
  // The companion abandons the request after four seconds.
  const signal = AbortSignal.timeout(4000)
  const pending = once(server, 'connection', { signal })
  const began = Date.now()
  const name = ticket(endpoint, key)
  signalTicket?.(name)
  const [socket] = await pending
  t.after(() => socket.destroy())
  const input = createInterface({ input: socket })
  assert.equal((await once(input, 'line', { signal }))[0], key)
  socket.write('{"method":"describe"}\n')
  const [line] = await once(input, 'line', { signal })
  const reply = JSON.parse(line)
  assert.ok(reply.id && reply.entries.some(([name]) => name === 'editor.fontSize'))
  assert.equal(saves, 0)
  assert.equal(fs.readFileSync(file, 'utf8'), '{}\n')
  t.diagnostic(`local describe took ${Date.now() - began} ms`)
})

// Drive disconnects at a specific editor operation, independent of filesystem event batching.
let notify, peer
function simulate(t) {
  notify = captureNotification(t)
  t.mock.method(net, 'createConnection', () => peer)
  start(t)
}

function send(payload) {
  const id = crypto.randomBytes(16).toString('hex')
  const key = crypto.randomBytes(32).toString('hex')
  const name = ticket(`/tmp/aclive-${id}/mcp.sock`, key)
  const reply = deferred()
  const socket = peer = Object.assign(new EventEmitter(), {
    setEncoding() {}, setTimeout() {},
    write: line => assert.equal(line, key + '\n'),
    end: line => reply.resolve(JSON.parse(line))
  })
  notify(name)
  assert.ok(socket.emit('connect'))
  assert.ok(socket.emit('data', JSON.stringify(payload) + '\n'))
  return { reply: reply.promise, close: () => socket.emit('close') }
}

test('an abandoned describe cannot displace a newer lease', { timeout: 5000 }, async t => {
  simulate(t)
  const slow = deferred()
  const started = deferred()
  hooks.open = () => { started.resolve(); return slow.promise }
  const abandoned = send({ method: 'describe' })
  await started.promise
  abandoned.close()
  hooks.open = null
  const { id } = await send({ method: 'describe' }).reply
  slow.resolve()
  await abandoned.reply
  const preview = await send({ method: 'preview', id, patch: { 'editor.fontSize': 14 } }).reply
  assert.equal(preview.error, undefined)
  assert.equal(preview.changes.length, 1)
})

test('an expired lease is dropped, not only refused', { timeout: 5000 }, async t => {
  simulate(t)
  const now = Date.now()
  const clock = t.mock.method(Date, 'now', () => now)
  const { id } = await send({ method: 'describe' }).reply
  const patch = { 'editor.fontSize': 15 }
  assert.equal((await send({ method: 'preview', id, patch }).reply).error, undefined)
  clock.mock.mockImplementation(() => now + 90001)
  assert.equal((await send({ method: 'preview', id, patch }).reply).error, true)
  clock.mock.mockImplementation(() => now)
  assert.equal((await send({ method: 'preview', id, patch }).reply).error, true, 'the expired lease was kept')
})

test('an apply abandoned during the editor transaction cannot save settings', { timeout: 5000 }, async t => {
  simulate(t)
  const { id } = await send({ method: 'describe' }).reply
  const { token } = await send({ method: 'preview', id, patch: { 'editor.fontSize': 16 } }).reply
  const slow = deferred()
  const started = deferred()
  hooks.edit = () => { started.resolve(); return slow.promise }
  const pending = send({ method: 'apply', id, token })
  await started.promise
  pending.close()
  slow.resolve()
  await pending.reply
  assert.equal(saves, 0)
  assert.equal(fs.readFileSync(file, 'utf8'), '{}\n')
})
