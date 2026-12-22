// 「导入…」: one flow for any file, from the panel, a drop or an installed character's kept source: read, confirm (ImportWindow.tsx),
// run, then the character it made.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { getBridge } from '../../bridge';
import type { ImportInspection, InspectRequest, ModelImportResult, PackageInstallResult } from '../../bridge/character';
import type { CharacterProfile } from '../../domain';
import { bridgeFailure, CATALOG_SYNC_UNCONFIRMED, catalogSyncWarning, parseFailure } from '../../domain/errorText';
import { useConversion } from '../../features/character/conversion';
import { motionFormatLabel } from '../../features/character/labels';
import type { Toast } from '../../shell/feedback';
import { navRoute } from '../../shell/nav';
import i18next from '../../i18n';
import { firstChoice, firstChoices, genderOf, ImportWindow, type Choices, type FileChoice, type Held, type ImportPlan, type Made, MadeWindow, madeText, ReadingWindow, RunningWindow, switchText } from './ImportWindow';
import { importReason } from './importText';
import { outfitImportWarning } from './labels';

type Failed = { code: string; detail?: string };
type Rebuild = Pick<CharacterProfile, 'id' | 'name' | 'head'>;
type Phase =
  | { at: 'reading' }
  | { at: 'confirm'; held: Held; choices: Choices; rebuild: Rebuild | null; failure: Failed | null; reading: boolean }
  | { at: 'running'; name: string; rebuild: boolean }
  | { at: 'made'; made: Made };

/** What the import ended with, for one line of the summary. */
interface Tally { installed: string[]; done: number; skipped: number; failed: string[]; pending: string[]; lost: string[] }

/** How long a read runs before its window shows. */
const PATIENCE = 300;

const failed = (reason: string, detail?: string): Failed => ({ ...(detail ? { detail } : {}), code: reason });
/** A `<code>: <detail>` reason of the package installs; a sentence is all detail. */
const packageReason = (reason: string | undefined) => importReason(parseFailure(reason)).text;
/** A rejected call in one line. */
const thrown = (e: unknown) => {
  const { code, detail } = bridgeFailure(e);
  return code === 'not_implemented' ? i18next.t('character:packages.notSupported') : importReason({ code: code ?? '', detail: detail ?? undefined }).text;
};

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

/** A model's conversion: 取消导入 reaches it by its task until it ends. */
const convert = (task: string, index: number, c: FileChoice): Promise<ModelImportResult> => {
  useConversion.setState({ task, stopping: false });
  return getBridge().character.import({ step: 'start', task, index, as: 'model', name: c.name.trim(), base: c.base }).finally(() => useConversion.setState({ task: null, stopping: false }));
};

export interface ImportOptions {
  /** The current character: motions and appearances go to her. */
  current?: Pick<CharacterProfile, 'id' | 'name'> | undefined;
  /** Switches to the character just made; without it the result has no such key. */
  onSwitch?: ((c: CharacterProfile) => void) | undefined;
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
  /** The window. */
  node: ReactNode;
}

/** The import flow; `onChanged` gets the ids of the characters installed, none when only her motions or appearances changed. */
export function usePackageImport(toast: Toast, onChanged: (installed: string[]) => void, { current, onSwitch }: ImportOptions = {}): PackageImport {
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
  const busy = useRef(false);
  // A run ends on the page as it is then.
  const page = useRef({ onChanged, current, onSwitch });
  page.current = { onChanged, current, onSwitch };

  const say = (reason: string) => toast(i18next.t('character:shared.importFailed', { reason }), { severity: 'danger', persistent: true });
  const close = () => {
    reads.current++;
    setPhase(null);
  };

  const read = (request: InspectRequest | { step: 'inspect' }, files?: File[], rebuild: Rebuild | null = null) => {
    if (busy.current) return toast(i18next.t('character:heads.importing'), { severity: 'warning' });
    const n = ++reads.current;
    const mine = () => n === reads.current && live.current;
    let timer = 0;
    const wait = () => void (timer = window.setTimeout(() => mine() && setPhase({ at: 'reading' }), PATIENCE));
    // The panel takes the focus while the user picks; the read starts when it comes back.
    if ('folder' in request) window.addEventListener('focus', wait, { once: true });
    else wait();
    const answered = () => {
      window.removeEventListener('focus', wait);
      window.clearTimeout(timer);
      return mine();
    };
    inspect(request, files).then(
      (r) => {
        if (!answered()) return;
        setPhase(null);
        if (r.ok) {
          const [only] = r.files;
          // The dance page has its own confirm.
          if (r.packages.length === 0 && r.files.length > 0 && r.files.every((f) => f.kind === 'dance')) return void openDance(r.task, only!.index);
          setPhase({ at: 'confirm', held: r, choices: firstChoices(r), rebuild, failure: null, reading: false });
        } else if (r.reason !== 'cancelled') say(importReason(failed(r.reason, 'detail' in r ? r.detail : undefined)).text);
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

  const openDance = async (task: string, index: number) => {
    const r = await getBridge().character.import({ step: 'start', task, index, as: 'dance' });
    if (r.ok) window.location.hash = `#${navRoute({ page: 'character', pane: 'mmd' })}&drop=${encodeURIComponent(r.drop)}`;
    else say(importReason(failed(r.reason, r.detail)).text);
  };

  const pickMember = (index: number, member: string) => {
    const was = shown.current;
    if (was?.at !== 'confirm') return;
    const n = ++reads.current;
    setPhase({ ...was, reading: true });
    inspect({ step: 'inspect', task: was.held.task, index, member }).then(
      (r) => {
        if (n !== reads.current) return;
        if (!r.ok) return setPhase({ ...was, failure: failed(r.reason, r.detail) });
        const file = r.files.find((f) => f.index === index)!;
        const as = was.choices.files[index]!.as;
        const choice = { ...firstChoice(file), ...(as !== null && as !== 'model' ? { as } : {}) };
        setPhase({ ...was, held: r, choices: { ...was.choices, files: { ...was.choices.files, [index]: choice } }, failure: null });
      },
      (e: unknown) => {
        if (n !== reads.current) return;
        setPhase(was);
        say(thrown(e));
      },
    );
  };

  /** Switches to her; null when she is the current one or no page is there to switch. */
  const switchTo = (made: Made) => {
    const { current: her, onSwitch: go } = page.current;
    return live.current && go && made.id !== her?.id ? () => go({ id: made.id, name: made.name, en: '', active: false }) : null;
  };
  /** Shows her in the window, or in a toast when it was closed. */
  const present = (made: Made) => {
    const to = switchTo(made);
    if (live.current && shown.current?.at === 'running') return setPhase({ at: 'made', made });
    toast(madeText(made), { severity: made.lost.length > 0 ? 'warning' : 'success', persistent: true, ...(to ? { action: { label: switchText(made), onClick: to } } : {}) });
  };

  const run = async (confirm: Extract<Phase, { at: 'confirm' }>, plan: ImportPlan) => {
    const { held, rebuild } = confirm;
    const only = plan.items.length + plan.files.length === 1;
    const t: Tally = { installed: [], done: 0, skipped: held.packages.length + held.files.length - plan.items.length - plan.files.length, failed: [], pending: [], lost: [] };
    const detail = (name: string, reason: string) => i18next.t('character:packages.sum.detail', { name, reason });
    const running = (name: string) => {
      const now = shown.current;
      // Hidden, it stays so.
      if (now !== null) setPhase((shown.current = { at: 'running', name, rebuild: rebuild !== null }));
    };
    let made: Made | null = null;
    /** Back to the confirm of the one file, saying why; false for one of several. */
    const back = (failure: Failed) => {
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
        return say(packageReason(r.reason));
      }
      for (const x of r.results) {
        if (x.outcome === 'installed') {
          t.done++;
          if (x.id) t.installed.push(x.id);
        } else if (x.reason === CATALOG_SYNC_UNCONFIRMED) t.pending.push(detail(x.name, catalogSyncWarning()));
        // The skipped ones and those the check could not read are the plan's, counted above.
        else if (x.outcome === 'failed' && plan.items.some((i) => i.index === x.index)) t.failed.push(detail(x.name, packageReason(x.reason)));
        t.lost.push(...(x.notCarriedOver ?? []));
      }
      if (t.done > 0 || t.pending.length > 0) page.current.onChanged([...t.installed]);
      if (only && t.done === 1 && !('error' in of)) made = { id: of.id, name: of.name, art: of.about?.head ?? undefined, gender: genderOf(of), rebuilt: false, lost: t.lost };
    }
    let dance: number | null = null;
    for (const { file, choice } of plan.files) {
      const index = file.index;
      if (choice.as === 'dance') {
        dance = index;
        continue;
      }
      const name = rebuild?.name ?? (choice.as === 'model' ? choice.name.trim() : file.file);
      running(name);
      if (choice.as === 'model') {
        const r = await convert(held.task, index, choice);
        if (r.ok) {
          t.done++;
          t.installed.push(r.id);
          t.lost.push(...(r.notCarriedOver ?? []));
          page.current.onChanged([r.id]);
          made = { id: r.id, name: r.name, art: rebuild?.head ?? file.model?.info.thumbnail ?? undefined, rebuilt: rebuild !== null, lost: r.notCarriedOver ?? [] };
        } else if (r.reason === 'cancelled') {
          if (only || t.done + t.failed.length + t.pending.length === 0) {
            setPhase(null);
            return toast(i18next.t('character:packages.canceled'));
          }
          // The files after it are not started.
          t.skipped += plan.files.length - plan.files.findIndex((x) => x.file === file);
          dance = null;
          break;
        } else if (back(failed(r.reason, r.detail))) return;
        else t.failed.push(detail(name, importReason(failed(r.reason, r.detail)).text));
        continue;
      }
      if (choice.as === 'motion') {
        const r = await getBridge().character.import({ step: 'start', task: held.task, index, as: 'motion' });
        if (r.ok) {
          t.done++;
          page.current.onChanged([]);
          if (only) {
            setPhase(null);
            const n = r.action.warnings.length;
            const words = { title: r.action.title, format: motionFormatLabel(r.action.format) };
            return toast(n ? i18next.t('character:motionImport.doneWithNotes', { ...words, count: n }) : i18next.t('character:motionImport.done', words));
          }
        } else if (back(failed(r.reason, r.detail))) return;
        else t.failed.push(detail(name, importReason(failed(r.reason, r.detail)).text));
        continue;
      }
      const r = await getBridge().character.import({ step: 'start', task: held.task, index, as: 'outfit' });
      if (r.ok) {
        t.done++;
        // She puts a new appearance on at once.
        await getBridge().avatar.setAppearance(r.appearance.id).catch(() => {});
        page.current.onChanged([]);
        if (only) {
          setPhase(null);
          const n = r.warnings.length;
          if (n === 0) return toast(i18next.t('character:outfitImport.done', { name: r.appearance.name }));
          const words = r.warnings.slice(0, 2).map(outfitImportWarning).join(i18next.t('character:outfitImport.warningJoin'));
          return toast(i18next.t('character:outfitImport.doneWarned', { name: r.appearance.name, count: n, words }), { severity: 'warning' });
        }
      } else if (back(failed(r.reason, 'detail' in r ? r.detail : undefined))) return;
      else t.failed.push(detail(name, importReason(failed(r.reason, 'detail' in r ? r.detail : undefined)).text));
    }
    if (only && made) return present(made);
    setPhase(null);
    if (t.done + t.failed.length + t.pending.length > 0) {
      const sum = i18next.t('character:packages.sum.text', {
        installed: t.done,
        skipped: t.skipped,
        failed: t.failed.length,
        pending: t.pending.length > 0 ? i18next.t('character:packages.sum.pending', { count: t.pending.length }) : '',
        details: [...t.failed, ...t.pending].join(''),
        lost: t.lost.map((name) => i18next.t('character:packages.sum.lost', { name })).join(''),
      });
      if (t.failed.length > 0) toast(sum, { severity: 'danger', persistent: true });
      else if (t.pending.length + t.lost.length > 0) toast(sum, { severity: 'warning', persistent: true });
      else toast(sum);
    }
    if (dance !== null) await openDance(held.task, dance);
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
        onMember={pickMember}
        onStart={(plan) => {
          busy.current = true;
          void run(confirm, plan)
            .catch((e: unknown) => {
              setPhase(null);
              say(thrown(e));
            })
            .finally(() => (busy.current = false));
        }}
        onCancel={close}
        onPick={() => start()}
      />
    );
  else if (phase?.at === 'reading') node = <ReadingWindow onClose={close} />;
  else if (phase?.at === 'running') node = <RunningWindow name={phase.name} rebuild={phase.rebuild} onHide={() => setPhase(null)} />;
  else if (phase?.at === 'made') {
    const { made } = phase;
    const to = switchTo(made);
    node = <MadeWindow made={made} onClose={() => setPhase(null)} onSwitch={to && (() => (setPhase(null), to()))} />;
  }
  return {
    start,
    drop: (files) => read({ step: 'inspect' }, files),
    take: (token) => read({ step: 'inspect', drop: token }),
    rebuild: (c) => read({ step: 'inspect', rebuild: c.id }, undefined, c),
    node,
  };
}
