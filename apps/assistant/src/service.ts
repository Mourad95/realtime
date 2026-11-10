import { z } from 'zod';
import { costUsd, DEADLINE_MS, MIN_ATTEMPT_MS, prefixOf, ProviderError, type Completion, type ModelClient, type ModelRequest, type Usage } from './anthropic';
import { CATALOGS, canonicalKinds, catalogFor, surfaceOf, type CatalogExport, type Surface } from './catalog/catalog';
import { contextSchema, renderAssistantContext } from './context/context';
import { renderRollContext, rollContextSchema } from './context/roll-context';
import { ERROR_CODES, MAX_COMMANDS, type AssistantCommand, type ErrorCode, type ScoreEditReply } from './contract';
import type { Identity, IdentityResult } from './identity';
import { aloneErrors, judge, type Judged } from './judge';
import { composeTurn, HISTORY_MAX, instructionsFor, REQUEST_MAX } from './prompt';
import { answerOf, rollShapeOf, shapeOf, type AssistantJournal, type JournalEntry } from './journal';
import { OFFENSE_MAX, type AssistantStore, type Quota, type Throttled } from './store';

/**
 * Un tour `score.edit` (spec Chopy §5, §7) : corps borné, version du
 * catalogue, identité jugée par le HUB, plafond du mois, forfait du plan,
 * débit, puis le modèle et le juge. La place du forfait se réserve le temps de
 * l'appel au modèle, puis se rend : seule une action réussie compte (maquette v2
 * §4 bis). Une réponse `commands` retient sa demande, et le front la règle par
 * `POST /api/assistant/applied` quand la partition a changé. Un client qui ne
 * règle pas finit par payer à la livraison (`AssistantStore.remember`). Le client
 * n'envoie jamais de prompt : le serveur le compose. Chaque tour, appel au modèle
 * ou refus avant lui, laisse un document au journal (`journal.ts`).
 *
 * Le catalogue dit la surface (spec 2026-11-09-chopy-piano-roll §7) : la partition, ou le piano roll, dont la cible,
 * le contexte et le bloc du prompt (`<roll>`) sont propres. Quota, limiteur et budget ne la distinguent pas.
 */

const targetSchema = z.object({
  scope: z.enum(['selection', 'measures', 'part', 'all']),
  fromMeasure: z.int().positive().optional(),
  toMeasure: z.int().positive().optional(),
  fromNote: z.int().positive().optional(),
  toNote: z.int().positive().optional(),
  part: z.int().positive().optional(),
  staff: z.int().positive().optional(),
});
/** La cible du roll (spec §6.2) : `piece`, un code d'élément de batterie du catalogue (`kick`, `hihatc`…). */
const rollTargetSchema = z.object({
  scope: z.enum(['selection', 'bars', 'track', 'all']),
  track: z.int().positive().optional(),
  fromBar: z.int().positive().optional(),
  toBar: z.int().positive().optional(),
  fromPitch: z.int().min(0).max(127).optional(),
  toPitch: z.int().min(0).max(127).optional(),
  piece: z.string().regex(/^[a-z][a-z0-9]{0,7}$/).optional(),
});
const commandsOf = <T extends z.ZodType>(target: T) =>
  z.array(z.object({ command: z.string().min(1).max(64), target: target.optional(), params: z.record(z.string(), z.unknown()).optional() })).max(MAX_COMMANDS);
const commandsSchema = commandsOf(targetSchema);
const rollCommandsSchema = commandsOf(rollTargetSchema);

/** En caractères, comme le compteur du navigateur (un emoji en vaut un) ; `max` en UTF-16 borne d'abord le coût. */
const fits = (text: string) => Array.from(text).length <= REQUEST_MAX;

const catalogVersion = z.string().regex(/^[0-9a-f]{8}$/);

/** Les champs d'un tour, communs aux deux surfaces ; seules les commandes (leur cible) diffèrent. */
const turnFields = <T extends z.ZodType>(commands: T) => ({
  history: z.array(z.object({ request: z.string().max(2 * REQUEST_MAX).refine(fits), commands })).max(HISTORY_MAX),
  request: z.string().trim().min(1).max(2 * REQUEST_MAX).refine(fits),
  /** Porté par la demande et son nouvel essai : ils comptent une fois. */
  requestId: z.uuid(),
  retry: z.object({ commands, error: z.enum(ERROR_CODES) }).optional(),
  /** Pour le journal seulement : la conversation du panneau, la langue de l'interface, l'app de l'éditeur. */
  conversationId: z.uuid().optional(),
  lang: z.string().regex(/^[a-z]{2}(-[A-Za-z]{2,4})?$/).optional(),
  app: z.string().regex(/^[a-z0-9-]{1,32}$/).optional(),
});

export const bodySchema = z.object({ catalogVersion, partKinds: z.array(z.string().min(1).max(32)).max(64), context: contextSchema, ...turnFields(commandsSchema) });
export type ScoreEditBody = z.infer<typeof bodySchema>;

/** Le roll n'a pas de filtre par type de partie : `partKinds` part vide, le modèle reçoit tout le catalogue (spec §7.3). */
export const rollBodySchema = z.object({ catalogVersion, partKinds: z.array(z.string()).max(0), context: rollContextSchema, ...turnFields(rollCommandsSchema) });
export type RollEditBody = z.infer<typeof rollBodySchema>;

/** Le corps validé, avec la surface de son catalogue. */
export type EditBody = ({ surface: 'score' } & ScoreEditBody) | ({ surface: 'roll' } & RollEditBody);

/** Le schéma ne se choisit qu'une fois le catalogue connu : sa surface dit la cible et le contexte attendus. */
function bodyOf(raw: unknown, surface: Surface): EditBody | null {
  if (surface === 'roll') {
    const roll = rollBodySchema.safeParse(raw);
    return roll.success ? { surface, ...roll.data } : null;
  }
  const score = bodySchema.safeParse(raw);
  return score.success ? { surface, ...score.data } : null;
}

const appliedSchema = z.object({ requestId: z.uuid() });

export type ErrorName = 'invalid_body' | 'unauthenticated' | 'support_session' | 'catalog_outdated' | 'assistant_paused' | 'assistant_unavailable';
export type Failure =
  | { status: 400 | 401 | 403 | 409 | 503; body: { error: ErrorName } }
  | { status: 402; body: { error: 'quota_exceeded'; quota: Quota } }
  | { status: 429; body: { error: 'rate_limited'; reason: Throttled['reason']; resetsAt: string } };
export type Outcome = { status: 200; body: ScoreEditReply & { quota: Quota } } | Failure;
export type QuotaOutcome = { status: 200; body: Quota } | Failure;
export type UndoneOutcome = { status: 200; body: Record<string, never> } | Failure;

export interface ServiceDeps {
  identify: (cookie: string | undefined) => Promise<IdentityResult>;
  store: Pick<AssistantStore, 'spent' | 'quota' | 'blocked' | 'offend' | 'throttle' | 'reserve' | 'releaseSlot' | 'claimRetry' | 'releaseRetry' | 'remember' | 'settle' | 'spend'>;
  journal: Pick<AssistantJournal, 'record' | 'recordBlocked' | 'mark'>;
  model: ModelClient;
  modelName: string;
  monthlyBudgetUsd: number;
  /** Alerte à 80 % du plafond et au blocage d'un récidiviste ; ne lève pas. */
  alert: (text: string) => Promise<unknown>;
  /** Trace une écriture de compteur ou de journal en échec : la réponse part quand même. Ne lève pas. */
  logFailure: (what: string, error: unknown) => void;
  now: () => Date;
  clock: () => number;
}

export const ALERT_RATIO = 0.8;

const fail = (status: 400 | 401 | 403 | 409 | 503, error: ErrorName): Failure => ({ status, body: { error } });
const limited = ({ reason, resetsAt }: Throttled): Failure => ({ status: 429, body: { error: 'rate_limited', reason, resetsAt: resetsAt.toISOString() } });

/** `slot` : une place du forfait réservée ; `retry` : le nouvel essai d'une demande retenue. */
type Hold = { hold: 'slot' | 'retry'; quota: Quota };
type Turn = { identity: Identity; body: EditBody; now: Date };
type Admitted = Hold & Turn & { exported: CatalogExport };

async function identify(deps: ServiceDeps, cookie: string | undefined): Promise<Failure | Identity> {
  const who = await deps.identify(cookie);
  if (who.kind === 'anonymous') return fail(401, 'unauthenticated');
  if (who.kind === 'unavailable') return fail(503, 'assistant_unavailable');
  if (who.identity.support) return fail(403, 'support_session');
  return who.identity;
}

const quotaOf = (deps: ServiceDeps, { userId, plan, renewsAt }: Identity) => deps.store.quota(userId, plan, renewsAt, deps.now());

/** `GET /api/assistant/quota` : la jauge du bouton Forfait. */
export async function readQuota(deps: ServiceDeps, cookie: string | undefined): Promise<QuotaOutcome> {
  const identity = await identify(deps, cookie);
  if ('status' in identity) return identity;
  return { status: 200, body: await quotaOf(deps, identity) };
}

/** Le corps de `applied` et `undone`, et qui l'envoie. */
async function signal(deps: ServiceDeps, raw: unknown, cookie: string | undefined): Promise<Failure | { identity: Identity; requestId: string; now: Date }> {
  const parsed = appliedSchema.safeParse(raw);
  if (!parsed.success) return fail(400, 'invalid_body');
  const identity = await identify(deps, cookie);
  if ('status' in identity) return identity;
  return { identity, requestId: parsed.data.requestId, now: deps.now() };
}

/** La réponse ne dépend pas de cette écriture : son échec ne remonte pas, il se trace. */
const traced = (deps: ServiceDeps, what: string, userId: string, write: Promise<void>) => write.catch((error: unknown) => deps.logFailure(`${what}, utilisateur ${userId}`, error));

const mark = (deps: ServiceDeps, { identity, requestId, now }: { identity: Identity; requestId: string; now: Date }, field: 'appliedAt' | 'undoneAt') =>
  traced(deps, 'tour non marqué', identity.userId, deps.journal.mark(identity.userId, requestId, field, now));

/** `POST /api/assistant/applied` : la modification de cette demande s'est appliquée, elle compte une fois. */
export async function applied(deps: ServiceDeps, raw: unknown, cookie: string | undefined): Promise<QuotaOutcome> {
  const sent = await signal(deps, raw, cookie);
  if ('status' in sent) return sent;
  const { userId, plan, renewsAt } = sent.identity;
  const quota = await deps.store.settle({ userId, plan, renewsAt }, sent.requestId, sent.now);
  await mark(deps, sent, 'appliedAt');
  return { status: 200, body: quota };
}

/** `POST /api/assistant/undone` : l'utilisateur a annulé la modification de cette demande. Pour le journal seulement : le forfait n'est pas rendu. */
export async function undone(deps: ServiceDeps, raw: unknown, cookie: string | undefined): Promise<UndoneOutcome> {
  const sent = await signal(deps, raw, cookie);
  if ('status' in sent) return sent;
  await mark(deps, sent, 'undoneAt');
  return { status: 200, body: {} };
}

/** Les champs facultatifs absents ne s'écrivent pas : pas de `null` au journal. */
const given = <T extends Record<string, string | undefined>>(fields: T) =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as { [K in keyof T]?: string };

/** Ce que tout tour journalise : qui, quoi, dans quel contexte ; jamais la partition, seulement sa forme. */
function entryOf(deps: ServiceDeps, { identity, body, now }: Turn) {
  const { conversationId, lang, app, retry } = body;
  return {
    at: now,
    userId: identity.userId,
    requestId: body.requestId,
    history: body.history.length,
    plan: identity.plan,
    catalogVersion: body.catalogVersion,
    model: deps.modelName,
    shape: body.surface === 'roll' ? rollShapeOf(body.context) : shapeOf(body.context),
    request: body.request,
    ...given({ conversationId, lang, app, retry: retry?.error }),
  };
}

/** Le nouvel essai d'une demande retenue ne reprend pas de place : le forfait épuisé ne le bloque pas. */
async function hold(deps: ServiceDeps, { userId, plan, renewsAt }: Identity, { retry, requestId, request }: EditBody, now: Date): Promise<Failure | Hold> {
  if (retry && (await deps.store.claimRetry(userId, { requestId, request }))) return { hold: 'retry', quota: await deps.store.quota(userId, plan, renewsAt, now) };
  const quota = await deps.store.reserve(userId, plan, renewsAt, now);
  if (quota) return { hold: 'slot', quota };
  return { status: 402, body: { error: 'quota_exceeded', quota: await deps.store.quota(userId, plan, renewsAt, now) } };
}

/** Rend ce que `hold` a pris. */
const release = (deps: ServiceDeps, { hold, identity, body, now }: Admitted) =>
  hold === 'retry' ? deps.store.releaseRetry(identity.userId, body.requestId) : deps.store.releaseSlot(identity.userId, identity.renewsAt, now);

/** La place vient d'être réservée : une panne du limiteur la rend avant de remonter. */
async function throttle(deps: ServiceDeps, admitted: Admitted) {
  try {
    return await deps.store.throttle(admitted.identity.userId, admitted.now);
  } catch (error) {
    await traced(deps, 'place non rendue', admitted.identity.userId, release(deps, admitted));
    throw error;
  }
}

/** Les refus qui suivent l'identité : compte bloqué, plafond du mois, forfait, débit. */
async function gate(deps: ServiceDeps, turn: Turn, exported: CatalogExport): Promise<Failure | Admitted> {
  const blocked = await deps.store.blocked(turn.identity.userId, turn.now);
  if (blocked) return limited(blocked);
  // Le plafond ne se réserve pas : des tours simultanés peuvent le dépasser, d'au plus un tour chacun (MAX_TOKENS en sortie, 8 192 jetons : 0,004 $).
  if ((await deps.store.spent(turn.now)) >= deps.monthlyBudgetUsd) return fail(503, 'assistant_paused');
  const held = await hold(deps, turn.identity, turn.body, turn.now);
  if ('status' in held) return held;
  const admitted: Admitted = { ...held, ...turn, exported };
  const throttled = await throttle(deps, admitted);
  if (!throttled) return admitted;
  await traced(deps, 'place non rendue', admitted.identity.userId, release(deps, admitted));
  return limited(throttled);
}

/** La raison d'un refus au journal : `quota_hour` ou `quota_day` plutôt que `rate_limited`. */
const blockedCode = (failure: Failure) => (failure.status === 429 ? failure.body.reason : failure.body.error);

/**
 * Tout ce qui se refuse avant d'appeler le modèle, du moins cher au plus cher. Un refus qui suit l'identité se
 * journalise (`blocked`, un document par compte, raison et heure) : ce que demandent ceux que le forfait ou le débit
 * arrête compte autant que le reste. La version d'abord, puis le corps selon la surface de son catalogue.
 */
async function admit(deps: ServiceDeps, raw: unknown, cookie: string | undefined): Promise<Failure | Admitted> {
  const version = z.object({ catalogVersion }).safeParse(raw);
  if (!version.success) return fail(400, 'invalid_body');
  const exported = CATALOGS.get(version.data.catalogVersion);
  if (!exported) return fail(409, 'catalog_outdated');
  const body = bodyOf(raw, surfaceOf(exported));
  if (!body) return fail(400, 'invalid_body');
  const identity = await identify(deps, cookie);
  if ('status' in identity) return identity;
  const turn: Turn = { identity, body, now: deps.now() };
  const gated = await gate(deps, turn, exported);
  if ('status' in gated) {
    const entry: JournalEntry = { ...entryOf(deps, turn), usage: null, costUsd: 0, latencyMs: 0, result: 'blocked', code: blockedCode(gated) };
    await traced(deps, 'tour non journalisé', identity.userId, deps.journal.recordBlocked(entry));
  }
  return gated;
}

/** Le front a joint les notes demandées par `read_notes` : relire ne servirait à rien, reste à écrire. */
const NOTES_READ: ErrorCode = 'notes_added_to_score_now_write_them';
/** Sa correction, notes toujours là : relire tournerait en rond, seule une écriture peut répondre. */
const WRITE_ONLY: ReadonlySet<string> = new Set<ErrorCode>([NOTES_READ, 'write_refused_write_real_notes_that_fit_each_bar', 'new_part_needs_pitched_notes_in_every_bar_not_rests', 'new_bars_need_notes_on_every_staff_except_drums']);

/**
 * Le roll a reçu un `write_notes` identique aux notes en place (« Compose la suite… » recopiée, préprod 2026-11-10,
 * requestId a6de7f54) : seule une nouvelle écriture répond. La partition garde sa relance libre (`chopyRun.ts`).
 */
const COPIED: ErrorCode = 'copied_score_write_different_notes';

/**
 * L'outil imposé à la relance : `write_notes` après une lecture ou un refus d'écriture, roll compris. Laissé libre,
 * Haiku y relisait (« Écris une ligne de basse… », « accords plaqués aux cordes ») ou renvoyait `add_track` seul
 * (« Ajoute une piste de flûte… »), banc du 2026-11-09. La piste créée par la première réponse, et l'ordre, se
 * rétablissent après coup (`settled`).
 */
function forcedToolOf(body: EditBody): string | undefined {
  const retry = body.retry;
  if (!retry) return undefined;
  return WRITE_ONLY.has(retry.error) || (body.surface === 'roll' && retry.error === COPIED) ? 'write_notes' : undefined;
}

const isNewTrack = (command: AssistantCommand) => typeof command.params?.track === 'string' && command.params.track.startsWith('new');
/** Les commandes qui créent une piste, que les suivantes nomment `newK` (`rollResolve.ts`, ADDS_TRACK, côté front). */
const ADDS_TRACK: ReadonlySet<string> = new Set(['add_track', 'duplicate_track']);
const addsTrack = ({ command }: AssistantCommand) => ADDS_TRACK.has(command);
const rankOf = (command: AssistantCommand) => (isNewTrack(command) ? Number(String(command.params?.track).slice(3)) : 0);

/**
 * Les pistes créées juste à temps : une commande qui vise `newK` avant la K-ième création (une écriture sur `new1`
 * avant son `add_track`, banc du 2026-11-09, relance « nouvelle piste flûte… » : `[write_notes new1, add_track]`)
 * ferait tout rejeter au front. Les créations manquantes avancent juste devant elle, dans leur ordre, et rien
 * d'autre ne bouge : un `duplicate_track` reste après les éditions de sa source qui le précédaient, et un ordre
 * déjà valide reste celui du modèle. Une création qui vise elle-même `newK` (`duplicate_track new1`) fait avancer
 * les autres créations, pas elle-même.
 */
function tracksFirst(commands: AssistantCommand[]): AssistantCommand[] {
  const pending = commands.filter(addsTrack);
  const creations = pending.length;
  const ordered: AssistantCommand[] = [];
  const emit = (command: AssistantCommand) => {
    ordered.push(command);
    if (addsTrack(command)) pending.splice(pending.indexOf(command), 1);
  };
  for (const command of commands) {
    if (ordered.includes(command)) continue;
    let early = pending.find((one) => one !== command);
    while (early && rankOf(command) > creations - pending.length) {
      emit(early);
      early = pending.find((one) => one !== command);
    }
    emit(command);
  }
  return ordered;
}

/**
 * Un `duplicate_notes` du roll dont la piste source a glissé dans params.track (« Duplique la mesure 3 du piano en
 * mesure 9 », banc du 2026-11-09) copie les mesures de toutes les pistes, batterie comprise, vers une seule : le roll
 * le refuse (`not_applicable`). Sans piste en cible, cette piste est la source.
 */
function sourced(command: AssistantCommand): AssistantCommand {
  const { target, params } = command;
  if (command.command !== 'duplicate_notes' || target?.scope !== 'bars' || target.track !== undefined || typeof params?.track !== 'number') return command;
  const { track, ...rest } = params;
  return { ...command, target: { ...target, track }, params: rest };
}

type Retry = NonNullable<EditBody['retry']>;

/**
 * Sur une relance d'écriture, les pistes que créait le tour précédent (`add_track`, `duplicate_track`) reviennent
 * devant l'écriture qui vise une piste neuve : la relance impose `write_notes` et ne peut pas les recréer.
 */
function carriedOf(retry: Retry | undefined, written: AssistantCommand[]): AssistantCommand[] {
  if (!retry || written.some(addsTrack) || !written.some(isNewTrack)) return [];
  return retry.commands.filter(addsTrack);
}

const unchanged = (commands: AssistantCommand[], replied: AssistantCommand[]) =>
  commands.length === replied.length && commands.every((command, index) => command === replied[index]);

/**
 * La réponse du roll, rangée (`tracksFirst`). À la relance après une lecture, les notes lues sont déjà là : une
 * nouvelle `read_notes` jointe à l'écriture ferait tout rejeter au front (une lecture n'applique rien, la deuxième
 * clôt la demande), elle se retire ; une piste que la première réponse créait, et sur laquelle la relance écrit sans
 * la recréer, reprend sa place. Une relance qui ne fait que relire reste ce qu'elle est.
 */
function settled(judged: Judged, body: EditBody): Judged {
  if (body.surface !== 'roll' || !('commands' in judged.reply)) return judged;
  const replied = judged.reply.commands;
  const retry = body.retry && WRITE_ONLY.has(body.retry.error) ? body.retry : undefined;
  const written = retry ? replied.filter(({ command }) => command !== 'read_notes') : replied;
  if (written.length === 0) return judged;
  const commands = tracksFirst([...carriedOf(retry, written), ...written]).map(sourced);
  if (commands.length > MAX_COMMANDS || unchanged(commands, replied)) return judged;
  return { ...judged, reply: { commands } };
}

interface Completed {
  prefix: string;
  tools: ReturnType<typeof catalogFor>['tools'];
  result: Completion | ProviderError;
  /** Les appels du premier tour, quand il mêlait `refuse` ou `clarify` à d'autres appels et a été rejoué. */
  notAlone?: Completion['calls'];
  /** L'échec du fournisseur sur le tour de suite, pour le journal. */
  notAloneError?: ProviderError;
  /** Présent sur une demande mixte : son premier tour refusait-il hors sujet ? Lui seul décide du compteur d'abus. */
  firstOutOfScope?: boolean;
  /** L'usage des seuls tours servis par la clé de secours (`fallback.ts`) : une demande à deux tours peut changer de clé entre les deux. */
  fallbackUsage?: Usage;
}

const outOfScope = (reply: ReturnType<typeof judge>['reply']) => 'refuse' in reply && reply.refuse === 'out_of_scope';

const added = (a: Usage, b: Usage): Usage => ({ input: a.input + b.input, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite, output: a.output + b.output });

/** La somme de l'usage des tours servis par la clé de secours, absente si aucun ne l'a été. */
const fallbackUsageOf = (...turns: Completion[]): Usage | undefined =>
  turns.reduce<Usage | undefined>((sum, { fallbackKey, usage }) => (fallbackKey ? (sum ? added(sum, usage) : usage) : sum), undefined);

/**
 * Un refus ou une question joint à des éditions repart une fois au modèle (`aloneErrors`), dans le temps qui reste
 * avant `DEADLINE_MS` et s'il en reste `MIN_ATTEMPT_MS`. Si le tour de suite échoue côté fournisseur, le premier
 * tour reste la réponse : le juge le tient pour invalide, comme sans rejeu, et le journal garde l'échec.
 */
async function alone(deps: ServiceDeps, request: ModelRequest, first: Completion, start: number): Promise<Pick<Completed, 'result' | 'notAlone' | 'notAloneError' | 'firstOutOfScope' | 'fallbackUsage'>> {
  const results = aloneErrors(first);
  const fallbackUsage = fallbackUsageOf(first);
  if (!results) return { result: first, fallbackUsage };
  const firstOutOfScope = outOfScope(judge({ ...first, calls: first.calls.filter(({ name }) => name === 'refuse') }, request.tools).reply);
  const budgetMs = DEADLINE_MS - (deps.clock() - start);
  if (budgetMs < MIN_ATTEMPT_MS) return { result: first, firstOutOfScope, fallbackUsage };
  try {
    const second = await deps.model.complete({ ...request, followUp: { content: first.content!, results }, budgetMs });
    return { result: { ...second, usage: added(first.usage, second.usage) }, notAlone: first.calls, firstOutOfScope, fallbackUsage: fallbackUsageOf(first, second) };
  } catch (error) {
    if (error instanceof ProviderError) return { result: first, notAlone: first.calls, notAloneError: error, firstOutOfScope, fallbackUsage };
    throw error;
  }
}

/** Le catalogue et le contexte de la surface : le roll garde tout son catalogue, la partition le filtre par ses types. */
const surfaced = (exported: CatalogExport, body: EditBody) =>
  body.surface === 'roll'
    ? { catalog: catalogFor(exported, canonicalKinds(exported)), context: renderRollContext(body.context) }
    : { catalog: catalogFor(exported, new Set(body.partKinds)), context: renderAssistantContext(body.context) };

async function complete(deps: ServiceDeps, { exported, body }: Admitted, start: number): Promise<Completed> {
  const { catalog, context } = surfaced(exported, body);
  const turn = composeTurn({ surface: body.surface, context, history: body.history, request: body.request, retry: body.retry });
  const request = { instructions: instructionsFor(body.catalogVersion, body.surface), catalog: catalog.prompt, tools: catalog.tools, toolCuts: catalog.cacheCuts, turn, forcedTool: forcedToolOf(body) };
  const done = { prefix: prefixOf(request), tools: catalog.tools };
  try {
    return { ...done, ...(await alone(deps, request, await deps.model.complete(request), start)) };
  } catch (error) {
    if (error instanceof ProviderError) return { ...done, result: error };
    throw error;
  }
}

/** Ajoute le coût au mois et alerte une fois au franchissement de 80 %, sans attendre l'alerte : la réponse n'en dépend pas. */
async function spend(deps: ServiceDeps, usd: number, now: Date): Promise<void> {
  if (!(await deps.store.spend(usd, now, ALERT_RATIO * deps.monthlyBudgetUsd))) return;
  void deps.alert(`Assistant Chopy : ${Math.round(ALERT_RATIO * 100)} % du plafond mensuel de ${deps.monthlyBudgetUsd} $ atteint. Au plafond, la route rend 503 assistant_paused.`).catch(() => undefined);
}

const CALLS_MAX = 1000;

/** Le verdict du juge, pour le journal : le code rendu, la sortie refusée, les commandes rendues. */
function verdictOf(judged: ReturnType<typeof judge>, calls: Completion['calls']) {
  const { reply } = judged;
  return {
    result: judged.result,
    ...(judged.result === 'invalid' ? { calls: JSON.stringify(calls).slice(0, CALLS_MAX) } : {}),
    ...(judged.question ? { question: judged.question } : {}),
    ...codeOf(judged),
    ...('commands' in reply ? { commands: reply.commands.map(({ command }) => command), answer: answerOf(reply.commands) } : {}),
  };
}

/** Le code rendu au client, pour le journal ; d'un refus du modèle, sa catégorie. */
const codeOf = ({ reply, result, refusal }: ReturnType<typeof judge>) => {
  if (result === 'refusal') return { code: refusal ?? 'none' };
  if ('refuse' in reply) return { code: reply.refuse };
  return 'clarify' in reply ? { code: reply.clarify } : {};
};

/** Un refus hors sujet compte ; au seuil, le compte est bloqué et l'équipe alertée, sans attendre l'alerte. */
async function offend(deps: ServiceDeps, { identity, now }: Admitted): Promise<void> {
  const until = await deps.store.offend(identity.userId, now);
  if (!until) return;
  void deps.alert(`Assistant Chopy : utilisateur ${identity.userId} bloqué jusqu'à ${until.toISOString()} après ${OFFENSE_MAX} refus hors sujet dans l'heure (assistant_journal).`).catch(() => undefined);
}

/** Le modèle, le juge et le journal ; `edits` dit si la réponse porte des commandes, `offense` si elle refuse hors sujet. */
async function answer(deps: ServiceDeps, admitted: Admitted): Promise<{ outcome: Outcome; edits: boolean; offense: boolean }> {
  const start = deps.clock();
  const { prefix, tools, result, notAlone, notAloneError, firstOutOfScope, fallbackUsage } = await complete(deps, admitted, start);
  const now = deps.now();
  const { quota } = admitted;
  const base = { ...entryOf(deps, admitted), at: now, latencyMs: Math.round(deps.clock() - start), prefix };
  if (result instanceof ProviderError) {
    await deps.journal.record({ ...base, usage: null, costUsd: 0, result: 'provider_error', code: result.detail, ...(result.requestId ? { providerRequestId: result.requestId } : {}) });
    return { outcome: fail(503, 'assistant_unavailable'), edits: false, offense: false };
  }
  const judged = settled(judge(result, tools), admitted.body);
  const cost = costUsd(deps.modelName, result.usage);
  const entry: JournalEntry = {
    ...base,
    usage: result.usage,
    costUsd: cost,
    ...verdictOf(judged, result.calls),
    ...(fallbackUsage ? { fallbackCostUsd: costUsd(deps.modelName, fallbackUsage) } : {}),
    ...(notAlone ? { notAlone: JSON.stringify(notAlone).slice(0, CALLS_MAX) } : {}),
    ...(notAloneError ? { notAloneError: notAloneError.detail, ...(notAloneError.requestId ? { providerRequestId: notAloneError.requestId } : {}) } : {}),
  };
  await deps.journal.record(entry);
  await spend(deps, cost, now);
  // Une demande mixte compte selon son premier tour, quelle que soit l'issue du rejeu : sinon un hors-sujet joint à
  // une édition échapperait au compteur dès que le modèle lâche le refus.
  const offense = firstOutOfScope ?? outOfScope(judged.reply);
  return { outcome: { status: 200, body: { ...judged.reply, quota } }, edits: 'commands' in judged.reply, offense };
}

export async function scoreEdit(deps: ServiceDeps, raw: unknown, cookie: string | undefined): Promise<Outcome> {
  const admitted = await admit(deps, raw, cookie);
  if ('status' in admitted) return admitted;
  let answered: Awaited<ReturnType<typeof answer>>;
  try {
    answered = await answer(deps, admitted);
  } catch (error) {
    // L'erreur d'origine dit la cause de la panne : un échec du rendu ne la remplace pas.
    await traced(deps, 'place non rendue', admitted.identity.userId, release(deps, admitted));
    throw error;
  }
  const charged = answered.edits && admitted.hold === 'slot' && (await retain(deps, admitted));
  if (answered.offense) await traced(deps, 'refus non compté', admitted.identity.userId, offend(deps, admitted));
  // La réponse est payée : une place qui ne se rend pas reste prise, la réponse part quand même.
  const released = !charged && (!answered.edits || admitted.hold === 'slot');
  if (released) await traced(deps, 'place non rendue', admitted.identity.userId, release(deps, admitted));
  return gauged(answered.outcome, released && admitted.hold === 'slot');
}

/**
 * Retient la demande ; `true` si sa livraison compte déjà au forfait (trop de livraisons jamais réglées, `remember`) :
 * la place réservée reste prise. Les commandes sont payées : une demande non retenue les rend quand même, son nouvel
 * essai prendra une place et son règlement ne comptera rien. Une panne de la base laisse donc passer la livraison sans
 * l'ouvrir : le débit (30/heure, 100/jour) la borne, comme avant le règlement à la livraison.
 */
async function retain(deps: ServiceDeps, { identity, body, now }: Admitted): Promise<boolean> {
  try {
    return await deps.store.remember(identity, { requestId: body.requestId, request: body.request }, now);
  } catch (error) {
    deps.logFailure(`demande non retenue, utilisateur ${identity.userId}`, error);
    return false;
  }
}

/** La jauge d'`answer` compte la place prise par `hold` ; elle la retire quand cette place a été rendue. */
const gauged = (outcome: Outcome, slotReleased: boolean): Outcome =>
  slotReleased && outcome.status === 200 ? { ...outcome, body: { ...outcome.body, quota: { ...outcome.body.quota, used: outcome.body.quota.used - 1 } } } : outcome;
