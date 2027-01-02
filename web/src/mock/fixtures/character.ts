import type { CharacterProfile } from '../../domain';
import type { ModSettingsTable } from '../../pages/character/modSettingsTable';

export const CHARACTERS: CharacterProfile[] = [
  { id: 'si', name: '祀', en: 'JSSPSI', active: true },
  { id: 'voice_a', name: '佩丽卡', en: 'PELICA', active: false },
  { id: 'cedar', name: '陈千语', en: 'CHEN', active: false },
];

export const GENDERS: Readonly<Record<string, 'female' | 'male'>> = { si: 'female', voice_a: 'female', cedar: 'female' };

export const NO_VOICE: ReadonlySet<string> = new Set(['voice_a']);

/** Appearances per character (`CharacterEntry.appearances`). */
export const CHARACTER_LOOKS: Record<string, Array<{ id: string; name: string; desc: string; kind?: 'original' | 'imported'; importedAt?: number }>> = {
  si: [
    { id: 'daily', name: '日常', desc: '默认外观 · 便装', kind: 'original' },
    { id: 'uniform', name: '制服', desc: '外勤制服 · 带武器挂件', kind: 'original' },
    { id: 'imported_summer', name: '夏装', desc: '导入的外观模组', kind: 'imported', importedAt: new Date(2026, 9, 12, 21, 4).getTime() },
    { id: 'imported_field', name: '野外装', desc: '导入的外观模组', kind: 'imported', importedAt: new Date(2026, 9, 20, 9, 40).getTime() },
  ],
  voice_a: [{ id: 'daily', name: '日常', desc: '默认外观', kind: 'original' }],
  cedar: [
    { id: 'daily', name: '日常', desc: '默认外观', kind: 'original' },
    { id: 'imported_coat', name: '冬装', desc: '导入的外观模组', kind: 'imported', importedAt: new Date(2025, 11, 3, 18, 15).getTime() },
  ],
};

/** Switch tables per character and appearance (GET /characters/:id/mod-settings `appearances`); only 夏装 and 野外装 have one. */
export const MOD_SETTINGS: Record<string, ModSettingsTable['appearances']> = {
  si: {
    imported_summer: {
      settings: [
        { id: 'skirt', name: '裙长', category: 'clothing', default: 0, values: [{ value: 0, name: '长' }, { value: 1, name: '短' }] },
        { id: 'color', name: '配色', category: 'color', default: 0, values: [{ value: 0, name: '原色' }, { value: 1, name: '黑' }, { value: 2, name: '白' }] },
      ],
    },
    imported_field: {
      garments: { jacket: 0, gloves: 0 },
      settings: [
        { id: 'glow', name: 'glow', default: 0, values: [{ value: 0, name: '选项 1' }, { value: 1, name: '选项 2' }] },
        { id: 'tint', name: 'Hair Color', category: 'color', default: 0, values: [{ value: 0, name: 'Black' }, { value: 1, name: 'Red' }, { value: 2, name: 'Silver' }] },
        { id: 'jacket', name: '外套', category: 'clothing', default: 0, values: [{ value: 0, name: '显示' }, { value: 1, name: '隐藏' }] },
        { id: 'bag', name: '背包', category: 'accessory', default: 1, values: [{ value: 0, name: '隐藏' }, { value: 1, name: '显示' }] },
        { id: 'ponytail', name: '马尾', category: 'hair', default: 0, values: [{ value: 0, name: '显示' }, { value: 1, name: '隐藏' }] },
        { id: 'gloves', name: '手套', category: 'clothing', default: 1, values: [{ value: 0, name: '显示' }, { value: 1, name: '隐藏' }] },
        { id: 'pull_jacket', of: 'jacket', name: '外套', category: 'pull', default: 0, values: [{ value: 0 }, { value: 1, hidden: true }] },
        { id: 'pull_gloves', of: 'gloves', name: '手套', category: 'pull', default: 0, values: [{ value: 0 }, { value: 1, hidden: true }] },
        { id: 'pull_left_arm_2', name: 'left_arm_2', place: 'left_arm', category: 'pull', default: 0, values: [{ value: 0 }, { value: 1, hidden: true }] },
        { id: 'pull_left_arm_3', name: 'left_arm_3', place: 'left_arm', category: 'pull', default: 0, values: [{ value: 0 }, { value: 1, hidden: true }] },
      ],
    },
  },
};

/** The installed packages' install times (`CharacterEntry.installedAt`) and the user's imports in them (`imports`). */
export const PACKAGE_FACTS: Readonly<Record<string, { installedAt: number; imports: { outfits: number; motions: number } }>> = {
  si: { installedAt: new Date(2026, 9, 2, 10, 12).getTime(), imports: { outfits: 2, motions: 2 } },
  voice_a: { installedAt: new Date(2026, 8, 18, 16, 40).getTime(), imports: { outfits: 0, motions: 0 } },
  cedar: { installedAt: new Date(2025, 10, 30, 11, 5).getTime(), imports: { outfits: 1, motions: 1 } },
};

/** The prepare rejection switching to 陈千语 hits (CharacterSwitch hands the reason to the UI). */
export const SWITCH_REJECT = { id: 'cedar', stage: 'avatar', reason: '加载资源失败：资源包缺少待机动作 idle_01' } as const;
