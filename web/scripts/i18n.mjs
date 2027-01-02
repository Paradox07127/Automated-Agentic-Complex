// protocol/i18n: checks that every language has the same namespaces, keys and {{placeholders}}, each counted text in the plural forms of
// its language, no value is empty or takes in a text ($t(namespace:key)) that is not there, zh-Hans errors.json holds the codes of the failure table, and no module under src writes Chinese or Japanese text of its own.
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseSync } from 'vite';
import { UI_LANGUAGES as LANGUAGES } from '../../protocol/i18n/language.mts';

const ROOT = fileURLToPath(new URL('../../protocol/i18n/', import.meta.url));
const SOURCE = 'zh-Hans';
const PLURAL = /_(zero|one|two|few|many|other)$/;
/** Codes that end like a plural form. */
const UNCOUNTED = new Set(['character.outfitWarning.eff_material_other', 'pilots.why.held_by_other']);

const read = (lng, file) => JSON.parse(readFileSync(join(ROOT, lng, file), 'utf8'));
const namespaces = (lng) => readdirSync(join(ROOT, lng)).filter((f) => f.endsWith('.json')).sort();

/** `[dotted key, value]` of every leaf; one that is no string reads as empty. */
function leaves(node, prefix = '') {
  return Object.entries(node).flatMap(([k, v]) => (v && typeof v === 'object' ? leaves(v, `${prefix}${k}.`) : [[prefix + k, typeof v === 'string' ? v : '']]));
}

// zh-Hans says 她 / 他 / 角色 of the current character through the default variable `ta` (web/src/i18n.ts, app/electron/src/common/i18n.ts);
// en and ja write their pronoun out.
const SOURCE_ONLY = new Set(['ta']);
const placeholders = (s, lng) => [...new Set([...s.matchAll(/\{\{\s*([\w.]+)\s*(?:,[^}]*)?\}\}/g)].map((m) => m[1]))]
  .filter((p) => lng !== SOURCE || !SOURCE_ONLY.has(p)).sort().join();

/** Faults of `file`'s parsed tables by language (`tables[SOURCE]` and the others that have the file): empty values, plural forms
 *  that differ in placeholders or are not the ones the language has, keys or placeholders another language does not share with SOURCE. */
function tableFaults(file, tables) {
  const faults = [];
  /** base key → placeholders, from each language's plural forms merged. */
  const shape = (lng) => {
    const out = new Map();
    for (const [key, value] of leaves(tables[lng])) {
      if (value.trim() === '') faults.push(`${lng}/${file} ${key} is empty`);
      const base = key.replace(PLURAL, '');
      const p = placeholders(value, lng);
      if (out.has(base) && out.get(base) !== p) faults.push(`${lng}/${file} ${base}: plural forms differ in placeholders`);
      out.set(base, p);
    }
    return out;
  };
  const langs = LANGUAGES.filter((l) => tables[l] !== undefined);
  for (const lng of langs) {
    const keys = leaves(tables[lng]).map(([key]) => key);
    const categories = new Intl.PluralRules(lng).resolvedOptions().pluralCategories;
    for (const base of new Set(keys.filter((key) => PLURAL.test(key) && !UNCOUNTED.has(key)).map((key) => key.replace(PLURAL, '')))) {
      const lacks = categories.filter((c) => !keys.includes(`${base}_${c}`));
      if (lacks.length) faults.push(`${lng}/${file} ${base} lacks the plural form ${lacks.join(', ')}`);
    }
  }
  const source = shape(SOURCE);
  for (const key of source.keys()) if (key.endsWith('Windows') && !source.has(key.slice(0, -7))) faults.push(`${file} ${key} has no ${key.slice(0, -7)} beside it`);
  for (const lng of langs.filter((l) => l !== SOURCE)) {
    const other = shape(lng);
    for (const [key, p] of source) {
      if (!other.has(key)) faults.push(`${lng}/${file} lacks ${key}`);
      else if (other.get(key) !== p) faults.push(`${lng}/${file} ${key} has {{${other.get(key)}}}, ${SOURCE} has {{${p}}}`);
    }
    for (const key of other.keys()) if (!source.has(key)) faults.push(`${lng}/${file} has ${key}, which ${SOURCE} lacks`);
  }
  return faults;
}

/** Faults of the texts that take in another one: `$t(namespace:key)` of a key `tables` (parsed, by file) lacks shows as the bare key. */
function referenceFaults(lng, tables) {
  const keys = new Set(Object.entries(tables).flatMap(([file, table]) => leaves(table).map(([key]) => `${basename(file, '.json')}:${key.replace(PLURAL, '')}`)));
  return Object.entries(tables).flatMap(([file, table]) => leaves(table).flatMap(([key, value]) =>
    [...value.matchAll(/\$t\(\s*([\w:.-]+)/g)].map(([, to]) => (to.includes(':') ? to : `${basename(file, '.json')}:${to}`))
      .filter((to) => !keys.has(to)).map((to) => `${lng}/${file} ${key} takes in ${to}, which is not there`)));
}

const CJK = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/;

/** `[line, text]` of each string, template piece and JSX text with Chinese or Japanese in a ts/tsx module; comments and regex
 *  literals are not read. */
function cjkLiterals(file, code) {
  // A literal may spell its Chinese or Japanese as \u escapes only; the parsed value has the characters.
  if (!CJK.test(code) && !/\\u\{?[0-9a-fA-F]/.test(code)) return [];
  const starts = [0, ...[...code.matchAll(/\n/g)].map((m) => m.index + 1)];
  const lineOf = (at) => starts.findLastIndex((s) => s <= at) + 1;
  const out = [];
  const visit = (node) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== 'object') return;
    const text = node.type === 'Literal' || node.type === 'JSXText' ? node.value : node.type === 'TemplateElement' ? node.value.cooked ?? node.value.raw : null;
    if (typeof text === 'string' && CJK.test(text)) out.push([lineOf(node.start), text]);
    for (const [k, v] of Object.entries(node)) if (k !== 'parent') visit(v);
  };
  visit(parseSync(file, code).program);
  return out;
}

/** Mock data, the fake bridge, demos and the voice samples speak Chinese on purpose. */
const sample = (rel) => /(^|\/)(mock|fake)\//.test(rel) || /demo/i.test(basename(rel)) || basename(rel) === 'voiceSamples.ts';

/** [module under web/ (`*` stands for one folder), its literals, why they are no interface text]. */
const LITERAL_EXCEPTIONS = [
  ['src/pages/character/profileLabels.ts', ['代号', '性别', '生日', '种族', '身份认证'], 'the profile labels a character package writes'],
  ['src/pages/character/ImportWindow.tsx', ['性别', '女', '男', '英文名'], 'profile labels and values a character package writes'],
  ['src/pages/character/modSettingsTable.ts', ['显示', '隐藏', '选项 '], 'the value names an older importer wrote'],
  ['src/domain/markers.ts', ['[笑]', '[叹气]', '[咳嗽]', '[清嗓子]'], 'the inline sounds a voice reads in her reply'],
  ['src/pages/overview/DayTimeline.tsx', ['其他'], 'agentd\'s rest bucket in /attention/summary'],
  ['src/domain/adapt/context.ts', ['新对话'], 'the title agentd stores for a topic nobody named'],
  ['src/bridge/platformText.ts', ['右'], 'the push-to-talk key as the shell saves and reports it'],
  ['src/design/gen-tokens.ts', ['/* 生成文件，勿手改。来源 src/design/tokens.json，运行 npm run gen:tokens 重新生成。 */'], 'the generated stylesheet\'s header'],
];

const excepted = (rel, text) => LITERAL_EXCEPTIONS.some(([file, texts]) =>
  new RegExp(`^${file.replace(/[.]/g, '\\.').replace(/\*/g, '[^/]+')}$`).test(rel) && texts.includes(text));

/** `file:line "text"` of each Chinese or Japanese literal under `srcDir` that is neither sample data nor excepted. */
function sourceFaults(srcDir) {
  const web = join(srcDir, '..');
  return readdirSync(srcDir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.tsx?$/.test(e.name))
    .map((e) => relative(web, join(e.parentPath, e.name)).split('\\').join('/'))
    .filter((rel) => !sample(rel))
    .sort()
    .flatMap((rel) => cjkLiterals(rel, readFileSync(join(web, rel), 'utf8'))
      .filter(([, text]) => !excepted(rel, text))
      .map(([line, text]) => `${rel}:${line} "${text}" is text of its own: give it a protocol/i18n key`));
}

function main() {
  const faults = [];
  const dirs = readdirSync(ROOT, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  if (dirs.join() !== [...LANGUAGES].sort().join()) faults.push(`languages ${dirs.join(', ')}; expected ${LANGUAGES.join(', ')}`);
  const tables = Object.fromEntries(LANGUAGES.map((l) => [l, Object.fromEntries(namespaces(l).map((f) => [f, read(l, f)]))]));
  const files = Object.keys(tables[SOURCE]);
  for (const lng of LANGUAGES) {
    for (const f of files.filter((f) => !tables[lng][f])) faults.push(`${lng}/${f} missing`);
    for (const f of Object.keys(tables[lng]).filter((f) => !tables[SOURCE][f])) faults.push(`${lng}/${f} has no ${SOURCE} table`);
    faults.push(...referenceFaults(lng, tables[lng]));
  }
  for (const file of files) faults.push(...tableFaults(file, Object.fromEntries(LANGUAGES.map((l) => [l, tables[l][file]]))));
  const codes = JSON.parse(readFileSync(new URL('../../protocol/errors/errors.json', import.meta.url), 'utf8')).errors.map((e) => e.code);
  const worded = Object.keys(tables[SOURCE]['errors.json'] ?? {});
  for (const code of codes.filter((c) => !worded.includes(c))) faults.push(`I18N FAIL errors ${code}: missing from ${SOURCE}/errors.json`);
  for (const code of worded.filter((c) => !codes.includes(c))) faults.push(`I18N FAIL errors ${code}: not in protocol/errors/errors.json`);

  faults.push(...sourceFaults(fileURLToPath(new URL('../src/', import.meta.url))));
  for (const f of faults) console.log(f);
  console.log(faults.length ? `I18N fail: ${faults.length}` : 'I18N ok');
  return faults.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exit(main());
