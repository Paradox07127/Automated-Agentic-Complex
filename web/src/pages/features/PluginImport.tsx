import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge, type PickedHandle } from '../../bridge';
import { AgentdCallError, post, seg } from '../../bridge/agentd';
import { errText } from '../../features/error/errText';
import i18next from '../../i18n';
import { isDevMode } from '../../shell/devMode';
import { localized, PLUGIN_TABLE_KEY, type UserPlugin } from '../../shell/pluginTable';
import { toast } from '../../shell/toast';
import { Btn, KV } from '../../ui';
import { Pop } from '../../ui/game';
import { useSettings } from '../settings/ctx';
import { usePluginFlip } from '../settings/flip';
import { permMissingText } from '../settings/perms';
import { costText, nameOf } from './entries';
import { unmet } from './graph';
import type { PluginId } from '../../../../protocol/plugins/plugins.generated.mts';

interface Staged {
  token: string;
  /** `replaces`: the installed one of its id, and what this package needs or sends that it did not. */
  preview: UserPlugin & { replaces: { version: string | null; added: Record<'requires' | 'outbound' | 'permissions', readonly string[]> } | null };
}

/**
 * 导入插件…: the shell's open panel picks a package (or, where one panel cannot take both, 导入插件文件夹… a folder), agentd
 * checks it (POST /plugins/install), and the yellow-headed window shows where it is from and what it needs, sends and costs.
 * 安装 confirms it (POST /plugins/install/:token), turning on the built-ins it needs that are off; 取消 drops it.
 */
export function PluginImport({ on, onInstalled }: { on: (id: string) => boolean; onInstalled: (id: string) => void }) {
  const { t } = useTranslation(['userPlugins', 'common', 'settings']);
  const { perms, runtime } = useSettings();
  const qc = useQueryClient();
  const flip = usePluginFlip();
  const bridge = getBridge();
  const [staged, setStaged] = useState<Staged | null>(null);
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);

  const check = async (pick: () => Promise<PickedHandle | null>) => {
    try {
      const handle = await pick();
      if (!handle) return;
      setChecking(true);
      setStaged(await post<Staged>('/plugins/install', { path: handle }));
    } catch (e) {
      toast(importFailed(e), { severity: 'danger', persistent: true });
    } finally {
      setChecking(false);
    }
  };
  const decide = async (confirm: boolean) => {
    if (!staged || installing) return;
    const { token, preview } = staged;
    // Cancelling closes at once; an install keeps the window until agentd has answered.
    if (confirm) setInstalling(true);
    else setStaged(null);
    try {
      await post(`/plugins/install/${seg(token)}`, { confirm });
      if (!confirm) return;
      const off = unmetOf(preview, on);
      const opened = off.length ? await flip(off[0]!, true, off.slice(1)) : true;
      await qc.invalidateQueries({ queryKey: PLUGIN_TABLE_KEY });
      const name = localized(preview.name);
      if (opened) toast(t('install.done', { name }), { severity: 'success' });
      else toast(t('install.doneOff', { name, names: off.map((id) => nameOf(id)).join(t('listSep')) }), { severity: 'warning' });
      onInstalled(preview.id);
    } catch (e) {
      toast(t('install.failed', { reason: errText(e) }), { severity: 'danger' });
    } finally {
      if (confirm) {
        setStaged(null);
        setInstalling(false);
      }
    }
  };

  const p = staged?.preview;
  const off = p ? unmetOf(p, on) : [];
  const perm = p
    ? p.permissions.flatMap((kind) => {
        const row = perms.find((r) => r.kind === kind);
        if (!row || row.state === 'unsupported') return [];
        return [row.state === 'granted' ? `${row.label} ✓` : row.state === 'loading' || row.state === 'unread' ? row.label : permMissingText(row)];
      })
    : [];
  const was = p?.replaces;
  const added = was
    ? [
        ...was.added.requires.map((r) => r.split('|').map((id) => nameOf(id)).join(t('settings:featureBoard.listOr'))),
        ...was.added.permissions.flatMap((kind) => perms.find((r) => r.kind === kind && r.state !== 'unsupported')?.label ?? []),
        ...was.added.outbound.map((k) => t(`outbound.${k as 'kernel'}`)),
      ]
    : [];
  return (
    <>
      <Btn size="sm" variant="secondary" loading={checking} tip={t('settings:featureBoard.customEmpty')} onClick={() => void check(() => bridge.files.pickFile({ purpose: 'plugin_package' }))}>
        {t('import.key')}
      </Btn>
      {!bridge.capabilities.filesOrFolderPicker && (
        <Btn size="sm" variant="secondary" loading={checking} onClick={() => void check(() => bridge.files.pickFolder({ purpose: 'plugin_folder' }))}>
          {t('import.folder')}
        </Btn>
      )}
      <Pop
        open={p != null}
        title={p ? t('install.title', { name: localized(p.name) }) : ''}
        keepOnScrim
        width={400}
        onClose={() => void decide(false)}
        actions={
          <>
            <Btn variant="secondary" minWidth={132} tail="close" disabled={installing} onClick={() => void decide(false)}>
              {t('common:actions.cancel')}
            </Btn>
            <Btn variant="primary" minWidth={132} loading={installing} onClick={() => void decide(true)}>
              {off.length ? t('install.confirmWith', { names: off.map((id) => nameOf(id)).join(t('listSep')) }) : t('install.confirm')}
            </Btn>
          </>
        }
      >
        {p && (
          <KV
            look="pop"
            items={[
              { key: t('install.from'), value: [t('install.file'), p.author, p.version].filter(Boolean).join(' · ') },
              ...(was
                ? [{ key: t('install.replaces'), value: [was.version ? t('install.replacesValue', { version: was.version }) : t('install.replacesSame'), added.length ? t('install.added', { items: added.join(t('listSep')) }) : ''].filter(Boolean).join(' · ') }]
                : []),
              { key: t('install.needs'), value: p.requires.map((r) => { const id = r.split('|').find(on) ?? r.split('|')[0]!; return `${nameOf(id)} ${on(id) ? '✓' : '!'}`; }).join('　') },
              { key: t('install.perm'), value: perm.length ? perm.join('　') : t('install.permNone') },
              { key: t('install.sends'), value: p.outbound.filter((k) => k !== 'kernel' || p.outbound.length === 1).map((k) => t(`outbound.${k as 'kernel'}`)).join(t('listSep')) },
              { key: t('install.cost'), value: costText(p.cost, runtime) },
              { key: t('install.where'), value: t('install.whereValue') },
            ]}
          />
        )}
      </Pop>
    </>
  );
}

/** POST /plugins/install's refusals (agentd plugins/store.py, plugins/manifest.py) by their sentence. */
const REFUSED: Record<string, 'kind' | 'archive' | 'files' | 'bytes' | 'link' | 'manifestFile'> = {
  'invalid_package: kind': 'kind',
  'invalid_package: archive': 'archive',
  'invalid_package: files': 'files',
  'invalid_package: bytes': 'bytes',
  'invalid_package: link': 'link',
  'invalid_manifest: plugin.json': 'manifestFile',
};

/** Why a package was not imported; a refusal without words of its own gets the general sentence, agentd's code under it in 开发者模式. */
function importFailed(e: unknown): string {
  const code = e instanceof AgentdCallError ? e.code : '';
  const reason = REFUSED[code] ?? (code.startsWith('invalid_manifest: ') ? 'manifest' : null);
  if (reason) return i18next.t(`userPlugins:import.reason.${reason}`);
  const text = i18next.t('userPlugins:import.failed', { reason: errText(e) });
  return code.startsWith('invalid_') && isDevMode() ? `${text}\n${code}` : text;
}

/** The built-ins it needs that are off: of each `a|b`, the first. */
const unmetOf = (p: UserPlugin, on: (id: string) => boolean): PluginId[] =>
  unmet(p.requires, on).map((r) => r.split('|')[0] as PluginId);
