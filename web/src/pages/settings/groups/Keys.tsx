import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { SETTINGS } from '../../../../../protocol/settings/settings.generated.mts';
import type enKeys from '../../../../../protocol/i18n/en/settingsGroups.json';
import i18next, { tKey } from '../../../i18n';
import { getBridge, type BridgeError, type HotkeyCheck } from '../../../bridge';
import { hotkeyText, keyText, shellPlatform } from '../../../bridge/platformText';
import { pluginKey } from '../../../shell/plugins';
import { useSettings } from '../ctx';
import { Btn, Fold, Kbd, useCompact } from '../../../ui';
import { FeatureJumpRow } from '../FeatureJumpRow';
import { useControls } from '../controls';
import { KeyCell } from '../kit';
import { cardOf, labelOf } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import { Slab } from '../Slab';
import styles from '../groups.module.css';

/** Each section's hot keys, in the settings table's order. */
const rowsOf = (section: string) => SETTINGS.filter((s) => s.kind === 'hotkey' && (s.page === `keys/${section}`));
const ALL_HOTKEYS = SETTINGS.filter((s) => s.kind === 'hotkey').map((s) => s.id);
/** The plug-ins' own keys are on 功能, after 点按语音输入's place in the table. */
const GLOBAL = SETTINGS.filter((s) => s.kind === 'hotkey' && !s.scope).map((s) => s.id);
const WINDOW = rowsOf('inWindow').map((s) => s.id), DANCE = rowsOf('dance').map((s) => s.id);
const HELD = ['hk_figure', 'hk_rise', 'hk_ask'];

const descOf = (id: string): string | undefined =>
  id === 'hk_ptt' ? i18next.t('settingsGroups:keys.desc.ptt') : id === 'hk_sel' ? i18next.t('settingsGroups:keys.desc.sel')
    : i18next.exists(`settings:rowDesc.${id}`) ? tKey(`settings:rowDesc.${id}`) : undefined;

/** ⌃Space also switches the input method on macOS and in Windows' Chinese input methods; the shell cannot tell, so the row says so. */
const INPUT_SWITCH = 'control+space';
const INPUT_SWITCH_FIX = 'control+option+space';

/** A combo as key caps: each modifier its own cap, the key after them one cap; Windows text splits on +. */
export function capsOf(text: string): string[] {
  if (text.includes('+')) return text.split('+').map((k) => k.trim()).filter(Boolean);
  const m = /^([⌃⌥⇧⌘]*)(.*)$/u.exec(text);
  return [...Array.from(m?.[1] ?? ''), ...(m?.[2] ? [m[2]] : [])];
}

export function useHotkeyRecorder() {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model } = useSettings();
  const bridge = getBridge();
  const [recording, setRecording] = useState<string | null>(null);
  const gone = useRef(false), busy = useRef(false);
  // The native recorder outlives the page: a key pressed later would still be saved.
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      if (busy.current) void bridge.settings.recordHotkey(null);
    };
  }, [bridge]);

  const check = async (id: string, combo: string): Promise<HotkeyCheck | null> => {
    try {
      return await bridge.settings.validateHotkey(id, combo);
    } catch (error) {
      const code = (error as BridgeError | null)?.code;
      // The shell refuses ⌘, the Win key on Windows, with the same code as a combo missing a modifier.
      const message = code !== 'invalid_hotkey' ? t('keys.cantCheck')
        : SETTINGS.find((s) => s.id === id)?.scope === 'page' ? t('keys.invalidPage', { combo: hotkeyText(combo) })
        : shellPlatform() === 'windows' && combo.includes('command') ? t('keys.invalidWinKey', { combo: hotkeyText(combo) })
        : t('keys.invalid', { combo: hotkeyText(combo) });
      model.notify({ message, severity: 'warning' });
      return null;
    }
  };
  const use = async (id: string, label: string, combo: string) => {
    const r = await check(id, combo);
    if (!r || gone.current) return;
    if (!r.ok) return model.notify({ message: t('keys.taken', { combo: hotkeyText(combo), other: r.conflictWith, label }), severity: 'warning' });
    model.set(id, combo);
  };
  const record = async (id: string, label: string) => {
    busy.current = true;
    setRecording(id);
    try {
      const combo = await bridge.settings.recordHotkey(id);
      if (gone.current) return;
      if (!combo) return model.notify({ message: t('keys.noKey', { label }) });
      await use(id, label, combo);
    } catch {
      model.notify({ message: t('keys.cantRecord', { label }), severity: 'danger' });
    } finally {
      busy.current = false;
      setRecording(null);
    }
  };
  return { recording, use, record };
}

export type HotkeyRecorder = ReturnType<typeof useHotkeyRecorder>;

export function HotkeyRow({ id, rec }: { id: string; rec: HotkeyRecorder }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, ro, native, goRow } = useSettings();
  const { recording, use, record } = rec;
  const label = labelOf(id);
  const desc = descOf(id);
  const saved = model.value(id), first = String(native?.rows[id]?.default ?? '');
  const combo = typeof saved === 'string' ? saved : first || '—';
  const status = native?.statuses[id];
  const clash = combo === INPUT_SWITCH;
  const fixFree = !ALL_HOTKEYS.some((other) => {
    if (other === id) return false;
    const v = model.value(other);
    return (typeof v === 'string' ? v : String(native?.rows[other]?.default ?? '')) === INPUT_SWITCH_FIX;
  });
  // "" is no hot key: the shell registers nothing for it.
  const unset = combo === '';
  // Only the shell's status names the refused key (a refused key reads as none); it marks one refused for want of Input Monitoring.
  const noListen = native?.statusActions?.[id]?.includes('open_permissions') === true;
  const why = noListen ? t('keys.noInputMonitoring') : null;
  const held = { disabled: ro || recording !== null, disabledReason: recording ? t('keys.recording') : t('keys.readOnly') };
  // 27 px like the settings row's other inline keys; the narrow column's own default (xs) where the row is compact.
  const key = useCompact() ? undefined : 'sm';
  return (
    <SetRow
      id={id}
      title={label}
      subtitle={why ? <Btn variant="link" onClick={() => goRow('inputMonitoring')}>{why}</Btn> : status ? <span className={styles.st} data-tone="bad" title={status}>{status}</span> : undefined}
      desc={clash ? t('keys.clash') : desc}
      descTone={clash ? 'bad' : undefined}
      control={
        <>
          <KeyCell keys={unset ? undefined : capsOf(hotkeyText(combo))} warn={clash} recording={recording === id} />
          {clash && fixFree && (
            <Btn size={key} {...held} onClick={() => void use(id, label, INPUT_SWITCH_FIX)}>
              {t('keys.useFix', { combo: hotkeyText(INPUT_SWITCH_FIX) })}
            </Btn>
          )}
          <Btn
            size={key}
            loading={recording === id}
            {...held}
            disabled={held.disabled && recording !== id}
            onClick={() => void record(id, label)}
          >
            {t('keys.change')}
          </Btn>
          {combo !== first && first !== '' && (
            <Btn size={key} {...held} onClick={() => void use(id, label, first)}>
              {t('keys.reset')}
            </Btn>
          )}
          {/* A refused key reads as none and is still in config.json; `set` sends no value the row already has. */}
          {(!unset || status) && (
            <Btn size={key} {...held} onClick={() => void (unset ? model.save({ [id]: '' }, label) : model.set(id, ''))}>
              {t('common:actions.clear')}
            </Btn>
          )}
        </>
      }
    />
  );
}

/** The keys and gestures that cannot be changed: what they do under `keys.gestures`. */
type Gesture = keyof typeof enKeys.keys.gestures;
function Fixed({ id, label, items }: { id: string; label: string; items: Array<[keys: string[], what: Gesture]> }) {
  const { t } = useTranslation('settingsGroups');
  return (
    <Slab id={id} variant="plate" label={label}>
      <div className={styles.fixedKeys}>
        {items.map(([keys, what]) => <Kbd key={what} variant="bar" items={[{ keys, label: t(`keys.gestures.${what}`) }]} />)}
      </div>
    </Slab>
  );
}

export function KeysGroup() {
  const { t } = useTranslation(['settingsGroups', 'settings']);
  const { native, goRow, hl, model, ro } = useSettings();
  const { choice } = useControls();
  const rec = useHotkeyRecorder();
  // A plug-in's key the shell refused for want of Input Monitoring, said on its jump as HotkeyRow says it.
  const noListen = (owner: string) => GLOBAL.some((id) => cardOf(id) === owner && native?.statusActions?.[id]?.includes('open_permissions') === true);
  const g = (key: 'middle' | 'pinch' | 'right' | 'drag' | 'double') => t(`keys.gestures.${key}`);
  const held = (id: string) => hotkeyText(String(model.value(id) ?? ''));
  const command = keyText('⌘'), option = keyText('⌥');
  const defaults = native ? Object.fromEntries([...GLOBAL, ...HELD, ...WINDOW, ...DANCE].map((id) => [id, native.rows[id]!.default])) : {};
  const changed = Object.keys(defaults).some((id) => model.value(id) !== defaults[id]);
  const section = (label: string, ids: string[], fixed?: ReactNode) => (
    <Fold variant="head" label={label} autoOpen={ids.some((id) => id === hl)}>
      <div className={styles.keyRows}>{ids.map((id) => <HotkeyRow key={id} id={id} rec={rec} />)}</div>
      {fixed}
    </Fold>
  );

  return (
    <>
      <SetSection title={t('keys.globalSection')} info={t('keys.globalInfo')}>
        {GLOBAL.map((id, i) => {
          const owner = cardOf(id);
          if (!owner) return <HotkeyRow key={id} id={id} rec={rec} />;
          // A plug-in's keys are set in its details on 功能: one jump where its first key was.
          if (GLOBAL.slice(0, i).some((k) => cardOf(k) === owner)) return null;
          return (
            <FeatureJumpRow
              key={id}
              plugin={owner}
              title={i18next.t('settings:featureBoard.jump.keys', { name: labelOf(pluginKey(owner)) })}
              subtitle={noListen(owner) ? <Btn variant="link" onClick={() => goRow('inputMonitoring')}>{t('keys.noInputMonitoring')}</Btn> : undefined}
            />
          );
        })}
      </SetSection>

      <SetSection title={t('keys.herSection')}>
        {HELD.map((id) => <SetRow key={id} id={id} title={labelOf(id)} desc={descOf(id)} keepDesc control={choice(id)} />)}
        <Fixed id="hk_gestures" label={t('keys.herLabel')} items={[[[g('drag')], 'move'], [[g('middle')], 'turn'], [[g('pinch')], 'zoom'], [[g('right')], 'wheel'],
          [[held('hk_figure'), held('hk_rise'), g('drag')], 'pan'], [[held('hk_figure'), g('double')], 'reset']]} />
      </SetSection>

      {section(t('settings:sections.inWindow'), WINDOW)}
      {section(t('settings:sections.dance'), DANCE, <Fixed id="hk_dance_list" label={t('keys.listLabel')} items={[
        [['↑', '↓'], 'select'], [['Enter'], 'playDesk'], [['F2'], 'rename'], [['Delete'], 'remove'], [[command, 'A'], 'all'], [[command, 'Z'], 'undo'], [[option, '↑', '↓'], 'reorder'], [['Esc'], 'clear'],
      ]} />)}
      <Fold variant="head" label={t('keys.otherSection')} autoOpen={hl === 'hk_other'}>
        <Fixed id="hk_other" label={t('keys.otherLabel')} items={[
          [['Esc'], 'back'], [['↑', '↓'], 'select'], [['Enter'], 'send'], [[keyText('⇧'), 'Enter'], 'line'], [[command, 'Enter'], 'ask'], [[command, 'J'], 'openChat'], [[command], 'look'], [['F'], 'note'],
        ]} />
      </Fold>

      <div className={styles.keysFoot}>
        <Btn variant="secondary" size="sm" disabled={ro || rec.recording !== null || !changed} disabledReason={rec.recording ? t('keys.recording') : ro ? t('keys.readOnly') : i18next.t('character:voice.allDefault')} onClick={() => void model.save(defaults, t('settings:groups.keys.label'))}>{t('keys.resetAll')}</Btn>
      </div>
    </>
  );
}
