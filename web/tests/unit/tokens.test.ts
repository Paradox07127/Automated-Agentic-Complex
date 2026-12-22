// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Tokens } from '../../src/design/gen-tokens.ts';
import tokensJson from '../../src/design/tokens.json';

const tokens = tokensJson as unknown as Tokens;

type Theme = 'dark' | 'light';

function palette(theme: Theme): Record<string, string> {
  return theme === 'dark' ? { ...tokens.color.dark } : { ...tokens.color.dark, ...tokens.color.light };
}

function resolve(theme: Theme, name: string): string {
  const p = palette(theme);
  let v = p[name];
  for (let i = 0; v?.startsWith('var(--ef-') && i < 5; i++) v = p[v.slice(9, -1)];
  if (!v || !/^#[0-9A-F]{6}$/i.test(v)) throw new Error(`${theme} ${name} is not an opaque hex color: ${v}`);
  return v;
}

function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const [r = 0, g = 0, b = 0] = c.map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

describe('readable controls and warnings', () => {
  it('keeps the warning legible on the light approval card', () => {
    expect(contrast(resolve('light', 'warn-text'), resolve('light', 'paper'))).toBeGreaterThanOrEqual(4.5);
  });

  it.each(['dark', 'light'] as const)('%s theme keeps text legible on its background', (theme) => {
    for (const [fg, bg] of [
      ['text-1', 'base'],
      ['text-2', 'base'],
      ['field-text', 'field'],
      ['on-danger-strong', 'danger-strong'],
      ['on-accent', 'accent'],
      ['danger-text', 'base'],
    ] as const) {
      expect(contrast(resolve(theme, fg), resolve(theme, bg)), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
  });
});

const SRC = new URL('../../src/', import.meta.url);
const sources = (ext: string) =>
  (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => f.endsWith(ext)).map((f) => ({ file: f, text: readFileSync(new URL(f, SRC), 'utf8') }));

describe('light compact fold row', () => {
  const css = readFileSync(new URL('ui/Fold.module.css', SRC), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  /** The colour token a rule for `[data-theme=light]` compact folds gives `part`; null when none does. */
  const lightColor = (part: string) => {
    const sel = `:global([data-theme='light']) .fold[data-compact] ${part}`;
    let token: string | null = null;
    for (const m of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
      if (!m[1]!.split(',').map((s) => s.trim()).includes(sel)) continue;
      token = /(?:^|[;\s])color:\s*var\(--ef-([\w-]+)\)/.exec(m[2]!)?.[1] ?? token;
    }
    return token;
  };

  it.each(['.count', '.summary', '.right', '.head:hover:not([data-flat])'])('%s stays legible on the white plate', (part) => {
    const token = lightColor(part);
    expect(token, part).not.toBeNull();
    expect(contrast(resolve('light', token!), resolve('light', 'plate-top'))).toBeGreaterThanOrEqual(4.5);
  });
});

/** `[selector, body]` of every plain rule in a stylesheet, comments dropped. */
const rules = (file: string) =>
  [...readFileSync(new URL(file, SRC), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => [m[1]!.trim(), m[2]!] as const);
/** Specificity of a selector made of classes and attributes only, `:global()` and `:not()` counted by their insides. */
const weight = (sel: string) => (sel.match(/\.[A-Za-z_][\w-]*|\[[^\]]*\]/g) ?? []).length;

describe('a cancelled status tag in the light theme', () => {
  it('reads faded over Pill’s light grey ink', () => {
    const grey = rules('ui/Pill.module.css').find(([sel, body]) => sel.includes("[data-theme='light']") && sel.includes("[data-hue='grey']") && body.includes('--pill-fg'))!;
    const faded = rules('ui/StatusTag.module.css').filter(([sel, body]) => sel.includes("[data-tone='cancelled']") && body.includes('--pill-fg: var(--ef-text-2)'));
    expect(Math.max(...faded.map(([sel]) => weight(sel)))).toBeGreaterThan(weight(grey[0]));
  });
});

describe('a busy text or link key', () => {
  it('shows its busy hatch although it has no capsule', () => {
    const busy = rules('ui/Btn.module.css').filter(([sel, body]) => /\.(text|link)\b/.test(sel) && sel.includes('aria-busy') && sel.includes('.face') && /display:\s*(?!none)/.test(body));
    expect(busy).not.toEqual([]);  });
});

describe('token set', () => {
  it('defines only tokens some source reads', () => {
    const { meta: _meta, ...groups } = tokensJson as Record<string, object>;
    const keys = new Set<string>();
    const collect = (o: object) => Object.entries(o).forEach(([k, v]) => (typeof v === 'string' ? keys.add(k) : collect(v as object)));
    collect(groups);
    const code = [...sources('.ts'), ...sources('.tsx')].map(({ text }) => text);
    const texts = [...sources('.css').filter(({ file }) => !file.endsWith('tokens.css')).map(({ text }) => text), ...code, JSON.stringify(groups)];
    const refs = new Set(texts.flatMap((t) => [...t.matchAll(/--ef-([\w-]+)/g)].map((m) => m[1]!)));
    // `--ef-${name}` builders take the bare key: the literals of the building file (tone.ts's map) and tokenMs's name argument.
    code.filter((t) => t.includes('--ef-${')).forEach((t) => [...t.matchAll(/['"]([\w-]+)['"]/g)].forEach((m) => keys.has(m[1]!) && refs.add(m[1]!)));
    code.forEach((t) => [...t.matchAll(/tokenMs\([^,]+,\s*['"]([\w-]+)['"]/g)].forEach((m) => refs.add(m[1]!)));
    const prefixes = texts.flatMap((t) => [...t.matchAll(/--ef-([\w-]+)\$\{/g)].map((m) => m[1]!));
    expect([...keys].filter((k) => !refs.has(k) && !prefixes.some((p) => k.startsWith(p)))).toEqual([]);
  });

  it('styles react only to the data-reduce-* attributes the shell sets', () => {
    const shell = readFileSync(new URL('../../../app/electron/src/common/appearance.ts', import.meta.url), 'utf8');
    const attrs = new Set(sources('.css').flatMap(({ text }) => [...text.matchAll(/\[(data-reduce-[\w-]+)\]/g)].map((m) => m[1]!)));
    expect([...attrs].filter((a) => !shell.includes(`'${a}'`))).toEqual([]);
  });

  it('with the system\'s Reduce Transparency on, HUD rows, row heads and dialog backings turn solid', () => {
    const css = readFileSync(new URL('design/tokens.css', SRC), 'utf8');
    const block = /@media \(prefers-reduced-transparency: reduce\) \{\s*:root \{([^}]*)\}/.exec(css)?.[1] ?? '';
    for (const name of ['hud-row', 'hud-row-head', 'dlg-backing']) expect(block, name).toMatch(new RegExp(`--ef-${name}: var\\(--ef-hud-solid\\);`));
  });
});

describe('registered custom properties', () => {
  it('no component sets a property registered as a <number> to a percentage, which would void it', () => {
    const numbers = new Set(sources('.css').flatMap(({ text }) => [...text.matchAll(/@property\s+(--[\w-]+)\s*\{[^}]*syntax:\s*'<number>'/g)].map((m) => m[1]!)));
    const clashes = sources('.tsx').flatMap(({ file, text }) =>
      [...text.matchAll(/'(--[\w-]+)':\s*`[^`]*%`/g)].filter((m) => numbers.has(m[1]!)).map((m) => `${file} ${m[1]}`),
    );
    expect(clashes).toEqual([]);
  });
});
