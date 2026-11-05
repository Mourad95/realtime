/**
 * Le contrat de la route, recopié de `hub/front`
 * `src/containers/score-editor/model/commands/types.ts` (spec Chopy §5).
 */

export const ERROR_CODES = ['unknown_command', 'invalid_params', 'not_applicable', 'empty_target', 'out_of_range', 'too_many_commands', 'confirmation_required', 'measure_broken'] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export const REFUSE_REASONS = ['out_of_scope', 'unsupported', 'ambiguous'] as const;
export type RefuseReason = (typeof REFUSE_REASONS)[number];

export const MAX_COMMANDS = 5;


export interface Target {
  scope: 'selection' | 'measures' | 'part' | 'all';
  fromMeasure?: number;
  toMeasure?: number;
  part?: number;
  staff?: number;
}

export interface AssistantCommand {
  command: string;
  target?: Target;
  params?: Record<string, unknown>;
}

/**
 * Jamais de texte du modèle dans la réponse (spec §5.1) : des commandes, ou un
 * code. `not_understood` : sortie du modèle inexploitable.
 */
export type ScoreEditReply = { commands: AssistantCommand[] } | { refuse: RefuseReason | 'not_understood' } | { clarify: 'ambiguous' };
