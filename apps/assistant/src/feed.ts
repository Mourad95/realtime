import { GUARD_CODE } from './analysis/guard';
import { CLARIFY_QUESTIONS, COMMAND_LABELS, GUARD_FAULTS, labelIn, REASONS, RETRY_REASONS, SAY_FAULTS } from './feed-labels';
import type { AssistantJournal, JournalEntry, JournalResult } from './journal';
import { redact } from './redact';
import { SAY_CODE } from './say';
import type { SlackMessage } from './slack/slack-webhook';

/**
 * Le fil des conversations avec Chopy, en direct sur Slack (#chopy-messages, demandé par Joris le 2026-11-09) : chaque
 * tour journalisé y part aussi, lisible d'un coup d'œil. La demande, ce que Chopy a fait ou demandé, en français, puis
 * le contexte du tour en une ligne courte. Le texte libre passe par `redact` (e-mails, numéros, liens), comme dans
 * l'archive : la demande, la question posée, et la phrase `say` d'une réponse (spec 2026-11-10-chopy-analyse-musicale
 * §4.4). Une phrase `say` rejetée se montre en code, sur une ligne, sans ses caractères invisibles (`redact`).
 * L'adresse du compte ouvre la ligne de contexte, pour reconnaître l'utilisateur (demande du 2026-11-12, qui lève le
 * choix du 2026-11-09 de n'en joindre aucun identifiant) ; elle reste hors du journal (`JournalEntry.email`). Slack
 * gratuit efface au-delà d'un an (aide Slack « Message and file retention », relevé du 2026-11-09) : la purge d'un
 * compte supprimé (`erase.ts`) n'atteint pas le canal. La conversation et la référence du tour renvoient au journal
 * (`db_chopy_turns`).
 *
 * Le fil décore le journal : le parcours d'une demande ne change pas. L'envoi ne s'attend jamais et n'échoue jamais
 * vers la demande ; un refus avant le modèle ne se poste qu'une fois par compte, raison et heure, comme son document au
 * journal ; une annulation (« Annuler ») se poste, une modification appliquée non : c'est l'issue attendue d'un tour à
 * commandes, et une application ratée se lit déjà au tour suivant (« 2e essai : … »).
 */

export type FeedJournal = Pick<AssistantJournal, 'record' | 'recordBlocked' | 'mark'>;
export type EnvTag = 'PROD' | 'PREPROD';

const REQUEST_MAX = 1500;
const TEXT_MAX = 150;
/** L'adresse dans le fil, caractères invisibles rendus visibles compris. */
const EMAIL_MAX = 300;
const COMMANDS_MAX = 10;
const PARAMS_MAX = 120;
/** La valeur texte d'un paramètre (titre, paroles, nom de partie). */
const VALUE_MAX = 60;
/** Les paramètres montrés d'une commande : `insert_note` en a le plus, 8 (`input_schema` des catalogues) ; une clé hors format va en code. */
const PAIRS_MAX = 8;
/** Les paramètres d'une ligne, en caractères : au-delà, les suivants se comptent. */
const PAIRS_BUDGET = 240;
const KEY = /^[a-z][a-z0-9_]{0,29}$/i;
const KEY_MAX = 30;
/** Les mesures de `write_notes` montrées une par une ; les suivantes se comptent. */
const BARS_MAX = 3;
/** Les notes d'une mesure de `write_notes` : trois mesures tiennent dans `PARAMS_MAX`. */
const BAR_NOTES_MAX = PARAMS_MAX / BARS_MAX;
const CALLS_MAX = 300;
/** Le texte d'un bloc `section` : 3 000 caractères au plus (docs.slack.dev, « Section block »). */
const SECTION_MAX = 2900;
const UNDONE_MAX = 10_000;

const HEADLINES: Record<JournalResult, string> = {
  commands: '✏️ Chopy a modifié la partition',
  say: '💬 Chopy répond à une question',
  clarify: '❓ Chopy demande une précision',
  refuse: '🙅 Chopy décline la demande',
  reroute: '↪️ Chopy renvoie vers Modifier',
  route: '🔀 Chopy aiguille la demande',
  invalid: '⚠️ Réponse de Chopy rejetée par le juge',
  refusal: '🛑 Le modèle a refusé de répondre',
  provider_error: '🔥 Anthropic n’a pas répondu',
  blocked: '⛔ Demande arrêtée avant Chopy',
};
/** Un tour qui n'a rendu que `read_notes` : il lit la partition, n'y touche pas. */
const READ_HEADLINE = '👀 Chopy relit des notes avant d’écrire';
/** Une réponse du guide (route `product` de l'aiguilleur) : une question sur le service, pas sur la partition. */
const GUIDE_HEADLINE = '🧭 Chopy guide sur le service';
/** Les autres formes du guide (`guide.ts` `codeOf`), reconnues à leur code de journal. */
const GUIDE_FORM_HEADLINES: Record<string, string> = {
  ask: '🧭 Chopy guide : question à choix',
  route: '🧭 Chopy guide : route vers une app',
  route_refused: '🧭 Chopy guide : route refusée par le code',
  cancel: '🧭 Chopy guide : résiliation (code fixe)',
  human: '🧭 Chopy guide : escalade vers l’équipe (code fixe)',
};
/** Une réponse `say` rejetée par le validateur commun (`say.ts`), et non par le juge des commandes. */
const SAY_REJECTED_HEADLINE = '⚠️ Réponse de Chopy rejetée par le contrôle du texte';
/** Un appel non tenté faute de temps (`guide.ts` `inTime`, code `deadline`) : le fournisseur n'a pas été appelé. */
const DEADLINE_HEADLINE = '⏱️ Tour hors délai : Chopy n’a pas été appelé';

/** Les trois caractères que Slack demande d'échapper dans un texte (docs.slack.dev, « Formatting text for app surfaces »). */
const escape = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** Un caractère hors du plan de base (emoji) tient sur deux unités : une coupe entre les deux laisse un demi-caractère. */
const HALF = /[\uD800-\uDBFF]$/;
/** Coupe un texte déjà échappé sans laisser d'entité entamée : `&`, `<`, `>` y comptent jusqu'à cinq caractères. */
const clip = (escaped: string, max: number): string => (escaped.length > max ? `${escaped.slice(0, max).replace(HALF, '').replace(/&[a-z]*$/, '')}…` : escaped);
const clean = (text: string, max: number): string => clip(escape(redact(text)), max);
const code = (text: string): string => `\`${escape(text).replace(/`/g, "'")}\``;
/**
 * Ce qui ne s'affiche pas ou trompe la lecture : contrôle, format (inversion de sens U+202E, ZWNJ U+200C), ignorable
 * (remplissage Hangul U+3164), blanc braille U+2800. Le HUB accepte ces caractères dans une adresse.
 */
const INVISIBLE = /[\p{C}\p{Default_Ignorable_Code_Point}\u2800]/gu;
/** Chaque caractère invisible devient son code, `‹U+202E›` : deux adresses qui ne diffèrent que par un caractère invisible restent distinctes à l'œil. */
const visible = (text: string): string => text.replace(INVISIBLE, (char) => `‹U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}›`);
/** Coupe un texte brut, avant tout échappement. */
const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max).replace(HALF, '')}…` : text);
/** Une valeur venue du modèle, sur une ligne et en code : ni saut de ligne ni mise en forme Slack n'en sortent. */
const literal = (text: string, max: number): string => code(cut(redact(text).replace(/\s+/g, ' ').trim(), max));
const short = (id: string): string => id.slice(0, 8);
const decimal = (value: number, digits: number): string => value.toFixed(digits).replace('.', ',');
const plural = (count: number, one: string, many: string): string => `${count} ${count > 1 ? many : one}`;
const prefixOf = (envTag: EnvTag): string => (envTag === 'PROD' ? '' : `[${envTag}] `);

/** Chaque ligne citée prend deux caractères de plus : la citation entière se recoupe au bloc. */
const quote = (request: string): string =>
  clip(
    clean(request, REQUEST_MAX)
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n'),
    SECTION_MAX - 100,
  );

const reasonOf = (reason: string | undefined): string => {
  if (!reason) return 'non précisée';
  const label = labelIn(REASONS, reason);
  return label ? `${label} (${code(reason)})` : code(reason);
};

/** La cible d'une commande : celle de la partition (`fromMeasure`, `part`) ou celle du piano roll (`fromBar`, `track`). */
interface Target {
  scope?: string;
  fromMeasure?: number;
  toMeasure?: number;
  part?: number;
  fromBar?: number;
  toBar?: number;
  track?: number;
  fromPitch?: number;
  toPitch?: number;
  piece?: string;
}

/** Un nombre tel quel, une valeur absente en tiret, toute autre en code : le mrkdwn n'interprète rien du modèle. */
const valueOf = (value: unknown, max = VALUE_MAX): string => {
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return literal(value, max);
  return value !== null && (typeof value === 'object' || typeof value === 'boolean') ? literal(JSON.stringify(value), max) : '—';
};

/**
 * Les éléments qui tiennent dans `budget` caractères, `max` au plus, puis le compte des autres : rien ne se coupe au
 * milieu d'un élément (un span code entamé resterait ouvert). Le premier passe toujours, borné par ailleurs.
 */
function fit(items: string[], max: number, budget: number, more: (left: number) => string): string[] {
  const kept: string[] = [];
  let used = 0;
  for (const item of items.slice(0, max)) {
    if (kept.length > 0 && used + item.length > budget) break;
    kept.push(item);
    used += item.length + 2;
  }
  if (items.length > kept.length) kept.push(more(items.length - kept.length));
  return kept;
}

/** Une mesure, ou une plage de mesures. */
const rangeOf = (from: unknown, to: unknown): string => (to === undefined || to === from ? ` mesure ${valueOf(from)}` : ` mesures ${valueOf(from)}–${valueOf(to)}`);

/** La portée seule : sélection, tout, partie ou piste, sinon les mesures (de la partition ou du roll). */
function scopeOf(target: Target): string {
  if (target.scope === 'selection') return ' sélection';
  if (target.scope === 'all') return ' toute la partition';
  if (target.scope === 'part') return ` partie ${valueOf(target.part)}`;
  if (target.scope === 'track') return ` piste ${valueOf(target.track)}`;
  if (target.fromMeasure !== undefined) return rangeOf(target.fromMeasure, target.toMeasure);
  return target.fromBar === undefined ? ` ${valueOf(target.scope)}` : rangeOf(target.fromBar, target.toBar);
}

/** Les hauteurs (MIDI) visées : une plage, ou une seule borne. */
function pitchesOf(from: number | undefined, to: number | undefined): string {
  if (from === undefined && to === undefined) return '';
  if (to === undefined) return `hauteurs ≥ ${valueOf(from)}`;
  return from === undefined ? `hauteurs ≤ ${valueOf(to)}` : `hauteurs ${valueOf(from)}–${valueOf(to)}`;
}

/** Ce qui restreint toute portée du roll : la piste, la plage de hauteurs (MIDI), la pièce de batterie. */
function filtersOf({ scope, track, fromPitch, toPitch, piece }: Target): string[] {
  const pitches = pitchesOf(fromPitch, toPitch);
  return [track !== undefined && scope !== 'track' && `piste ${valueOf(track)}`, pitches, piece !== undefined && `pièce ${valueOf(piece)}`].filter(
    (item): item is string => Boolean(item),
  );
}

/** La cible d'une commande ; chaque valeur passe par `valueOf`, comme les paramètres. */
function targetOf(target: Target | undefined): string {
  if (!target) return '';
  return [scopeOf(target), ...filtersOf(target)].join(', ');
}

type Command = { command: string; target?: Target; params?: unknown };

const labelOf = (command: string): string => labelIn(COMMAND_LABELS, command) ?? literal(command, VALUE_MAX);

/** Les notes de `write_notes`, mesure par mesure (`measure` dans la partition, `bar` dans le roll), dans la notation du catalogue. */
function barsOf(bars: unknown): string {
  if (!Array.isArray(bars)) return '';
  const shown = bars.slice(0, BARS_MAX).map((bar: { measure?: unknown; bar?: unknown; notes?: unknown }) => `mes. ${valueOf(bar?.measure ?? bar?.bar)} : ${valueOf(bar?.notes, BAR_NOTES_MAX)}`);
  if (bars.length > BARS_MAX) shown.push(`… et ${plural(bars.length - BARS_MAX, 'autre mesure', 'autres mesures')}`);
  return shown.join(', ');
}

/** `write_notes` : la partie et la portée (main droite ou gauche au piano), ou la piste du roll, puis les mesures. */
const writeOf = ({ part, track, staff, bars }: Record<string, unknown>): string =>
  [part !== undefined && `partie ${valueOf(part)}`, track !== undefined && `piste ${valueOf(track)}`, staff !== undefined && `portée ${valueOf(staff)}`, barsOf(bars)]
    .filter(Boolean)
    .join(', ');

/** Les paramètres en `clé valeur`, sans le JSON : `on` vrai va de soi, faux se dit « retrait ». */
function paramsOf(command: string, params: unknown): string {
  if (params === undefined || params === null) return '';
  if (typeof params !== 'object' || Array.isArray(params)) return valueOf(params, PARAMS_MAX);
  const { on, ...rest } = params as Record<string, unknown>;
  if (command === 'write_notes') return writeOf(rest);
  const pairs = Object.entries(rest).map(([key, value]) => `${KEY.test(key) ? key : literal(key, KEY_MAX)} ${valueOf(value)}`);
  if (on === false) pairs.unshift('retrait');
  return fit(pairs, PAIRS_MAX, PAIRS_BUDGET, (left) => `… et ${plural(left, 'autre', 'autres')}`).join(', ');
}

/**
 * La réponse rendue, une commande par ligne ; tronquée au journal, elle se résume aux noms des commandes. `room` : la
 * place laissée à la phrase qui suit (`toldOf`).
 */
function commandLines({ answer, commands = [] }: JournalEntry, room = 100): string {
  let parsed: Command[];
  try {
    parsed = JSON.parse(answer ?? '') as Command[];
    if (!Array.isArray(parsed)) throw new Error('pas une liste');
  } catch {
    parsed = commands.map((command) => ({ command }));
  }
  const lines = parsed.map((item) => {
    const { command, target, params } = item !== null && typeof item === 'object' ? item : ({ command: item } as { command: unknown; target?: Target; params?: unknown });
    const name = typeof command === 'string' ? command : '';
    const shown = paramsOf(name, params);
    return `• ${name ? labelOf(name) : valueOf(command)}${targetOf(target)}${shown ? ` · ${shown}` : ''}`;
  });
  return fit(lines, COMMANDS_MAX, SECTION_MAX - room, (left) => `… et ${plural(left, 'autre commande', 'autres commandes')}`).join('\n');
}

/** La question lue par l'utilisateur : texte libre de l'ancien catalogue, sinon celle du code, générique par défaut. */
const questionOf = (entry: JournalEntry): string =>
  entry.question ? clean(entry.question.replace(/\s+/g, ' '), REQUEST_MAX) : (labelIn(CLARIFY_QUESTIONS, entry.code) ?? CLARIFY_QUESTIONS.other);

/** Le préfixe du contrôle qui a rejeté la phrase, et ses libellés : le validateur commun (`say.ts`) ou la garde de l'Analyse (D9). */
const TEXT_CHECKS: readonly { prefix: string; labels: Record<string, string> }[] = [
  { prefix: SAY_CODE, labels: SAY_FAULTS },
  { prefix: GUARD_CODE, labels: GUARD_FAULTS },
];
const textCheckOf = ({ result, code: reason }: JournalEntry) => (result === 'invalid' ? TEXT_CHECKS.find(({ prefix }) => reason?.startsWith(prefix)) : undefined);
const sayRejected = (entry: JournalEntry): boolean => textCheckOf(entry) !== undefined;

/**
 * Le rejet d'un tour : les appels refusés par le juge, la phrase refusée par un contrôle de texte, ou une sortie
 * illisible (Analyse, aiguilleur), en code sur une ligne.
 */
function rejectedOf(entry: JournalEntry): string {
  if (entry.calls) return `Appels rejetés : ${clean(entry.calls, CALLS_MAX)}`;
  const check = textCheckOf(entry);
  if (!check) return entry.answer ? `Sortie illisible : ${literal(entry.answer, CALLS_MAX)}` : 'Sortie illisible.';
  const reason = entry.code ?? '';
  const label = labelIn(check.labels, reason.slice(check.prefix.length));
  return `Texte rejeté : ${label ? `${label} (${code(reason)})` : code(reason)} · ${literal(entry.answer ?? '', CALLS_MAX)}`;
}

/**
 * La phrase de l'Édition (spec 2026-11-15-chopy-edition-reflechie §2.2) : sur un `clarify` ou un `refuse`, dans
 * `answer`, elle remplace la question du code ; sur des commandes (§2.2 bis), dans `say`. Rejetée (`sayRejected`), le
 * fil montre son motif et son texte, l'utilisateur ayant lu le texte tout fait du front.
 */
function editSaidOf(entry: JournalEntry, said = entry.answer): string | null {
  if (entry.sayRejected) {
    const label = labelIn(SAY_FAULTS, entry.sayRejected.slice(SAY_CODE.length));
    return `Phrase rejetée : ${label ? `${label} (${code(entry.sayRejected)})` : code(entry.sayRejected)} · ${literal(said ?? '', CALLS_MAX)}`;
  }
  return said ? `Chopy : « ${clean(said, SECTION_MAX - 100)} »` : null;
}

/** Les commandes rendues, puis la phrase de `tell` qui les accompagne, bornée à `TOLD_MAX` (la phrase en fait 300 au plus). */
const TOLD_MAX = 500;
const toldOf = (entry: JournalEntry): string => {
  if (entry.say === undefined) return commandLines(entry);
  return [commandLines(entry, 100 + TOLD_MAX), editSaidOf(entry, clean(entry.say, TOLD_MAX))].filter(Boolean).join('\n');
};

const clarifyOf = (entry: JournalEntry): string => {
  const said = editSaidOf(entry);
  return said && !entry.sayRejected ? said : [`Chopy : « ${questionOf(entry)} »`, said].filter(Boolean).join('\n');
};

/** La forme d'une réponse du guide, lue dans le préfixe de son code : `ask:format=pdf,midi`, `route:app/mode/source`, `cancel`, `human:no_account`. */
const guideFormOf = (code = 'none'): string | undefined => {
  const form = code.split(/[:=]/)[0] ?? '';
  return Object.hasOwn(GUIDE_FORM_HEADLINES, form) ? form : undefined;
};

/** L'offre et l'app conseillée du guide, lues dans son code (`galaxy+bandconvert`, `guide.ts` `guideCode`). */
function guidedOf(code = 'none'): string[] {
  const [offer = 'none', app] = code.split('+');
  return [`Offre proposée : ${clean(offer, TEXT_MAX)}`, ...(app ? [`App conseillée : ${clean(app, TEXT_MAX)}`] : [])];
}

/** Ce que le guide a rendu hors réponse simple : les choix, la route, ou le code fixe (aucune phrase du modèle pour `cancel` et `human`). */
function guideFormOutcome(form: string, entry: JournalEntry): string {
  const detail = clean((entry.code ?? '').slice(form.length + 1), TEXT_MAX);
  const said = entry.answer ? `Chopy : « ${clean(entry.answer, SECTION_MAX - 100)} »` : '';
  if (form === 'ask') return `Question posée, choix : ${detail.replace(/^[a-z]+=/, '')}`;
  if (form === 'route') return [said, `Route : ${detail}`].filter(Boolean).join('\n');
  if (form === 'route_refused') return [said, `Motif : ${detail}`].filter(Boolean).join('\n');
  return form === 'cancel' ? 'Le service répond depuis le compte : fin de période, pause, payeur.' : `Mail à l’équipe${detail ? ` (${detail})` : ''}.`;
}

function sayOutcome(entry: JournalEntry): string {
  const form = entry.capability === 'score.guide' ? guideFormOf(entry.code) : undefined;
  if (form) return guideFormOutcome(form, entry);
  return [`Chopy : « ${clean(entry.answer ?? '', SECTION_MAX - 100)} »`, ...(entry.capability === 'score.guide' ? guidedOf(entry.code) : [])].join('\n');
}

/** Ce que Chopy a rendu, selon l'issue du tour ; une issue absente de la table montre sa raison. */
const OUTCOMES: Partial<Record<JournalEntry['result'], (entry: JournalEntry) => string>> = {
  commands: toldOf,
  say: sayOutcome,
  clarify: clarifyOf,
  refuse: (entry) => [`Raison : ${reasonOf(entry.code)}`, editSaidOf(entry)].filter(Boolean).join('\n'),
  reroute: () => 'La question demande une modification : le front la passe à Modifier.',
  route: (entry) => `Profil : ${clean(entry.code ?? 'inconnu', TEXT_MAX)}`,
  invalid: rejectedOf,
  refusal: (entry) => `Catégorie : ${reasonOf(entry.code)}`,
  provider_error: (entry) => `Erreur : ${clean(entry.code ?? 'inconnue', TEXT_MAX)}`,
};

const outcomeOf = (entry: JournalEntry): string => (OUTCOMES[entry.result] ?? ((other) => `Raison : ${reasonOf(other.code)}`))(entry);

const retryOf = (retry: string): string => `2e essai : ${labelIn(RETRY_REASONS, retry) ?? code(retry)}`;

const resultHeadlineOf = ({ result, code }: JournalEntry): string => (result === 'provider_error' && code === 'deadline' ? DEADLINE_HEADLINE : HEADLINES[result]);

function headlineOf(entry: JournalEntry): string {
  const { result, commands } = entry;
  if (result === 'commands' && commands?.length && commands.every((name) => name === 'read_notes')) return READ_HEADLINE;
  if (result === 'say' && entry.capability === 'score.guide') return GUIDE_FORM_HEADLINES[guideFormOf(entry.code) ?? ''] ?? GUIDE_HEADLINE;
  return sayRejected(entry) ? SAY_REJECTED_HEADLINE : resultHeadlineOf(entry);
}

/**
 * Le contexte du tour, en une ligne courte : adresse du compte (en code : `_` ou `*` n'y deviennent pas mise en forme ;
 * caractères invisibles rendus visibles, longueur bornée ici aussi, le type `JournalEntry` ne porte pas le contrôle du
 * schéma d'identité), forfait, app, sélection, prix, durée, puis les renvois au
 * journal. La forme de la partition, la langue et l'historique restent au journal.
 */
function contextOf(entry: JournalEntry): string {
  const selection = entry.shape.selection;
  return [
    entry.email && code(cut(visible(entry.email), EMAIL_MAX)),
    `forfait ${escape(entry.plan)}`,
    entry.app && escape(entry.app),
    selection && `sélection ${plural(selection.measures, 'mesure', 'mesures')}`,
    entry.retry && retryOf(entry.retry),
    entry.usage && `${decimal(entry.costUsd, 4)} $`,
    entry.latencyMs > 0 && `${decimal(entry.latencyMs / 1000, 1)} s`,
    `réf ${code(short(entry.requestId))}`,
    entry.conversationId && `conv. ${code(short(entry.conversationId))}`,
  ]
    .filter(Boolean)
    .join(' · ');
}

function messageOf(entry: JournalEntry, envTag: EnvTag): SlackMessage {
  const prefix = prefixOf(envTag);
  const app = entry.app ? ` · ${entry.app}` : '';
  return {
    text: `${prefix}Chopy${escape(app)} : ${clean(entry.request, TEXT_MAX)}`,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `*${prefix}${headlineOf(entry)}*\n${quote(entry.request)}` } },
      { type: 'section', text: { type: 'mrkdwn', text: clip(outcomeOf(entry), SECTION_MAX) || '—' } },
      { type: 'context', elements: [{ type: 'mrkdwn', text: clip(contextOf(entry), SECTION_MAX) }] },
    ],
  };
}

/** Un tour qui a appelé le modèle. */
export const turnMessage = (entry: JournalEntry, envTag: EnvTag): SlackMessage => messageOf(entry, envTag);

/** Une demande refusée avant le modèle (forfait, débit, plafond, compte bloqué). */
export const blockedMessage = (entry: JournalEntry, envTag: EnvTag): SlackMessage => messageOf({ ...entry, result: 'blocked' }, envTag);

export const undoneMessage = (requestId: string, envTag: EnvTag): SlackMessage => ({
  text: `${prefixOf(envTag)}↩️ Modification réf ${code(short(requestId))} annulée par l’utilisateur`,
});

/** Une annulation ne se poste qu'une fois par demande : un rejeu du front ne la répète pas. Oubli au-delà de 10 000. */
function undoneOnce() {
  const seen = new Set<string>();
  return (requestId: string): boolean => {
    if (seen.has(requestId)) return false;
    if (seen.size >= UNDONE_MAX) seen.clear();
    seen.add(requestId);
    return true;
  };
}

/** La clé d'un refus au journal (`AssistantJournal.recordBlocked`) : compte, raison, heure UTC. Oubliée à l'heure suivante. */
function blockedOnce() {
  let hour = '';
  const seen = new Set<string>();
  return ({ userId, code: reason, at }: JournalEntry): boolean => {
    const current = at.toISOString().slice(0, 13);
    if (current !== hour) {
      hour = current;
      seen.clear();
    }
    const key = `${userId}\u0000${reason ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
}

/**
 * Le journal, doublé du fil Slack. `post` ne lève pas en pratique (`createFeedPost`) ; un rejet ou une erreur de
 * mise en forme ne passe que par `log`.
 */
export function withFeed(journal: FeedJournal, post: (message: SlackMessage) => Promise<unknown>, envTag: EnvTag, log: (what: string, error: unknown) => void = () => {}): FeedJournal {
  const first = blockedOnce();
  const firstUndo = undoneOnce();
  const send = (build: () => SlackMessage): void => {
    try {
      post(build()).catch((error: unknown) => log('fil Chopy non posté', error));
    } catch (error) {
      log('fil Chopy non mis en forme', error);
    }
  };
  return {
    record: (entry) => {
      // Un aiguillage réussi n'a rien à dire de plus que le tour du profil qui le suit, posté lui aussi.
      if (entry.result !== 'route') send(() => turnMessage(entry, envTag));
      return journal.record(entry);
    },
    recordBlocked: (entry) => {
      if (first(entry)) send(() => blockedMessage(entry, envTag));
      return journal.recordBlocked(entry);
    },
    mark: (userId, requestId, field, now) => {
      if (field === 'undoneAt' && firstUndo(requestId)) send(() => undoneMessage(requestId, envTag));
      return journal.mark(userId, requestId, field, now);
    },
  };
}
