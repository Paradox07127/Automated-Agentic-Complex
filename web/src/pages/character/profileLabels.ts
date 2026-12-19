/** The labels of the package profile items the name block's 人事档案 cells show, in this order, as the package writes them; 英文名 is the Latin name the plate already shows. */
export const PROFILE_CHIPS = ['代号', '性别', '生日', '种族', '身份认证'] as const;

/** Each cell's `character:profile.*` key, which shows its label in the interface's language. */
export const PROFILE_KEYS = { 代号: 'code', 性别: 'gender', 身份认证: 'identity', 生日: 'birthday', 种族: 'race' } as const;

/** The profile item that holds her code name. */
export const CODE_NAME = '代号';
