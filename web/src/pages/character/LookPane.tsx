import { useContext, useEffect, useRef, useState } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import { Trans, useTranslation } from 'react-i18next';
import { pad2 } from '../../../../protocol/ui-bridge/time.mts';
import { getBridge, type CharacterAppearance, type CharacterLayer } from '../../bridge';
import { AgentdCallError } from '../../bridge/agentd';
import { ROSTER_KEY } from '../../data/roster';
import { Btn, Dialog, ErrBar, Fold, Pill, SecHead, SRow, Switch } from '../../ui';
import { FitAdd, FitCell, FootBar, MicroLabel, PanelSec, SelPlate } from '../../ui/game';
import { useAppTheme } from './useAppTheme';
import type { Toast } from '../../shell/feedback';
import { outfitImportWarning } from './labels';
import { readModSettings, type ModSettingRow } from './modSettingsTable';
import { failure } from './api';
import { ModSettings } from './ModSettings';
import { importStageLabel } from '../../features/character/useImportState';
import { monthDay } from './Manage';
import type { OutfitImport } from './useOutfitImport';
import type { ImportState } from '../../../../protocol/ui-bridge/motion.mts';
import imp from './LookImport.module.css';
import styles from './LookPane.module.css';
import rowStyles from './SettingRows.module.css';

export type LookTab = 'look' | 'show' | 'mod';

interface LookPaneProps {
  tab: LookTab;
  character: string;
  appearances: CharacterAppearance[];
  lookId: string;
  /** Puts an appearance on her. */
  onWear: (l: CharacterAppearance) => void;
  layers: CharacterLayer[];
  onLayer: (id: string, on: boolean, name: string) => void;
  /** Shows every layer again. */
  onShowAll: () => void;
  /** The current appearance's mod switches; absent when it has no table. */
  mods: ModSettingRow[] | undefined;
  /** agentd could not read the installed switch table (its 409): no appearance has a 模组设置 tab. */
  modsUnreadable: boolean;
  /** Why the switch table could not be read for another reason, which 模组设置 says; null when it was read. */
  modsFailed: string | null;
  /** Retries reading the switch table after a failure. */
  onRetryMods?: () => void;
  /** Why it is read only (角色未运行, 切换中); null when it is not. */
  ro: string | null;
  outfit: OutfitImport;
  importing: ImportState;
  toast: Toast;
  /** 「模组开关」 on the worn imported appearance's plate: opens that tab. */
  onMods?: () => void;
}

type ModLooks = Readonly<Record<string, ModSettingRow[]>>;

const NONE: ModLooks = {};

const switchesOf = (character: string) =>
  readModSettings(character).then((t): ModLooks => Object.fromEntries(Object.entries(t.appearances).filter(([, a]) => a.settings.length > 0).map(([id, a]) => [id, a.settings])));

/** agentd answers 409 for any installed file it cannot read: changed, missing, or a disk error. */
const changedOnDisk = (e: unknown) => e instanceof AgentdCallError && e.status === 409;

/**
 * The mod switches of `character`'s appearances that have any, read once per character from the first time `on`; `reload` reads them again (after an import).
 * `unreadable` is true while the last read met a table agentd could not read; `failed` holds why the last read failed otherwise, until a read lands, else null.
 */
export function useModTable(character: string, on: boolean): { looks: ModLooks; unreadable: boolean; failed: string | null; reload: () => Promise<ModLooks> } {
  const [read, setRead] = useState<{ character: string; looks: ModLooks; unreadable: boolean }>();
  // A failed read keeps the last table it had: an appearance it lacks offers 模组设置 with why.
  const [failedOf, setFailedOf] = useState<{ character: string; why: string } | null>(null);
  // Only the latest read lands; an older one finishing later does not replace it.
  const last = useRef(0);
  const have = read?.character === character;
  const landed = (looks: ModLooks) => {
    setRead({ character, looks, unreadable: false });
    setFailedOf(null);
  };
  const missed = (e: unknown) => {
    if (!changedOnDisk(e)) return setFailedOf({ character, why: failure(e).text });
    setRead({ character, looks: NONE, unreadable: true });
    setFailedOf(null);
  };
  // An unreadable table is read again each time `on` comes back.
  const settled = have && !read.unreadable;
  useEffect(() => {
    if (!on || !character || settled) return;
    let live = true;
    const n = ++last.current;
    switchesOf(character).then(
      (looks) => live && n === last.current && landed(looks),
      (e: unknown) => live && n === last.current && missed(e),
    );
    return () => {
      live = false;
    };
  }, [character, on, settled]);
  const reload = () => {
    const n = ++last.current;
    return switchesOf(character).then(
      (looks) => {
        if (n === last.current) landed(looks);
        return looks;
      },
      (e: unknown) => {
        if (n === last.current) missed(e);
        return NONE;
      },
    );
  };
  return { looks: have ? read.looks : NONE, unreadable: have && read.unreadable, failed: failedOf?.character === character ? failedOf.why : null, reload };
}

/** The last import, right under the tabs: what it was, how many switches it has, and each warning in words until 收起提示. */
function Landed({ outfit, switches }: { outfit: OutfitImport; switches: number | undefined }) {
  const { t } = useTranslation('character');
  const l = outfit.landed;
  if (!l) return null;
  return (
    <>
      <div className={imp.landed} role="status">
        <Pill tone="attention" size="lg">
          {t('look.landed.tag')} <MicroLabel>{t('look.landed.micro')}</MicroLabel>
        </Pill>
        <span className={imp.landedTx}>
          <Trans t={t} i18nKey="look.landed.imported" values={{ name: l.name }} components={{ b: <b /> }} />
          {switches != null && <span className={imp.wide}>{t('look.landed.switches', { count: switches })}</span>}
          {l.warnings.length > 0 && (
            <>
              {' │ '}
              <b className={imp.amber}>{t('look.warnings', { count: l.warnings.length })}</b>
            </>
          )}
        </span>
        <Btn size="sm" onClick={outfit.dismiss}>
          {t('look.landed.dismiss')}
        </Btn>
      </div>
      {l.warnings.length > 0 && <Warns name={l.name} warnings={l.warnings} />}
    </>
  );
}

/** An import's warnings in words, numbered. */
function Warns({ name, warnings }: { name: string; warnings: string[] }) {
  const { t } = useTranslation('character');
  return (
    <ul className={imp.warns} aria-label={t('look.warnsOf', { name })}>
      {warnings.map((w, i) => (
        <li key={i}>
          <span className={imp.wix} aria-hidden="true">
            {pad2(i + 1)}
          </span>
          <span>{outfitImportWarning(w)}</span>
        </li>
      ))}
    </ul>
  );
}

/** 外观的三个页签：服装（衣柜格一按就换上，最后一格和标题右边的键导入外观模组，下面一条是选中那套的说明）、分层、模组开关。 */
export function LookPane(p: LookPaneProps) {
  const { t } = useTranslation(['character', 'common']);
  const { outfit, importing } = p;
  // Rows on the window's theme, as the settings page draws them; the training room itself stays light; no theme set reads as the dark default.
  const theme = useAppTheme();
  const [removeLook, setRemoveLook] = useState<CharacterAppearance | null>(null);
  // The cell pressed last over the worn one: its plate and 删除… stay when putting it on fails.
  const [picked, setPicked] = useState<{ id: string; over: string } | null>(null);
  // An open 删除 and that cell belong to the character they were opened on.
  const [removeOf, setRemoveOf] = useState(p.character);
  if (removeOf !== p.character) {
    setRemoveOf(p.character);
    setRemoveLook(null);
    setPicked(null);
  }
  const [removingId, setRemovingId] = useState<string | null>(null);
  const outfitBusy = outfit.state === 'busy' || outfit.removing;
  // The landed banner goes on 模组开关 when she wears the new appearance and it has switches, else on 服装.
  const landedOnMod = p.mods != null && outfit.landed?.id === p.lookId;
  const hidden = p.layers.filter((l) => !l.visible).length;
  const keyOff = p.ro ?? (outfit.state === 'busy' ? t('heads.importing') : outfit.removing ? t('look.removing') : importing.running ? t('look.otherImport') : null);
  const running = importing.running && importing.kind === 'outfit';
  const worn = p.appearances.find((l) => l.id === p.lookId);
  if (picked && picked.over !== p.lookId) setPicked(null);
  const shown = p.appearances.find((l) => l.id === picked?.id) ?? worn;
  const shownImported = shown?.kind === 'imported';
  const picker = getBridge().capabilities.nativeFilePicker;
  // The thumbnails are taken after an import or on first open: the roster is read again on entering and when the shell says hers changed.
  const qc = useContext(QueryClientContext);
  useEffect(() => {
    const reread = () => void qc?.invalidateQueries({ queryKey: ROSTER_KEY });
    reread();
    return getBridge().character.onLooks((e) => e.character === p.character && reread());
  }, [qc, p.character]);
  const sub = (l: CharacterAppearance) =>
    l.kind === 'imported' && p.modsUnreadable
      ? t('look.unreadable')
      : [l.desc, l === worn && p.mods ? t('look.switchCount', { count: p.mods.length }) : '', l.importedAt != null ? t('look.importedOn', { date: monthDay(l.importedAt) }) : '']
          .filter(Boolean)
          .join(' · ');

  return (
    <section className={styles.look} aria-label={t('look.label')} data-g="bottomMenu" inert={p.ro != null || undefined} data-ro={p.ro != null || undefined}>
      {p.tab === 'look' && (
        <>
          {!landedOnMod && <Landed outfit={outfit} switches={undefined} />}
          <div className={styles.scroll}>
            <PanelSec title={t('look.wardrobe')} count={t('look.wardrobeCount', { count: p.appearances.length })}>
              {picker && (
                <Btn size="sm" icon="plus" disabled={keyOff != null} disabledReason={keyOff ?? undefined} onClick={outfit.run}>
                  {t('look.importKey')}
                </Btn>
              )}
            </PanelSec>
            <div className={styles.grid} role="group" aria-label={t('common:nav.appearance')}>
              {p.appearances.map((l, i) => {
                const imported = l.kind === 'imported';
                return (
                  <div key={l.id} data-look={l.id} data-imported={imported || undefined}>
                    <FitCell
                      thumb={l.thumb}
                      label={l.name}
                      source={imported ? 'imported' : 'own'}
                      {...(imported ? { mark: 'MOD' } : {})}
                      pending={imported && (p.modsUnreadable || (l.warnings?.length ?? 0) > 0)}
                      pressed={l.id === p.lookId}
                      i={i}
                      onClick={() => {
                        setPicked({ id: l.id, over: p.lookId });
                        p.onWear(l);
                      }}
                    />
                  </div>
                );
              })}
              {picker && (
                <FitAdd label={running || outfit.state === 'busy' ? t('importPane.running') : t('look.importMod')} progress={running ? importing.fraction : undefined} disabledReason={keyOff ?? undefined} onClick={outfit.run}>
                  {running && <MicroLabel>{importStageLabel(importing.stage)}</MicroLabel>}
                </FitAdd>
              )}
            </div>
            {shown && (
              <div className={styles.detail} role="region" aria-label={shown === worn ? t('look.worn', { name: shown.name }) : shown.name} data-look-detail={shown.id}>
                <SelPlate
                  source={shownImported ? 'imported' : 'own'}
                  title={shown.name}
                  sub={sub(shown) || undefined}
                  actions={
                    shownImported && (
                      <>
                        {shown === worn && p.mods && p.onMods && (
                          <Btn size="sm" tail="chev" onClick={p.onMods}>
                            {t('operator.tab.mods')}
                          </Btn>
                        )}
                        <Btn size="sm" loading={outfit.removing && removingId === shown.id} disabled={outfitBusy || importing.running} disabledReason={outfit.removing ? t('look.removing') : t('heads.importing')} onClick={() => setRemoveLook(shown)}>
                          {outfit.removing && removingId === shown.id ? t('look.deleting') : t('look.delete')}
                        </Btn>
                      </>
                    )
                  }
                />
                {shownImported && shown.warnings && shown.warnings.length > 0 && (
                  <Fold label={t('look.warnings', { count: shown.warnings.length })}>
                    <Warns name={shown.name} warnings={shown.warnings} />
                  </Fold>
                )}
              </div>
            )}
          </div>
        </>
      )}
      {p.tab === 'show' && (
        <>
          <div className={styles.scroll}>
            <SecHead title={t('look.layers')} />
            <div className={`${styles.list} ${styles.plate}`} data-theme={theme ?? 'dark'} role="group" aria-label={t('look.layers')}>
              {p.layers.map((l) => (
                <div key={l.id} data-layer={l.id}>
                  <SRow id={`layer-${l.id}`} title={l.name} className={rowStyles.row} control={<Switch label={l.name} checked={l.visible} onChange={(on) => p.onLayer(l.id, on, l.name)} />} />
                </div>
              ))}
            </div>
          </div>
          <FootBar
            label={t('look.actions')}
            actions={
              <Btn size="sm" variant="secondary" disabled={hidden === 0} disabledReason={t('look.allShown')} onClick={p.onShowAll}>
                {t('look.showAll')}
              </Btn>
            }
          />
        </>
      )}
      {p.tab === 'mod' && p.mods && (
        <>
          {landedOnMod && <Landed outfit={outfit} switches={p.mods.length} />}
          <ModSettings character={p.character} appearance={worn ?? { id: p.lookId, name: p.lookId }} settings={p.mods} ro={p.ro} toast={p.toast} />
        </>
      )}
      {p.tab === 'mod' && !p.mods && p.modsFailed != null && <ErrBar message={t('look.modsFailed', { error: p.modsFailed })}{...(p.onRetryMods ? { onRetry: p.onRetryMods } : {})} />}
      {removeLook && (
        <Dialog
          open
          danger
          title={t('look.removeTitle', { name: removeLook.name })}
          onClose={() => setRemoveLook(null)}
          footer={
            <>
              <Btn variant="secondary" tail="close" onClick={() => setRemoveLook(null)}>
                {t('common:actions.cancel')}
              </Btn>
              <Btn
                variant="danger"
                tail="del"
                onClick={() => {
                  setRemoveLook(null);
                  setRemovingId(removeLook.id);
                  outfit.remove(removeLook.id, removeLook.name);
                }}
              >
                {t('common:actions.delete')}
              </Btn>
            </>
          }
        >
          <p>{t('look.removeNote')}</p>
        </Dialog>
      )}
    </section>
  );
}
