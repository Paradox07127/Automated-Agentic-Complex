'use strict'
const vscode = require('vscode')
const crypto = require('node:crypto')
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { catalog, prepare, read } = require('./settings.js')
const { isDeepStrictEqual: equal } = require('node:util')

const nonce = () => crypto.randomBytes(16).toString('hex')
const validEndpoint = /^(?:\/tmp\/aclive-[a-z0-9_]+\/mcp\.sock|\\\\\.\\pipe\\aclive-[0-9a-f]{32})$/
const text = file => fs.readFileSync(file, 'utf8').replace(/^\ufeff/, '')

function activate(context) {
  const pid = process.env.VSCODE_PID
  if (!/^[1-9]\d*$/.test(pid) || !['file', 'vscode-userdata'].includes(context.globalStorageUri.scheme)) return
  const file = path.resolve(context.globalStorageUri.fsPath, '..', '..', 'settings.json')
  const directory = path.join(os.homedir(), '.agentic-complex-live')
  let lease, preview, watcher
  const current = () => {
    const editor = vscode.window.activeTextEditor
    if (!vscode.workspace.isTrusted || !vscode.window.state.focused || !editor ||
        editor.document.uri.scheme !== 'file' || editor.document.uri.fsPath !== file ||
        editor.document.isDirty || editor.document.isClosed || editor.selections.length !== 1) return
    return editor
  }
  function check(editor, original) {
    if (!editor || current() !== editor || !fs.lstatSync(file).isFile() || fs.statSync(file).size > 512 * 1024 ||
        !original || original.editor !== editor || original.version !== editor.document.version ||
        !editor.selection.isEqual(original.selection) || editor.document.getText() !== original.before ||
        text(file) !== original.before) throw Error('changed')
  }
  async function run(request, closed) {
    const editor = current()
    if (!editor) throw Error('changed')
    const doc = editor.document
    if (request.method === 'describe') {
      const origin = { editor, before: doc.getText(), version: doc.version, selection: editor.selection }
      check(editor, origin)
      read(origin.before)
      const defaults = await vscode.workspace.openTextDocument(vscode.Uri.parse('vscode://defaultsettings/settings.json'))
      check(editor, origin)
      const config = vscode.workspace.getConfiguration()
      const entries = catalog(defaults.getText(), key => config.inspect(key), vscode.extensions.all)
      const id = nonce()
      if (closed()) throw Error('abandoned')
      lease = { ...origin, id, entries, until: Date.now() + 90000 }
      preview = undefined
      return { id, all: doc.getText(editor.selection) === origin.before,
        entries: [...entries.values()].map(({ key, kind, description, values }) => [key, kind, description, values.slice(0, 32)]) }
    }
    const origin = lease
    if (origin && Date.now() > origin.until) lease = preview = undefined
    if (!origin || origin.id !== request.id || Date.now() > origin.until) throw Error('stale')
    check(editor, origin)
    if (request.method === 'preview') {
      const result = prepare(origin.before, request.patch, origin.entries, {
        tabSize: Number(editor.options.tabSize) || 2, insertSpaces: editor.options.insertSpaces !== false,
        eol: doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n'
      })
      preview = { ...result, token: nonce() }
      return { token: preview.token, changes: preview.changes }
    }
    if (request.method !== 'apply' || !preview || request.token !== preview.token) throw Error('invalid')
    const { changed } = preview
    lease = preview = undefined
    const range = new vscode.Range(doc.positionAt(0), doc.positionAt(origin.before.length))
    // One editor transaction. Never write a path supplied by a request or silently save intervening edits.
    if (closed()) throw Error('abandoned')
    if (!await editor.edit(edit => edit.replace(range, changed))) throw Error('rejected')
    if (vscode.window.activeTextEditor !== editor || !vscode.window.state.focused ||
        doc.isClosed || doc.getText() !== changed || !fs.lstatSync(file).isFile()) return { edited: true }
    const disk = text(file)
    if (closed()) throw Error('abandoned')
    if (disk !== changed && (disk !== origin.before || !await doc.save())) return { edited: true }
    const saved = text(file)
    return { edited: true, saved: !doc.isDirty && saved === doc.getText() && equal(read(saved), read(changed)) }
  }
  const seen = new Set()
  async function connect(name) {
    if (!name || !name.startsWith(pid + '-') || !/^\d+-[a-f0-9]{32}\.json$/.test(name) ||
        seen.has(name) || !current()) return
    seen.add(name)
    try {
      const ticket = path.join(directory, name)
      if (!fs.lstatSync(ticket).isFile() || fs.statSync(ticket).size > 500) return
      const { endpoint, key } = JSON.parse(text(ticket))
      if (!validEndpoint.test(endpoint) || !/^[a-f0-9]{64}$/.test(key)) return
      const socket = net.createConnection(endpoint)
      let closed = false
      socket.setTimeout(4000, () => socket.destroy())
      socket.on('timeout', () => { closed = true })
      socket.on('close', () => { closed = true })
      socket.on('error', () => socket.destroy())
      socket.on('connect', () => socket.write(key + '\n'))
      socket.setEncoding('utf8')
      let data = '', used = false
      socket.on('data', async chunk => {
        if (used) return
        data += chunk
        if (data.length > 8192) return socket.destroy()
        if (!data.endsWith('\n')) return
        used = true
        try {
          const response = await run(JSON.parse(data), () => closed)
          socket.end(JSON.stringify(response) + '\n')
        } catch {
          socket.end('{"error":true}\n')
        }
      })
    } catch {
      // The ticket expires as soon as the foreground request closes.
    } finally {
      setTimeout(() => seen.delete(name), 7000)
    }
  }
  function stop() {
    watcher?.close()
    watcher = undefined
    lease = preview = undefined
  }
  function sync() {
    const editor = vscode.window.activeTextEditor
    if (editor?.document.uri.fsPath !== file || !vscode.workspace.isTrusted) return stop()
    if (watcher) return
    try {
      fs.mkdirSync(directory, { mode: 0o700, recursive: true })
      if (!fs.lstatSync(directory).isDirectory()) return
      watcher = fs.watch(directory, (_, name) => { void connect(name) })
      watcher.on('error', stop)
    } catch {
      stop()
    }
  }
  context.subscriptions.push({ dispose: stop }, vscode.window.onDidChangeActiveTextEditor(sync),
    vscode.workspace.onDidGrantWorkspaceTrust(sync))
  sync()
}

module.exports = { activate }
