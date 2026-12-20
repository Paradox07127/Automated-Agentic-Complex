// The i18n keys of a settings row's name and of its options' names.

/** A row's name: settingsItems `items.<key>`, a plug-in's its `plugins` name. */
export const itemKey = (key: string): string =>
  (key.startsWith('plugins.') ? `plugins:${key.slice('plugins.'.length)}` : `settingsItems:items.${key}`);

/** An option's name: settingsItems `options.<key>.<value>`; the notify rows share `options.notify`. */
export const optionKey = (key: string, value: string): string =>
  `settingsItems:options.${key.startsWith('notify_') ? 'notify' : key}.${value}`;
