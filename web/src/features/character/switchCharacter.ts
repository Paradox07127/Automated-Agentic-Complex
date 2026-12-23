import type { FailureComponent } from '../../../../protocol/errors/errors.generated.ts';
import { getBridge, type CharacterSwitchResult } from '../../bridge';
import { bridgeFailure, failureLine, parseFailure, type Failure } from '../../domain/errorText';
import i18next from '../../i18n';

type SwitchStage = Extract<CharacterSwitchResult, { ok: false }>['stage'];

/** Why a switch stopped. `stage` is null when it did not begin; `reason` is `failure` in one line;
 *  `component` is the part a code the table lacks is put down to. */
export interface SwitchFailure {
  stage: SwitchStage;
  reason: string;
  failure: Failure;
  component: FailureComponent;
}

const REFUSED = ['not_implemented', 'unavailable'] as const;
const refused = (code: string) =>
  (REFUSED as readonly string[]).includes(code) ? i18next.t(`character:switch.refused.${code as (typeof REFUSED)[number]}`) : undefined;

/** The part each stage runs in. */
const STAGE_PART: Record<NonNullable<SwitchStage>, FailureComponent> = { avatar: 'renderer', commit: 'agentd' };

/** Brings `id` out on the desktop; null once she is there and agentd answers as her. */
export const switchCharacter = (id: string): Promise<SwitchFailure | null> =>
  getBridge()
    .character.switchTo(id)
    .then(
      (r) => {
        if (r.ok) return null;
        const failure = { ...parseFailure(r.reason), ...(r.detail ? { detail: r.detail } : {}) };
        const component = r.stage ? STAGE_PART[r.stage] : 'shell';
        return { stage: r.stage, reason: failureLine(failure, component), failure, component };
      },
      (e: unknown) => {
        const { code, detail } = bridgeFailure(e);
        const failure = { code: code ?? '', detail: detail ?? undefined };
        return { stage: null, reason: refused(failure.code) ?? failureLine(failure, 'shell'), failure, component: 'shell' };
      },
    );
