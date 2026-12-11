import { z } from 'zod';
import { addedUsage, costUsd, MIN_ATTEMPT_MS, prefixOf, ProviderError, REASONING_EFFORT, remainingMs, WRITE_DEADLINE_MS, type Completion, type ModelRequest, type Usage } from './anthropic';
import { CATALOGS, canonicalKinds, catalogFor, surfaceOf, takesCurrentRules, toolsForRequest, type CatalogExport, type Surface, type Tool } from './catalog/catalog';
import { contextSchema, renderAssistantContext } from './context/context';
import { renderRollContext, rollContextSchema } from './context/roll-context';
import { ERROR_CODES, MAX_COMMANDS, type AssistantCommand, type ErrorCode, type RefuseReason, type ScoreEditReply } from './contract';
import { speakerOf, type Identity } from './identity';
import { aloneErrors, judge, type Judged } from './judge';
import { memorySchema } from './memory-schema';
import { composeTurn, instructionsFor, plainInstructionsFor, reasonsFor, REQUEST_MAX, SLICED, TOLD } from './prompt';
import { TELL, TELL_TOOL, tellSaid, unsaid, withSaid } from './said';
import { EDIT_SAY_MAX, editSayFault, sayCode } from './say';
import { ANSWER_MAX, answerOf, rollShapeOf, shapeOf, type JournalEntry } from './journal';
import { fail, identify, run, traced, type Admitted, type Answered, type EntryBase, type Failure, type Outcome as Outcome_, type Profile, type ServiceDeps, type Turn } from './pipeline';
import type { AssistantConversations } from './conversations';
import type { Quota } from './store';

/**
 * Un tour `score.edit` (spec Chopy §5, §7), premier profil du parcours commun
 * (`pipeline.ts`) : corps borné, version du catalogue, identité jugée par le HUB,
 * plafond du mois, forfait du plan, débit, puis le modèle et le juge. La place du forfait se réserve le temps de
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
  /** La mémoire commune de la conversation (`memory-schema.ts`) : modifications de cette surface et réponses de l'analyste. */
  history: memorySchema(commands),
  request: z.string().trim().min(1).max(2 * REQUEST_MAX).refine(fits),
  /** Porté par la demande et son nouvel essai : ils comptent une fois. */
  requestId: z.uuid(),
  retry: z.object({ commands, error: z.enum(ERROR_CODES) }).optional(),
  /** Le tour aiguillé (`POST /assistant/route`) ; absent, l'Édition se comporte comme avant l'aiguilleur. */
  turnId: z.uuid().optional(),
  /** L'aiguilleur a rendu `both` : la question part à l'Analyse ensuite, l'Édition ne fait que la modification. */
  mixed: z.literal(true).optional(),
  /** Pour le journal : la conversation du panneau, la langue de l'interface (aussi nommée au modèle d'Édition, `editLanguageReminder`), l'app de l'éditeur. */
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

const SLICES_ONLY: ReadonlySet<string> = new Set<ErrorCode>([SLICED, TOLD]);

/**
 * La phrase réfléchie finale n'a que `tell` à rendre : sans réflexion, le catalogue n'a pas cet outil, l'appel serait payé
 * pour rien (revue de la PR 3006, fil 20910).
 */
const toldPlain = ({ retry, catalogVersion }: ScoreEditBody): boolean => retry?.error === TOLD && !reasonsFor(catalogVersion);

/** Le schéma ne se choisit qu'une fois le catalogue connu : sa surface dit la cible et le contexte attendus. */
function bodyOf(raw: unknown, surface: Surface): EditBody | null {
  if (surface === 'roll') {
    const roll = rollBodySchema.safeParse(raw);
    // Le roll n'écrit pas par tranches : ces codes n'y viennent d'aucun parcours, ils se refusent comme un corps invalide.
    return roll.success && !SLICES_ONLY.has(roll.data.retry?.error ?? '') ? { surface, ...roll.data } : null;
  }
  const score = bodySchema.safeParse(raw);
  return score.success && !toldPlain(score.data) ? { surface, ...score.data } : null;
}

const appliedSchema = z.object({ requestId: z.uuid() });

export { ALERT_RATIO, type ErrorName, type Failure, type ServiceDeps } from './pipeline';
export type Outcome = Outcome_<ScoreEditReply>;
export type QuotaOutcome = { status: 200; body: Quota } | Failure;
export type UndoneOutcome = { status: 200; body: Record<string, never> } | Failure;

/** Le corps validé et le catalogue qu'il cite. */
type Sent = EditBody & { exported: CatalogExport };
type EditAdmitted = Admitted<Sent>;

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

export type UndoneDeps = ServiceDeps & { conversations: Pick<AssistantConversations, 'markUndone'> };

/**
 * `POST /api/assistant/undone` : l'utilisateur a annulé la modification de cette demande. Le journal le note, la réponse
 * de Chopy rangée dans l'historique passe en « Annulée » ; le forfait n'est pas rendu.
 */
export async function undone(deps: UndoneDeps, raw: unknown, cookie: string | undefined): Promise<UndoneOutcome> {
  const sent = await signal(deps, raw, cookie);
  if ('status' in sent) return sent;
  await mark(deps, sent, 'undoneAt');
  await traced(deps, 'conversation non marquée', sent.identity.userId, deps.conversations.markUndone(sent.identity.userId, sent.requestId));
  return { status: 200, body: {} };
}

/** Les champs facultatifs absents ne s'écrivent pas : pas de `null` au journal. */
const given = <T extends Record<string, string | undefined>>(fields: T) =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as { [K in keyof T]?: string };

/** Ce que tout tour journalise : qui, quoi, dans quel contexte ; jamais la partition, seulement sa forme. */
function entryOf(deps: ServiceDeps, { identity, body, now }: Turn<Sent>): EntryBase {
  const { conversationId, lang, app, retry, turnId, mixed } = body;
  return {
    at: now,
    ...speakerOf(identity),
    requestId: body.requestId,
    history: body.history.length,
    plan: identity.plan,
    catalogVersion: body.catalogVersion,
    model: deps.modelName,
    shape: body.surface === 'roll' ? rollShapeOf(body.context) : shapeOf(body.context),
    request: body.request,
    ...given({ conversationId, lang, app, retry: retry?.error, turnId }),
    ...(mixed ? { mixed } : {}),
  };
}

/** La version d'abord, puis le corps selon la surface de son catalogue. */
function parse(raw: unknown): Failure | { body: Sent } {
  const version = z.object({ catalogVersion }).safeParse(raw);
  if (!version.success) return fail(400, 'invalid_body');
  const exported = CATALOGS.get(version.data.catalogVersion);
  if (!exported) return fail(409, 'catalog_outdated');
  const body = bodyOf(raw, surfaceOf(exported));
  return body ? { body: { ...body, exported } } : fail(400, 'invalid_body');
}

/** Le front a joint les notes demandées par `read_notes` : relire ne servirait à rien, reste à écrire. */
const NOTES_READ: ErrorCode = 'notes_added_to_score_now_write_them';
/** Sa correction, notes toujours là : relire tournerait en rond, seule une écriture peut répondre. */
const WRITE_ONLY: ReadonlySet<string> = new Set<ErrorCode>([NOTES_READ, SLICED, 'write_refused_write_real_notes_that_fit_each_bar', 'new_part_needs_pitched_notes_in_every_bar_not_rests', 'new_bars_need_notes_on_every_staff_except_drums']);

/**
 * Le roll a reçu un `write_notes` identique aux notes en place (« Compose la suite… » recopiée, préprod 2026-11-10,
 * requestId a6de7f54) : seule une nouvelle écriture répond. La partition garde sa relance libre (`chopyRun.ts`).
 */
const COPIED: ErrorCode = 'copied_score_write_different_notes';

/**
 * Le roll a reçu une écriture sur `newK` sans `add_track` (« Ajoute une ligne de basse… » forcée à `write_notes`
 * après la lecture, préprod 2026-11-10, conversation 84b3ad7c) : relance libre, pour que la piste puisse s'ajouter.
 * Les notes lues sont toujours jointes : une relecture se retire, comme après `WRITE_ONLY` (`settled`).
 */
const NO_TRACK: ErrorCode = 'new_track_not_added_send_add_track_then_write_notes';

/** La portée ou les mesures déjà créées par la première réponse : la relance fait le reste (`requestOf`). */
const ROOM_MADE: ErrorCode = 'added_already_in_score_never_add_again_do_the_rest_or_refuse';
/** Une batterie neuve frappée sur une seule mesure : la relance demande sa recopie (`requestOf`). */
const DRUM_ONE_BAR: ErrorCode = 'drum_part_hit_in_one_bar_only_repeat_it_on_the_bars_asked';
/** Une batterie neuve laissée sans aucun coup : la relance demande ses coups (`requestOf`). */
const DRUM_SILENT: ErrorCode = 'drum_part_added_silent_insert_drum_on_bars_asked';
/** Les relances de la partition qui partent comme la variante D du banc (`requestOf`). */
const PLAIN_RETRIES = new Set<ErrorCode>([ROOM_MADE, DRUM_ONE_BAR, DRUM_SILENT]);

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
 * la recréer, reprend sa place. Une relance qui ne fait que relire reste ce qu'elle est ; après une piste neuve
 * jamais ajoutée (`NO_TRACK`), rien n'a forcément été lu : la lecture ne se retire que si la réponse écrit.
 */
function settled(judged: Judged, body: EditBody): Judged {
  if (body.surface !== 'roll' || !('commands' in judged.reply)) return judged;
  const replied = judged.reply.commands;
  const retry = writeRetryOf(body.retry, replied);
  const written = retry ? replied.filter(({ command }) => command !== 'read_notes') : replied;
  if (written.length === 0) return judged;
  const commands = tracksFirst([...carriedOf(retry, written), ...written]).map(sourced);
  if (commands.length > MAX_COMMANDS || unchanged(commands, replied)) return judged;
  return { ...judged, reply: { commands } };
}

/** La relance qui impose l'écriture : toujours après une lecture, après `NO_TRACK` seulement si la réponse écrit. */
function writeRetryOf(retry: Retry | undefined, replied: AssistantCommand[]): Retry | undefined {
  if (!retry) return undefined;
  if (WRITE_ONLY.has(retry.error)) return retry;
  return retry.error === NO_TRACK && replied.some(({ command }) => command === 'write_notes') ? retry : undefined;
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
  /** L'usage de chaque tour envoyé au fournisseur : chacun est tarifé à son palier (`costUsd`), pas leur somme. */
  requests: Usage[];
  /** L'usage des seuls tours servis par la clé de secours (`fallback.ts`) : une demande à deux tours peut changer de clé entre les deux. */
  fallbackRequests?: Usage[];
}

const outOfScope = (reply: ReturnType<typeof judge>['reply']) => 'refuse' in reply && reply.refuse === 'out_of_scope';

/** L'usage des tours, et celui des seuls tours servis par la clé de secours, absent si aucun ne l'a été. */
const requestsOf = (...turns: Completion[]): Pick<Completed, 'requests' | 'fallbackRequests'> => {
  const fallback = turns.filter(({ fallbackKey }) => fallbackKey).map(({ usage }) => usage);
  return { requests: turns.map(({ usage }) => usage), ...(fallback.length ? { fallbackRequests: fallback } : {}) };
};

/**
 * Un refus ou une question joint à des éditions repart une fois au modèle (`aloneErrors`), dans le temps qui reste
 * avant la fin du délai de la demande (`remainingMs`) et s'il en reste `MIN_ATTEMPT_MS`. Si le tour de suite échoue côté fournisseur, le premier
 * tour reste la réponse : le juge le tient pour invalide, comme sans rejeu, et le journal garde l'échec.
 */
async function alone(deps: ServiceDeps, request: ModelRequest, first: Completion, start: number): Promise<Pick<Completed, 'notAlone' | 'notAloneError' | 'firstOutOfScope' | 'requests' | 'fallbackRequests'> & { result: Completion }> {
  const results = aloneErrors(first);
  const once = requestsOf(first);
  if (!results) return { result: first, ...once };
  const firstOutOfScope = outOfScope(judge({ ...first, calls: first.calls.filter(({ name }) => name === 'refuse') }, request.tools).reply);
  const budgetMs = remainingMs(request, start, deps.clock());
  if (budgetMs < MIN_ATTEMPT_MS) return { result: first, firstOutOfScope, ...once };
  try {
    const second = await deps.model.complete({ ...request, followUp: { content: first.content!, results }, budgetMs });
    return { result: { ...second, usage: addedUsage(first.usage, second.usage) }, notAlone: first.calls, firstOutOfScope, ...requestsOf(first, second) };
  } catch (error) {
    if (error instanceof ProviderError) return { result: first, notAlone: first.calls, notAloneError: error, firstOutOfScope, ...once };
    throw error;
  }
}

/** Le catalogue et le contexte de la surface : le roll garde tout son catalogue, la partition le filtre par ses types. */
const surfaced = (body: Sent) =>
  body.surface === 'roll'
    ? { catalog: catalogFor(body.exported, canonicalKinds(body.exported)), context: renderRollContext(body.context) }
    : { catalog: catalogFor(body.exported, new Set(body.partKinds)), context: renderAssistantContext(body.context) };

/**
 * Le premier tour, et sa relance sans réflexion s'il n'a appelé aucun outil, `tell` seul compris (spec 2026-11-15-chopy-edition-reflechie
 * §2.3) : sous `tool_choice: auto`, Haiku peut répondre en texte seul. La relance part en `any`, dans le temps qui
 * reste, sans `tell` (sinon Haiku pouvait le redonner seul), à l'effort du premier tour, que le spread de la demande garde
 * (`REASONING_EFFORT`, comme la variante L du banc), et compte au coût ; un refus du modèle, lui, reste la réponse. Sans temps restant, ou si la relance échoue
 * côté fournisseur, le tour vide part au juge (`not_understood`) : l'appel payé reste au journal.
 */
async function firstOf(deps: ServiceDeps, request: ModelRequest, start: number): Promise<{ first: Completion; extra: Completion[] }> {
  const first = await deps.model.complete(request);
  if (!request.reasoning || first.calls.some(({ name }) => name !== TELL) || first.refusal !== undefined) return { first, extra: [] };
  const budgetMs = remainingMs(request, start, deps.clock());
  if (budgetMs < MIN_ATTEMPT_MS) return { first, extra: [] };
  try {
    const tools = request.tools.filter(({ name }) => name !== TELL);
    return { first: await deps.model.complete({ ...request, tools, reasoning: undefined, forcedTool: undefined, budgetMs }), extra: [first] };
  } catch (error) {
    if (error instanceof ProviderError) return { first, extra: [] };
    throw error;
  }
}

/** Les relances de la partition qui partent sans réflexion ; seule celle d'une tranche force `write_notes`. */
function plainRetryOf(body: Sent): { forcedTool?: string } | undefined {
  if (!body.retry || body.surface === 'roll') return undefined;
  if (body.retry.error === SLICED) return { forcedTool: 'write_notes' };
  return PLAIN_RETRIES.has(body.retry.error) ? {} : undefined;
}

/**
 * La réflexion, l'outil non forcé et la phrase (`message` dans `clarify` et `refuse`, `tell` après des commandes) :
 * dernières consignes seulement. `tell` vient en dernier : les coupes du cache (`toolCuts`) restent sur les mêmes têtes.
 * La relance après la place créée (`ROOM_MADE`, partition) part comme la variante D du banc : consignes sans l'Édition
 * réfléchie (`plainInstructionsFor`), outils sans phrase, `any`. Sous les consignes réfléchies, Haiku s'y arrêtait après
 * une commande ou écrivait `"figure":"eighth"` (banc multi-tours R du 2026-11-15, « drum_fresh » 0/6 et 1/6 contre 4/6
 * en D). La phrase de la première réponse reste : le front la garde à la relance (`chopyRun.ts` `withTheRest`). De même
 * pour la recopie d'une batterie frappée sur une seule mesure (`DRUM_ONE_BAR`, front `drumsProlonged`) et pour les coups
 * d'une batterie ajoutée sans aucun (`DRUM_SILENT`, front `drumsStruck`).
 * La relance d'une tranche (`SLICED`, front `chopySlices.ts`) part elle aussi sans réflexion, mais `write_notes`
 * forcé : sous la réflexion, `choiceOf` (`anthropic.ts`) laisse `auto` et ignore l'outil forcé ; le modèle, qui ne voit
 * que les mesures de la tranche alors que la demande en vise davantage, relisait la suite ou posait une question
 * (recette préprod du 2026-11-18 : 0 tranche écrite sur 3, `clarify` ou `read_notes` à chaque fois).
 */
function requestOf(body: Sent, catalog: ReturnType<typeof catalogFor>, turn: string): ModelRequest {
  const base = { instructions: instructionsFor(body.catalogVersion, body.surface), catalog: catalog.prompt, toolCuts: catalog.cacheCuts, turn };
  const budget = body.surface !== 'roll' && body.retry && WRITE_ONLY.has(body.retry.error) ? { budgetMs: WRITE_DEADLINE_MS } : {};
  if (!reasonsFor(body.catalogVersion)) return { ...base, ...budget, tools: catalog.tools, forcedTool: forcedToolOf(body) };
  const plain = plainRetryOf(body);
  if (plain) return { ...base, ...budget, ...plain, instructions: plainInstructionsFor(body.catalogVersion), tools: catalog.tools };
  return { ...base, ...budget, tools: [...catalog.tools.map(withSaid), TELL_TOOL], reasoning: true, effort: REASONING_EFFORT };
}

/**
 * Le tour écrit-il une phrase (`message` de `clarify` et `refuse`, `tell`) ? Seulement sous les consignes réfléchies, hors
 * relances sans réflexion (`plainRetryOf`) : leurs outils n'ont ni `message` ni `tell`, le rappel de langue de
 * `composeTurn` y nommerait des champs absents (revue globale du 2026-11-29).
 */
const saysOf = (body: Sent): boolean => reasonsFor(body.catalogVersion) && !plainRetryOf(body);

type Alone = Awaited<ReturnType<typeof alone>>;

/** Le tour relancé faute d'appel précède ceux d'`alone` : il garde son usage et son palier, et s'ajoute au total. */
function withExtra(extra: Completion[], answered: Alone): Alone {
  if (extra.length === 0) return answered;
  const turns = requestsOf(...extra);
  const fallback = [...(turns.fallbackRequests ?? []), ...(answered.fallbackRequests ?? [])];
  const usage = turns.requests.reduce(addedUsage, answered.result.usage);
  return { ...answered, result: { ...answered.result, usage }, requests: [...turns.requests, ...answered.requests], ...(fallback.length ? { fallbackRequests: fallback } : {}) };
}

async function complete(deps: ServiceDeps, { body }: EditAdmitted, start: number): Promise<Completed> {
  const { catalog, context } = surfaced(body);
  const turn = composeTurn({ surface: body.surface, context, history: body.history, request: body.request, retry: body.retry, mixed: body.mixed, lang: saysOf(body) ? body.lang : undefined, current: takesCurrentRules(body.exported) });
  const request = requestOf(body, { ...catalog, tools: toolsForRequest(catalog.tools, body.request) }, turn);
  const done = { prefix: prefixOf(request), tools: catalog.tools };
  try {
    // La phrase réfléchie finale (`TOLD`) : un seul tour. Ses commandes sont déjà appliquées, seul `tell` compte ; ni la
    // relance sans `tell` de `firstOf` ni celle d'`alone` n'y apporteraient rien.
    if (isTold(body)) {
      const first = await deps.model.complete(request);
      return { ...done, result: first, ...requestsOf(first) };
    }
    const { first, extra } = await firstOf(deps, request, start);
    return { ...done, ...withExtra(extra, await alone(deps, request, first, start)) };
  } catch (error) {
    if (error instanceof ProviderError) return { ...done, result: error, requests: [] };
    throw error;
  }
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

/** La relance de la phrase réfléchie finale (front `chopyTold.ts`) : la partition seule l'envoie. */
const isTold = (body: EditBody): body is EditBody & { surface: 'score'; retry: Retry } => body.surface === 'score' && body.retry?.error === TOLD;

/**
 * La phrase réfléchie finale rend les commandes reçues, déjà appliquées par le front, quoi que le modèle ait appelé : ce
 * tour ne modifie jamais la partition. Sa phrase, celle de `tell` seul (`tellSaid`), passe ensuite par `toldOf`, comme
 * toute phrase d'une modification. Le tour reste `commands` au journal : l'application et l'annulation se marquent sur
 * la dernière ligne `commands` de la demande (`journal.ts`, `findOneAndUpdate`), qui porte alors toute la modification.
 */
const toldJudged = (body: EditBody): Judged | null => (isTold(body) ? { reply: { commands: body.retry.commands }, result: 'commands' } : null);

/** Le verdict et sa phrase ; pour la phrase réfléchie finale, ce que le modèle a appelé d'autre que `tell`. */
function spokenTurn(result: Completion, tools: readonly Tool[], body: EditBody): { judged: Judged; spoken: ReturnType<typeof spokenOf>; calls?: string } {
  const { completion, said } = unsaid(result);
  const told = toldJudged(body);
  if (!told) {
    const judged = settled(judge(completion, tools, body.surface === 'roll' ? undefined : body.context.measureCount), body);
    return { judged, spoken: spokenOf(judged.reply, said) };
  }
  // Ni rendu ni appliqué, ce que le modèle a appelé d'autre que `tell` reste au journal pour mesurer la dérive (revue
  // de la PR 3006, fil 20911).
  const calls = completion.calls.length ? { calls: JSON.stringify(result.calls).slice(0, CALLS_MAX) } : {};
  return { judged: told, spoken: spokenOf(told.reply, tellSaid(result)), ...calls };
}

/** Le modèle et le juge ; le document du journal, le coût, et si la réponse refuse hors sujet. */
async function answerEdit(deps: ServiceDeps, admitted: EditAdmitted, start: number): Promise<Answered<ScoreEditReply>> {
  const { prefix, tools, result, notAlone, notAloneError, firstOutOfScope, requests, fallbackRequests } = await complete(deps, admitted, start);
  const now = deps.now();
  const base = { ...entryOf(deps, admitted), at: now, latencyMs: Math.round(deps.clock() - start), prefix };
  if (result instanceof ProviderError) {
    const entry: JournalEntry = { ...base, usage: null, costUsd: 0, result: 'provider_error', code: result.detail, ...(result.requestId ? { providerRequestId: result.requestId } : {}) };
    return { outcome: fail(503, 'assistant_unavailable'), entry, costUsd: null, offense: false };
  }
  const { judged, spoken, calls } = spokenTurn(result, tools, admitted.body);
  const cost = costUsd(deps.modelName, ...requests);
  const entry: JournalEntry = {
    ...base,
    usage: result.usage,
    costUsd: cost,
    ...verdictOf(judged, result.calls),
    ...(calls ? { calls } : {}),
    ...spoken.journal,
    ...(fallbackRequests ? { fallbackCostUsd: costUsd(deps.modelName, ...fallbackRequests) } : {}),
    ...(notAlone ? { notAlone: JSON.stringify(notAlone).slice(0, CALLS_MAX) } : {}),
    ...(notAloneError ? { notAloneError: notAloneError.detail, ...(notAloneError.requestId ? { providerRequestId: notAloneError.requestId } : {}) } : {}),
  };
  // Une demande mixte compte selon son premier tour, quelle que soit l'issue du rejeu : sinon un hors-sujet joint à
  // une édition échapperait au compteur dès que le modèle lâche le refus.
  const offense = firstOutOfScope ?? outOfScope(judged.reply);
  return { outcome: { status: 200, body: { ...spoken.reply, quota: admitted.quota } }, entry, costUsd: cost, offense };
}

/**
 * La phrase du modèle (spec 2026-11-15-chopy-edition-reflechie §2.2) : rendue si `editSayFault` l'accepte ; rejetée, la
 * réponse part sans elle (le front reprend son texte tout fait), le journal garde le texte et son motif
 * (`sayRejected`). Jamais de 503 pour une phrase. `not_understood` est du serveur : il ne porte jamais de phrase.
 */
function spokenOf(reply: ScoreEditReply, said: unknown): { reply: ScoreEditReply; journal: Pick<JournalEntry, 'answer' | 'say' | 'sayRejected'> } {
  if (said === undefined) return { reply, journal: {} };
  if ('commands' in reply) return toldOf(reply, said);
  if ('refuse' in reply && reply.refuse === 'not_understood') return { reply, journal: {} };
  const fault = editSayFault(said);
  if (fault) return { reply, journal: { sayRejected: sayCode(fault), answer: rejectedSay(said) } };
  const say = said as string;
  const spoken: ScoreEditReply = 'clarify' in reply ? { clarify: reply.clarify, say } : { refuse: reply.refuse as RefuseReason, say };
  return { reply: spoken, journal: { answer: say } };
}

/**
 * La phrase d'une modification (`tell`, §2.2 bis), au journal dans `say` : `answer` y garde les commandes. Une lecture
 * seule (`read_notes`) n'a rien fait encore : sa phrase se perd, celle de l'écriture qui suit la remplace.
 */
function toldOf(reply: Extract<ScoreEditReply, { commands: unknown }>, said: unknown): ReturnType<typeof spokenOf> {
  if (reply.commands.every(({ command }) => command === 'read_notes')) return { reply, journal: {} };
  const fault = editSayFault(said);
  if (fault) return { reply, journal: { sayRejected: sayCode(fault), say: rejectedSay(said) } };
  return { reply: { ...reply, say: said as string }, journal: { say: said as string } };
}

/** Le texte rejeté, tel quel s'il en est un, borné à `ANSWER_MAX` points de code (comme `rejected`, `pipeline.ts`). */
const rejectedSay = (said: unknown): string =>
  Array.from(typeof said === 'string' ? said : (JSON.stringify(said) ?? ''))
    .slice(0, ANSWER_MAX)
    .join('');

/**
 * L'Édition : une réponse `commands` retient sa demande et se règle à l'application (`applied`) ; un nouvel essai
 * reprend la place de sa demande retenue.
 */
export const EDIT: Profile<Sent, ScoreEditReply> = {
  capability: 'score.edit',
  settleOn: 'applied',
  parse,
  counted: ({ requestId, request }) => ({ requestId, request }),
  retries: (body) => body.retry !== undefined,
  turnOf: (body) => body.turnId,
  pardons: true,
  entryOf,
  delivers: (reply) => 'commands' in reply,
  complete: answerEdit,
  // `answerEdit` a déjà jugé la phrase, plus strictement (`editSayFault`) : ce contrôle commun ne la rejette jamais.
  says: { max: EDIT_SAY_MAX, unclear: { refuse: 'not_understood' } },
};

export const scoreEdit = (deps: ServiceDeps, raw: unknown, cookie: string | undefined): Promise<Outcome> => run(deps, EDIT, raw, cookie);
