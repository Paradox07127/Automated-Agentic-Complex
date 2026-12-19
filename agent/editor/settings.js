'use strict'
const jsonc = require('jsonc-parser')
const { isDeepStrictEqual: equal } = require('node:util')

const object = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const type = v => Array.isArray(v) ? 'array' : typeof v
const bad = /^(?:constructor|prototype|__proto__)$|[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u

function read(text) {
  const issues = []
  const tree = jsonc.parseTree(text, issues, { allowTrailingComma: true })
  if (issues.length || tree?.type !== 'object') throw Error('invalid')
  function unique(node) {
    if (node.type === 'object') {
      const keys = new Set()
      for (const pair of node.children) {
        const name = pair.children[0].value
        if (bad.test(name) || keys.has(name)) throw Error('ambiguous')
        keys.add(name)
      }
    }
    node.children?.forEach(unique)
  }
  unique(tree)
  return jsonc.getNodeValue(tree)
}

// Only stock definitions and installed extension declarations. Never copy user values or active workspace overrides.
function catalog(text, inspect, extensions) {
  const declared = new Map()
  for (const ext of extensions) {
    const config = ext.packageJSON?.contributes?.configuration
    for (const item of [config].flat()) {
      for (const [key, schema] of Object.entries(item?.properties || {})) {
        if (object(schema)) declared.set(key, schema)
      }
    }
  }
  const entries = new Map()
  let comments = []
  for (const line of text.split(/\r?\n/)) {
    const comment = /^  \/\/\s?(.*)/.exec(line)
    if (comment) {
      comments.push(comment[1])
      continue
    }
    const key = /^  "([\w.-]+)"\s*:/.exec(line)?.[1]
    if (key && !entries.has(key)) {
      const s = declared.get(key) || {}
      const def = inspect(key)?.defaultValue
      const kind = s.type === 'integer' ? 'number' : s.type || type(def)
      const choices = comments.map(c => /^\s*-\s+([\w.-]+):\s/.exec(c)?.[1]).filter(Boolean)
      if (def != null && typeof kind === 'string' && type(def) === kind && !s.restricted &&
          !s.deprecationMessage && !s.markdownDeprecationMessage &&
          !/(password|secret|token|credential|executable|terminal|command|prelaunch|trust|security|authentication|proxy|autorun)/i.test(key) &&
          // "script" and paths only as whole key segments: javascript.* stays, script and program paths do not.
          !key.split(/[.]|(?=[A-Z])/).some(part => /^(scripts?|path|tsdk|npm)$/i.test(part))) {
        const description = comments.join(' ').replace(/\s+/g, ' ').trim().slice(0, 320)
        const values = Array.isArray(s.enum) ? s.enum : (choices.includes(def) ? choices : [])
        entries.set(key, { key, kind, description, values, schema: s })
      }
    }
    comments = []
  }
  return entries
}

function valid(value, schema, depth = 0) {
  if (depth > 4 || value == null || Array.isArray(value)) return false
  if (schema?.enum && !schema.enum.includes(value)) return false
  if (schema?.type === 'integer' && !Number.isSafeInteger(value)) return false
  if (typeof schema?.type === 'string' && schema.type !== 'integer' && schema.type !== type(value)) return false
  if (typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value) &&
    value >= (schema?.minimum ?? -Number.MAX_SAFE_INTEGER) && value <= (schema?.maximum ?? Number.MAX_SAFE_INTEGER)
  if (typeof value === 'string') return /^[\p{L}\p{N} _.-]{1,80}$/u.test(value)
  if (!object(value) || !Object.keys(value).length) return false
  return Object.entries(value).every(([name, part]) => {
    if (bad.test(name) || !/^[\p{L}\p{N} _.*/?-]{1,96}$/u.test(name) || name.includes('..')) return false
    const member = schema?.properties?.[name] ?? schema?.additionalProperties
    return member !== false && valid(part, member, depth + 1)
  })
}

function prepare(text, patch, definitions, options) {
  const before = read(text)
  if (!object(patch) || Object.keys(patch).length < 1 || Object.keys(patch).length > 8 ||
      JSON.stringify(patch).length > 1000) throw Error('invalid')
  const changes = []
  let changed = text
  function merge(parent, path, part) {
    const name = path.at(-1)
    if (equal(parent[name], part)) return
    if (object(part) && Object.hasOwn(parent, name)) {
      if (!object(parent[name])) throw Error('invalid')
      for (const key of Object.keys(part)) merge(parent[name], [...path, key], part[key])
      return
    }
    if (Object.hasOwn(parent, name) && type(parent[name]) !== type(part)) throw Error('invalid')
    changes.push({ path, old: parent[name], value: part })
    parent[name] = part
    changed = jsonc.applyEdits(changed, jsonc.modify(changed, path, part, { formattingOptions: options }))
  }
  for (const [name, part] of Object.entries(patch)) {
    const entry = definitions.get(name)
    if (!entry || bad.test(name) || entry.kind !== type(part) || !valid(part, entry.schema) ||
        (entry.values.length && !entry.values.includes(part))) throw Error('invalid')
    merge(before, [name], part)
  }
  if (!equal(JSON.parse(JSON.stringify(before)), JSON.parse(JSON.stringify(read(changed))))) throw Error('invalid')
  if (JSON.stringify(changes).length > 1600) throw Error('invalid')
  return { changed, changes }
}

module.exports = { catalog, prepare, read }
