import { get, seg } from '../../bridge/agentd';

export interface ModSettingRow {
  id: string;
  name: string;
  /** Absent counts as `other`. */
  category?: 'clothing' | 'accessory' | 'hair' | 'color' | 'other';
  default: number;
  /** `name` is the mod's own, absent when it gives none; `hidden` marks the value that hides the part. */
  values: Array<{ value: number; name?: string; hidden?: boolean }>;
  icon?: string;
}

export interface ModSettingsTable {
  character: string;
  package_key: string;
  schema: string;
  /** `{}` when the package has no table. */
  appearances: Record<string, { settings: ModSettingRow[] }>;
}

/** Packages imported before `hidden` hold names of the importer's own where the mod gives none. */
const unnamed = (row: ModSettingRow): ModSettingRow => {
  const hides = row.values.some((v) => v.name === '隐藏');
  return {
    ...row,
    values: row.values.map((v) =>
      row.values.length === 2 && v.name === '隐藏' ? { value: v.value, hidden: true }
        : (row.values.length === 2 && hides && v.name === '显示') || v.name === `选项 ${v.value + 1}` ? { value: v.value } : v,
    ),
  };
};

export const readModSettings = async (character: string): Promise<ModSettingsTable> => {
  const table = await get<ModSettingsTable>(`/characters/${seg(character)}/mod-settings`);
  return { ...table, appearances: Object.fromEntries(Object.entries(table.appearances).map(([id, a]) => [id, { settings: a.settings.map(unnamed) }])) };
};
