'use strict'
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const Module = require('node:module')
const net = require('node:net')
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

const context = { subscriptions: [], globalStorageUri: { scheme: 'file', fsPath: path.join(root, 'User', 'globalStorage', 'agentic-complex.live-settings') } }
activate(context)
test.after(() => {
  for (const item of context.subscriptions) item.dispose()
  fs.rmSync(root, { recursive: true, force: true })
})

// Plays the companion's side: one ticket, one request line; `hold` runs while the extension works on it.
async function call(payload, hold) {
  const hex = crypto.randomBytes(16).toString('hex')
  const folder = process.platform === 'win32' ? null : path.join('/tmp', 'aclive-' + hex.slice(0, 12))
  const endpoint = folder ? path.join(folder, 'mcp.sock') : '\\\\.\\pipe\\aclive-' + hex
  if (folder) fs.mkdirSync(folder, { mode: 0o700 })
  const key = crypto.randomBytes(32).toString('hex')
  const reply = deferred()
  const server = net.createServer(socket => {
    let data = ''
    socket.setEncoding('utf8')
    socket.on('data', async chunk => {
      data += chunk
      if (data === key + '\n') {
        data = ''
        socket.write(JSON.stringify(payload) + '\n')
        if (hold) {
          const closed = new Promise(r => socket.on('close', r))
          await hold(() => { socket.destroy(); return closed })
          reply.resolve(undefined)
        }
      } else if (data.endsWith('\n')) {
        reply.resolve(JSON.parse(data))
        socket.end()
      }
    })
    socket.on('error', () => {})
  })
  await new Promise(r => server.listen(endpoint, r))
  const ticket = path.join(root, '.agentic-complex-live', `4242-${hex}.json`)
  fs.writeFileSync(ticket + '.pending', JSON.stringify({ endpoint, key }))
  fs.renameSync(ticket + '.pending', ticket)
  try {
    return await reply.promise
  } finally {
    server.close()
    fs.rmSync(ticket, { force: true })
    if (folder) fs.rmSync(folder, { recursive: true, force: true })
  }
}

const settle = () => new Promise(r => setTimeout(r, 100))

test('a describe the companion gave up on leaves the newer lease in place', async () => {
  const slow = deferred()
  const resumed = deferred()
  hooks.open = () => slow.promise
  const abandoned = call({ method: 'describe' }, async close => {
    await close()
    await settle()
    hooks.open = null
    const fresh = await call({ method: 'describe' })
    slow.resolve()
    await settle()
    resumed.resolve(fresh)
  })
  await abandoned
  const { id } = await resumed.promise
  const preview = await call({ method: 'preview', id, patch: { 'editor.fontSize': 14 } })
  assert.equal(preview.error, undefined)
  assert.equal(preview.changes.length, 1)
})

test('an apply the companion gave up on is not saved', async () => {
  const { id } = await call({ method: 'describe' })
  const { token } = await call({ method: 'preview', id, patch: { 'editor.fontSize': 16 } })
  const slow = deferred()
  hooks.edit = () => slow.promise
  saves = 0
  await call({ method: 'apply', id, token }, async close => {
    await close()
    await settle()
    slow.resolve()
    await settle()
  })
  hooks.edit = null
  assert.equal(saves, 0)
  assert.equal(fs.readFileSync(file, 'utf8'), '{}\n')
})
