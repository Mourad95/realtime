import { createHash } from 'node:crypto';
import type { ModelClient } from './anthropic';
import type { Identity, IdentityOptions, IdentityResult } from './identity';
import { ANSWER_MAX, type AssistantJournal, type JournalEntry } from './journal';
import type { AssistantNotes } from './notes';
import { SAY_CODE, sayCode, sayFault } from './say';
import { OFFENSE_MAX, type AssistantStore, type Questions, type Quota, type Throttled } from './store';

/**
 * Le parcours commun à toutes les capacités de Chopy (spec 2026-11-10-chopy-analyse-musicale lot 0a, base de la spec
 * 2247 lot 0) : `admit` (corps du profil, identité, puis `gate`), `gate` (compte bloqué, plafond du mois, forfait,
 * débit), `answer` (le profil appelle le modèle et juge ; le journal et la dépense suivent), puis le règlement de la
 * place (`run`). Un `Profile` dit ce qui change d'une capacité à l'autre : son corps, son appel, ce qui compte comme
 * livré, et quand la place se règle.
 *
 * Un seul compteur (D5) : modifications et questions prennent la même place du forfait (`reserve`). Une modification
 * la règle quand le front l'a appliquée (`settleOn: 'applied'`) ; une question la garde dès que sa réponse part
 * (`settleOn: 'reply'`). Tout le reste (refus, question en retour, renvoi vers une autre capacité, échec) la rend.
 */

/** ADR-0045 point 7 : la capacité de chaque tour, au journal. `score.route` est l'aiguillage (spec §5). */
export type Capability = 'score.edit' | 'score.analyze' | 'score.route' | 'score.guide';

export type ErrorName = 'invalid_body' | 'unauthenticated' | 'support_session' | 'catalog_outdated' | 'retries_exhausted' | 'assistant_paused' | 'assistant_unavailable';
export type Failure =
  | { status: 400 | 401 | 403 | 409 | 503; body: { error: ErrorName } }
  | { status: 402; body: { error: 'quota_exceeded'; quota: Quota } }
  | { status: 402; body: { error: 'questions_exceeded'; questions: Questions } }
  | { status: 429; body: { error: 'rate_limited'; reason: Throttled['reason']; resetsAt: string } };
export type Outcome<Reply> = { status: 200; body: Reply & { quota: Quota } } | Failure;

export interface ServiceDeps {
  identify: (cookie: string | undefined, options?: IdentityOptions) => Promise<IdentityResult>;
  /** Le raisonnement du guide (`ASSISTANT_GUIDE_THINKING`) : coupé par défaut. */
  guideThinking?: 'off' | 'low';
  store: Pick<AssistantStore, 'spent' | 'quota' | 'blocked' | 'offend' | 'throttle' | 'reserve' | 'releaseSlot' | 'claimRetry' | 'retained' | 'releaseRetry' | 'remember' | 'settle' | 'spend' | 'passTurn' | 'forgive' | 'routeTurn' | 'questions' | 'askQuestion' | 'releaseQuestion'>;
  journal: Pick<AssistantJournal, 'record' | 'recordBlocked' | 'mark'>;
  /** Le carnet du guide (`notes.ts`) : lu et écrit par le guide seul. */
  notes: Pick<AssistantNotes, 'read' | 'record'>;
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

/** `slot` : une place du forfait réservée ; `retry` : le nouvel essai d'une demande retenue. */
export type Hold = { hold: 'slot' | 'retry'; quota: Quota };
export type Turn<Body> = { identity: Identity; body: Body; now: Date };
export type Admitted<Body> = Hold & Turn<Body>;

/** Ce qui identifie une demande au compteur : son nouvel essai et sa livraison s'y rattachent. */
export type Counted = { requestId: string; request: string };

/** Ce que tout tour journalise, avant l'appel : qui, quoi, dans quel contexte. */
export type EntryBase = Omit<JournalEntry, 'usage' | 'costUsd' | 'latencyMs' | 'result'>;

/** Ce que rend l'appel d'un profil : la réponse, son document de journal, son coût (`null` sans appel facturé), et si elle refuse hors sujet. */
export type Answered<Reply> = { outcome: Outcome<Reply>; entry: JournalEntry; costUsd: number | null; offense: boolean };

/**
 * `applied` : la place se règle quand le front a appliqué la réponse, et la demande retenue peut revenir en nouvel
 * essai (`retries`, `claimRetry`). `reply` : la place se règle quand la réponse part ; rien n'est retenu, donc pas de
 * nouvel essai, et le type refuse un `retries` qui serait ignoré.
 */
type Settling<Body> =
  | {
      settleOn: 'applied';
      /** La demande se présente comme le nouvel essai d'une demande retenue (`claimRetry`). */
      retries: (body: Body) => boolean;
    }
  | { settleOn: 'reply'; retries?: never };

/**
 * Le contrôle d'une phrase du modèle (`say`, D2) : sa longueur maximale, et la réponse qui la remplace quand elle échoue.
 * Celle-ci n'est pas une phrase : elle ne passerait par aucun contrôle et garderait la place.
 */
export type Speech<Reply> = { max: number; unclear: Exclude<Reply, { say: unknown }> };

/** Un profil dont la réponse peut porter `say` déclare son contrôle (`says`) : le type refuse une phrase qui partirait sans lui. */
type Speaking<Reply> = [Extract<Reply, { say: unknown }>] extends [never] ? { says?: never } : { says: Speech<Reply> };

export type Profile<Body, Reply> = Settling<Body> &
  Speaking<Reply> & {
  capability: Capability;
  /** L'empreinte des consignes du profil (`fingerprint`), au journal : un changement de prompt se lit tour par tour. */
  promptVersion?: (body: Body) => string;
  /**
   * Le tour aiguillé que porte la demande (`POST /assistant/route`, spec §4.6) : l'aiguilleur a déjà pris le débit
   * de ce message, la première demande de chaque capacité sous ce tour ne le reprend pas.
   */
  turnOf?: (body: Body) => string | undefined;
  /** Le premier refus hors sujet sous un tour aiguillé ne compte pas : l'Analyse reprend la demande, son refus seul compte. */
  pardons?: true;
  /** Le corps validé, ou le refus à rendre ; avant l'identité, du moins cher au plus cher. */
  parse: (raw: unknown) => Failure | { body: Body };
  counted: (body: Body) => Counted;
  entryOf: (deps: ServiceDeps, turn: Turn<Body>) => EntryBase;
  /** La réponse livre ce que l'utilisateur a demandé : elle seule peut compter au forfait. */
  delivers: (reply: Reply) => boolean;
  /** Le modèle et le juge ; `start` est l'horloge au départ, pour la latence et le temps restant. */
  complete: (deps: ServiceDeps, admitted: Admitted<Body>, start: number) => Promise<Answered<Reply>>;
};

/** Ce qui ne dépend pas de la réponse : les étapes avant et après l'appel n'en ont pas besoin. `Omit` par membre, pour garder `settleOn` discriminant. */
type Common<Body> = Profile<Body, never> extends infer Each ? (Each extends unknown ? Omit<Each, 'delivers' | 'complete' | 'says'> : never) : never;

/** 8 caractères hexadécimaux, comme `catalogVersion`. */
export const fingerprint = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 8);

export const fail = (status: 400 | 401 | 403 | 409 | 503, error: ErrorName): Failure => ({ status, body: { error } });
export const limited = ({ reason, resetsAt }: Throttled): Failure => ({ status: 429, body: { error: 'rate_limited', reason, resetsAt: resetsAt.toISOString() } });

export async function identify(deps: ServiceDeps, cookie: string | undefined, options?: IdentityOptions): Promise<Failure | Identity> {
  const who = await (options ? deps.identify(cookie, options) : deps.identify(cookie));
  if (who.kind === 'anonymous') return fail(401, 'unauthenticated');
  if (who.kind === 'unavailable') return fail(503, 'assistant_unavailable');
  if (who.identity.support) return fail(403, 'support_session');
  return who.identity;
}

/** La réponse ne dépend pas de cette écriture : son échec ne remonte pas, il se trace. */
export const traced = (deps: ServiceDeps, what: string, userId: string, write: Promise<void>) => write.catch((error: unknown) => deps.logFailure(`${what}, utilisateur ${userId}`, error));

/**
 * La capacité et la version du prompt au journal. L'Édition, première capacité, n'écrit ni l'une ni l'autre : leur
 * absence la désigne (comme `surface` absente désigne la partition), son prompt se date déjà par `catalogVersion` et
 * `prefix`, et ses documents restent ceux d'avant le découpage (`service.freeze.spec.ts`).
 */
function stampOf<Body>(profile: Common<Body>, body: Body): Pick<JournalEntry, 'capability' | 'promptVersion'> {
  if (profile.capability === 'score.edit') return {};
  return { capability: profile.capability, ...(profile.promptVersion ? { promptVersion: profile.promptVersion(body) } : {}) };
}

/**
 * Le nouvel essai d'une demande retenue ne reprend pas de place : le forfait épuisé ne le bloque pas. Seul un profil
 * qui se règle à l'application retient ses demandes (`remember`) : une question n'a pas de nouvel essai, même sous
 * l'identifiant et le texte d'une modification retenue, sinon elle passerait gratuite. Deux politiques se suivent ici :
 * les relances (`claimRetry`, `RETRIES_MAX`, seul compteur, pris atomiquement), puis le forfait (`reserve`). La relance
 * de trop d'une demande retenue s'arrête à la première : `409 retries_exhausted`, ni place, ni modèle, ni débit.
 */
async function hold<Body>(deps: ServiceDeps, profile: Common<Body>, { identity, body, now }: Turn<Body>): Promise<Failure | Hold> {
  const { userId, plan, renewsAt } = identity;
  if (profile.settleOn === 'applied' && profile.retries(body)) {
    const counted = profile.counted(body);
    if (await deps.store.claimRetry(userId, counted)) return { hold: 'retry', quota: await deps.store.quota(userId, plan, renewsAt, now) };
    if (await deps.store.retained(userId, counted)) return fail(409, 'retries_exhausted');
  }
  const quota = await deps.store.reserve(userId, plan, renewsAt, now);
  if (quota) return { hold: 'slot', quota };
  return { status: 402, body: { error: 'quota_exceeded', quota: await deps.store.quota(userId, plan, renewsAt, now) } };
}

/**
 * Rend ce que `hold` a pris. Un nouvel essai ne prend pas de débit (`throttle`), sauf pour rendre son droit : rendu sans
 * compter, un essai qui ne modifie rien repartirait sans fin. Débit épuisé, le droit reste pris et `RETRIES_MAX` borne.
 */
async function release<Body>(deps: ServiceDeps, profile: Common<Body>, { hold, identity, body, now }: Admitted<Body>): Promise<void> {
  if (hold === 'slot') return deps.store.releaseSlot(identity.userId, identity.renewsAt, now);
  if ((await deps.store.throttle(identity.userId, now)) === null) await deps.store.releaseRetry(identity.userId, profile.counted(body).requestId);
}

const released = <Body>(deps: ServiceDeps, profile: Common<Body>, admitted: Admitted<Body>) =>
  traced(deps, 'place non rendue', admitted.identity.userId, release(deps, profile, admitted));

/** La première demande d'une capacité sous un tour aiguillé : l'aiguilleur a pris le débit du message. */
async function routed<Body>(deps: ServiceDeps, profile: Common<Body>, { identity, body, now }: Turn<Body>): Promise<boolean> {
  const turnId = profile.turnOf?.(body);
  return turnId !== undefined && deps.store.passTurn(identity.userId, turnId, profile.capability, now);
}

/**
 * La place vient d'être réservée : une panne du limiteur la rend avant de remonter. Le débit compte les demandes, pas
 * les appels : un nouvel essai (`claimRetry`) et la première capacité d'un tour aiguillé n'en prennent pas, la demande
 * l'a déjà pris ; un essai qui rend son droit le paie (`release`) (recette du 2026-11-10 : 30 appels l'heure tenaient en 8 à 15 messages).
 */
async function throttle<Body>(deps: ServiceDeps, profile: Common<Body>, admitted: Admitted<Body>) {
  try {
    if (admitted.hold === 'retry' || (await routed(deps, profile, admitted))) return null;
    return await deps.store.throttle(admitted.identity.userId, admitted.now);
  } catch (error) {
    await released(deps, profile, admitted);
    throw error;
  }
}

/** Les deux premiers refus après l'identité : compte bloqué, plafond du mois. Communs aussi à l'aiguilleur. */
export async function opened(deps: ServiceDeps, { identity, now }: Turn<unknown>): Promise<Failure | null> {
  const blocked = await deps.store.blocked(identity.userId, now);
  if (blocked) return limited(blocked);
  // Le plafond ne se réserve pas : des tours simultanés peuvent le dépasser, d'au plus un tour chacun (MAX_TOKENS en sortie, 8 192 jetons : 0,004 $).
  if ((await deps.store.spent(now)) >= deps.monthlyBudgetUsd) return fail(503, 'assistant_paused');
  return null;
}

/** Les refus qui suivent l'identité : compte bloqué, plafond du mois, forfait, débit. Communs à toutes les capacités. */
export async function gate<Body>(deps: ServiceDeps, profile: Common<Body>, turn: Turn<Body>): Promise<Failure | Admitted<Body>> {
  const closed = await opened(deps, turn);
  if (closed) return closed;
  const held = await hold(deps, profile, turn);
  if ('status' in held) return held;
  const admitted: Admitted<Body> = { ...held, ...turn };
  const throttled = await throttle(deps, profile, admitted);
  if (!throttled) return admitted;
  await released(deps, profile, admitted);
  return limited(throttled);
}

/** La raison d'un refus au journal : `quota_hour` ou `quota_day` plutôt que `rate_limited`. */
export const blockedCode = (failure: Failure) => (failure.status === 429 ? failure.body.reason : failure.body.error);

/**
 * Tout ce qui se refuse avant d'appeler le modèle, du moins cher au plus cher. Un refus qui suit l'identité se
 * journalise (`blocked`, un document par compte, raison et heure) : ce que demandent ceux que le forfait ou le débit
 * arrête compte autant que le reste.
 */
export async function admit<Body>(deps: ServiceDeps, profile: Common<Body>, raw: unknown, cookie: string | undefined): Promise<Failure | Admitted<Body>> {
  const parsed = profile.parse(raw);
  if ('status' in parsed) return parsed;
  const identity = await identify(deps, cookie);
  if ('status' in identity) return identity;
  const turn: Turn<Body> = { identity, body: parsed.body, now: deps.now() };
  const gated = await gate(deps, profile, turn);
  if ('status' in gated) {
    const entry: JournalEntry = { ...profile.entryOf(deps, turn), ...stampOf(profile, turn.body), usage: null, costUsd: 0, latencyMs: 0, result: 'blocked', code: blockedCode(gated) };
    await traced(deps, 'tour non journalisé', identity.userId, deps.journal.recordBlocked(entry));
  }
  return gated;
}

/** Ajoute le coût au mois et alerte une fois au franchissement de 80 %, sans attendre l'alerte : la réponse n'en dépend pas. */
export async function spend(deps: ServiceDeps, usd: number, now: Date): Promise<void> {
  if (!(await deps.store.spend(usd, now, ALERT_RATIO * deps.monthlyBudgetUsd))) return;
  void deps.alert(`Assistant Chopy : ${Math.round(ALERT_RATIO * 100)} % du plafond mensuel de ${deps.monthlyBudgetUsd} $ atteint. Au plafond, la route rend 503 assistant_paused.`).catch(() => undefined);
}

/** Le texte rejeté, au journal : tel quel s'il en est un, borné à `ANSWER_MAX` points de code. */
const rejected = (say: unknown): string =>
  Array.from(typeof say === 'string' ? say : (JSON.stringify(say) ?? ''))
    .slice(0, ANSWER_MAX)
    .join('');

/**
 * Le type exige `says` : un profil forcé hors du type ne laisse pas partir sa phrase non contrôlée. Le tour rend 503,
 * la place se rend, et l'appel payé se journalise (`say_unchecked`) et se dépense comme les autres ; l'erreur se signale.
 */
function unchecked<Reply>(deps: ServiceDeps, answered: Answered<Reply>, say: unknown): Answered<Reply> {
  deps.logFailure('phrase `say` sans contrôle déclaré (`says`), tour rendu en 503', new Error('profil sans `says`'));
  return {
    outcome: { status: 503, body: { error: 'assistant_unavailable' } },
    entry: { ...answered.entry, result: 'invalid', code: `${SAY_CODE}unchecked`, answer: rejected(say) },
    costUsd: answered.costUsd,
    offense: false,
  };
}

/**
 * Une phrase du modèle ne part que si le validateur commun l'accepte (D2, `say.ts`). Sinon la réponse devient celle du
 * profil (`not_understood`) : la place se rend, aucune infraction ne compte, et le journal garde le texte rejeté et son
 * motif (`say_domain`…). L'appel est payé : la dépense suit comme pour toute réponse.
 */
function heard<Reply>(deps: ServiceDeps, says: Speech<Reply> | undefined, answered: Answered<Reply>): Answered<Reply> {
  const { outcome } = answered;
  if (outcome.status !== 200 || !('say' in outcome.body)) return answered;
  const { say } = outcome.body as { say: unknown };
  if (!says) return unchecked(deps, answered, say);
  const fault = sayFault(say, says.max);
  if (!fault) return answered;
  return {
    outcome: { status: 200, body: { ...says.unclear, quota: outcome.body.quota } },
    entry: { ...answered.entry, result: 'invalid', code: sayCode(fault), answer: rejected(say) },
    costUsd: answered.costUsd,
    offense: false,
  };
}

/** L'appel du profil, le contrôle de sa phrase, puis le journal et la dépense ; un échec du fournisseur (`costUsd: null`) ne dépense rien. */
export async function answer<Body, Reply>(deps: ServiceDeps, profile: Profile<Body, Reply>, admitted: Admitted<Body>): Promise<Answered<Reply>> {
  const answered = heard(deps, (profile as { says?: Speech<Reply> }).says, await profile.complete(deps, admitted, deps.clock()));
  await deps.journal.record({ ...answered.entry, ...stampOf(profile, admitted.body) });
  if (answered.costUsd !== null) await spend(deps, answered.costUsd, answered.entry.at);
  return answered;
}

/** Un refus hors sujet compte, toutes capacités confondues ; au seuil, le compte est bloqué et l'équipe alertée, sans attendre l'alerte. */
export async function offend(deps: ServiceDeps, { identity, now }: Turn<unknown>): Promise<void> {
  const until = await deps.store.offend(identity.userId, now);
  if (!until) return;
  void deps.alert(`Assistant Chopy : utilisateur ${identity.userId} bloqué jusqu'à ${until.toISOString()} après ${OFFENSE_MAX} refus hors sujet dans l'heure (assistant_journal).`).catch(() => undefined);
}

/** L'infraction d'un refus hors sujet, sauf le premier d'un profil qui le pardonne sous un tour aiguillé (`forgive`, une fois par tour). */
async function counted<Body>(deps: ServiceDeps, profile: Common<Body>, admitted: Admitted<Body>): Promise<void> {
  const turnId = profile.pardons ? profile.turnOf?.(admitted.body) : undefined;
  if (turnId !== undefined && (await deps.store.forgive(admitted.identity.userId, turnId, admitted.now))) return;
  await offend(deps, admitted);
}

/**
 * Retient la demande ; `true` si sa livraison compte déjà au forfait (trop de livraisons jamais réglées, `remember`) :
 * la place réservée reste prise. Les commandes sont payées : une demande non retenue les rend quand même, son nouvel
 * essai prendra une place et son règlement ne comptera rien. Une panne de la base laisse donc passer la livraison sans
 * l'ouvrir : le débit (30/heure, 100/jour) la borne, comme avant le règlement à la livraison.
 */
async function retain<Body>(deps: ServiceDeps, profile: Common<Body>, { identity, body, now }: Admitted<Body>): Promise<boolean> {
  try {
    return await deps.store.remember(identity, profile.counted(body), now);
  } catch (error) {
    deps.logFailure(`demande non retenue, utilisateur ${identity.userId}`, error);
    return false;
  }
}

/** La place reste prise : une question dont la réponse part (D5), ou une modification déjà comptée à sa livraison. */
const kept = <Body>(deps: ServiceDeps, profile: Common<Body>, admitted: Admitted<Body>) =>
  profile.settleOn === 'reply' ? Promise.resolve(true) : retain(deps, profile, admitted);

/** La jauge d'`answer` compte la place prise par `hold` ; elle la retire quand cette place a été rendue. */
const gauged = <Reply>(outcome: Outcome<Reply>, slotReleased: boolean): Outcome<Reply> =>
  slotReleased && outcome.status === 200 ? { ...outcome, body: { ...outcome.body, quota: { ...outcome.body.quota, used: outcome.body.quota.used - 1 } } } : outcome;

/** Après l'appel : la place gardée ou rendue, et la jauge qui le dit. */
async function settle<Body, Reply>(deps: ServiceDeps, profile: Profile<Body, Reply>, admitted: Admitted<Body>, answered: Answered<Reply>): Promise<Outcome<Reply>> {
  const { outcome } = answered;
  const delivered = outcome.status === 200 && profile.delivers(outcome.body);
  const charged = delivered && admitted.hold === 'slot' && (await kept(deps, profile, admitted));
  if (answered.offense) await traced(deps, 'refus non compté', admitted.identity.userId, counted(deps, profile, admitted));
  // La réponse est payée : une place qui ne se rend pas reste prise, la réponse part quand même.
  const freed = !charged && (!delivered || admitted.hold === 'slot');
  if (freed) await released(deps, profile, admitted);
  return gauged(outcome, freed && admitted.hold === 'slot');
}

/** Un tour complet d'une capacité : admission, appel, puis la place gardée ou rendue. */
export async function run<Body, Reply>(deps: ServiceDeps, profile: Profile<Body, Reply>, raw: unknown, cookie: string | undefined): Promise<Outcome<Reply>> {
  const admitted = await admit(deps, profile, raw, cookie);
  if ('status' in admitted) return admitted;
  let answered: Answered<Reply>;
  try {
    answered = await answer(deps, profile, admitted);
  } catch (error) {
    // L'erreur d'origine dit la cause de la panne : un échec du rendu ne la remplace pas.
    await released(deps, profile, admitted);
    throw error;
  }
  return settle(deps, profile, admitted, answered);
}
