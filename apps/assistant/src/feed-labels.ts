import type { ClarifyCode, ErrorCode, RefuseReason } from './contract';
import type { GuardFault } from './analysis/guard';
import type { SayFault } from './say';

/**
 * Les libellés du fil Slack de Chopy (`feed.ts`) : ce qu'un lecteur du canal comprend sans connaître le catalogue.
 * Une commande absente d'ici s'affiche telle quelle : un catalogue plus récent ne casse jamais le fil, mais
 * `feed.spec.ts` échoue. Les codes du contrat (`contract.ts`) sont typés : un code ajouté sans libellé ne compile pas.
 */

/** Une commande du catalogue (`catalog/catalogs/*.json`), à l'infinitif. */
export const COMMAND_LABELS: Record<string, string> = {
  transpose: 'Transposer',
  step_diatonic: 'Décaler sur la gamme',
  set_accidental: 'Altérer',
  set_duration: 'Changer la durée',
  set_tie: 'Lier',
  merge_tied: 'Fusionner les notes liées',
  set_alter: 'Poser une altération',
  to_rest: 'Changer en silence',
  to_note: 'Changer en note',
  delete: 'Effacer',
  merge_rests: 'Regrouper les silences',
  set_mark: 'Poser un signe',
  set_fingering: 'Poser un doigté',
  set_fingerings: 'Poser des doigtés',
  auto_fingering: 'Doigté automatique',
  set_technique: 'Poser une indication de jeu',
  move_notes: 'Déplacer des notes',
  shift_time: 'Décaler dans le temps',
  insert_note: 'Insérer une note',
  write_notes: 'Écrire des notes',
  set_string: 'Changer de corde',
  set_drum_piece: 'Changer d’élément de batterie',
  step_drum_piece: 'Passer à l’élément voisin',
  set_hihat: 'Ouvrir ou fermer le charleston',
  set_drum_mark: 'Poser un signe de batterie',
  insert_drum: 'Insérer un coup de batterie',
  replace_drum_piece: 'Remplacer un élément de batterie',
  repeat_measure: 'Répéter une mesure',
  set_title: 'Changer le titre',
  set_composer: 'Changer le compositeur',
  set_tempo: 'Changer le tempo',
  set_time_signature: 'Changer la mesure',
  limit_chords: 'Alléger les accords',
  simplify_notes: 'Simplifier les notes',
  respell: 'Réécrire les altérations',
  add_measures: 'Ajouter des mesures',
  remove_measures: 'Retirer des mesures',
  set_clef: 'Changer la clé',
  transpose_score: 'Transposer la partition',
  transpose_to_key: 'Transposer dans une tonalité',
  add_part: 'Ajouter une partie',
  remove_part: 'Retirer une partie',
  rename_part: 'Renommer une partie',
  reorder_part: 'Déplacer une partie',
  set_part_visible: 'Afficher ou masquer une partie',
  change_part_type: 'Changer d’instrument',
  set_tab_mode: 'Changer l’affichage tablature',
  scale_durations: 'Doubler ou réduire de moitié les durées',
  set_note_names: 'Afficher ou masquer les noms des notes',
  set_tuning: 'Changer l’accordage',
  set_sax_transposition: 'Changer la transposition du saxophone',
  split_hands: 'Répartir entre les deux mains',
  simplify_rhythm: 'Simplifier le rythme',
  clean_short_notes: 'Nettoyer les notes trop courtes',
  distribute_lyrics: 'Répartir des paroles',
  replace_lyric: 'Remplacer des paroles',
  set_lyrics: 'Écrire des paroles',
  read_notes: 'Lire des notes',
  set_pitch: 'Changer la hauteur',
  duplicate_notes: 'Dupliquer des notes',
  move_to_track: 'Déplacer vers une autre piste',
  remove_overlaps: 'Supprimer les chevauchements',
  quantize: 'Quantifier',
  set_velocity: 'Changer la vélocité',
  scale_velocity: 'Mettre la vélocité à l’échelle',
  velocity_ramp: 'Faire un crescendo de vélocité',
  write_cc: 'Écrire un contrôleur MIDI',
  clear_cc: 'Effacer un contrôleur MIDI',
  write_sustain: 'Écrire la pédale',
  pedal_each_bar: 'Pédale à chaque mesure',
  clear_sustain: 'Effacer la pédale',
  set_instrument: 'Changer l’instrument de la piste',
  rename_track: 'Renommer une piste',
  add_track: 'Ajouter une piste',
  duplicate_track: 'Dupliquer une piste',
  remove_track: 'Retirer une piste',
  set_mute: 'Couper ou rétablir une piste',
  set_solo: 'Mettre une piste en solo',
  set_volume: 'Changer le volume',
  set_pan: 'Changer le panoramique',
};

/**
 * La question que le front affiche pour chaque `clarify` (`hub/front`
 * `src/containers/score-editor/ui/assistant/chopyReply.ts` et `chopyTexts.ts`, `score_editor_chopy_clarify_*`), en
 * substance. `other` et `ambiguous` y reçoivent la question générique.
 */
export const CLARIFY_QUESTIONS: Record<ClarifyCode, string> = {
  lyric_change: 'Quelle mesure, et quels mots ?',
  note_position: 'Quelle note ajouter, et où ?',
  which_part: 'Quel instrument ?',
  which_notes: 'Quelles notes ? Donnez les mesures.',
  which_value: 'Quelle valeur ? Donnez un nombre.',
  other: 'Pouvez-vous préciser ? Quelles mesures, quel instrument ?',
  ambiguous: 'Pouvez-vous préciser ? Quelles mesures, quel instrument ?',
};

/** Le motif d'un nouvel essai, renvoyé par le front (`ErrorCode`, `contract.ts`). */
export const RETRY_REASONS: Record<ErrorCode, string> = {
  unknown_command: 'commande inconnue',
  invalid_params: 'paramètres invalides',
  not_applicable: 'commande inapplicable ici',
  empty_target: 'cible vide',
  out_of_range: 'hors de la partition',
  too_many_commands: 'trop de commandes',
  confirmation_required: 'confirmation requise',
  measure_broken: 'mesure cassée',
  copied_score_write_different_notes: 'notes recopiées à l’identique',
  bars_are_named_act_on_their_notes_in_score: 'les mesures étaient nommées',
  notes_are_selected_act_on_them: 'des notes étaient sélectionnées',
  text_and_bar_are_given_write_the_lyrics: 'le texte et la mesure étaient donnés',
  added_already_in_score_never_add_again_do_the_rest_or_refuse: 'la place était déjà créée',
  new_part_needs_pitched_notes_in_every_bar_not_rests: 'la nouvelle partie restait vide',
  notes_added_to_score_now_write_them: 'notes lues, reste à écrire',
  notes_added_for_these_bars_only_write_them: 'notes lues par tranche, reste à écrire',
  all_bars_written_now_tell_what_was_done: 'toutes les tranches écrites, reste la phrase',
  write_refused_write_real_notes_that_fit_each_bar: 'écriture refusée',
  new_bars_need_notes_on_every_staff_except_drums: 'nouvelles mesures sans notes',
  drum_part_takes_repeat_measure_or_insert_drum_never_write_notes: 'batterie écrite en notes',
  drum_part_can_be_added_or_answer_again: 'refus sans les outils de batterie',
  drum_bars_added_last_turn_still_silent_insert_drum_on_them: 'batterie muette sur les mesures ajoutées',
  drum_part_hit_in_one_bar_only_repeat_it_on_the_bars_asked: 'batterie frappée sur une seule mesure',
  drum_part_added_silent_insert_drum_on_bars_asked: 'batterie ajoutée sans coup',
  new_track_not_added_send_add_track_then_write_notes: 'piste neuve jamais créée',
};

/** Le refus du modèle (`RefuseReason`) ; `not_understood` se journalise en `invalid` (`judge.ts`), sans libellé. */
const REFUSE_LABELS: Record<RefuseReason, string> = {
  out_of_scope: 'hors du champ de l’éditeur',
  unsupported: 'pas encore possible dans l’éditeur',
  ambiguous: 'demande trop vague',
};

/** Le blocage avant le modèle (`JournalEntry.code` d'un tour `blocked`, `journal.ts`). */
const BLOCKED_LABELS: Record<string, string> = {
  quota_exceeded: 'forfait du mois épuisé',
  retries_exhausted: 'relances gratuites de la demande épuisées',
  questions_exceeded: 'questions du mois au guide épuisées',
  quota_hour: 'trop de demandes dans l’heure',
  quota_day: 'trop de demandes dans la journée',
  assistant_paused: 'plafond de dépense mensuel atteint',
  abuse: 'compte bloqué après des demandes hors sujet',
};

/** Le refus propre à l'Analyse : elle le journalise en `refuse`, l'Édition en `invalid`. */
const ANALYSIS_REFUSE_LABELS: Record<string, string> = { not_understood: 'question non comprise' };

/** La raison d'un refus du modèle ou d'un blocage avant lui (`JournalEntry.code`). */
export const REASONS: Record<string, string> = { ...REFUSE_LABELS, ...ANALYSIS_REFUSE_LABELS, ...BLOCKED_LABELS };

/** Le libellé d'une clé venue du journal, sans jamais lire le prototype (`constructor`, `toString`…). */
export function labelIn<K extends string>(labels: Record<K, string>, key: string | undefined): string | undefined {
  return key !== undefined && Object.hasOwn(labels, key) ? labels[key as K] : undefined;
}

/** Le motif d'une réponse `say` rejetée par le validateur commun (`say.ts`), journalisé en `say_<motif>`. */
export const SAY_FAULTS: Record<SayFault, string> = {
  not_text: 'pas du texte',
  empty: 'texte vide',
  too_long: 'texte trop long',
  control: 'caractère de contrôle',
  invisible: 'caractère invisible',
  link: 'lien',
  html: 'balise HTML',
  email: 'adresse mail',
  domain: 'domaine nu',
  code: 'nom de commande ou de code',
};

/** Le motif d'une réponse de l'Analyse arrêtée par sa garde de sortie (`analysis/guard.ts`, D9), journalisé en `guard_<motif>`. */
export const GUARD_FAULTS: Record<GuardFault, string> = {
  canary: 'marqueur secret des consignes',
  vendor: 'nom du fournisseur',
  key: 'clé',
  secret_like: 'secret probable',
  env_name: 'nom de variable d’environnement',
};
