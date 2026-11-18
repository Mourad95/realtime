import { createHash } from 'node:crypto';
import type { Collection, Db } from 'mongodb';

/**
 * L'état de l'assistant dans sa propre base (spec Chopy §7) : compteurs de
 * quota et dépense du mois ; le journal des tours vit dans `journal.ts`. Rien
 * n'est lu ni écrit dans la base du HUB.
 */

/**
 * Demandes Chopy par mois et par plan (spec §7.1, maquette v2 §4 bis) : modifications et questions sur un seul
 * compteur (spec 2026-11-10-chopy-analyse-musicale D5).
 */
export const MONTHLY = { free: 10, solo: 50, galaxy: 500, universe: 2000 } as const;
/**
 * Demandes par compte, tous plans : un script ne vide pas un quota en une soirée. Les nouveaux essais n'y comptent pas
 * (`pipeline.ts`, `throttle`) ; 30 et 100 appels arrêtaient une séance de travail en quelques échanges (2026-11-10).
 */
export const HOUR_MAX = 60;
export const DAY_MAX = 300;
/** Les écritures de l'historique des conversations, par heure et par utilisateur (spec 2026-11-11-chopy-historique-conversations §4.2). */
export const WRITE_HOUR_MAX = 600;
/** Refus hors sujet dans l'heure qui bloquent le compte (Anthropic, « Mitigate jailbreaks » : répondre aux récidivistes). */
export const OFFENSE_MAX = 5;
export const BLOCK_MS = 3600_000;
const REQUEST_TTL_MS = 24 * 3600_000;
/** Le compteur d'un `requestId` : 1 retenue, 2 livrée de nouveau, 3 réglée. */
const SETTLED = 3;
/**
 * Les nouveaux essais gratuits d'une demande retenue : la place créée (1), quatre tranches d'écriture au plus, et une
 * correction par tranche (4). Les tranches restent une seule unité de quota. Le service seul tient ce plafond : la
 * relance de trop se refuse (`retained`, `pipeline.ts` `hold`), le front n'en garde pas de copie.
 */
const RETRIES_MAX = 9;

/**
 * Les questions du guide (spec 2026-11-18-chopy-guide-hub, D2) : un compteur de la même période que le forfait d'édition,
 * séparé de lui. Un tour de guide décompte une question et jamais une place d'édition.
 */
export const QUESTIONS = { free: 20, solo: 200, galaxy: 1000, universe: 3000 } as const;

export type Plan = keyof typeof MONTHLY;

/** Les questions du guide d'une période. */
export interface Questions {
  limit: number;
  used: number;
  renewsAt: string;
}

export interface Quota {
  plan: Plan;
  limit: number;
  used: number;
  /** La remise à zéro (ISO) : la recharge des crédits de transcription, sinon le 1er du mois. */
  renewsAt: string;
}

export type Throttled = { reason: 'quota_hour' | 'quota_day' | 'abuse'; resetsAt: Date };

const turnKey = (userId: string, turnId: string) => `${userId}:t:${turnId}`;

interface Counter {
  _id: string;
  count: number;
  expiresAt: Date;
  /**
   * Sur le compteur d'une période : la dernière demande qu'elle a servie (réservation, livraison retenue ou règlement),
   * pas un comptage définitif (une place rendue par `releaseSlot` le laisse), ni une demande refusée au forfait plein.
   * Un règlement ne date que la période courante : celle qu'un renouvellement a close ou qu'un changement de plan a
   * remplacée garde la date de sa dernière demande.
   * Absent d'une période écrite avant ce champ.
   */
  lastAt?: Date;
  /** Empreinte de la demande, sur le compteur d'un `requestId` : jamais le texte. */
  digest?: string;
  /** Nouveaux essais gratuits pris par cette demande. */
  retries?: number;
  /** Sur le compteur d'une période : les réponses `commands` livrées et pas encore réglées. */
  open?: number;
  /** Sur le compteur d'un `requestId` : la période où sa livraison est ouverte. */
  period?: string;
  /** Sur le compteur d'un `requestId` : une de ses livraisons a compté à la livraison (seuil, ou nouvelle livraison). */
  charged?: boolean;
  /** Sur le compteur d'un tour aiguillé (`:t:<turnId>`) : le profil que l'aiguilleur a retenu. */
  route?: RouteProfile;
  /** Sur le compteur d'un tour aiguillé : les capacités qui ont déjà passé le débit sans le reprendre. */
  passed?: string[];
  /** Sur le compteur d'un tour aiguillé : le premier refus hors sujet de l'Édition a été pardonné. */
  forgiven?: boolean;
}

/** Le profil d'un tour aiguillé (spec 2026-11-10-chopy-analyse-musicale §4.6). */
export type RouteProfile = 'edit' | 'analyze' | 'both';

/**
 * La décision de l'aiguilleur se garde « quelques minutes » (D7) : le temps que le front construise le contexte et
 * appelle le profil, renvoi éventuel compris. Au-delà, le tour se traite comme un appel direct.
 */
export const TURN_TTL_MS = 10 * 60_000;

/** Une demande comptée : son identifiant et son texte. */
export interface CountedTurn {
  requestId: string;
  request: string;
}

/** Le compte d'un tour : à qui il est, son plan, sa date de recharge. */
export interface Account {
  userId: string;
  plan: Plan;
  renewsAt: string | null;
}

const digestOf = (request: string) => createHash('sha256').update(request).digest('hex');
const isDuplicateKey = (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;

interface Budget {
  _id: string;
  usd: number;
  alerted: boolean;
}

const isoDay = (now: Date) => now.toISOString().slice(0, 10);
const isoHour = (now: Date) => now.toISOString().slice(0, 13);
export const monthKey = (now: Date) => now.toISOString().slice(0, 7);
const MONTH_MS = 30 * 24 * 3600_000;

/**
 * La fin de la période du quota : la prochaine recharge des crédits de
 * transcription que rend le HUB (`renewsAt` de l'identité), pour que Chopy et
 * les crédits repartent le même jour. Sans recharge (gratuit, essai, pause) :
 * le 1er du mois suivant (UTC).
 */
export function periodEnd(renewsAt: string | null, now: Date): Date {
  return renewsAt ? new Date(renewsAt) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

/** Les clés de compteur du compte, toutes de la forme `${userId}:…` : ancrée au début, identifiant échappé. */
export const quotaKeysOf = (userId: string): RegExp => new RegExp(`^${userId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:`);

export class AssistantStore {
  private readonly counters: Collection<Counter>;
  private readonly budgets: Collection<Budget>;

  constructor(db: Db) {
    this.counters = db.collection<Counter>('assistant_quota');
    this.budgets = db.collection<Budget>('assistant_budget');
  }

  async ensureIndexes(): Promise<void> {
    await this.counters.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  }

  /**
   * Purge du compte supprimé : ses compteurs de période, de demande et de blocage, tous nommés `${userId}:…`. Une
   * expression ancrée au début se lit par l'index `_id` (manuel MongoDB, `$regex`, « Index Use »). Le budget du mois,
   * global, reste.
   */
  async erase(userId: string): Promise<number> {
    return (await this.counters.deleteMany({ _id: { $regex: quotaKeysOf(userId) } })).deletedCount;
  }

  /** La période porte le nom de sa fin : le HUB recharge, la date change, le compteur repart de zéro. */
  private period(userId: string, renewsAt: string | null, now: Date) {
    const end = periodEnd(renewsAt, now);
    return { _id: `${userId}:p:${end.toISOString()}`, end };
  }

  async quota(userId: string, plan: Plan, renewsAt: string | null, now: Date): Promise<Quota> {
    const { _id, end } = this.period(userId, renewsAt, now);
    const counter = await this.counters.findOne({ _id });
    return { plan, limit: MONTHLY[plan], used: Math.min(counter?.count ?? 0, MONTHLY[plan]), renewsAt: end.toISOString() };
  }

  private questionPeriod(userId: string, renewsAt: string | null, now: Date) {
    const end = periodEnd(renewsAt, now);
    return { _id: `${userId}:q:${end.toISOString()}`, end };
  }

  /** Les questions du guide de la période : la limite du plan, le nombre posé, la date de remise à zéro. */
  async questions(userId: string, plan: Plan, renewsAt: string | null, now: Date): Promise<Questions> {
    const { _id, end } = this.questionPeriod(userId, renewsAt, now);
    const counter = await this.counters.findOne({ _id });
    return { limit: QUESTIONS[plan], used: Math.min(counter?.count ?? 0, QUESTIONS[plan]), renewsAt: end.toISOString() };
  }

  /** Décompte une question, dans la même opération que le filtre (deux tours simultanés ne dépassent pas la limite) ; `null` si épuisé. */
  async askQuestion(userId: string, plan: Plan, renewsAt: string | null, now: Date): Promise<Questions | null> {
    const { _id, end } = this.questionPeriod(userId, renewsAt, now);
    try {
      const counter = await this.counters.findOneAndUpdate(
        { _id, count: { $lt: QUESTIONS[plan] } },
        { $inc: { count: 1 }, $set: { lastAt: now }, $setOnInsert: { expiresAt: new Date(end.getTime() + MONTH_MS) } },
        { upsert: true, returnDocument: 'after' },
      );
      return counter && { limit: QUESTIONS[plan], used: counter.count, renewsAt: end.toISOString() };
    } catch (error) {
      if (isDuplicateKey(error)) return null;
      throw error;
    }
  }

  /** Rend la question décomptée quand le guide n'a pas répondu. */
  async releaseQuestion(userId: string, renewsAt: string | null, now: Date): Promise<void> {
    await this.counters.updateOne({ _id: this.questionPeriod(userId, renewsAt, now)._id, count: { $gt: 0 } }, { $inc: { count: -1 } });
  }

  /**
   * Réserve une place du forfait le temps de l'appel au modèle et rend le forfait, cette demande comprise ; `null`
   * s'il est épuisé. Une question dont la réponse part la garde (`settleOn: 'reply'`, `pipeline.ts`). Le filtre et l'incrément vont dans la même opération : deux demandes simultanées ne dépassent
   * pas la limite.
   * Au forfait plein, le filtre écarte le document et l'upsert bute sur la clé (E11000).
   * Pose `lastAt` (`now`) sur la période : c'est la dernière demande qu'elle a servie.
   */
  async reserve(userId: string, plan: Plan, renewsAt: string | null, now: Date): Promise<Quota | null> {
    const { _id, end } = this.period(userId, renewsAt, now);
    try {
      const counter = await this.counters.findOneAndUpdate(
        { _id, count: { $lt: MONTHLY[plan] } },
        { $inc: { count: 1 }, $set: { lastAt: now }, $setOnInsert: { expiresAt: new Date(end.getTime() + MONTH_MS) } },
        { upsert: true, returnDocument: 'after' },
      );
      return counter && { plan, limit: MONTHLY[plan], used: counter.count, renewsAt: end.toISOString() };
    } catch (error) {
      if (isDuplicateKey(error)) return null;
      throw error;
    }
  }

  /**
   * Rend la place réservée : la demande ne comptera qu'une fois réglée (`settle`). Ne touche pas `lastAt` : rendre une
   * place n'est pas une activité, et la réservation qu'elle annule l'a déjà posé (la demande a bien été servie).
   */
  async releaseSlot(userId: string, renewsAt: string | null, now: Date): Promise<void> {
    await this.counters.updateOne({ _id: this.period(userId, renewsAt, now)._id, count: { $gt: 0 } }, { $inc: { count: -1 } });
  }

  /**
   * Retient une demande qui a rendu des commandes : son nouvel essai (même identifiant, même texte, spec §5.4) reste
   * gratuit, et le front pourra la régler. Le règlement repose sur la parole du client : une livraison jamais réglée
   * reste ouverte sur la période. Au-delà d'autant de livraisons ouvertes que le forfait du plan, chaque livraison
   * compte tout de suite (`true` : l'appelant garde la place réservée), et son règlement ne la recompte pas. Un client
   * qui ne règle jamais reçoit donc au plus deux forfaits par période, au lieu du débit (30/heure, 100/jour). Une
   * demande n'ouvre qu'une livraison : toute autre livraison sous le même `requestId`, réglée ou non, rend aussi `true`,
   * même loin du forfait. L'ouverture de la période pose `lastAt` (`now`).
   */
  async remember({ userId, plan, renewsAt }: Account, turn: CountedTurn, now: Date): Promise<boolean> {
    const { _id, end } = this.period(userId, renewsAt, now);
    const request = { _id: `${userId}:r:${turn.requestId}` };
    // Le front relance sous le même identifiant par `claimRetry` seulement (`hub/front` `chopyRun.ts`, `attempt`) : une
    // autre livraison, réglée ou non, compte tout de suite, en une écriture. `$max` et non `$inc` : une demande réglée le reste.
    const again = await this.counters.updateOne(request, { $max: { count: 2 }, $set: { charged: true } });
    if (again.matchedCount > 0) return true;
    // La demande avant la période : le règlement ferme exactement l'ouverture de sa période. Si l'ouverture échoue
    // ensuite, ce règlement en fermera une autre : l'écart d'une livraison va à l'avantage de l'utilisateur.
    const { upsertedCount } = await this.counters.updateOne(
      request,
      { $setOnInsert: { count: 1, expiresAt: new Date(now.getTime() + REQUEST_TTL_MS), digest: digestOf(turn.request), retries: 0, period: _id } },
      { upsert: true },
    );
    // Deux livraisons du même identifiant en même temps : la seconde compte, sans marque, comme une nouvelle livraison.
    if (upsertedCount === 0) return true;
    const opened = await this.counters.findOneAndUpdate({ _id }, { $inc: { open: 1 }, $set: { lastAt: now }, $setOnInsert: { count: 0, expiresAt: new Date(end.getTime() + MONTH_MS) } }, { upsert: true, returnDocument: 'after' });
    const charged = (opened?.open ?? 1) > MONTHLY[plan];
    if (charged) await this.counters.updateOne(request, { $set: { charged: true } });
    return charged;
  }

  /**
   * Prend un nouvel essai d'une demande retenue, `RETRIES_MAX` fois au plus : il passe même au forfait épuisé. Un identifiant réemployé (compteur à 2), une demande
   * réglée ou un autre texte n'y a pas droit et prend une place. `$ne` et non `$lt` : une demande retenue avant ce
   * compteur n'a pas le champ, que `$lt` ne retiendrait pas ; `$inc` le fait monter de 1 en 1, il ne dépasse donc pas le plafond.
   */
  async claimRetry(userId: string, turn: CountedTurn): Promise<boolean> {
    const claimed = await this.counters.findOneAndUpdate({ _id: `${userId}:r:${turn.requestId}`, count: 1, digest: digestOf(turn.request), retries: { $ne: RETRIES_MAX } }, { $inc: { retries: 1 } });
    return claimed !== null;
  }

  /**
   * La demande est retenue sous ce texte. Lue après un `claimRetry` refusé, elle désigne la relance de trop, qui se
   * refuse (`hold`) au lieu de prendre une place que l'utilisateur n'a pas demandée. Le compteur n'est pas relu : un
   * essai rendu entre-temps (`releaseRetry`, autre appel du même identifiant) ne fait pas basculer la relance sur le
   * forfait, elle se refuse de même. Un identifiant réemployé, une demande réglée ou un autre texte n'est pas retenu :
   * il prend la place d'une nouvelle demande.
   */
  async retained(userId: string, turn: CountedTurn): Promise<boolean> {
    const request = await this.counters.findOne({ _id: `${userId}:r:${turn.requestId}` });
    return request?.count === 1 && request.digest === digestOf(turn.request);
  }

  /** Rend le nouvel essai pris par une demande qui n'a rien modifié. */
  async releaseRetry(userId: string, requestId: string): Promise<void> {
    await this.counters.updateOne({ _id: `${userId}:r:${requestId}`, retries: { $gt: 0 } }, { $inc: { retries: -1 } });
  }

  /**
   * La modification d'une demande retenue s'est appliquée : elle compte, une seule fois, et sa livraison n'est plus
   * ouverte. Une demande déjà comptée à la livraison (`remember`) ne recompte pas. Un identifiant inconnu ou déjà
   * réglé ne compte rien. Sans filtre de limite : l'action est faite, deux onglets peuvent dépasser la limite, et
   * `quota` borne l'affichage. Les écritures sur la période courante (fermeture de la livraison, comptage) posent `lastAt` (`now`).
   */
  async settle({ userId, plan, renewsAt }: Account, requestId: string, now: Date): Promise<Quota> {
    const request = await this.counters.findOneAndUpdate({ _id: `${userId}:r:${requestId}`, count: { $lt: SETTLED } }, { $set: { count: SETTLED } }, { returnDocument: 'after' });
    if (request) {
      const { _id, end } = this.period(userId, renewsAt, now);
      // Une demande retenue avant ce champ n'a pas ouvert de livraison : rien à fermer. Seule la période courante prend
      // `lastAt` : une période close depuis (renouvellement entre la livraison et le règlement) ne se date pas après sa
      // fin, et celle qu'un changement de plan a remplacée (fin encore future) ne passe pas pour active.
      if (request.period) await this.counters.updateOne({ _id: request.period, open: { $gt: 0 } }, { $inc: { open: -1 }, ...(request.period === _id && { $set: { lastAt: now } }) });
      if (!request.charged) await this.bump(_id, new Date(end.getTime() + MONTH_MS), now);
    }
    return this.quota(userId, plan, renewsAt, now);
  }

  /**
   * Prend une place dans les limites du jour et de l'heure (UTC), pour tout
   * appel au modèle. Un dépassement rend la place prise : un client refusé ne
   * consomme rien.
   */
  async throttle(userId: string, now: Date): Promise<Throttled | null> {
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
    const hour = new Date(Math.floor(now.getTime() / 3600_000) * 3600_000 + 3600_000);
    const windows = [
      { id: `${userId}:d:${isoDay(now)}`, limit: DAY_MAX, ttlMs: 26 * 3600_000, reason: 'quota_day' as const, resetsAt: day },
      { id: `${userId}:h:${isoHour(now)}`, limit: HOUR_MAX, ttlMs: 2 * 3600_000, reason: 'quota_hour' as const, resetsAt: hour },
    ];
    const taken: string[] = [];
    for (const { id, limit, ttlMs, reason, resetsAt } of windows) {
      const counter = await this.bump(id, new Date(now.getTime() + ttlMs));
      taken.push(id);
      if (counter.count > limit) {
        await this.counters.updateMany({ _id: { $in: taken } }, { $inc: { count: -1 } });
        return { reason, resetsAt };
      }
    }
    return null;
  }

  /** Le blocage en cours du compte. Le TTL de Mongo supprime en différé : l'échéance se relit ici. */
  async blocked(userId: string, now: Date): Promise<Throttled | null> {
    const block = await this.counters.findOne({ _id: `${userId}:b` });
    return block && block.expiresAt > now ? { reason: 'abuse', resetsAt: block.expiresAt } : null;
  }

  /**
   * Compte un refus hors sujet dans l'heure (UTC). Dès le `OFFENSE_MAX`-ième, un compte sans blocage en cours est
   * bloqué `BLOCK_MS` et la fin du blocage rendue : l'appelant alerte. Un blocage dont l'écriture a échoué se pose
   * donc au refus suivant de la même heure ; l'heure suivante repart de zéro. La pose est atomique : un blocage en cours écarte le document du filtre et l'upsert bute
   * sur la clé (E11000), si bien que deux refus concurrents n'alertent qu'une fois. Un compte bloqué n'atteint plus
   * le modèle, et le blocage dure au moins jusqu'à l'heure suivante : il ne se relance pas sur la même fenêtre.
   */
  async offend(userId: string, now: Date): Promise<Date | null> {
    const counter = await this.bump(`${userId}:x:${isoHour(now)}`, new Date(now.getTime() + 2 * 3600_000));
    if (counter.count < OFFENSE_MAX) return null;
    const until = new Date(now.getTime() + BLOCK_MS);
    try {
      await this.counters.findOneAndUpdate({ _id: `${userId}:b`, expiresAt: { $lte: now } }, { $set: { expiresAt: until }, $setOnInsert: { count: 1 } }, { upsert: true });
    } catch (error) {
      if (isDuplicateKey(error)) return null;
      throw error;
    }
    return until;
  }

  /**
   * Prend une place parmi les écritures de l'historique de l'heure (UTC). Au-delà de `WRITE_HOUR_MAX`, la place est
   * rendue et la fin de l'heure rendue : l'écriture est refusée sans rien consommer.
   */
  async writeThrottle(userId: string, now: Date): Promise<Date | null> {
    const _id = `${userId}:w:${isoHour(now)}`;
    const counter = await this.bump(_id, new Date(now.getTime() + 2 * 3600_000));
    if (counter.count <= WRITE_HOUR_MAX) return null;
    await this.counters.updateOne({ _id }, { $inc: { count: -1 } });
    return new Date(Math.floor(now.getTime() / 3600_000) * 3600_000 + 3600_000);
  }

  /** Garde la décision de l'aiguilleur sous son `turnId`, tiré par le serveur : la clé porte le compte, un autre ne la réutilise pas. */
  async routeTurn(userId: string, turnId: string, route: RouteProfile, now: Date): Promise<void> {
    await this.counters.updateOne({ _id: turnKey(userId, turnId) }, { $setOnInsert: { count: 0, route, passed: [], expiresAt: new Date(now.getTime() + TURN_TTL_MS) } }, { upsert: true });
  }

  /**
   * `true` une fois par capacité et par tour aiguillé encore valable : cet appel ne reprend pas de place au débit, que
   * l'aiguilleur a déjà pris (D7). Le filtre et la marque vont dans la même opération : deux appels simultanés de la même
   * capacité n'en font passer qu'un. Un `turnId` inconnu, expiré ou d'un autre compte rend `false`.
   */
  async passTurn(userId: string, turnId: string, capability: string, now: Date): Promise<boolean> {
    const passed = await this.counters.findOneAndUpdate({ _id: turnKey(userId, turnId), expiresAt: { $gt: now }, passed: { $ne: capability } }, { $addToSet: { passed: capability } });
    return passed !== null;
  }

  /**
   * `true` au premier refus hors sujet de l'Édition sur un tour aiguillé vers elle (`edit` ou `both`) : l'aiguillage
   * s'est trompé, la demande repart vers l'Analyse et seul le refus de l'Analyse compte (D7). Atomique, une fois par tour.
   */
  async forgive(userId: string, turnId: string, now: Date): Promise<boolean> {
    const forgiven = await this.counters.findOneAndUpdate(
      { _id: turnKey(userId, turnId), expiresAt: { $gt: now }, route: { $in: ['edit', 'both'] }, forgiven: { $ne: true } },
      { $set: { forgiven: true } },
    );
    return forgiven !== null;
  }

  /** Compte une unité ; `lastAt` (compteurs de période seulement : pas les fenêtres du débit) date la demande. */
  private async bump(_id: string, expiresAt: Date, lastAt?: Date): Promise<Counter> {
    const counter = await this.counters.findOneAndUpdate({ _id }, { $inc: { count: 1 }, ...(lastAt && { $set: { lastAt } }), $setOnInsert: { expiresAt } }, { upsert: true, returnDocument: 'after' });
    return counter ?? { _id, count: 1, expiresAt };
  }

  async spent(now: Date): Promise<number> {
    return (await this.budgets.findOne({ _id: monthKey(now) }))?.usd ?? 0;
  }

  /**
   * Ajoute le coût du tour au mois. Rend `true` une seule fois par mois, au
   * premier tour qui franchit `alertAtUsd` : l'appelant alerte alors.
   */
  async spend(usd: number, now: Date, alertAtUsd: number): Promise<boolean> {
    const _id = monthKey(now);
    const budget = await this.budgets.findOneAndUpdate({ _id }, { $inc: { usd }, $setOnInsert: { alerted: false } }, { upsert: true, returnDocument: 'after' });
    if (!budget || budget.alerted || budget.usd < alertAtUsd) return false;
    const claimed = await this.budgets.updateOne({ _id, alerted: false }, { $set: { alerted: true } });
    return claimed.modifiedCount === 1;
  }
}
