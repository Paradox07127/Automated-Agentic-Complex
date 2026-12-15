import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import { getBridge, type BridgeError, type HotkeyCheck } from '../../../bridge';
import { hotkeyText, keyText } from '../../../bridge/platformText';
import { useDevMode } from '../../../shell/devMode';
import { useSettings } from '../ctx';
import { Btn, Kbd } from '../../../ui';
import { KeyCell } from '../kit';
import { labelOf, useRowShown } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import { Slab } from '../Slab';
import styles from '../groups.module.css';

/** Rows in schema order; the combos themselves come from settings.read() and the schema defaults. `windows` is the desc there. */
const HOTKEYS: Array<{ id: string; desc: () => string; windows?: () => string }> = [
  { id: 'hk_ptt', desc: () => i18next.t('settingsGroups:keys.desc.ptt'), windows: () => i18next.t('settingsGroups:keys.desc.pttWindows') },
  { id: 'hk_talk', desc: () => i18next.t('settings:rowDesc.hk_talk') },
  { id: 'hk_quick', desc: () => i18next.t('settings:rowDesc.hk_quick') },
  { id: 'hk_look', desc: () => i18next.t('settings:rowDesc.hk_look') },
  { id: 'hk_hide', desc: () => i18next.t('settings:rowDesc.hk_hide') },
  { id: 'hk_pass', desc: () => i18next.t('settings:rowDesc.hk_pass') },
  { id: 'hk_wheel', desc: () => i18next.t('settings:rowDesc.hk_wheel') },
  { id: 'hk_sel', desc: () => i18next.t('settingsGroups:keys.desc.sel') },
];

/** ⌃Space also switches the input method on macOS and in Windows' Chinese input methods; the shell cannot tell, so the row says so. */
const INPUT_SWITCH = '⌃Space';
const INPUT_SWITCH_FIX = '⌃⌥Space';

/**
 * Main-window page keys in sidebar order, the same as each page's route.ts hotkey and the native menu (a test keeps them equal).
 * Not read from shell/registry: that module imports this page, so the import would be circular.
 */
const PAGE_KEYS = [
  ['home', 'home', '⌘0'],
  ['overview', 'dailyReport', '⌘1'],
  ['chat', 'chat', '⌘2'],
  ['memory', 'memory', '⌘3'],
  ['character', 'operator', '⌘4'],
  ['settings', 'settings', '⌘,'],
] as const;

/** PAGE_KEYS with each page's name in the display language. */
export const pageKeys = (): Array<[id: string, title: string, key: string]> =>
  PAGE_KEYS.map(([id, name, key]) => [id, i18next.t(`common:nav.${name}`), key]);

/** A combo as key caps: each modifier its own cap, the key after them one cap; Windows text splits on +. */
export function capsOf(text: string): string[] {
  if (text.includes('+')) return text.split('+').map((k) => k.trim()).filter(Boolean);
  const m = /^([⌃⌥⇧⌘]*)(.*)$/u.exec(text.replace(/\s+/g, ''));
  return [...Array.from(m?.[1] ?? ''), ...(m?.[2] ? [m[2]] : [])];
}

/** 按键: global keys recorded through the native bridge, checked, then saved; the main-window keys are fixed. */
export function KeysGroup() {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, ro, caps, native } = useSettings();
  const shown = useRowShown();
  const dev = useDevMode();
  const bridge = getBridge();
  const [recording, setRecording] = useState<string | null>(null);

  const check = async (id: string, combo: string): Promise<HotkeyCheck | null> => {
    try {
      return await bridge.settings.validateHotkey(id, combo);
    } catch (error) {
      const code = (error as BridgeError | null)?.code;
      const message = code === 'invalid_hotkey'
        ? bridge.platform === 'windows' ? t('keys.invalidWindows', { combo: hotkeyText(combo) }) : t('keys.invalidMac', { combo: hotkeyText(combo) })
        : t('keys.cantCheck');
      model.notify({ message, severity: 'warning', persistent: true });
      return null;
    }
  };
  const use = async (id: string, label: string, combo: string) => {
    const r = await check(id, combo);
    if (!r) return;
    if (!r.ok) return model.notify({ message: t('keys.taken', { combo: hotkeyText(combo), other: r.conflictWith, label }), severity: 'warning', persistent: true });
    model.set(id, combo);
  };
  const record = async (id: string, label: string) => {
    setRecording(id);
    try {
      const combo = await bridge.settings.recordHotkey(id);
      if (!combo) return model.notify({ message: t('keys.noKey', { label }) });
      await use(id, label, combo);
    } catch {
      model.notify({ message: t('keys.cantRecord', { label }), severity: 'warning', persistent: true });
    } finally {
      setRecording(null);
    }
  };
  const noHotkeys = !caps.hotkeys;
  const fixed: Array<[id: string, title: string, key: string]> = [
    ...pageKeys().map(([id, title, key]): [string, string, string] => [`hk_page_${id}`, title, key]),
    ['hk_cmdk', labelOf('hk_cmdk'), '⌘K'],
    // ⌘N opens the tasks page's editor, a developer tool.
    ...(dev ? [['hk_new', t('common:actions.assignTask'), '⌘N'] as [string, string, string]] : []),
    ['hk_find', t('keys.findSettings'), '⌘F'],
    ['hk_esc', t('keys.backHome'), 'Esc'],
  ];

  return (
    <>
      <SetSection title={t('keys.globalSection')} info={t('keys.globalInfo')}>
        {noHotkeys && <p className={styles.note}>{t('keys.noHotkeys')}</p>}
        {HOTKEYS.map((h) => {
          const label = labelOf(h.id);
          const desc = ((bridge.platform === 'windows' && h.windows) || h.desc)();
          const saved = model.value(h.id);
          const combo = typeof saved === 'string' ? saved : String(native?.rows[h.id]?.default ?? '—');
          const status = native?.statuses[h.id];
          const clash = combo === INPUT_SWITCH;
          // "" is no hot key: the shell registers nothing for it.
          const unset = combo === '';
          return (
            <SetRow
              key={h.id}
              id={h.id}
              title={label}
              desc={status ? hotkeyText(status) : clash ? (bridge.platform === 'windows' ? t('keys.clashWindows') : t('keys.clashMac')) : hotkeyText(desc)}
              descTone={status || clash ? 'bad' : undefined}
              control={
                <>
                  <KeyCell keys={unset ? undefined : capsOf(hotkeyText(combo))} none={unset} warn={clash} recording={recording === h.id} />
                  {clash && (
                    <Btn disabled={ro || recording !== null} onClick={() => void use(h.id, label, INPUT_SWITCH_FIX)}>
                      {t('keys.useFix', { combo: hotkeyText(INPUT_SWITCH_FIX) })}
                    </Btn>
                  )}
                  <Btn
                    loading={recording === h.id}
                    disabled={ro || noHotkeys || (recording !== null && recording !== h.id)}
                    disabledReason={recording ? t('keys.recording') : noHotkeys ? t('keys.noHotkeysShort') : t('keys.readOnly')}
                    onClick={() => void record(h.id, label)}
                  >
                    {t('keys.change')}
                  </Btn>
                  {!unset && (
                    <Btn disabled={ro || recording !== null} onClick={() => model.set(h.id, '')}>
                      {t('common:actions.clear')}
                    </Btn>
                  )}
                </>
              }
            />
          );
        })}
      </SetSection>

      <SetSection title={t('keys.mainSection')} right={t('keys.fixed')}>
        <Slab id="hk_main" variant="plate" label={t('keys.mainLabel')}>
          <div className={styles.fixedKeys}>
            {fixed
              .filter(([id]) => shown(id))
              .map(([id, title, key]) => (
                <span key={id} id={`set-${id}`} data-row={id}>
                  <Kbd variant="bar" items={[{ keys: capsOf(keyText(key)), label: title }]} />
                </span>
              ))}
            <Kbd variant="bar" items={[{ keys: ['Q', 'E'], label: t('keys.switchGroup') }]} />
          </div>
        </Slab>
      </SetSection>
    </>
  );
}
