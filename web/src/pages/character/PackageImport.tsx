import { useEffect, useRef, useState, type ReactNode } from 'react';
import { getBridge } from '../../bridge';
import { get } from '../../bridge/agentd';
import type { HeldFile, HeldKind, InspectRequest, ModelImportResult } from '../../bridge/character';
import { renderedCharacter } from '../../data/runtimeSnapshot';
import type { CharacterProfile, WireRuntimePublic } from '../../domain';
import { bridgeFailure, parseFailure, shellReason } from '../../domain/errorText';
import { converting, importFlow } from '../../features/character/conversion';
import type { Toast } from '../../shell/feedback';
import { navigate, navRoute } from '../../shell/nav';
import { getPlugins } from '../../shell/plugins';
import i18next, { pronounOf } from '../../i18n';
import { firstChoice, firstChoices, genderOf, ImportWindow, inGuide, type Choices, type FileChoice, type Held, type ImportPlan, type Made, MadeWindow, madeText, type Readable, ReadingWindow, RunningWindow, switchText, withChoice, withFolder } from './ImportWindow';
import { importReason, leftOutGroups, type ImportFailure } from './importText';
import { motionDone, outfitDone } from './labels';
import { showHer } from './operatorScene';
import type { NewOutfit } from './useOutfitImport';

/** `look`: a model someone wears as a look, no character. */
export type Rebuild = Pick<CharacterProfile, 'id' | 'name' | 'head'> & { look?: boolean };
/** One thing to make again as it was imported: a model of the user's, or with `appearance` that outfit of `character`. */
export interface Again { character: string; appearance?: string; name: string; look?: boolean }
interface Confirm { at: 'confirm'; held: Held; choices: Choices; rebuild: Rebuild | null; failure: ImportFailure | null; reading: boolean }
type Desk = 'current' | 'hidden' | 'visible' | null;
type Phase =
  | { at: 'reading' }
  | Confirm
  | { at: 'running'; name: string; rebuild: boolean; nth?: readonly [number, number] }
  | { at: 'made'; made: Made; desk: Desk; engine: boolean };

interface Tally { installed: string[]; done: number; skipped: number; failed: string[]; notes: string[]; lost: string[]; gone: string[] }

const PATIENCE = 300;

const failed = (reason: string, detail?: string, as?: HeldKind): ImportFailure => ({ code: reason, detail, as });
const inLine = (f: ImportFailure) => {
  const { text, raw } = importReason(f);
  return raw ? i18next.t('character:save.backItem', { label: text, reason: raw }) : text;
};
/** A reason of the package installs: a code with its `detail`, `<code>: <detail>`, or a sentence, which is all detail. */
const packageReason = (reason: string | undefined, detail?: string) => {
  const f = parseFailure(reason);
  return inLine({ ...f, detail: detail ?? f.detail });
};
const thrown = (e: unknown) => {
  const { code, detail } = bridgeFailure(e);
  return inLine(failed(code ?? '', detail ?? undefined));
};
const lostText = ({ lost, gone }: Pick<Made, 'lost' | 'gone'>) =>
  lost.map((name) => i18next.t('character:packages.sum.lost', { name })).join('') +
  gone.map((name) => i18next.t('character:packages.sum.gone', { name })).join('');
const importedDesk = async (id: string): Promise<Desk> => {
  const { app, character } = getBridge();
  const s = await app.runtime();
  if (s.character.current !== id) return null;
  if (!s.visibility.hidden) return renderedCharacter(s) === id ? 'visible' : 'current';
  // Hiding stops the renderer, so only the newly installed package can tell whether it can be shown.
  const canShow = (await character.list()).some((c) => c.active && c.id === id && c.renderEnabled !== false);
  return canShow ? 'hidden' : 'current';
};
const openEngine = () => navigate({ page: 'settings', group: 'kernel' });

const copied = (c: FileChoice, model: HeldFile['model']) => {
  const more = {
    ...(c.materials ? { materials: true } : {}), ...(model?.body.physics ? { physics: c.physics } : {}),
    ...(model?.body.garments && c.garments !== (model.garments ?? false) ? { garments: c.garments } : {}),
  };
  if (c.look) return { look: true, ...more };
  const copy = (['persona', 'voice'] as const).filter((part) => c[part]);
  return { ...(copy.length > 0 ? { copy } : {}), ...more };
};
const convert = (task: string, { index, model }: HeldFile, c: FileChoice): Promise<ModelImportResult> =>
  converting(task, () => getBridge().character.import({ step: 'start', task, index, as: 'model', name: c.name.trim(), base: c.base, ...copied(c, model) }));

/** Puts a new appearance on `character` while she is the current one: null once she wears it, else why she does not. */
const wear = async (id: string, character: string): Promise<string | null> => {
  try {
    if ((await getBridge().character.list()).find((c) => c.active)?.id !== character) return i18next.t('character:save.refused.character_changed');
    await getBridge().avatar.setAppearance(id);
    return null;
  } catch (e) {
    return shellReason(e);
  }
};

export interface ImportOptions {
  current?: Pick<CharacterProfile, 'id' | 'name'> | undefined;
  onSwitch?: ((c: CharacterProfile) => void) | undefined;
  /** Gets an appearance imported alone, once she wears it and while the window is still open. */
  onOutfit?: ((o: NewOutfit) => void) | undefined;
}

export interface PackageImport {
  /** Opens the panel; `folder` for a folder where it takes files or folders, not both; `look`: a model is to be a look at first. */
  start: (folder?: boolean, look?: boolean) => void;
  drop: (files: File[], look?: boolean) => void;
  take: (token: string) => void;
  rebuild: (c: Rebuild) => void;
  rebuildAll: (list: Again[]) => void;
  picking: 'files' | 'folder' | null;
  node: ReactNode;
}

/** The import flow; `onChanged` gets the ids of the characters installed, none when only her motions or appearances changed. */
export function usePackageImport(toast: Toast, onChanged: (installed: string[]) => void, { current, onSwitch, onOutfit }: ImportOptions = {}): PackageImport {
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
  const page = useRef({ onChanged, current, onSwitch, onOutfit });
  page.current = { onChanged, current, onSwitch, onOutfit };
  // A drop's token is read once; an effect may run twice.
  const taken = useRef('');
  // The shell's picker can take seconds to show: its key waits meanwhile, and another press opens no second one. `picker`: its read.
  const [picking, setPicking] = useState<'files' | 'folder' | null>(null);
  const picker = useRef(0);

  const say = (reason: string) => toast(i18next.t('character:shared.importFailed', { reason }), { severity: 'danger' });
  const close = () => {
    reads.current++;
    setPhase(null);
  };

  const read = (request: InspectRequest | { step: 'inspect' }, files?: File[], { rebuild = null, look = false }: { rebuild?: Rebuild; look?: boolean } | { rebuild?: null; look?: boolean } = {}) => {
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
    if (pick) {
      picker.current = n;
      setPicking(request.folder ? 'folder' : 'files');
    } else wait();
    const answered = () => {
      window.clearTimeout(timer);
      back();
      return mine();
    };
    getBridge().character.import(request, files).then(
      (r) => {
        if (!answered()) return;
        if ('drop' in r) return read({ step: 'inspect', drop: r.drop }, undefined, { look });
        setPhase(null);
        if (r.ok) {
          if (r.packages.length + r.files.length === 0) return say(i18next.t('character:importer.none'));
          if (!inGuide() && r.packages.length === 0 && r.files.every((f) => f.kind === 'dance' && f.also.length === 0) && getPlugins().dance) return openDance(r.task, r.files.map((f) => f.index));
          setPhase({ at: 'confirm', held: r, choices: firstChoices(r, rebuild ? rebuild.look === true : look), rebuild, failure: null, reading: false });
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
  const start = (folder = false, look = false) => read({ step: 'inspect', folder }, undefined, { look });

  const openDance = (task: string, indices: number[]) => {
    const n = reads.current;
    const go = async () => {
      const r = await getBridge().character.import({ step: 'start', task, indices, as: 'dance' });
      if (n !== reads.current || !live.current) return;
      if (r.ok) window.location.hash = `#${navRoute({ page: 'character', pane: 'mmd' })}&drop=${encodeURIComponent(r.drop)}`;
      else say(inLine(failed(r.reason, r.detail)));
    };
    void go().catch((e: unknown) => say(thrown(e)));
  };

  const pickMember = (task: string, index: number, member: string) => {
    const n = ++reads.current;
    // The rest of the window stays in use while the file is read: what is set there meanwhile holds.
    const update = (to: (now: Confirm) => Partial<Confirm>) => setPhase((now) => (now?.at === 'confirm' ? { ...now, ...to(now) } : now));
    update(() => ({ reading: true }));
    getBridge().character.import({ step: 'inspect', task, index, member }).then(
      (r) => {
        if (n !== reads.current) return;
        if (!r.ok) return update(() => ({ reading: false, failure: failed(r.reason, r.detail) }));
        const file = r.files.find((f) => f.index === index);
        if (!file) return update(() => ({ reading: false, failure: failed('scan_gone') }));
        update(({ held, choices }) => {
          const { as, look, persona, voice, bgm } = choices.files[index]!;
          const first = firstChoice(file, look), from = file.model?.bases?.find((b) => b.id === first.base);
          const choice = { ...first, persona: persona && from !== undefined, voice: voice && from?.voice === true, bgm, ...([file.kind, ...file.also].includes(as) ? { as } : {}) };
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

  const chooseMusic = (task: string, index: number) =>
    void getBridge().character.import({ step: 'music', task, index }).then(
      (r) => {
        if (r.ok) setPhase((now) => (now?.at === 'confirm' && now.held.task === task ? { ...now, choices: withChoice(now.choices, index, { bgm: r.bgm }) } : now));
        else if (r.reason !== 'cancelled') say(inLine(failed(r.reason, r.detail)));
      },
      (e: unknown) => say(thrown(e)),
    );

  const chooseFolder = (c: Readable, outfit: string) => {
    const n = ++reads.current;
    const update = (to: (now: Confirm) => Partial<Confirm>) => setPhase((now) => (n === reads.current && now?.at === 'confirm' ? { ...now, reading: false, ...to(now) } : now));
    update(() => ({ reading: true, failure: null }));
    getBridge().character.outfitFolder(c.id, outfit).then(
      (r) => update(({ held, choices }) => (r.ok ? withFolder(held, choices, c.index, outfit) : {})),
      (e: unknown) => {
        const { code, detail } = bridgeFailure(e);
        update(() => ({ failure: failed(code ?? '', detail ?? undefined, 'outfit') }));
      },
    );
  };

  /** Switches to her; null when she is the current one or no page is there to switch. */
  const switchTo = (made: Made) => {
    const { current: her, onSwitch: go } = page.current;
    return live.current && go && made.id !== her?.id ? () => go({ id: made.id, name: made.name, en: '', active: false }) : null;
  };
  const present = async (made: Made) => {
    // An unread runtime only leaves the line out: the import itself is done.
    // The first-run guide shows who is on the desktop on its own page, and its next step is the AI engine.
    const [desk, engine] = inGuide() ? [null, false] : await Promise.all([
      importedDesk(made.id).catch(() => null),
      // As the quick input: a route still probing may yet answer.
      get<WireRuntimePublic>('/character/runtime').then(({ routes: { chat: r } }) => !r.ready && !!r.error && !r.error.endsWith('_pending'), () => false),
    ]);
    const to = desk ? null : switchTo(made);
    if (live.current && shown.current?.at === 'running') return setPhase({ at: 'made', made, desk, engine });
    // The toast may outlast the page and the character it was shown over.
    const press = () => (live.current ? switchTo(made)?.() : navigate({ page: 'character', pane: 'manage' }));
    const done = (desk === 'visible' ? i18next.t('character:importer.madeOnDesk', { made: madeText(made), ta: pronounOf(made.gender) }) : madeText(made)) + lostText(made);
    const text = engine ? i18next.t('character:importer.withNext', { made: done, next: i18next.t('character:importer.noEngine', { ta: pronounOf(made.gender) }) }) : done;
    const action = desk === 'hidden' ? { label: i18next.t('character:name.show'), onClick: () => showHer(toast) } : to ? { label: switchText(made), onClick: press } : engine ? { label: i18next.t('character:importer.openEngine'), onClick: openEngine } : undefined;
    toast(text, { severity: made.lost.length + made.gone.length > 0 ? 'warning' : 'success', action });
  };

  const run = async (confirm: Confirm, plan: ImportPlan) => {
    const { held, rebuild } = confirm;
    // The motions and appearances are hers, whoever is current by their turn.
    const her = page.current.current?.id ?? '';
    const chosen = held.packages.length + held.files.length, only = chosen === 1;
    const t: Tally = { installed: [], done: 0, skipped: chosen - plan.items.length - plan.files.length, failed: [], notes: [], lost: [], gone: [] };
    const join = i18next.t('character:outfitImport.warningJoin');
    const detail = (name: string, reason: string) => i18next.t('character:packages.sum.detail', { name, reason });
    const running = (name: string) => {
      const now = shown.current;
      if (now !== null) setPhase((shown.current = { at: 'running', name, rebuild: rebuild !== null }));
    };
    let made: Made | null = null;
    /** Goes back to the confirm of the one file, saying why, and is true; for one of several counts the failure. */
    const refused = (name: string, failure: ImportFailure) => {
      const back = only && shown.current?.at === 'running';
      if (back) setPhase({ ...confirm, failure });
      else t.failed.push(detail(name, inLine(failure)));
      return back;
    };
    if (plan.items.length > 0) {
      const of = held.packages.find((c) => c.index === plan.items[0]!.index)!;
      const name = 'error' in of ? of.file : of.name;
      running(plan.items.length === 1 ? name : i18next.t('character:importer.kind.package'));
      const r = await getBridge().character.import({ step: 'start', task: held.task, items: plan.items });
      if (!r.ok) {
        setPhase(null);
        return say(packageReason(r.reason, r.detail));
      }
      for (const x of r.results) {
        if (x.outcome === 'installed') {
          t.done++;
          if (x.id) t.installed.push(x.id);
        }
        // The skipped ones and those the check could not read are the plan's, counted above.
        else if (x.outcome === 'failed' && plan.items.some((i) => i.index === x.index)) t.failed.push(detail(x.name, packageReason(x.reason, x.detail)));
        t.lost.push(...(x.notCarriedOver ?? []));
        t.gone.push(...(x.notKept ?? []));
      }
      if (t.done > 0) page.current.onChanged(t.installed);
      if (only && t.done === 1 && !('error' in of)) made = { id: of.id, name: of.name, art: of.about?.head ?? undefined, gender: genderOf(of), rebuilt: false, lost: t.lost, gone: t.gone, leftOut: [] };
    }
    /** After a cancel, `left` things more of the plan stay undone; true when nothing is done and the window goes. */
    const stopped = (left: number) => {
      if (t.done + t.failed.length === 0) {
        setPhase(null);
        toast(i18next.t('character:packages.canceled'));
        return true;
      }
      t.skipped += left + dances.length;
      dances = [];
      return false;
    };
    let dances = plan.files.filter((x) => x.choice.as === 'dance').map((x) => x.file.index);
    const files = plan.files.filter((x) => x.choice.as !== 'dance');
    for (const [at, { file, choice }] of files.entries()) {
      const index = file.index;
      const name = rebuild?.name ?? (choice.as === 'model' ? choice.name.trim() : file.file);
      running(name);
      if (choice.as === 'model') {
        const r = await convert(held.task, file, choice);
        if (r.ok) {
          t.done++;
          t.lost.push(...(r.notCarriedOver ?? []));
          t.gone.push(...(r.notKept ?? []));
          const off = choice.look && rebuild === null && choice.base === her ? await wear(r.id, her) : null;
          page.current.onChanged(choice.look ? [] : [r.id]);
          const told = new Set([...(file.model?.leftOut ?? []), ...(file.model?.missingTextures ?? []).map((n) => `missing_texture:${n}`)]);
          if (choice.look) {
            const notes = r.leftOut.filter((code) => !told.has(code));
            const owner = file.model?.bases?.find((b) => b.id === choice.base)?.name ?? '';
            const said = rebuild ? i18next.t('character:importer.rebuilt', { name: r.name }) : choice.base === her ? outfitDone(r.name, []) : i18next.t('character:importer.lookOf', { name: r.name, who: owner });
            const more = [
              ...(notes.length > 0 ? [detail(r.name, i18next.t('character:save.backItem', { label: i18next.t('character:importer.fields.leftOut'), reason: leftOutGroups(notes).map((g) => g.what).join(join) }))] : []),
              ...(off ? [detail(r.name, i18next.t('character:scene.failed', { what: i18next.t('character:operator.wear'), reason: off }))] : []),
            ];
            if (!only) {
              t.notes.push(...more);
              continue;
            }
            if (rebuild === null && choice.base === her && !off && live.current && shown.current?.at === 'running') page.current.onOutfit?.({ id: r.id, name: r.name, warnings: [], character: her });
            setPhase(null);
            toast(said);
            return more.length > 0 ? toast(more.join(''), { severity: 'warning' }) : undefined;
          }
          made = { id: r.id, name: r.name, art: rebuild?.head ?? file.model?.info.thumbnail ?? undefined, rebuilt: rebuild !== null, lost: r.notCarriedOver ?? [], gone: r.notKept ?? [],
            leftOut: r.leftOut.filter((code) => !told.has(code)) };
          if (!only && r.leftOut.length > 0)
            t.notes.push(detail(name, i18next.t('character:save.backItem', { label: i18next.t('character:importer.fields.leftOut'), reason: leftOutGroups(r.leftOut).map((g) => g.what).join(join) })));
        } else if (r.reason === 'cancelled') {
          if (stopped(files.length - at)) return;
          break;
        } else if (refused(name, failed(r.reason, r.detail))) return;
        continue;
      }
      if (choice.as === 'motion') {
        const r = await converting(held.task, () => getBridge().character.import({ step: 'start', task: held.task, index, as: 'motion', character: her, music: choice.bgm !== null, ...(file.takes && { takes: choice.takes }) }));
        if (r.ok) {
          const left = (file.takes ? choice.takes.length : 1) - r.actions.length - r.failed.length;
          t.done += r.actions.length;
          t.failed.push(...r.failed.map((x) => detail(x.title, inLine(failed(x.reason, x.detail, 'motion')))));
          page.current.onChanged([]);
          if (only && left === 0 && r.actions.length + r.failed.length === 1) {
            setPhase(null);
            return toast(motionDone(r.actions[0]!));
          }
          for (const action of r.actions) if (action.warnings.length > 0) t.notes.push(detail(action.title, motionDone(action)));
          if (left > 0) {
            stopped(left + files.length - at - 1);
            break;
          }
        } else if (r.reason === 'cancelled') {
          if (stopped(files.length - at)) return;
          break;
        } else if (refused(name, failed(r.reason, r.detail, 'motion'))) return;
        continue;
      }
      const r = await getBridge().character.import({ step: 'start', task: held.task, index, as: 'outfit', character: her });
      if (r.ok) {
        t.done++;
        const reason = await wear(r.appearance.id, her);
        const off = reason && i18next.t('character:scene.failed', { what: i18next.t('character:operator.wear'), reason });
        page.current.onChanged([]);
        const n = r.warnings.length;
        const said = outfitDone(r.appearance.name, r.warnings);
        if (only) {
          if (!off && live.current && shown.current?.at === 'running') page.current.onOutfit?.({ ...r.appearance, warnings: r.warnings, character: her });
          setPhase(null);
          toast(said, n > 0 ? { severity: 'warning' } : undefined);
          return off ? toast(off, { severity: 'warning' }) : undefined;
        }
        if (n > 0) t.notes.push(detail(name, said));
        if (off) t.notes.push(detail(name, off));
      } else if (refused(name, failed(r.reason, 'detail' in r ? r.detail : undefined, 'outfit'))) return;
    }
    // The user is on another page by now: it stays.
    if (!live.current) {
      t.skipped += dances.length;
      dances = [];
    }
    if (only && made) return present(made);
    setPhase(null);
    if (t.done + t.failed.length > 0) {
      const sum = i18next.t('character:packages.sum.text', {
        installed: t.done,
        skipped: t.skipped,
        failed: t.failed.length,
        details: [...t.failed, ...t.notes].join(''),
        lost: lostText(t),
      });
      if (t.failed.length > 0) toast(sum, { severity: 'danger' });
      else if (t.notes.length + t.lost.length + t.gone.length > 0) toast(sum, { severity: 'warning' });
      else toast(sum);
    }
    if (dances.length > 0) openDance(held.task, dances);
  };

  const rebuildAll = async (list: readonly Again[]) => {
    const t: Tally = { installed: [], done: 0, skipped: 0, failed: [], notes: [], lost: [], gone: [] };
    const detail = (name: string, reason: string) => i18next.t('character:packages.sum.detail', { name, reason });
    reads.current++;
    setPhase((shown.current = { at: 'running', name: list[0]!.name, rebuild: true }));
    for (const [at, { character, appearance, name, look }] of list.entries()) {
      if (shown.current !== null) setPhase((shown.current = { at: 'running', name, rebuild: true, nth: [at + 1, list.length] }));
      const task = crypto.randomUUID();
      const r = await converting(task, () => getBridge().character.import({ step: 'rebuild', task, character, ...(appearance !== undefined && { appearance }) }));
      if (r.ok) {
        t.done++;
        t.lost.push(...(r.notCarriedOver ?? []));
        t.gone.push(...(r.notKept ?? []));
        const undone = r.leftOut.filter((code) => code.startsWith('garments'));
        if (undone.length > 0) t.notes.push(detail(name, leftOutGroups(undone).map((g) => g.what).join('')));
        page.current.onChanged(appearance === undefined && !look ? [r.id] : []);
      } else if (r.reason === 'cancelled') {
        t.skipped = list.length - at;
        break;
      } else t.failed.push(detail(name, inLine(failed(r.reason, r.detail, appearance === undefined ? undefined : 'outfit'))));
    }
    setPhase(null);
    const sum = i18next.t('character:packages.sum.text', { installed: t.done, skipped: t.skipped, failed: t.failed.length, details: [...t.failed, ...t.notes].join(''), lost: lostText(t) });
    toast(sum, t.failed.length > 0 ? { severity: 'danger' } : t.notes.length + t.lost.length + t.gone.length > 0 ? { severity: 'warning' } : undefined);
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
        onFolder={chooseFolder}
        who={current?.name ?? null}
        rebuild={confirm.rebuild?.name ?? null}
        onMusic={(index) => chooseMusic(confirm.held.task, index)}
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
  else if (phase?.at === 'running') node = <RunningWindow name={phase.name} rebuild={phase.rebuild} nth={phase.nth} onHide={() => setPhase(null)} />;
  else if (phase?.at === 'made') {
    const { made, desk, engine } = phase;
    const to = desk ? null : switchTo(made);
    node = <MadeWindow made={made} onDesk={desk === 'visible'} onClose={() => setPhase(null)} onSwitch={to && (() => (setPhase(null), to()))}
      onShow={desk === 'hidden' ? () => (setPhase(null), showHer(toast)) : null} onEngine={engine ? () => (setPhase(null), openEngine()) : null} />;
  }
  return {
    start,
    drop: (files, look) => read({ step: 'inspect' }, files, { look: look === true }),
    take: (token) => {
      if (taken.current === token) return;
      taken.current = token;
      read({ step: 'inspect', drop: token });
    },
    rebuild: (c) => read({ step: 'inspect', rebuild: c.id }, undefined, { rebuild: c }),
    rebuildAll: (list) => {
      if (importFlow.busy) return toast(i18next.t('character:heads.importing'), { severity: 'warning' });
      importFlow.busy = true;
      void rebuildAll(list)
        .catch((e: unknown) => {
          setPhase(null);
          say(thrown(e));
        })
        .finally(() => (importFlow.busy = false));
    },
    picking,
    node,
  };
}
