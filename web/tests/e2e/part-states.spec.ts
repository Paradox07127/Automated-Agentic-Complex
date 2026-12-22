import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

// Screenshots of the shared parts in seven states, from the component catalog (tests/fixtures/catalog). Only under
// EF_STATES_OUT=<dir>: writes <kind>/<Component>.<demo>.<theme>.<state>.png, index.json and one contact sheet per kind and theme.
// normal / hover / pressed / focus come from input on a demo; disabled / busy / error only from a demo whose name shows that state.

const KINDS: Record<string, string[]> = {
  row: ['SRow', 'Row', 'KV', 'SideKV', 'Fold', 'OptionRow', 'ClipRow', 'DarkRow', 'DeviceRow', 'DocRow', 'ExpandRow', 'MailRow', 'PalRow', 'ParamRow', 'PhraseRow', 'PkgRow', 'StatusRow'],
  key: ['Btn', 'IconBtn', 'ChainKey', 'CloseKey', 'CornerKey', 'FieldKey', 'MoreKey', 'RoundKey', 'WatchKey', 'YellowKey'],
  dropdown: ['Select', 'Menu', 'MoreMenu', 'RowMenu'],
  segmented: ['GameSeg', 'Switch', 'Tabs', 'GameTabs', 'WikiTabs', 'RadioPill', 'RadioDot'],
  slider: ['Slider', 'Stepper'],
  input: ['Field', 'SearchField', 'TextArea', 'NumberField', 'TimeField', 'PresetField', 'InputCapsule'],
  tag: ['Pill', 'StatusTag', 'EffectTag', 'ValueChip', 'CountBadge', 'FilterChips', 'TechTag', 'ClockTag', 'JumpChips'],
  card: ['Card', 'Paper', 'Plate', 'DocCard', 'CharCard', 'FeatureCard', 'StationCard', 'FilePlate', 'SelPlate', 'YouPlate'],
  dialog: ['Dialog', 'Sheet', 'PopWin', 'Pop'],
  heading: ['SecHead', 'PanelHead', 'MissionHead', 'SnsHead', 'PanelSec'],
  empty: ['Empty'],
  notice: ['Banner', 'Toast', 'ErrBar', 'NewsBanner', 'AlertTip'],
};

const STATES = ['normal', 'hover', 'pressed', 'focus', 'disabled', 'busy', 'error'] as const;
type State = (typeof STATES)[number];
const DEMO_STATES: Record<'disabled' | 'busy' | 'error', RegExp> = {
  disabled: /disabled/,
  busy: /loading|busy|pending|progress/,
  error: /error|failed|invalid/,
};
const SIZE_TIERS = [/(^|-)(lg|large)(-|$)/, /(^|-)md(-|$)/, /(^|-)(sm|small)(-|$)/, /(^|-)(xs|mini|tiny)(-|$)/, /compact/, /wide/];
const INTERACTIVE =
  'button, input:not([type="hidden"]), select, textarea, [role="switch"], [role="slider"], [role="tab"], [role="option"], [role="combobox"], [role="checkbox"], [role="radio"], [tabindex]:not([tabindex="-1"])';
const THEMES = ['light', 'dark'] as const;
const PAD = 12;
const MAX_TABS = 30;
const SHEET_ROWS = 12;

type Entry = { kind: string; component: string; demo: string | null; theme: string; state: State; file: string | null; note: string };
type Box = { x: number; y: number; width: number; height: number };

const OUT = process.env.EF_STATES_OUT;
const PARTS = 'part-states-parts';

test.use({ viewport: { width: 1385, height: 770 }, deviceScaleFactor: 1 });
test.skip(!OUT, 'set EF_STATES_OUT');

/** Up to 3 demos without a state in their name, one per size tier first. */
function pickDemos(demos: readonly string[]): string[] {
  const plain = demos.filter((d) => !Object.values(DEMO_STATES).some((re) => re.test(d)));
  const picks: string[] = [];
  for (const tier of SIZE_TIERS) {
    const d = plain.find((x) => tier.test(x) && !picks.includes(x));
    if (d && picks.length < 3) picks.push(d);
  }
  for (const d of plain) if (picks.length < 3 && !picks.includes(d)) picks.push(d);
  return picks;
}

const hash = (c: string, theme: string, d?: string) => `#?c=${encodeURIComponent(c)}${d ? `&d=${encodeURIComponent(d)}` : ''}&still=1&theme=${theme}`;

/** Unmounts the previous demo, drops focus and pointer, then mounts c/d fresh. */
async function show(page: Page, c: string, d: string, theme: string) {
  await page.evaluate((h) => void (location.hash = h), hash('__reset', theme));
  await expect(page.locator('[data-demo]')).toHaveCount(0);
  await page.mouse.click(0, 0);
  await page.evaluate((h) => void (location.hash = h), hash(c, theme, d));
  await expect(page.locator(`[data-demo="${c}-${d}"]`)).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  // A long finite animation must not hold the run; the screenshots fast-forward what is left.
  await page.evaluate(() =>
    Promise.race([
      Promise.all(
        document
          .getAnimations()
          .filter((a) => a.playState === 'running' && a.effect?.getComputedTiming().iterations !== Infinity)
          .map((a) => a.finished.catch(() => undefined)),
      ),
      new Promise((r) => setTimeout(r, 2_000)),
    ]),
  );
}

/** Document box of everything drawn inside the demo's stage, plus PAD; marks the first visible interactive element. */
async function measure(page: Page, id: string): Promise<{ box: Box; target: boolean }> {
  return page.evaluate(
    ({ id, sel, pad }) => {
      const stage = document.querySelector(`[data-demo="${id}"] > div`);
      if (!stage) throw new Error(`no stage for ${id}`);
      const seen = (e: Element) => {
        const b = e.getBoundingClientRect();
        return b.width > 0 && b.height > 0 && e.checkVisibility({ visibilityProperty: true });
      };
      let l = Infinity, t = Infinity, r = -Infinity, btm = -Infinity;
      for (const e of stage.querySelectorAll('*')) {
        if (!seen(e)) continue;
        const b = e.getBoundingClientRect();
        l = Math.min(l, b.left); t = Math.min(t, b.top); r = Math.max(r, b.right); btm = Math.max(btm, b.bottom);
      }
      if (l === Infinity) {
        const b = stage.getBoundingClientRect();
        [l, t, r, btm] = [b.left, b.top, b.right, b.bottom];
      }
      // A roving group (tabs, segments) keeps only its current item in the tab order, so that item is preferred.
      const all = [...stage.querySelectorAll<HTMLElement>(sel)].filter(seen);
      const target = all.find((e) => e.tabIndex >= 0) ?? all[0];
      target?.setAttribute('data-ef-state-target', '');
      // The current tab or option does not answer the pointer; hover and press go to one that is not chosen.
      const idle = all.find((e) => e.getAttribute('aria-selected') === 'false' || e.getAttribute('aria-checked') === 'false') ?? target;
      idle?.setAttribute('data-ef-state-pointer', '');
      const x = Math.max(0, Math.floor(l + scrollX - pad));
      const y = Math.max(0, Math.floor(t + scrollY - pad));
      const w = Math.min(document.documentElement.scrollWidth, Math.ceil(r + scrollX + pad)) - x;
      const h = Math.min(document.documentElement.scrollHeight, Math.ceil(btm + scrollY + pad)) - y;
      return { box: { x, y, width: Math.max(1, w), height: Math.max(1, h) }, target: !!target };
    },
    { id, sel: INTERACTIVE, pad: PAD },
  );
}

/** Tabs from the top of the page until the marked element (or a part of it) holds focus. */
async function tabTo(page: Page): Promise<boolean> {
  // The app sets this on a key press (src/design/keyboardFocus.ts) and base.css hides every focus ring without it; the catalog does not run that tracker.
  await page.evaluate(() => void (document.documentElement.dataset.keyboard = ''));
  for (let i = 0; i < MAX_TABS; i++) {
    await page.keyboard.press('Tab');
    const at = await page.evaluate(() => {
      const t = document.querySelector('[data-ef-state-target]');
      const a = document.activeElement;
      return !!t && !!a && (t === a || t.contains(a));
    });
    if (at) return true;
  }
  return false;
}

async function writeSheets(page: Page, kind: string, entries: Entry[]) {
  const dataUrl = (f: string) => `data:image/png;base64,${readFileSync(join(OUT!, f)).toString('base64')}`;
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  for (const theme of THEMES) {
    const mine = entries.filter((e) => e.theme === theme);
    const rows: { component: string; demo: string; first: boolean }[] = [];
    for (const comp of [...new Set(mine.map((e) => e.component))]) {
      const demos = [...new Set(mine.filter((e) => e.component === comp && e.state === 'normal' && e.demo).map((e) => e.demo!))];
      demos.forEach((demo, i) => rows.push({ component: comp, demo, first: i === 0 }));
    }
    const cell = (e: Entry | undefined, showDemo: boolean) => {
      if (!e) return '<td></td>';
      const label = showDemo && e.demo ? `<div class="d">${esc(e.demo)}</div>` : '';
      return e.file ? `<td>${label}<img src="${dataUrl(e.file)}"></td>` : `<td class="no">${label}${esc(e.note)}</td>`;
    };
    const chunks = Math.ceil(rows.length / SHEET_ROWS);
    for (let n = 0; n < chunks; n++) {
      const body = rows
        .slice(n * SHEET_ROWS, (n + 1) * SHEET_ROWS)
        .map((r) => {
          const cells = STATES.map((s) => {
            if (s === 'disabled' || s === 'busy' || s === 'error')
              return r.first ? cell(mine.find((e) => e.component === r.component && e.state === s), true) : '<td></td>';
            return cell(mine.find((e) => e.component === r.component && e.demo === r.demo && e.state === s), false);
          });
          return `<tr><th>${esc(r.component)}<br>${esc(r.demo)}</th>${cells.join('')}</tr>`;
        })
        .join('');
      const head = `<tr><th>${esc(kind)} · ${theme}</th>${STATES.map((s) => `<th>${s}</th>`).join('')}</tr>`;
      await page.goto('about:blank');
      await page.setContent(
        `<!doctype html><style>body{margin:0;background:#7a7a7a;font:13px/1.3 Menlo,monospace;color:#000}table{border-collapse:collapse}` +
          `th,td{border:1px solid #333;padding:6px;vertical-align:top;text-align:left}th{background:#ddd}img{display:block}` +
          `.no{color:#600;background:#e8d0d0}.d{color:#222;margin-bottom:4px}</style><table>${head}${body}</table>`,
      );
      await page.evaluate(() => Promise.all([...document.images].map((i) => i.decode().catch(() => undefined))));
      const name = chunks > 1 ? `sheet-${kind}.${theme}.${n + 1}.png` : `sheet-${kind}.${theme}.png`;
      await page.screenshot({ path: join(OUT!, name), fullPage: true });
    }
  }
}

/** Merged parts in KINDS order; `kind` limits them to one kind. */
function readParts(dir: string, kind?: string): { files: string[]; entries: Entry[] } {
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json') && (!kind || f.startsWith(`${kind}.`))) : [];
  const order = Object.entries(KINDS).flatMap(([k, cs]) => cs.map((c) => `${k}/${c}`));
  const entries = files
    .flatMap((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as Entry[])
    .sort((a, b) => order.indexOf(`${a.kind}/${a.component}`) - order.indexOf(`${b.kind}/${b.component}`));
  return { files, entries };
}

for (const [kind, components] of Object.entries(KINDS)) {
  for (const c of components) {
    for (const theme of THEMES) {
      test(`part states: ${kind} ${c} ${theme}`, async ({ page }, info) => {
        test.setTimeout(600_000);
        const entries: Entry[] = [];
        mkdirSync(join(OUT!, kind), { recursive: true });
        await page.goto(`tests/fixtures/catalog/index.html${hash('__reset', theme)}`);
        await expect(page.locator('main')).toBeAttached();
        const catalog = await page.evaluate(() => (window as unknown as { __EF_CATALOG__: { name: string; group: string; demos: string[] }[] }).__EF_CATALOG__);
        const vp = page.viewportSize()!;

        const shoot = async (d: string, state: State, box: Box) => {
          const file = `${kind}/${c}.${d}.${theme}.${state}.png`;
          const fullPage = box.x + box.width > vp.width || box.y + box.height > vp.height;
          await page.screenshot({ path: join(OUT!, file), clip: box, fullPage, animations: 'disabled', caret: 'hide' });
          return file;
        };

        const entry = catalog.find((e) => e.name === c && (e.group === 'ui' || e.group === 'ui/game'));
        if (!entry) for (const state of STATES) entries.push({ kind, component: c, demo: null, theme, state, file: null, note: 'not in catalog' });
        for (const d of entry ? pickDemos(entry.demos) : []) {
          const id = `${c}-${d}`;
          await show(page, c, d, theme);
          const first = await measure(page, id);
          entries.push({ kind, component: c, demo: d, theme, state: 'normal', file: await shoot(d, 'normal', first.box), note: '' });
          if (!first.target) {
            for (const state of ['hover', 'pressed', 'focus'] as const) entries.push({ kind, component: c, demo: d, theme, state, file: null, note: 'no interactive element' });
            continue;
          }
          const target = page.locator('[data-ef-state-pointer]');

          // Moves the real pointer to the middle, so an element covered there shows what a user would get.
          const h = (await target.boundingBox({ timeout: 5_000 }))!;
          await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
          entries.push({ kind, component: c, demo: d, theme, state: 'hover', file: await shoot(d, 'hover', first.box), note: '' });

          await show(page, c, d, theme);
          await measure(page, id);
          const b = (await target.boundingBox({ timeout: 5_000 }))!;
          await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
          await page.mouse.down();
          entries.push({ kind, component: c, demo: d, theme, state: 'pressed', file: await shoot(d, 'pressed', first.box), note: '' });
          await page.mouse.up();

          await show(page, c, d, theme);
          await measure(page, id);
          const reached = await tabTo(page);
          entries.push({
            kind, component: c, demo: d, theme, state: 'focus',
            file: reached ? await shoot(d, 'focus', first.box) : null,
            note: reached ? '' : 'not reachable by keyboard',
          });
        }
        for (const [state, re] of entry ? (Object.entries(DEMO_STATES) as ['disabled' | 'busy' | 'error', RegExp][]) : []) {
          const d = entry!.demos.find((x) => re.test(x));
          if (!d) {
            entries.push({ kind, component: c, demo: null, theme, state, file: null, note: 'missing demo' });
            continue;
          }
          await show(page, c, d, theme);
          const { box } = await measure(page, `${c}-${d}`);
          entries.push({ kind, component: c, demo: d, theme, state, file: await shoot(d, state, box), note: '' });
        }

        const dir = join(info.project.outputDir, PARTS);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `${kind}.${c}.${theme}.json`), JSON.stringify(entries), 'utf8');
        // The test that completes a kind draws its sheets; the lock directory keeps a second finisher from drawing them too.
        const { files, entries: all } = readParts(dir, kind);
        if (files.length < components.length * THEMES.length) return;
        try {
          mkdirSync(join(dir, `${kind}.sheets.lock`));
        } catch {
          return;
        }
        await writeSheets(page, kind, all);
      });
    }
  }
}

// Each worker merges what all workers have written so far; a merge never replaces an index built from more parts.
test.afterAll(async ({}, info) => {
  if (!OUT) return;
  const { files, entries } = readParts(join(info.project.outputDir, PARTS));
  if (files.length === 0) return;
  const target = join(OUT, 'index.json');
  const keyOf = (e: Entry) => `${e.kind}/${e.component}/${e.theme}`;
  if (existsSync(target) && new Set((JSON.parse(readFileSync(target, 'utf8')) as Entry[]).map(keyOf)).size > files.length) return;
  const tmp = `${target}.${info.workerIndex}.tmp`;
  writeFileSync(tmp, JSON.stringify(entries, null, 1), 'utf8');
  renameSync(tmp, target);
});
