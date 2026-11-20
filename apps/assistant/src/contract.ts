import type { Link, Page } from './guide/context';
import type { SlotAnswer, Slots } from './guide/questionnaire';
import type { GuideReply } from './guide/guide';
import type { Questions, Quota } from './store';

/**
 * Le contrat de la route, recopié de `hub/front`
 * `src/containers/score-editor/model/commands/types.ts` (spec Chopy §5).
 */

export const ERROR_CODES = ['unknown_command', 'invalid_params', 'not_applicable', 'empty_target', 'out_of_range', 'too_many_commands', 'confirmation_required', 'measure_broken', 'copied_score_write_different_notes', 'bars_are_named_act_on_their_notes_in_score', 'notes_are_selected_act_on_them', 'text_and_bar_are_given_write_the_lyrics', 'added_already_in_score_never_add_again_do_the_rest_or_refuse', 'new_part_needs_pitched_notes_in_every_bar_not_rests', 'new_bars_need_notes_on_every_staff_except_drums', 'notes_added_to_score_now_write_them', 'write_refused_write_real_notes_that_fit_each_bar', 'drum_part_takes_repeat_measure_or_insert_drum_never_write_notes', 'drum_part_can_be_added_or_answer_again', 'drum_bars_added_last_turn_still_silent_insert_drum_on_them', 'drum_part_hit_in_one_bar_only_repeat_it_on_the_bars_asked', 'drum_part_added_silent_insert_drum_on_bars_asked', 'new_track_not_added_send_add_track_then_write_notes', 'notes_added_for_these_bars_only_write_them', 'all_bars_written_now_tell_what_was_done'] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export const REFUSE_REASONS = ['out_of_scope', 'unsupported', 'ambiguous'] as const;
export type RefuseReason = (typeof REFUSE_REASONS)[number];

export const MAX_COMMANDS = 17;

export interface Target {
  scope: 'selection' | 'measures' | 'part' | 'all';
  fromMeasure?: number;
  toMeasure?: number;
  fromNote?: number;
  toNote?: number;
  part?: number;
  staff?: number;
}

/** La cible du piano roll (spec 2026-11-09-chopy-piano-roll §6.2), recopiée de `hub/front` `roll-assistant/rollTarget.ts`. */
export interface RollTarget {
  scope: 'selection' | 'bars' | 'track' | 'all';
  track?: number;
  fromBar?: number;
  toBar?: number;
  fromPitch?: number;
  toPitch?: number;
  piece?: string;
}

export interface AssistantCommand {
  command: string;
  target?: Target | RollTarget;
  params?: Record<string, unknown>;
}

/** Ce qu'il faut préciser (catalogue `31778462`) ; `ambiguous` : un front resté sur l'ancien catalogue. */
export type ClarifyCode = 'lyric_change' | 'note_position' | 'which_part' | 'which_notes' | 'which_value' | 'other' | 'ambiguous';

/**
 * Des commandes, ou un code ; `not_understood` : sortie du modèle inexploitable. Amendement de la spec §5.1 (spec
 * 2026-11-15-chopy-edition-reflechie §2.2) : un refus ou une question du modèle peut porter `say`, sa phrase dans la
 * langue de l'utilisateur, passée par `editSayFault` (`say.ts`) ; des commandes aussi (§2.2 bis), la phrase de `tell`.
 * Les commandes et les codes restent seuls à agir.
 */
export type ScoreEditReply =
  | { commands: AssistantCommand[]; say?: string }
  | { refuse: RefuseReason | 'not_understood' }
  | { clarify: ClarifyCode }
  | { refuse: RefuseReason; say: string }
  | { clarify: ClarifyCode; say: string };

/**
 * Le contrat du guide (`POST /v1/assistant/route`, `route/route.ts`), pour `hub/front` : ce que le front envoie et ce que
 * le service rend. Les valeurs des listes fermées viennent du code (`guide/context.ts`), jamais du modèle ni d'une URL.
 */
export type { Link, Page, PageKind, RouteApp, RouteMode, RouteSource, StepId } from './guide/context';
export type { Choice, Question, SlotAnswer, Slots } from './guide/questionnaire';
export type { GuideApp, Offer } from './guide/guide-prompt';
export type { GuideReply, GuideRoute } from './guide/guide';
export type { Questions } from './store';

/** Le corps du guide. `surface: 'hub'` : hors de l'éditeur, toutes les formes servies, aiguilleur sauté. */
export interface GuideRequest {
  surface: 'hub' | 'editor' | 'score' | 'roll';
  request: string;
  /** `true` sait la réponse simple, `2` sait aussi `cancel` et `human`, `3` conduit aussi le questionnaire (`ask`, `route`). */
  guide?: true | 2 | 3;
  app?: string;
  lang?: string;
  /** Une valeur inconnue devient absente côté service. */
  page?: Page;
  /** Titre et auteur d'un lien collé : texte non fiable, borné à 120 caractères. */
  link?: Link;
  /** La mémoire commune de la conversation ; la réponse du guide s'y ajoute comme `{ question, say }`. */
  history?: unknown[];
  /** La puce cliquée du questionnaire (guide 3) : le code seul répond, sans modèle ni question décomptée. */
  answer?: SlotAnswer;
  /** Les réponses déjà données au questionnaire, celles du dernier `ask` ou `route` reçu (`slots`). */
  answers?: Slots;
}

/**
 * Les refus typés du guide : `quota_exceeded` (forfait d'édition, seulement pour l'Édition et l'Analyse) et
 * `questions_exceeded` (compteur mensuel des questions, distinct), tous deux en `402`.
 */
export type GuideRefusal = { error: 'questions_exceeded'; questions: Questions } | { error: 'quota_exceeded'; quota: Quota };

/** La réponse `200` du guide : la forme choisie, le forfait d'édition et les questions restantes. */
export interface GuideResponse {
  turnId: string;
  guide: GuideReply;
  quota: Quota;
  questions: Questions;
}
