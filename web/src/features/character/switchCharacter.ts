import type { FailureComponent } from '../../../../protocol/errors/errors.generated.ts';
import { getBridge, type CharacterSwitchResult } from '../../bridge';
import { bridgeFailure, failureLine, parseFailure, type Failure } from '../../domain/errorText';
import i18next from '../../i18n';

type SwitchStage = Extract<CharacterSwitchResult, { ok: false }>['stage'];

/** Why a switch stopped. `stage` is null when the shell did not get as far as one; `reason` is `failure` in one line;
 *  `component` is the part a code the table lacks is put down to. */
export interface SwitchFailure {
  stage: SwitchStage | null;
  reason: string;
  failure: Failure;
  component: FailureComponent;
}

const REFUSED = ['not_implemented', 'unavailable'] as const;
const refused = (code: string) =>
  (REFUSED as readonly string[]).includes(code) ? i18next.t(`character:switch.refused.${code as (typeof REFUSED)[number]}`) : undefined;

/** prepare and commit are agentd's steps, avatar the renderer's. */
const STAGE_PART: Record<SwitchStage, FailureComponent> = { prepare: 'agentd', avatar: 'renderer', commit: 'agentd' };

/** Brings `id` out on the desktop; null once she is there and agentd answers as her. */
export const switchCharacter = (id: string): Promise<SwitchFailure | null> =>
  getBridge()
    .character.switchTo(id)
    .then(
      (r) => {
        if (r.ok) return null;
        const failure = { ...parseFailure(r.reason), ...(r.detail ? { detail: r.detail } : {}) };
        const component = STAGE_PART[r.stage];
        return { stage: r.stage, reason: failureLine(failure, component), failure, component };
      },
      (e: unknown) => {
        const { code, detail } = bridgeFailure(e);
        const failure = { code: code ?? '', detail: detail ?? undefined };
        return { stage: null, reason: refused(failure.code) ?? failureLine(failure, 'shell'), failure, component: 'shell' };
      },
    );
