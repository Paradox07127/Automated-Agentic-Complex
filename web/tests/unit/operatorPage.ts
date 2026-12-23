import type { OperatorProps } from '../../src/pages/character/Operator';

const noop = () => {};

/** What CharacterPage always hands the operator, for a test that renders it alone: no switch, a confirm that says yes at once. */
export const pageProps: Pick<OperatorProps, 'switching' | 'ask' | 'motionImport' | 'library' | 'onImportPackage' | 'onRemovePackage' | 'onExportPackage' | 'onRebuild' | 'importPicking' | 'onMotionsChanged'> = {
  switching: false,
  ask: (spec) => spec.onConfirm(),
  motionImport: { running: false, note: null, run: noop },
  library: { character: '', byId: {}, rename: noop, remove: noop, busy: false, error: null, refetch: noop },
  onImportPackage: noop,
  onRemovePackage: noop,
  onExportPackage: noop,
  onRebuild: noop,
  importPicking: null,
  onMotionsChanged: noop,
};
