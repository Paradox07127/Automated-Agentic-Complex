import type { CharacterEntry } from '../../src/bridge';
import { MOTIONS, STATE_WITH_CAUSES } from '../../src/mock/character';
import { CHARACTER_LOOKS } from '../../src/mock/fixtures';
import { PageReads } from '../../src/features/fix';
import { Operator, type OperatorProps } from '../../src/pages/character/Operator';

const noop = () => {};

export const SI: CharacterEntry = { id: 'si', name: '示例乙', en: 'SI', active: true, voice: true, appearances: CHARACTER_LOOKS.si ?? [] };

/** The operator as CharacterPage renders it: 示例乙 alone, no switch, a confirm that says yes at once. It reads through react-query. */
export function OperatorPage(over: Partial<OperatorProps>) {
  return (
    <PageReads><Operator
      roster={[SI]}
      current="si"
      sw={{ state: { phase: 'idle' }, request: noop, retry: noop, dismiss: noop }}
      switching={false}
      offline={false}
      backoff={null}
      onRestart={noop}
      actions={MOTIONS}
      motionsUnread={false}
      onMotionsChanged={noop}
      motionImport={{ running: false, note: null, run: noop }}
      library={{ character: '', byId: {}, rename: noop, remove: noop, busy: false, list: { status: 'success', data: [] }, refetch: noop }}
      onImportPackage={noop}
      onRemovePackage={noop}
      onExportPackage={noop}
      onRebuild={noop}
      importPicking={null}
      charState={STATE_WITH_CAUSES}
      toast={noop}
      ask={(spec) => spec.onConfirm()}
      {...over}
    /></PageReads>
  );
}
