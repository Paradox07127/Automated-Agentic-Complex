import { useState, type KeyboardEvent, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { navigate } from '../../shell/nav';
import { toast } from '../../shell/toast';
import { ContextMenu, type MenuItem } from '../../ui';
import { reasonOf } from './reasons';
import type { TiMem } from './turnTrace';

/** What a message's right-click menu can do besides 复制; an absent callback leaves its item out. */
export interface MessageMenuProps {
  onQuote?: (text: string) => void;
  /** The turn_id of the message's turn, opened in 诊断 › 对话轮次. */
  onOpenTrace?: (turnId: string) => void;
}

/** The right-click menu of one message: 复制, 引用回复, 查看引用的 n 条记忆 (her reply that used some), 在诊断里看这一轮 (with a turn). */
export function useMessageMenu(text: string, turn: string | undefined, p: MessageMenuProps, used: TiMem[] = []) {
  const { t } = useTranslation(['chat', 'common']);
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const head: MenuItem[] = [
    ...(text !== '' ? [{
      kind: 'item' as const,
      label: t('common:actions.copy'),
      onSelect: () =>
        void getBridge()
          .clipboard.writeText(text)
          .then(
            () => toast(t('actions.copiedMessage')),
            (e: unknown) => toast(t('actions.failed', { what: t('actions.copyMessageFailed'), reason: reasonOf(e) }), { severity: 'warning' }),
          ),
    }] : []),
    ...(p.onQuote && text !== '' ? [{ kind: 'item' as const, label: t('menu.quote'), onSelect: () => p.onQuote?.(text) }] : []),
    ...(used.length > 0 ? [{ kind: 'item' as const, label: t('menu.used', { count: used.length }), onSelect: () => navigate({ page: 'memory', view: 'about', sel: used[0]?.id ?? '' }) }] : []),
  ];
  const items: MenuItem[] = [...head, ...(p.onOpenTrace && turn ? [...(head.length > 0 ? [{ kind: 'sep' as const }] : []), { kind: 'item' as const, label: t('menu.trace'), onSelect: () => p.onOpenTrace?.(turn) }] : [])];
  const onContextMenu = (e: MouseEvent) => {
    if (items.length === 0) return;
    e.preventDefault();
    setAt({ x: e.clientX, y: e.clientY });
  };
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (items.length === 0 || (e.key !== 'ContextMenu' && !(e.key === 'F10' && e.shiftKey))) return;
    e.preventDefault();
    const box = e.currentTarget.getBoundingClientRect();
    setAt({ x: box.left, y: box.bottom });
  };
  return { onContextMenu, onKeyDown, menu: <ContextMenu label={t('menu.label')} items={items} at={at} onClose={() => setAt(null)} /> };
}
