/** The labels of the package profile items the name block's 人事档案 cells show, in this order, as the package writes them; 英文名 is the Latin name the plate already shows. */
const PROFILE_CHIPS = ['代号', '性别', '生日', '种族', '身份认证'] as const;

export const PROFILE_KEYS = { 代号: 'code', 性别: 'gender', 身份认证: 'identity', 生日: 'birthday', 种族: 'race' } as const;

const CODE_NAME = '代号';

/** The cells of `fields` that have a value, without the code name when it is her name. */
export const chips = (name: string, fields: readonly { label: string | null; value: string | null }[]) =>
  PROFILE_CHIPS.flatMap((label) => {
    const value = fields.find((f) => f.label === label)?.value;
    return value && !(label === CODE_NAME && value === name) ? [{ label, value }] : [];
  });
