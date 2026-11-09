import type { AssistantJournal, JournalEntry, JournalResult } from './journal';
import { redact } from './redact';
import type { SlackMessage } from './slack/slack-webhook';

/**
 * Le fil des conversations avec Chopy, en direct sur Slack (#chopy-messages, demandé par Joris le 2026-11-09) : chaque
 * tour journalisé y part aussi, lisible d'un coup d'œil. La demande, ce que Chopy a fait ou répondu, puis le contexte
 * du tour. Le texte libre passe par `redact` (e-mails, numéros, liens), comme dans l'archive ; l'utilisateur n'est
 * nommé que par son identifiant HUB.
 *
 * Le fil décore le journal : le parcours d'une demande ne change pas. L'envoi ne s'attend jamais et n'échoue jamais
 * vers la demande ; un refus avant le modèle ne se poste qu'une fois par compte, raison et heure, comme son document au
 * journal ; une annulation (« Annuler ») se poste, une modification appliquée non : c'est l'issue attendue d'un tour à
 * commandes, et une application ratée se lit déjà au tour suivant (« nouvel essai après … »).
 */

export type FeedJournal = Pick<AssistantJournal, 'record' | 'recordBlocked' | 'mark'>;
export type EnvTag = 'PROD' | 'PREPROD';

const REQUEST_MAX = 1500;
const TEXT_MAX = 150;
const COMMANDS_MAX = 10;
const PARAMS_MAX = 120;
const CALLS_MAX = 300;
/** Le texte d'un bloc `section` : 3 000 caractères au plus (docs.slack.dev, « Section block »). */
const SECTION_MAX = 2900;
const UNDONE_MAX = 10_000;

const HEADLINES: Record<JournalResult, string> = {
  commands: '✏️ Chopy a modifié la partition',
  clarify: '❓ Chopy demande une précision',
  refuse: '🙅 Chopy décline la demande',
  invalid: '⚠️ Réponse de Chopy rejetée par le juge',
  refusal: '🛑 Le modèle a refusé de répondre',
  provider_error: '🔥 Anthropic n’a pas répondu',
  blocked: '⛔ Demande arrêtée avant Chopy',
};

const REASONS: Record<string, string> = {
  out_of_scope: 'hors du champ de l’éditeur',
  unsupported: 'pas encore possible dans l’éditeur',
  ambiguous: 'demande trop vague',
  quota_exceeded: 'forfait du mois épuisé',
  quota_hour: 'trop de demandes dans l’heure',
  quota_day: 'trop de demandes dans la journée',
  assistant_paused: 'plafond de dépense mensuel atteint',
  abuse: 'compte bloqué après des demandes hors sujet',
};

/** Les trois caractères que Slack demande d'échapper dans un texte (docs.slack.dev, « Formatting text for app surfaces »). */
const escape = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** Coupe un texte déjà échappé sans laisser d'entité entamée : `&`, `<`, `>` y comptent jusqu'à cinq caractères. */
const clip = (escaped: string, max: number): string => (escaped.length > max ? `${escaped.slice(0, max).replace(/&[a-z]*$/, '')}…` : escaped);
const clean = (text: string, max: number): string => clip(escape(redact(text)), max);
const code = (text: string): string => `\`${escape(text).replace(/`/g, "'")}\``;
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
  return REASONS[reason] ? `${REASONS[reason]} (${code(reason)})` : code(reason);
};

interface Target {
  scope?: string;
  fromMeasure?: number;
  toMeasure?: number;
  part?: number;
}

function targetOf(target: Target | undefined): string {
  if (!target) return '';
  if (target.scope === 'selection') return ' sélection';
  if (target.scope === 'all') return ' toute la partition';
  if (target.scope === 'part') return ` partie ${target.part ?? '?'}`;
  if (target.fromMeasure === undefined) return ` ${escape(String(target.scope))}`;
  return target.toMeasure === undefined || target.toMeasure === target.fromMeasure ? ` mesure ${target.fromMeasure}` : ` mesures ${target.fromMeasure}–${target.toMeasure}`;
}

type Command = { command: string; target?: Target; params?: unknown };

/** La réponse rendue, une commande par ligne ; tronquée au journal, elle se résume aux noms des commandes. */
function commandLines({ answer, commands = [] }: JournalEntry): string {
  let parsed: Command[];
  try {
    parsed = JSON.parse(answer ?? '') as Command[];
    if (!Array.isArray(parsed)) throw new Error('pas une liste');
  } catch {
    parsed = commands.map((command) => ({ command }));
  }
  const lines = parsed.slice(0, COMMANDS_MAX).map(({ command, target, params }) => {
    const shown = params === undefined ? '' : ` ${clean(JSON.stringify(params), PARAMS_MAX)}`;
    return `• ${code(String(command))}${targetOf(target)}${shown}`;
  });
  if (parsed.length > COMMANDS_MAX) lines.push(`… et ${parsed.length - COMMANDS_MAX} autres`);
  return lines.join('\n');
}

/** Ce que Chopy a rendu, selon l'issue du tour. */
function outcomeOf(entry: JournalEntry): string {
  switch (entry.result) {
    case 'commands':
      return commandLines(entry);
    case 'clarify':
      return [`Raison : ${reasonOf(entry.code)}`, entry.question && `Question : ${clean(entry.question, REQUEST_MAX)}`].filter(Boolean).join('\n');
    case 'invalid':
      return entry.calls ? `Appels rejetés : ${clean(entry.calls, CALLS_MAX)}` : 'Appels rejetés.';
    case 'refusal':
      return `Catégorie : ${reasonOf(entry.code)}`;
    case 'provider_error':
      return `Erreur : ${clean(entry.code ?? 'inconnue', TEXT_MAX)}`;
    default:
      return `Raison : ${reasonOf(entry.code)}`;
  }
}

/** La partition sous les yeux de l'utilisateur : sa taille, ses instruments, sa sélection. */
const shapeOf = ({ measures, parts, selection, notesSent }: JournalEntry['shape']) => [
  plural(measures, 'mesure', 'mesures'),
  parts.length > 0 && escape(parts.join(', ')),
  selection && `sélection ${selection.measures} mes.`,
  notesSent > 0 && `${plural(notesSent, 'mesure', 'mesures')} de notes jointes`,
];

/** Le contexte du tour, en une ligne : qui, où, sur quelle partition, à quel prix. */
function contextOf(entry: JournalEntry): string {
  return [
    `👤 ${code(entry.userId)}`,
    `forfait ${entry.plan}`,
    entry.app && escape(entry.app),
    entry.lang && escape(entry.lang),
    ...shapeOf(entry.shape),
    entry.history > 0 && `${plural(entry.history, 'échange', 'échanges')} avant`,
    entry.retry && `nouvel essai après ${code(entry.retry)}`,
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
      { type: 'section', text: { type: 'mrkdwn', text: `*${prefix}${HEADLINES[entry.result]}*\n${quote(entry.request)}` } },
      { type: 'section', text: { type: 'mrkdwn', text: clip(outcomeOf(entry), SECTION_MAX) || '—' } },
      { type: 'context', elements: [{ type: 'mrkdwn', text: clip(contextOf(entry), SECTION_MAX) }] },
    ],
  };
}

/** Un tour qui a appelé le modèle. */
export const turnMessage = (entry: JournalEntry, envTag: EnvTag): SlackMessage => messageOf(entry, envTag);

/** Une demande refusée avant le modèle (forfait, débit, plafond, compte bloqué). */
export const blockedMessage = (entry: JournalEntry, envTag: EnvTag): SlackMessage => messageOf({ ...entry, result: 'blocked' }, envTag);

export const undoneMessage = (userId: string, requestId: string, envTag: EnvTag): SlackMessage => ({
  text: `${prefixOf(envTag)}↩️ L’utilisateur ${code(userId)} a annulé la modification réf ${code(short(requestId))}`,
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
      send(() => turnMessage(entry, envTag));
      return journal.record(entry);
    },
    recordBlocked: (entry) => {
      if (first(entry)) send(() => blockedMessage(entry, envTag));
      return journal.recordBlocked(entry);
    },
    mark: (userId, requestId, field, now) => {
      if (field === 'undoneAt' && firstUndo(requestId)) send(() => undoneMessage(userId, requestId, envTag));
      return journal.mark(userId, requestId, field, now);
    },
  };
}
