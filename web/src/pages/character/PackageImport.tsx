// 「导入…」: one flow for any file, from the panel, a drop or an installed character's kept source: read, confirm (ImportWindow.tsx),
// run, then the character it made.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { getBridge } from '../../bridge';
import { get } from '../../bridge/agentd';
import type { HeldKind, ImportInspection, InspectRequest, ModelImportResult, PackageInstallResult } from '../../bridge/character';
import type { CharacterProfile, WireRuntimePublic } from '../../domain';
import { bridgeFailure, CATALOG_SYNC_UNCONFIRMED, catalogSyncWarning, parseFailure } from '../../domain/errorText';
import { converting, importFlow } from '../../features/character/conversion';
import { hostText, motionFormatLabel } from '../../features/character/labels';
import type { Toast } from '../../shell/feedback';
import { navigate, navRoute } from '../../shell/nav';
import { getPlugins } from '../../shell/plugins';
import i18next, { pronounOf } from '../../i18n';
import { firstChoice, firstChoices, genderOf, ImportWindow, type Choices, type FileChoice, type Held, type ImportPlan, type Made, MadeWindow, madeText, ReadingWindow, RunningWindow, switchText } from './ImportWindow';
import { importReason, leftOutGroups, type ImportFailure } from './importText';
import { outfitImportWarning } from './labels';
import { failed as sceneFailed } from './operatorScene';

type Rebuild = Pick<CharacterProfile, 'id' | 'name' | 'head'>;
interface Confirm { at: 'confirm'; held: Held; choices: Choices; rebuild: Rebuild | null; failure: ImportFailure | null; reading: boolean }
type Phase =
  | { at: 'reading' }
  | Confirm
  | { at: 'running'; name: string; rebuild: boolean }
  | { at: 'made'; made: Made; desk: boolean; engine: boolean };

/** What the import ended with, for one line of the summary; `notes`: what else to say of a file that is in; `chains`: the motion
 *  chain edits not carried over. */
interface Tally { installed: string[]; done: number; skipped: number; failed: string[]; pending: string[]; notes: string[]; lost: string[]; chains: number }

/** How long a read runs before its window shows. */
const PATIENCE = 300;

const failed = (reason: string, detail?: string, as?: HeldKind): ImportFailure => ({ code: reason, detail, as });
/** A failure in one line, the tool's own words after ours. */
const inLine = (f: ImportFailure) => {
  const { text, raw } = importReason(f);
  return raw ? i18next.t('character:save.backItem', { label: text, reason: raw }) : text;
};
/** A reason of the package installs: a code with its `detail`, `<code>: <detail>`, or a sentence, which is all detail. */
const packageReason = (reason: string | undefined, detail?: string) => {
  const f = parseFailure(reason);
  return inLine({ ...f, detail: detail ?? f.detail });
};
/** A rejected call in one line. */
const thrown = (e: unknown) => {
  const { code, detail } = bridgeFailure(e);
  return code === 'not_implemented' ? i18next.t('character:packages.notSupported') : inLine(failed(code ?? '', detail ?? undefined));
};
const lostText = (names: string[], chains: number) =>
  names.map((name) => i18next.t('character:packages.sum.lost', { name })).join('') + (chains > 0 ? i18next.t('character:packages.sum.chains', { count: chains }) : '');
/** Brings the current character back onto the desktop when she was hidden. */
const showHer = (toast: Toast) => void getBridge().avatar.setVisible(true).catch(sceneFailed(i18next.t('character:name.show'), toast));
const openEngine = () => navigate({ page: 'settings', group: 'kernel' });

/** The first-run guide's window may only check and install packages; every other one inspects any file. */
async function inspect(request: InspectRequest | { step: 'inspect' }, files?: File[]): Promise<ImportInspection> {
  const { surface, character } = getBridge();
  if (surface !== 'onboarding') return character.import(request, files);
  const r = await character.importPackage({ step: 'check', folder: 'folder' in request && request.folder });
  return r.ok ? { ok: true, task: r.token, files: [], packages: r.candidates } : r;
}

const installPackages = (task: string, items: ImportPlan['items']): Promise<PackageInstallResult> => {
  const { surface, character } = getBridge();
  return surface === 'onboarding' ? character.importPackage({ step: 'install', token: task, items }) : character.import({ step: 'start', task, items });
};

const convert = (task: string, index: number, c: FileChoice): Promise<ModelImportResult> =>
  converting(task, () => getBridge().character.import({ step: 'start', task, index, as: 'model', name: c.name.trim(), base: c.base }));

/** Puts a new appearance on `character` while she is the current one: null once she wears it, else why she does not. */
const wear = async (id: string, character: string): Promise<string | null> => {
  try {
    if ((await getBridge().character.list()).find((c) => c.active)?.id !== character) return i18next.t('character:save.refused.character_changed');
    await getBridge().avatar.setAppearance(id);
    return null;
  } catch (e) {
    return hostText(e);
  }
};

export interface ImportOptions {
  /** The current character: motions and appearances go to her. */
  current?: Pick<CharacterProfile, 'id' | 'name'> | undefined;
  /** Switches to the character just made; without it the result has no such key. */
  onSwitch?: ((c: CharacterProfile) => void) | undefined;
  /** Asks before the page's unsaved edits go, then runs `go`, which leaves it. */
  leave?: ((go: () => void) => void) | undefined;
}

export interface PackageImport {
  /** Opens the panel; `folder` for a folder where it takes files or folders, not both. */
  start: (folder?: boolean) => void;
  /** Files dropped on the page. */
  drop: (files: File[]) => void;
  /** Files dropped on her, by the token of `?import=`. */
  take: (token: string) => void;
  /** Makes a character again from the source the library keeps of her model. */
  rebuild: (c: Rebuild) => void;
  /** The picker `start` opened, until it is back: the key that opened it shows it waits. */
  picking: 'files' | 'folder' | null;
  /** The window. */
  node: ReactNode;
}

/** The import flow; `onChanged` gets the ids of the characters installed, none when only her motions or appearances changed. */
export function usePackageImport(toast: Toast, onChanged: (installed: string[]) => void, { current, onSwitch, leave }: ImportOptions = {}): PackageImport {
  const [phase, setPhase] = useState<Phase | null>(null);
  // The latest read answers; a closed window's does not.
  const reads = useRef(0);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);
  // The run behind a hidden window tells its end in a toast.
  const shown = useRef(phase);
  shown.current = phase;
  // A run ends on the page as it is then.
  const page = useRef({ onChanged, current, onSwitch, leave });
  page.current = { onChanged, current, onSwitch, leave };
  // A drop's token is read once; an effect may run twice.
  const taken = useRef('');
  // The shell's picker can take seconds to show: its key waits meanwhile, and another press opens no second one. `picker`: its read.
  const [picking, setPicking] = useState<'files' | 'folder' | null>(null);
  const picker = useRef(0);

  const say = (reason: string) => toast(i18next.t('character:shared.importFailed', { reason }), { severity: 'danger', persistent: true });
  const close = () => {
    reads.current++;
    setPhase(null);
  };

  const read = (request: InspectRequest | { step: 'inspect' }, files?: File[], rebuild: Rebuild | null = null) => {
    if (importFlow.busy) return toast(i18next.t('character:heads.importing'), { severity: 'warning' });
    const pick = 'folder' in request;
    if (pick && picker.current !== 0) return;
    const n = ++reads.current;
    const mine = () => n === reads.current && live.current;
    let timer = 0;
    const wait = () => void (timer = window.setTimeout(() => mine() && setPhase({ at: 'reading' }), PATIENCE));
    const back = () => {
      if (picker.current !== n) return;
      picker.current = 0;
      setPicking(null);
    };
    const focused = () => {
      back();
      wait();
    };
    // The panel takes the focus while the user picks; the read starts when it comes back.
    if (pick) {
      picker.current = n;
      setPicking(request.folder ? 'folder' : 'files');
      window.addEventListener('focus', focused, { once: true });
    } else wait();
    const answered = () => {
      window.removeEventListener('focus', focused);
      window.clearTimeout(timer);
      back();
      return mine();
    };
    inspect(request, files).then(
      (r) => {
        if (!answered()) return;
        setPhase(null);
        if (r.ok) {
          if (r.packages.length + r.files.length === 0) return say(i18next.t('character:importer.none'));
          // The dance page has its own confirm.
          if (r.packages.length === 0 && r.files.every((f) => f.kind === 'dance') && getPlugins().dance) return openDance(r.task, r.files.map((f) => f.index));
          setPhase({ at: 'confirm', held: r, choices: firstChoices(r), rebuild, failure: null, reading: false });
        } else if (r.reason !== 'cancelled') say(inLine(failed(r.reason, r.detail)));
        else if ('folder' in request) toast(i18next.t('character:packages.canceled'));
      },
      (e: unknown) => {
        if (!answered()) return;
        setPhase(null);
        say(thrown(e));
      },
    );
  };
  const start = (folder = false) => read({ step: 'inspect', folder });

  /** Opens the dance page on the files `indices`, once the user lets the page's unsaved edits go. */
  const openDance = (task: string, indices: number[]) => {
    const n = reads.current;
    const go = async () => {
      const r = await getBridge().character.import({ step: 'start', task, indices, as: 'dance' });
      if (n !== reads.current || !live.current) return;
      if (r.ok) window.location.hash = `#${navRoute({ page: 'character', pane: 'mmd' })}&drop=${encodeURIComponent(r.drop)}`;
      else say(inLine(failed(r.reason, r.detail)));
    };
    const start = () => void go().catch((e: unknown) => say(thrown(e)));
    if (page.current.leave) page.current.leave(start);
    else start();
  };

  const pickMember = (task: string, index: number, member: string) => {
    const n = ++reads.current;
    // The rest of the window stays in use while the file is read: what is set there meanwhile holds.
    const update = (to: (now: Confirm) => Partial<Confirm>) => setPhase((now) => (now?.at === 'confirm' ? { ...now, ...to(now) } : now));
    update(() => ({ reading: true }));
    inspect({ step: 'inspect', task, index, member }).then(
      (r) => {
        if (n !== reads.current) return;
        if (!r.ok) return update(() => ({ reading: false, failure: failed(r.reason, r.detail) }));
        const file = r.files.find((f) => f.index === index);
        if (!file) return update(() => ({ reading: false, failure: failed('scan_gone') }));
        update(({ held, choices }) => {
          const { as } = choices.files[index]!;
          const choice = { ...firstChoice(file), ...([file.kind, ...file.also].includes(as) ? { as } : {}) };
          return { reading: false, failure: null, held: { ...held, files: held.files.map((f) => (f.index === index ? file : f)) },
            choices: { ...choices, files: { ...choices.files, [index]: choice } } };
        });
      },
      (e: unknown) => {
        if (n !== reads.current) return;
        update(() => ({ reading: false }));
        say(thrown(e));
      },
    );
  };

  /** Switches to her; null when she is the current one or no page is there to switch. */
  const switchTo = (made: Made) => {
    const { current: her, onSwitch: go } = page.current;
    return live.current && go && made.id !== her?.id ? () => go({ id: made.id, name: made.name, en: '', active: false }) : null;
  };
  /** Opens the AI engine's settings, once the user lets the page's unsaved edits go. */
  const toEngine = () => (live.current && page.current.leave ? page.current.leave(openEngine) : openEngine());
  /** Shows her in the window, or in a toast when it was closed; `desk`: the import left her the current one, on the desktop;
   *  `engine`: no model answers her chat yet. */
  const present = async (made: Made) => {
    // An unread roster or runtime only leaves the line out: the import itself is done.
    const [desk, engine] = await Promise.all([
      getBridge().character.list().then((all) => all.find((c) => c.active)?.id === made.id, () => false),
      // The first-run guide's own next step is the AI engine.
      // As the quick input: a route still probing may yet answer.
      getBridge().surface === 'onboarding' ? false : get<WireRuntimePublic>('/character/runtime').then(({ routes: { chat: r } }) => !r.ready && !!r.error && !r.error.endsWith('_pending'), () => false),
    ]);
    const to = desk ? null : switchTo(made);
    if (live.current && shown.current?.at === 'running') return setPhase({ at: 'made', made, desk, engine });
    // The toast may outlast the page and the character it was shown over.
    const press = () => (live.current ? switchTo(made)?.() : navigate({ page: 'character', pane: 'manage' }));
    const done = (desk ? i18next.t('character:importer.madeOnDesk', { made: madeText(made), ta: pronounOf(made.gender) }) : madeText(made)) + lostText(made.lost, made.chains);
    const text = engine ? i18next.t('character:importer.withNext', { made: done, next: i18next.t('character:importer.noEngine', { ta: pronounOf(made.gender) }) }) : done;
    // A toast holds one key: hers comes first.
    const action = desk ? { label: i18next.t('character:name.show'), onClick: () => showHer(toast) } : to ? { label: switchText(made), onClick: press } : engine ? { label: i18next.t('character:importer.openEngine'), onClick: toEngine } : null;
    toast(text, { severity: made.lost.length + made.chains > 0 ? 'warning' : 'success', persistent: true, ...(action ? { action } : {}) });
  };

  const run = async (confirm: Confirm, plan: ImportPlan) => {
    const { held, rebuild } = confirm;
    // The motions and appearances are hers, whoever is current by their turn.
    const her = page.current.current?.id ?? '';
    const chosen = held.packages.length + held.files.length, only = chosen === 1;
    const t: Tally = { installed: [], done: 0, skipped: chosen - plan.items.length - plan.files.length, failed: [], pending: [], notes: [], lost: [], chains: 0 };
    const join = i18next.t('character:outfitImport.warningJoin');
    const detail = (name: string, reason: string) => i18next.t('character:packages.sum.detail', { name, reason });
    const running = (name: string) => {
      const now = shown.current;
      // Hidden, it stays so.
      if (now !== null) setPhase((shown.current = { at: 'running', name, rebuild: rebuild !== null }));
    };
    let made: Made | null = null;
    /** Back to the confirm of the one file, saying why; false for one of several. */
    const back = (failure: ImportFailure) => {
      if (!only || shown.current?.at !== 'running') return false;
      setPhase({ ...confirm, failure });
      return true;
    };
    if (plan.items.length > 0) {
      const of = held.packages.find((c) => c.index === plan.items[0]!.index)!;
      const name = 'error' in of ? of.file : of.name;
      running(plan.items.length === 1 ? name : i18next.t('character:importer.kind.package'));
      const r = await installPackages(held.task, plan.items);
      if (!r.ok) {
        setPhase(null);
        return say(packageReason(r.reason, r.detail));
      }
      for (const x of r.results) {
        if (x.outcome === 'installed') {
          t.done++;
          if (x.id) t.installed.push(x.id);
        } else if (x.reason === CATALOG_SYNC_UNCONFIRMED) t.pending.push(detail(x.name, catalogSyncWarning()));
        // The skipped ones and those the check could not read are the plan's, counted above.
        else if (x.outcome === 'failed' && plan.items.some((i) => i.index === x.index)) t.failed.push(detail(x.name, packageReason(x.reason, x.detail)));
        t.lost.push(...(x.notCarriedOver ?? []));
        t.chains += x.chainEditsNotCarriedOver ?? 0;
      }
      if (t.done > 0 || t.pending.length > 0) page.current.onChanged([...t.installed]);
      if (only && t.done === 1 && !('error' in of)) made = { id: of.id, name: of.name, art: of.about?.head ?? undefined, gender: genderOf(of), rebuilt: false, lost: t.lost, chains: t.chains, leftOut: [] };
    }
    let dances = plan.files.filter((x) => x.choice.as === 'dance').map((x) => x.file.index);
    const files = plan.files.filter((x) => x.choice.as !== 'dance');
    for (const [at, { file, choice }] of files.entries()) {
      const index = file.index;
      const name = rebuild?.name ?? (choice.as === 'model' ? choice.name.trim() : file.file);
      running(name);
      if (choice.as === 'model') {
        const r = await convert(held.task, index, choice);
        if (r.ok) {
          t.done++;
          t.lost.push(...(r.notCarriedOver ?? []));
          t.chains += r.chainEditsNotCarriedOver ?? 0;
          page.current.onChanged([r.id]);
          const told = new Set([...(file.model?.leftOut ?? []), ...(file.model?.missingTextures ?? []).map((n) => `missing_texture:${n}`)]);
          made = { id: r.id, name: r.name, art: rebuild?.head ?? file.model?.info.thumbnail ?? undefined, rebuilt: rebuild !== null, lost: r.notCarriedOver ?? [],
            chains: r.chainEditsNotCarriedOver ?? 0, leftOut: r.leftOut.filter((code) => !told.has(code)) };
          // The list of several files names none of these.
          if (!only && r.leftOut.length > 0)
            t.notes.push(detail(name, i18next.t('character:save.backItem', { label: i18next.t('character:importer.fields.leftOut'), reason: leftOutGroups(r.leftOut).map((g) => g.what).join(join) })));
        } else if (r.reason === CATALOG_SYNC_UNCONFIRMED) {
          t.pending.push(detail(name, catalogSyncWarning()));
          page.current.onChanged([]);
        } else if (r.reason === 'cancelled') {
          if (only || t.done + t.failed.length + t.pending.length === 0) {
            setPhase(null);
            return toast(i18next.t('character:packages.canceled'));
          }
          // The files after it are not started.
          t.skipped += files.length - at + dances.length;
          dances = [];
          break;
        } else if (back(failed(r.reason, r.detail))) return;
        else t.failed.push(detail(name, inLine(failed(r.reason, r.detail))));
        continue;
      }
      if (choice.as === 'motion') {
        const r = await getBridge().character.import({ step: 'start', task: held.task, index, as: 'motion', character: her });
        if (r.ok) {
          t.done++;
          page.current.onChanged([]);
          const n = r.action.warnings.length;
          const words = { title: r.action.title, format: motionFormatLabel(r.action.format) };
          const noted = i18next.t('character:motionImport.doneWithNotes', { ...words, count: n });
          if (only) {
            setPhase(null);
            return toast(n ? noted : i18next.t('character:motionImport.done', words));
          }
          if (n > 0) t.notes.push(detail(name, noted));
        } else if (back(failed(r.reason, r.detail, 'motion'))) return;
        else t.failed.push(detail(name, inLine(failed(r.reason, r.detail, 'motion'))));
        continue;
      }
      const r = await getBridge().character.import({ step: 'start', task: held.task, index, as: 'outfit', character: her });
      if (r.ok) {
        t.done++;
        const reason = await wear(r.appearance.id, her);
        const off = reason && i18next.t('character:scene.failed', { what: i18next.t('character:operator.wear'), reason });
        page.current.onChanged([]);
        const n = r.warnings.length, words = r.warnings.slice(0, 2).map(outfitImportWarning).join(join);
        if (only) {
          setPhase(null);
          if (n === 0) toast(i18next.t('character:outfitImport.done', { name: r.appearance.name }));
          else {
            toast(i18next.t('character:outfitImport.doneWarned', { name: r.appearance.name, count: n, words }), { severity: 'warning' });
          }
          return off ? toast(off, { severity: 'warning', persistent: true }) : undefined;
        }
        if (n > 0) t.notes.push(detail(name, i18next.t('character:outfitImport.doneWarned', { name: r.appearance.name, count: n, words })));
        if (off) t.notes.push(detail(name, off));
      } else if (back(failed(r.reason, 'detail' in r ? r.detail : undefined, 'outfit'))) return;
      else t.failed.push(detail(name, inLine(failed(r.reason, 'detail' in r ? r.detail : undefined, 'outfit'))));
    }
    // The user is on another page by now: it stays.
    if (!live.current) {
      t.skipped += dances.length;
      dances = [];
    }
    if (only && made) return present(made);
    setPhase(null);
    if (t.done + t.failed.length + t.pending.length > 0) {
      const sum = i18next.t('character:packages.sum.text', {
        installed: t.done,
        skipped: t.skipped,
        failed: t.failed.length,
        pending: t.pending.length > 0 ? i18next.t('character:packages.sum.pending', { count: t.pending.length }) : '',
        details: [...t.failed, ...t.pending, ...t.notes].join(''),
        lost: lostText(t.lost, t.chains),
      });
      if (t.failed.length > 0) toast(sum, { severity: 'danger', persistent: true });
      else if (t.pending.length + t.notes.length + t.lost.length + t.chains > 0) toast(sum, { severity: 'warning', persistent: true });
      else toast(sum);
    }
    if (dances.length > 0) openDance(held.task, dances);
  };

  const confirm = phase?.at === 'confirm' ? phase : null;
  let node: ReactNode = null;
  if (confirm)
    node = (
      <ImportWindow
        key={confirm.held.task}
        held={confirm.held}
        choices={confirm.choices}
        onChoices={(choices) => setPhase({ ...confirm, choices })}
        failure={confirm.failure}
        reading={confirm.reading}
        who={current?.name ?? null}
        rebuild={confirm.rebuild?.name ?? null}
        onMember={(index, member) => pickMember(confirm.held.task, index, member)}
        onStart={(plan) => {
          importFlow.busy = true;
          void run(confirm, plan)
            .catch((e: unknown) => {
              setPhase(null);
              say(thrown(e));
            })
            .finally(() => (importFlow.busy = false));
        }}
        onCancel={close}
        onPick={() => start()}
      />
    );
  else if (phase?.at === 'reading') node = <ReadingWindow onClose={close} />;
  else if (phase?.at === 'running') node = <RunningWindow name={phase.name} rebuild={phase.rebuild} onHide={() => setPhase(null)} />;
  else if (phase?.at === 'made') {
    const { made, desk, engine } = phase;
    const to = desk ? null : switchTo(made);
    node = <MadeWindow made={made} onClose={() => setPhase(null)} onSwitch={to && (() => (setPhase(null), to()))} onShow={desk ? () => showHer(toast) : null} onEngine={engine ? () => (setPhase(null), toEngine()) : null} />;
  }
  return {
    start,
    drop: (files) => read({ step: 'inspect' }, files),
    take: (token) => {
      if (taken.current === token) return;
      taken.current = token;
      read({ step: 'inspect', drop: token });
    },
    rebuild: (c) => read({ step: 'inspect', rebuild: c.id }, undefined, c),
    picking,
    node,
  };
}
