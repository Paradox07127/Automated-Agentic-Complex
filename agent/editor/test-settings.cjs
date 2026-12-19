'use strict'
const assert = require('node:assert/strict')
const test = require('node:test')
const { catalog, prepare, read } = require('./settings')

const stock = [
  '  // Text density',
  '  "window.density": 2,',
  '  // Color mode',
  '  //  - dim: Dimmed',
  '  //  - full: Full',
  '  "view.color": "full",',
  '  "view.panels": {},',
  '  "local.restricted": false,',
  '  "auth.password": "",',
].join('\n')
const defaults = { 'view.color': 'full', 'view.panels': {}, 'window.density': 2, 'local.restricted': false, 'auth.password': 'redaction sentinel' }
const properties = { 'local.restricted': { restricted: true }, 'window.density': { type: 'integer', minimum: 1, maximum: 7 } }
const extensions = [{ packageJSON: { contributes: { configuration: { properties } } } }]
const defs = catalog(stock, key => ({ defaultValue: defaults[key], globalValue: 'personal string' }), extensions)
const options = { insertSpaces: true, tabSize: 2 }

test('only installed definitions are visible and never the user configuration', () => {
  assert.deepEqual([...defs.keys()], ['window.density', 'view.color', 'view.panels'])
  assert.deepEqual(defs.get('view.color').values, ['dim', 'full'])
  assert.doesNotMatch(JSON.stringify([...defs.values()]), /personal string|redaction sentinel/)
})

test('preview keeps comments, existing values and nested siblings, and is idempotent', () => {
  const input = '{\n  // preserve\n  "unrelated": [5],\n  "view.panels": {"x": true},\n  "view.color": "dim",\n}'
  const patch = { 'view.panels': { y: false }, 'view.color': 'full' }
  const result = prepare(input, patch, defs, options)
  assert.equal(result.changes.length, 2)
  assert.deepEqual(result.changes[1], { path: ['view.color'], old: 'dim', value: 'full' })
  assert.match(result.changed, /\/\/ preserve/)
  const content = JSON.parse(JSON.stringify(read(result.changed)))
  assert.deepEqual(content, { unrelated: [5], 'view.panels': { x: true, y: false }, 'view.color': 'full' })
  assert.deepEqual(prepare(result.changed, patch, defs, options).changes, [])
})

test('refuse a malformed file, duplicate keys, type changes and out-of-catalog values', () => {
  for (const text of ['[1]', '{invalid', '{"x":1,"x":2}', '{"obj":{"k":1,"k":true}}', '{"constructor": {}}']) {
    assert.throws(() => prepare(text, { 'view.color': 'full' }, defs, options))
  }
  for (const patch of [{ 'unknown.key': 1 }, { 'window.density': '2' }, { 'window.density': 1.5 },
    { 'window.density': 10 }, { 'window.density': NaN }, { 'view.color': 'unregistered' },
    { 'view.panels': { a: '../outside' } }, { 'view.panels': { prototype: 2 } },
    { 'view.panels': { x: null } }, { 'view.panels': ['bad'] }]) {
    assert.throws(() => prepare('{}', patch, defs, options))
  }
  assert.throws(() => prepare('{"view.panels":false}', { 'view.panels': { y: true } }, defs, options))
})

test('javascript and typescript settings stay while sensitive words in a key segment are denied', () => {
  const keys = ['javascript.format.enable', 'typescript.format.enable', 'auth.password', 'terminal.integrated.shell',
    'http.proxy', 'editor.fooPassword', 'npm.scripts.enable', 'typescript.tsserver.nodePath', 'typescript.tsdk', 'typescript.npm',
    'extensions.supportUntrustedWorkspaces', 'github.gitAuthentication']
  const text = keys.map(key => `  "${key}": true,`).join('\n')
  const entries = catalog(text, () => ({ defaultValue: true }), [])
  assert.deepEqual([...entries.keys()], ['javascript.format.enable', 'typescript.format.enable'])
})
