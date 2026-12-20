import { useEffect, useMemo, useRef, useState } from 'react';
import { searchCodex, type MergedCodex } from './data';
import type { CodexTab } from './types';
import styles from './CodexShell.module.css';

interface Hit {
  id: string;
  kind: 'start' | 'showcase' | 'manual' | 'guide' | 'notice';
  badge: string;
  title: string;
  subtitle: string;
  tab: CodexTab;
  entryId?: string;
  guideId?: string;
  section?: string;
}

export interface SearchModalProps {
  open: boolean;
  codex: MergedCodex;
  en: boolean;
  onClose: () => void;
  onSelect: (hit: { tab: CodexTab; entryId?: string; guideId?: string; section?: string }) => void;
}

const QUICK_HITS: readonly Hit[] = [
  { id: 'q-overview', kind: 'start', badge: 'START', title: '概览与 5 分钟快速开始', subtitle: '安装、连接模型、开启语音与第一句对话', tab: 'start', section: 'quickstart' },
  { id: 'q-concepts', kind: 'start', badge: 'CONCEPT', title: '核心概念：桌面三层交互与隐私边界', subtitle: '悬停键、右键轮盘、模块化插件、本机存储', tab: 'start', section: 'concepts' },
  { id: 'q-ollama', kind: 'guide', badge: 'GUIDE', title: '本地模型快速接入（Ollama / LM Studio）', subtitle: '免云端费用、一键预设本机模型地址', tab: 'guides', guideId: 'local-models' },
  { id: 'q-keys', kind: 'notice', badge: 'REF', title: '快捷键速查表（macOS / Windows）', subtitle: '全部默认快捷键与系统差异对照', tab: 'notice', section: 'hotkeys' },
  { id: 'q-matrix', kind: 'notice', badge: 'REF', title: '全功能权限、数据流向与重启规则矩阵', subtitle: '15 项插件权限与外发数据一目了然', tab: 'notice', section: 'matrix' },
];

export function SearchModal({ open, codex, en, onClose, onSelect }: SearchModalProps) {
  const [query, setQuery] = useState('');
  const [sel, setSel] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setSel(0);
    window.setTimeout(() => inputRef.current?.focus(), 20);
  }, [open]);

  const hits = useMemo((): Hit[] => {
    const q = query.trim();
    if (!q) return [...QUICK_HITS];
    const res = searchCodex(q, codex);
    const out: Hit[] = [];
    for (const qh of QUICK_HITS) {
      if (`${qh.title} ${qh.subtitle}`.toLowerCase().includes(q.toLowerCase())) out.push(qh);
    }
    for (const s of res.showcase.slice(0, 4)) {
      out.push({
        id: `sc-${s.id}`,
        kind: 'showcase',
        badge: s.code,
        title: en ? s.titleEn : s.title,
        subtitle: en ? s.taglineEn : s.tagline,
        tab: 'manual',
        entryId: s.docId,
      });
    }
    for (const g of res.guides.slice(0, 3)) {
      out.push({
        id: `gd-${g.id}`,
        kind: 'guide',
        badge: g.code,
        title: en ? g.titleEn : g.title,
        subtitle: en ? g.subtitleEn : g.subtitle,
        tab: 'guides',
        guideId: g.id,
      });
    }
    for (const e of res.entries.slice(0, 8)) {
      if (out.some((x) => x.entryId === e.id)) continue;
      out.push({
        id: `en-${e.id}`,
        kind: 'manual',
        badge: 'DOC',
        title: e.title,
        subtitle: e.body.replace(/[#*`]/g, '').slice(0, 72),
        tab: 'manual',
        entryId: e.id,
      });
    }
    return out.slice(0, 14);
  }, [query, codex, en]);

  useEffect(() => {
    setSel((prev) => (hits.length === 0 ? 0 : Math.min(prev, hits.length - 1)));
  }, [hits.length]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSel((i) => (hits.length ? (i + 1) % hits.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSel((i) => (hits.length ? (i - 1 + hits.length) % hits.length : 0));
      } else if (e.key === 'Enter' && hits[sel]) {
        e.preventDefault();
        const h = hits[sel]!;
        onSelect({
          tab: h.tab,
          ...(h.entryId ? { entryId: h.entryId } : {}),
          ...(h.guideId ? { guideId: h.guideId } : {}),
          ...(h.section ? { section: h.section } : {}),
        });
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, hits, sel, onClose, onSelect]);

  if (!open) return null;

  return (
    <div
      className={styles.searchOverlay}
      role="dialog"
      aria-modal="true"
      aria-label={en ? 'Search documentation' : '全局搜索文档'}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={styles.searchDialog}>
        <div className={styles.searchDialogHead}>
          <span className={styles.searchMark}>//</span>
          <input
            ref={inputRef}
            type="search"
            className={styles.searchDialogInput}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={en ? 'Search quickstart, features, shortcuts, Ollama, voice, errors...' : '搜索快速开始、功能详解、快捷键、Ollama、声线、排障...'}
          />
          <kbd className={styles.kbdHint}>ESC</kbd>
        </div>
        <div className={styles.searchDialogList} role="listbox">
          {hits.length === 0 ? (
            <div className={styles.emptyState}>{en ? 'No matching documentation found.' : '未找到匹配的文档条目。'}</div>
          ) : (
            hits.map((h, i) => (
              <button
                key={h.id}
                type="button"
                role="option"
                aria-selected={i === sel}
                className={styles.searchHitRow}
                onMouseEnter={() => setSel(i)}
                onClick={() => {
                  onSelect({
                    tab: h.tab,
                    ...(h.entryId ? { entryId: h.entryId } : {}),
                    ...(h.guideId ? { guideId: h.guideId } : {}),
                    ...(h.section ? { section: h.section } : {}),
                  });
                  onClose();
                }}
              >
                <span className={styles.searchHitBadge}>{h.badge}</span>
                <span className={styles.searchHitCopy}>
                  <span className={styles.searchHitTitle}>{h.title}</span>
                  <span className={styles.searchHitSub}>{h.subtitle}</span>
                </span>
              </button>
            ))
          )}
        </div>
        <div className={styles.searchDialogFoot}>
          <span>↑↓ {en ? 'Navigate' : '选择'}</span>
          <span>↵ {en ? 'Open' : '跳转'}</span>
          <span>ESC {en ? 'Close' : '关闭'}</span>
        </div>
      </div>
    </div>
  );
}
