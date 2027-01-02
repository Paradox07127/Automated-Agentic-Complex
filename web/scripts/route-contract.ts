// Checks every method + path the web sends to agentd against protocol/ui-bridge/routes.json: the bridge takes the path, the
// route is there, and every surface that reaches the call is in its `surfaces`. A mock route must be there too.
// `node scripts/route-contract.ts [web folder]` prints the faults and the calls it cannot read, and exits 1 on any.
import { globSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync } from 'vite';
import { checkRequest, RouteTable, type Route } from '../../app/electron/src/common/routes.ts';

type Node = any;
/** An identifier or `….agentd.request`, the call it is the callee of, and the functions around it, outermost first. */
interface Mention { node: Node; call: Node | null; functions: Node[] }
/** A top-level statement; `loads` are the modules it imports on demand. */
interface Statement { mentions: Mention[]; loads: string[]; surfaces: Set<string> }
/** An exported or imported name: one of another module ('*' for all of it), or of this one. */
type Binding = { from: string; name: string } | { local: string };
interface Module {
  file: string;
  src: string;
  imports: Map<string, { from: string; name: string }>;
  exports: Map<string, Binding>;
  /** `export * from` */
  stars: string[];
  locals: Map<string, Statement>;
  /** The top-level functions' names. */
  functions: Map<Node, string>;
  statements: Statement[];
  /** Those that run with the module. */
  effects: Statement[];
  sources: Set<string>;
  mocks: Node[];
}
/** A function that hands its parameter `path` on to agentd; its `method` is fixed or a parameter as well. */
interface Sender { method: string | number; path: number }

const ROOT = resolve(process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url)));
const ENTRIES = { main: 'src/main.tsx', stack: 'src/stack.tsx', onboarding: 'src/pages/onboarding/Page.tsx' };
/** The TypeScript nodes with code inside; the others are types. */
const CASTS = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression']);
const TYPE_KEYS = new Set(['typeAnnotation', 'typeArguments', 'typeParameters', 'returnType', 'superTypeArguments']);
const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
/** A value in a path is its name between two NUL characters. */
const VALUE = /\0(\w*)\0/g;

const posix = (file: string) => relative(ROOT, file).split('\\').join('/');
const FILES = new Set(globSync(join(ROOT, 'src/**/*.{ts,tsx}')).map(posix).filter((f) => !f.endsWith('.d.ts')).sort());

/** The module under src that `from` imports as `spec`. */
function resolveSpec(from: string, spec: string): string | undefined {
  const base = posix(join(ROOT, dirname(from), spec));
  return spec.startsWith('.') ? ['', '.ts', '.tsx', '/index.ts', '/index.tsx'].map((end) => base + end).find((f) => FILES.has(f)) : undefined;
}

const unwrap = (node: Node): Node => (node && (CASTS.has(node.type) || node.type === 'ParenthesizedExpression') ? unwrap(node.expression) : node);
const property = (object: Node, name: string): Node => object.properties.find((p: Node) => p.type === 'Property' && p.key.name === name)?.value;

/** Calls `each` with every value node under `node`, its parent and the functions around it; names that refer to nothing are left out. */
function walk(node: Node, each: (node: Node, parent: Node, functions: Node[]) => void, parent: Node = null, functions: Node[] = []): void {
  if (Array.isArray(node)) return node.forEach((n) => walk(n, each, parent, functions));
  if (typeof node?.type !== 'string' || (node.type.startsWith('TS') && !CASTS.has(node.type))) return;
  each(node, parent, functions);
  const inner = FUNCTIONS.has(node.type) ? [...functions, node] : functions;
  for (const [k, v] of Object.entries(node)) {
    const name = k === 'id' || (!node.computed && (k === 'key' || k === 'property')) || (k === 'name' && node.type === 'JSXAttribute');
    if (!TYPE_KEYS.has(k) && !(name && (v as Node)?.type?.endsWith('Identifier'))) walk(v, each, node, inner);
  }
}

function read(file: string): Module {
  const src = readFileSync(join(ROOT, file), 'utf8');
  const { program, errors } = parseSync(file, src);
  if (errors[0]) throw new Error(`${file}: ${errors[0].message}`);
  const module: Module = { file, src, imports: new Map(), exports: new Map(), stars: [], locals: new Map(), functions: new Map(), statements: [], effects: [], sources: new Set(), mocks: [] };
  const source = (spec: string) => {
    const from = resolveSpec(file, spec);
    if (from) module.sources.add(from);
    return from;
  };
  const values = (top: Node): Node[] => top.specifiers.filter((s: Node) => s.importKind !== 'type' && s.exportKind !== 'type');
  for (const top of program.body as Node[]) {
    if (top.importKind === 'type' || top.exportKind === 'type') continue;
    if (top.type === 'ImportDeclaration') {
      const from = top.specifiers.length === 0 || values(top).length > 0 ? source(top.source.value) : null;
      if (from) for (const s of values(top)) module.imports.set(s.local.name, { from, name: s.type === 'ImportNamespaceSpecifier' ? '*' : s.imported?.name ?? 'default' });
    } else if (top.type === 'ExportAllDeclaration') {
      const from = source(top.source.value);
      if (from) module.stars.push(from);
    } else if (top.type === 'ExportNamedDeclaration' && !top.declaration) {
      const from = top.source && values(top).length > 0 ? source(top.source.value) : null;
      for (const s of values(top)) if (from || !top.source) module.exports.set(s.exported.name, from ? { from, name: s.local.name } : { local: s.local.name });
    } else {
      const statement: Statement = { mentions: [], loads: [], surfaces: new Set() };
      const body = top.type.startsWith('Export') ? top.declaration : top;
      const names: string[] = [];
      if (body.type === 'VariableDeclaration') {
        for (const d of body.declarations) {
          walk(d.id, (n) => n.type === 'Identifier' && names.push(n.name));
          if (FUNCTIONS.has(unwrap(d.init)?.type)) module.functions.set(unwrap(d.init), d.id.name);
        }
      } else if (body.id) {
        names.push(body.id.name);
        module.functions.set(body, body.id.name);
      }
      if (top.type === 'ExportDefaultDeclaration') {
        module.exports.set('default', { local: 'default' });
        module.locals.set('default', statement);
      }
      for (const name of names) {
        module.locals.set(name, statement);
        if (top.type === 'ExportNamedDeclaration') module.exports.set(name, { local: name });
      }
      module.statements.push(statement);
      if (names.length === 0 && top.type !== 'ExportDefaultDeclaration') module.effects.push(statement);
      walk(body, (node, parent, functions) => {
        const request = node.type === 'MemberExpression' && node.property.name === 'request' && [node.object.name, node.object.property?.name].includes('agentd');
        if (request || node.type === 'Identifier' || node.type === 'JSXIdentifier') {
          statement.mentions.push({ node, call: parent?.type === 'CallExpression' && parent.callee === node ? parent : null, functions });
        }
        if (node.type === 'ImportExpression') statement.loads.push(...[resolveSpec(file, node.source.value ?? '')].filter((t) => t !== undefined));
        if (node.type === 'CallExpression' && src.startsWith('import.meta.glob', node.start)) {
          const patterns = unwrap(node.arguments[0]).elements ?? [node.arguments[0]];
          const wanted = patterns.map((p: Node) => String(p.value)).filter((p: string) => !p.startsWith('!') && /\.tsx?$/.test(p));
          statement.loads.push(...wanted.flatMap((p: string) => globSync(join(ROOT, dirname(file), p)).map(posix)));
        }
        if (node.type === 'ObjectExpression' && ['method', 'path', 'handler'].every((k) => property(node, k))) module.mocks.push(node);
      });
    }
  }
  return module;
}

const modules = new Map([...FILES].map((f) => [f, read(f)]));

/** `local` of `module`, or the name in the module that defines it, through imports and re-exports. */
function definition(module: Module, name: string, exported = false): { module: Module; local: string } | null {
  const binding = exported ? module.exports.get(name) : module.imports.get(name) ?? (module.locals.has(name) ? { local: name } : undefined);
  if (binding && 'from' in binding) return binding.name === '*' ? null : definition(modules.get(binding.from)!, binding.name, true);
  if (binding) return exported && module.imports.has(binding.local) ? definition(module, binding.local) : { module, local: binding.local };
  for (const star of exported ? module.stars : []) {
    const found = definition(modules.get(star)!, name, true);
    if (found) return found;
  }
  return null;
}

/** Marks each statement `surface` runs, from its entry on. */
function mark(surface: string, entry: string): void {
  const started = new Set<Module>();
  const start = (file: string) => {
    const module = modules.get(file)!;
    if (started.has(module)) return;
    started.add(module);
    module.sources.forEach(start);
    module.effects.forEach((s) => run(module, s));
  };
  const all = (file: string) => {
    const module = modules.get(file)!;
    start(file);
    for (const name of module.exports.keys()) use(definition(module, name, true));
    module.stars.forEach(all);
  };
  const use = (found: ReturnType<typeof definition>) => {
    if (found) run(found.module, found.module.locals.get(found.local)!);
  };
  const run = (module: Module, statement: Statement) => {
    if (statement.surfaces.has(surface)) return;
    statement.surfaces.add(surface);
    for (const { node } of statement.mentions) {
      const whole = module.imports.get(node.name);
      if (whole?.name === '*') all(whole.from);
      else use(definition(module, node.name));
    }
    statement.loads.forEach(all);
  };
  all(entry);
}
for (const [surface, entry] of Object.entries(ENTRIES)) mark(surface, entry);

/** A name for a value, for the report. */
function nameOf(raw: Node): string {
  const node = unwrap(raw);
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression') return nameOf(node.property);
  return node.type === 'CallExpression' && node.arguments.length > 0 ? nameOf(node.arguments[0]) : 'x';
}

/** Every string `raw` can be, with a VALUE in place of each part that is not written out; null when none of it is. */
function strings(raw: Node): string[] | null {
  const node = unwrap(raw);
  const part = (n: Node) => strings(n) ?? [`\0${nameOf(n)}\0`];
  const join2 = (a: string[], b: string[]) => a.flatMap((x) => b.map((y) => x + y));
  if (node?.type === 'Literal' && typeof node.value === 'string') return [node.value];
  if (node?.type === 'TemplateLiteral') {
    return node.quasis.reduce((out: string[], q: Node, i: number) => join2(i ? join2(out, part(node.expressions[i - 1])) : out, [q.value.cooked]), ['']);
  }
  if (node?.type === 'BinaryExpression' && node.operator === '+') return join2(part(node.left), part(node.right));
  if (node?.type !== 'ConditionalExpression') return null;
  const then = strings(node.consequent), other = strings(node.alternate);
  return then && other && [...then, ...other];
}

/** `module` and local name -> what it hands on. */
const senders = new Map<string, Sender>();
const DIRECT: Sender = { method: 0, path: 1 };
const senderOf = (module: Module, node: Node): Sender | undefined => {
  if (node.type === 'MemberExpression') return DIRECT;
  const found = definition(module, node.name);
  return found ? senders.get(`${found.module.file} ${found.local}`) : undefined;
};

/** The parameter of the top-level function around `mention` that `arg` names, or -1. */
const parameter = (mention: Mention, arg: Node) => (arg?.type === 'Identifier' ? (mention.functions[0]?.params ?? []).findIndex((p: Node) => (p.left ?? p).name === arg.name) : -1);

/** What the function around a call of `sender` hands on itself. */
function forwards(module: Module, mention: Mention, sender: Sender): { name: string; sender: Sender } | null {
  const name = module.functions.get(mention.functions[0]);
  const args = mention.call?.arguments.map(unwrap) ?? [];
  const path = parameter(mention, args[sender.path]);
  const method = typeof sender.method === 'string' ? sender.method : strings(args[sender.method])?.[0] ?? parameter(mention, args[sender.method]);
  return name === undefined || path < 0 || method === -1 ? null : { name, sender: { method, path } };
}

for (let known = -1; known < senders.size;) {
  known = senders.size;
  for (const module of modules.values()) {
    for (const mention of module.statements.flatMap((s) => s.mentions)) {
      const sender = mention.call && senderOf(module, mention.node);
      const handed = sender && forwards(module, mention, sender);
      if (handed) senders.set(`${module.file} ${handed.name}`, handed.sender);
    }
  }
}

const routes = JSON.parse(readFileSync(new URL('../../protocol/ui-bridge/routes.json', import.meta.url), 'utf8')) as Array<Route & { templates?: string[] }>;
const table = new RouteTable(routes);
const faults: string[] = [];
let calls = 0;

function check(module: Module, node: Node, method: string | undefined, paths: string[] | null, surfaces?: Set<string>): void {
  const at = `${module.file}:${module.src.slice(0, node.start).split('\n').length}`;
  if (method === undefined || paths === null) {
    faults.push(`${at}  ${module.src.slice(node.start, node.end).replace(/\s+/g, ' ').slice(0, 120)}: its method or path is not written out here`);
    return;
  }
  for (const path of paths) {
    calls += 1;
    const call = `${at}  ${method} ${path.replace(VALUE, ':$1')}`;
    const parts = path.split('?')[0]!.split('/');
    const fits = (template: string) => {
      const t = template.split('/');
      return t.length === parts.length && t.every((seg, i) => seg === parts[i] || (seg.startsWith(':') && parts[i] !== ''));
    };
    const route = path.split('?')[0]!.includes('\0') ? routes.find((r) => r.method === method && r.templates?.some(fits)) : table.match(method, parts.join('/'));
    const sent = checkRequest(table, 'main', method, path.replace(VALUE, 'x'), null);
    if (!sent.ok && sent.reply.error.code === 'invalid_path') faults.push(`${call}: the bridge refuses this path`);
    else if (!route) faults.push(`${call}: no such route`);
    else if (surfaces?.size === 0) faults.push(`${call}: no window reaches it`);
    else for (const s of surfaces ?? []) if (!route.surfaces.includes(s)) faults.push(`${call}: not open to ${s}`);
  }
}

for (const module of modules.values()) {
  for (const mock of module.mocks) {
    // A path that `tokenSettings` is given is a request of a page as well.
    const paths = strings(property(mock, 'path'));
    if (paths) check(module, mock, strings(property(mock, 'method'))?.[0], paths.map((p) => p.replace(/(?<=\/):(\w+)/g, '\0$1\0')));
  }
  for (const statement of module.statements) {
    for (const mention of statement.mentions) {
      const sender = senderOf(module, mention.node);
      const whole = module.imports.get(mention.node.name);
      if (whole?.name === '*' && [...senders.keys()].some((k) => k.startsWith(`${whole.from} `))) check(module, mention.node, undefined, null);
      if (!sender || (mention.call && forwards(module, mention, sender))) continue;
      const args = mention.call?.arguments ?? [];
      const method = typeof sender.method === 'string' ? sender.method : strings(args[sender.method])?.[0];
      check(module, mention.call ?? mention.node, method, strings(args[sender.path]), statement.surfaces);
    }
  }
}

for (const fault of new Set(faults)) console.log(fault);
console.log(`ROUTES ${faults.length ? 'FAIL' : 'ok'}: ${modules.size} files, ${calls} calls and mocks, ${faults.length} fault(s)`);
if (faults.length > 0) process.exit(1);
