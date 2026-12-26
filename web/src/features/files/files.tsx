// A file she made, wherever it is listed (a task's 产物, a reply): its icon, and what a click and its right-click menu do.
import { useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { post } from '../../bridge/agentd';
import type { Artifact } from '../../domain';
import { explain, isConflict, shellReason } from '../../domain/errorText';
import { Confirm } from '../../shell/feedback';
import { settled, toast } from '../../shell/toast';
import { ContextMenu, Icon, type MenuItem } from '../../ui';
import { KitGlyph } from '../../ui/game';

/** 28: the item cell's game sprite. 16: a line icon, as the sprite for a document reads as a gear at that size. */
export function FileGlyph({ name, size }: { name: string; size: 16 | 28 }) {
  const data = /\.(csv|tsv|json|xlsx?|ods)$/i.test(name);
  if (size === 28) return <KitGlyph name={data ? 'hubdata' : 'narrate'} size={28} />;
  return <Icon name={data ? 'grid' : /\.(png|jpe?g|gif|webp|heic|svg)$/i.test(name) ? 'g-image' : 'file'} size={16} />;
}

interface FileKeys<F> {
  /** On each file's button. */
  bind: (f: F) => { onClick: () => void; onContextMenu: (e: MouseEvent<HTMLElement>) => void; onKeyDown: (e: KeyboardEvent<HTMLElement>) => void };
  /** Shows it in its folder; null where the shell cannot. */
  reveal: ((f: F) => void) | null;
  reverting: (f: F) => boolean;
  /** Why the shell could not open or show it the last time. */
  broken: (f: F) => string | null;
  /** The open menu or question, once beside the files. */
  node: ReactNode;
}

/** `onOpened` tells agentd the user opened a file; `reload` reads the files again after one was put back. */
export function useFileKeys<F extends Omit<Artifact, 'opened'>>({ onOpened, reload }: { onOpened: (f: F) => Promise<unknown>; reload: () => unknown }): FileKeys<F> {
  const { t } = useTranslation(['tasks', 'common', 'shell']);
  const [menu, setMenu] = useState<{ x: number; y: number; f: F } | null>(null);
  const [revert, setRevert] = useState<F | null>(null);
  const [reverting, setReverting] = useState<readonly string[]>([]);
  const [broken, setBroken] = useState<Readonly<Record<string, string | null>>>({});
  const bridge = getBridge();
  const where = t('shell:fileManager');
  const fail = (e: unknown, about: string[] = []) => toast(explain(e).text, { severity: 'danger', about });
  const shell = async (f: F, op: Promise<'opened' | 'shown'>) => {
    try {
      toast(t(await op === 'opened' ? 'actions.opened' : 'actions.revealed', { where, name: f.name }));
      setBroken((b) => ({ ...b, [f.absolute_path]: null }));
      return true;
    } catch (e) {
      const why = shellReason(e);
      setBroken((b) => ({ ...b, [f.absolute_path]: why }));
      toast(why, { severity: 'danger' });
      return false;
    }
  };
  const open = async (f: F) => {
    if (await shell(f, bridge.open.artifact(f.absolute_path))) await onOpened(f).catch(fail);
  };
  const reveal = bridge.capabilities.revealInFinder ? (f: F) => void shell(f, bridge.open.revealInFinder(f.absolute_path).then(() => 'shown')) : null;
  const copy = (f: F) => bridge.clipboard.writeText(f.absolute_path).then(() => toast(t('actions.copied', { path: f.absolute_path })), (e: unknown) => toast(shellReason(e), { severity: 'danger' }));
  const putBack = async (f: F) => {
    setReverting((r) => [...r, f.absolute_path]);
    const about = [`restore:${f.run_id}:${f.path}`];
    await post<{ version: number }>('/agent/artifacts/revert', { run_id: f.run_id, path: f.path, expected_version: f.version }).then(
      ({ version }) => {
        settled(about);
        toast(t('actions.reverted', { name: f.name, next: version, prev: f.version - 1 }));
        return reload();
      },
      (e: unknown) => {
        fail(e, about);
        if (isConflict(e)) return reload();
      },
    ).catch(fail);
    setReverting((r) => r.filter((p) => p !== f.absolute_path));
  };
  const items = (f: F): MenuItem[] => [
    { kind: 'head', label: f.name },
    { kind: 'item', label: t('common:actions.open'), onSelect: () => void open(f) },
    ...(reveal ? [{ kind: 'item' as const, label: t('artifacts.reveal', { where }), onSelect: () => reveal(f) }] : []),
    { kind: 'item', label: t('artifacts.copyPath'), onSelect: () => void copy(f) },
    ...(f.version > 1
      ? [{ kind: 'item' as const, label: t('artifacts.revertTo', { version: f.version - 1 }), danger: true, ...(reverting.includes(f.absolute_path) ? { disabled: true, reason: t('artifacts.reverting', { version: f.version - 1 }) } : {}), onSelect: () => setRevert(f) }]
      : []),
  ];
  const showMenu = (e: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, f: F) => {
    e.preventDefault();
    const r = e.currentTarget.getBoundingClientRect();
    const x = 'clientX' in e && e.clientX ? e.clientX : r.left + r.width / 2;
    const y = 'clientY' in e && e.clientY ? e.clientY : r.bottom;
    setMenu({ x, y, f });
  };
  return {
    bind: (f) => ({
      onClick: () => void open(f),
      onContextMenu: (e) => showMenu(e, f),
      onKeyDown: (e) => {
        if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) showMenu(e, f);
      },
    }),
    reveal,
    reverting: (f) => reverting.includes(f.absolute_path),
    broken: (f) => broken[f.absolute_path] ?? null,
    node: (
      <>
        <ContextMenu label={menu?.f.name ?? ''} items={menu ? items(menu.f) : []} at={menu} onClose={() => setMenu(null)} />
        {revert && (
          <Confirm
            danger
            tail="undo"
            kbd="esc"
            title={t('artifacts.revert.title', { name: revert.name, version: revert.version - 1 })}
            note={t('artifacts.revert.body', { next: revert.version + 1, version: revert.version })}
            cancelLabel={t('artifacts.revert.cancel')}
            confirmLabel={t('artifacts.revert.confirm')}
            onCancel={() => setRevert(null)}
            onConfirm={() => {
              void putBack(revert);
              setRevert(null);
            }}
          />
        )}
      </>
    ),
  };
}
