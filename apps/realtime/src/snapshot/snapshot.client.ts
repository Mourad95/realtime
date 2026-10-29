import { Injectable, Logger } from '@nestjs/common';
import { SnapshotStats } from './snapshot-stats.service';

export interface SnapshotConversion {
  idConversion: string;
  step: number;
  appName: string;
}

export interface Snapshot {
  conversions: SnapshotConversion[];
  /**
   * Solde de crédits au moment de la lecture, et son horodatage (côté
   * hub/api). Les deux vont ensemble ou pas du tout : le client en aval
   * départage snapshot et live en comparant `creditsAt` à l'horodatage de
   * l'événement `credits.updated`, donc un solde sans date est inexploitable.
   */
  credits?: number;
  /**
   * Pots offert et acheté. Le badge affiche la SOMME des trois : relayer
   * `credits` seul laissait un débit sur le pot ACHETÉ invisible à la
   * reconnexion, ce qui est précisément le cas d'un client qui vient de payer.
   * Optionnels — un hub/api antérieur au 2026-08-31 ne les envoie pas.
   */
  offerCredits?: number;
  purchasedCredits?: number;
  creditsAt?: number;
  /**
   * Solde dépensable par app, tel que la porte d'entrée de hub/api le calcule
   * (`services/credits/readCredits.ts`). `credits.updated` le porte aussi : le
   * relayer ici évite qu'une reconnexion montre un solde neuf à côté d'un
   * dépensable périmé. Optionnel — un hub/api antérieur ne l'envoie pas.
   */
  spendableByApp?: Record<string, number>;
  /**
   * Ventilation du solde par app, et pot PianoGo : `credits.updated` les porte,
   * le snapshot les taisait — une reconnexion montrait un total neuf à côté
   * d'une part par app périmée. hub/api construit désormais les deux avec la
   * même fonction (`creditsView`). Optionnels — un hub/api antérieur ne les
   * envoie pas.
   */
  creditsByApp?: Record<string, number>;
  pianogoCredits?: SnapshotPianogoCredits;
  /**
   * Les autres décisions de hub/api (`services/accountDecisions.ts`), que
   * portent aussi `credits.updated` et `subscription.changed` : sans elles, un
   * onglet qui se reconnecte après une pause ou une reprise garderait des
   * décisions périmées, ou devrait les déduire des abonnements. Optionnelles —
   * un hub/api antérieur ne les envoie pas.
   *  · `refusalByApp` : le code du 402 qu'un lancement recevrait, `null` s'il passerait ;
   *  · `walletCredits` : les crédits dépensables sur au moins une app ;
   *  · `plans` : les plans ouverts ou en pause ;
   *  · `upgradeOffered`, `resumeOffered` : les liens à proposer ;
   *  · `purchaseDecisions` : ce que le checkout accepterait, offre par offre
   *    (ADR-0041) — sans lui, un onglet reconnecté après un achat proposerait
   *    encore l'offre qu'il vient de payer.
   */
  refusalByApp?: Record<string, string | null>;
  walletCredits?: number;
  plans?: SnapshotPlan[];
  upgradeOffered?: boolean;
  resumeOffered?: boolean;
  purchaseDecisions?: SnapshotPurchaseDecisions;
}

/** Un verdict par période (`month`, `half_year`, `year`) ; les Solo, un jeu par app. */
export interface SnapshotPurchaseDecisions {
  solo: Record<string, Record<string, SnapshotPurchaseVerdict>>;
  [plan: string]: Record<string, SnapshotPurchaseVerdict | Record<string, SnapshotPurchaseVerdict>>;
}

export interface SnapshotPurchaseVerdict {
  allowed: boolean;
  /** Enum ouverte : seul le type est vérifié. */
  code?: string;
  provider?: string;
  manageUrl?: string | null;
  billedElsewhere?: { provider: string; manageUrl: string | null }[];
}

export interface SnapshotPianogoCredits {
  balance: number;
  /** Échéance du prochain versement, en secondes epoch ; `null` sans échéance. */
  nextGrantAt: number | null;
}

export interface SnapshotPlan {
  plan: string;
  /** L'app d'un Solo ; `null` pour un plan multi-apps. */
  app: string | null;
  status: string;
}

/** Un objet dont chaque valeur est un nombre fini : le front en affiche une par app. */
function isCountByApp(value: unknown): value is Record<string, number> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.values(value).every((count) => Number.isFinite(count));
}

function isPianogoCredits(value: unknown): value is SnapshotPianogoCredits {
  return (
    isPlainObject(value) &&
    Number.isFinite(value.balance) &&
    (value.nextGrantAt === null || Number.isFinite(value.nextGrantAt))
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Un code par app, ou `null` : les codes restent une enum ouverte, seul leur type est vérifié. */
function isRefusalByApp(value: unknown): value is Record<string, string | null> {
  return isPlainObject(value) && Object.values(value).every((code) => code === null || typeof code === 'string');
}

function isPlan(value: unknown): value is SnapshotPlan {
  return (
    isPlainObject(value) &&
    typeof value.plan === 'string' &&
    (value.app === null || typeof value.app === 'string') &&
    typeof value.status === 'string'
  );
}

function isPlans(value: unknown): value is SnapshotPlan[] {
  return Array.isArray(value) && value.every(isPlan);
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isManageUrl(value: unknown): boolean {
  return value === undefined || value === null || typeof value === 'string';
}

function isBilledElsewhere(value: unknown): boolean {
  if (value === undefined) return true;
  return (
    Array.isArray(value) &&
    value.every((entry) => isPlainObject(entry) && typeof entry.provider === 'string' && isManageUrl(entry.manageUrl))
  );
}

/** Un refus porte toujours son code : le front choisit son texte dessus. */
function isPurchaseVerdict(value: unknown): value is SnapshotPurchaseVerdict {
  if (!isPlainObject(value) || typeof value.allowed !== 'boolean') return false;
  if (!value.allowed && typeof value.code !== 'string') return false;
  return isOptionalString(value.provider) && isManageUrl(value.manageUrl) && isBilledElsewhere(value.billedElsewhere);
}

function isVerdictByInterval(value: unknown): boolean {
  return isPlainObject(value) && Object.values(value).every(isPurchaseVerdict);
}

/**
 * Validé en bloc, comme les autres décisions : un verdict à moitié relayé
 * ferait afficher une offre que hub/api refuse. Les plans restent une enum
 * ouverte ; seul `solo` a un niveau de plus, l'app.
 */
function isPurchaseDecisions(value: unknown): value is SnapshotPurchaseDecisions {
  if (!isPlainObject(value) || !isPlainObject(value.solo)) return false;
  return Object.entries(value).every(([plan, verdicts]) =>
    plan === 'solo' ? Object.values(verdicts as object).every(isVerdictByInterval) : isVerdictByInterval(verdicts),
  );
}

const EMPTY_SNAPSHOT: Snapshot = { conversions: [] };

// Ce délai borne le chemin d'ouverture de CHAQUE flux SSE (la tâche 8 fait
// `fetch()` avant de relayer le live) : une API interne lente ne doit pas
// retarder la connexion d'un client, elle doit dégrader. 2s reste généreux
// pour un aller-retour intra-Docker vers une requête Mongo bornée à 10
// documents (`Conversion.find().limit(10)`, hub/api task 4) — largement en
// dessous des 5s tolérées ailleurs dans hub/api pour des appels externes
// réels (Slack, Stripe : services/slackNotifications.js, stripeClient.js),
// alors que ce chemin-ci est interne et sur le chemin critique de chaque
// connexion.
export const SNAPSHOT_TIMEOUT_MS = 2000;

/**
 * Classe la cause d'un échec, pour que `/health` distingue trois runbooks
 * incompatibles que le compteur agrégé confondrait : `http_401` = les
 * INTERNAL_SNAPSHOT_SECRET ont divergé entre les deux conteneurs ; `http_429` =
 * un utilisateur reconnecte plus de 20 fois par minute ; `timeout`/`network`/
 * `http_5xx` = hub/api décroche.
 *
 * ⚠️ `signal.aborted` est testé EN PREMIER, et de préférence à
 * `err.name === 'AbortError'` : c'est notre propre état, pas le nom d'erreur
 * d'une dépendance. Vérifié par exécution sur Node v24.15.0 — un `fetch` vers
 * un port fermé rejette avec un `TypeError` alors que `signal.aborted` vaut
 * `false`, tandis qu'une connexion qui pend puis est abandonnée donne un
 * `DOMException` avec `aborted === true`. Se fier au nom d'erreur
 * sur-déclarerait des timeouts. Tester `aborted` en premier compte aussi
 * correctement un délai dépassé pendant `res.json()`.
 */
function classifyFailure(err: unknown, signal: AbortSignal): string {
  if (signal.aborted) return 'timeout';
  if (err instanceof SyntaxError) return 'invalid_json';
  if (err instanceof URIError) return 'invalid_user_id';
  return 'network';
}

@Injectable()
export class SnapshotClient {
  private readonly logger = new Logger(SnapshotClient.name);

  constructor(private readonly stats: SnapshotStats) {}

  // Contrat impératif (task-7-brief) : cette méthode ne rejette JAMAIS. La
  // tâche 8 fusionne ce flux avec le flux live Redis par un `merge` RxJS, où
  // une source qui erre termine le flux entier — un snapshot manquant doit
  // dégrader (flux ouvert sans état initial, les événements suivants
  // arriveront via Redis) plutôt que d'empêcher l'ouverture du flux SSE. Tous
  // les chemins d'échec (réseau, statut HTTP non-2xx, JSON illisible, corps
  // malformé, délai dépassé) convergent donc vers EMPTY_SNAPSHOT, jamais vers
  // un throw/reject.
  async fetch(userId: string): Promise<Snapshot> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SNAPSHOT_TIMEOUT_MS);

    try {
      // encodeURIComponent lève une URIError sur une surrogate UTF-16
      // esseulée (ex. `'\uD800'`) — improbable pour un ObjectId Mongo, mais
      // pas impossible si la source amont dérive. La construction de l'URL
      // reste donc À L'INTÉRIEUR du try : le contrat « ne rejette jamais »
      // doit tenir même si `userId` n'est pas la chaîne bien formée
      // attendue, pas seulement pour les pannes réseau/HTTP.
      const base = process.env.SAILS_INTERNAL_URL ?? 'http://api:1338';
      const url = `${base}/api/internal/events-snapshot?userId=${encodeURIComponent(userId)}`;

      // ⚠️ Ne JAMAIS ajouter x-forwarded-for ici : côté hub/api, le limiteur
      // par IP (120 req/min/IP) n'est neutralisé QUE pour les requêtes sans
      // cet en-tête — c'est ainsi que le trafic interne (ce client) se
      // distingue du trafic nginx. L'ajouter ferait tomber toutes les
      // reconnexions de ce service dans un seau de rate-limit partagé au
      // lieu du seau dédié 20 req/min/userId, et une reconnexion de masse
      // (redéploiement) partirait en 429.
      const res = await fetch(url, {
        headers: { 'x-internal-secret': process.env.INTERNAL_SNAPSHOT_SECRET ?? '' },
        signal: controller.signal,
      });

      if (!res.ok) {
        this.stats.recordFailure(`http_${res.status}`);
        this.logger.warn(`snapshot HTTP ${res.status} userId=${userId}`);
        return EMPTY_SNAPSHOT;
      }

      const body: unknown = await res.json();
      if (!isSnapshot(body)) {
        this.stats.recordFailure('malformed');
        this.logger.warn(`snapshot malformé (forme inattendue) userId=${userId}`);
        return EMPTY_SNAPSHOT;
      }

      this.stats.recordSuccess();
      return normalizeSnapshot(body);
    } catch (err) {
      this.stats.recordFailure(classifyFailure(err, controller.signal));
      this.logger.warn(`snapshot injoignable userId=${userId}: ${(err as Error).message}`);
      return EMPTY_SNAPSHOT;
    } finally {
      clearTimeout(timer);
    }
  }
}

// Le corps vient du réseau : jamais fait confiance sans vérification, même
// principe que RedisListenerController.assertValidPayload
// (src/events/redis-listener.controller.ts). Si le contrat de l'endpoint T4
// dérive un jour (champ renommé, forme changée), ce client doit dégrader
// comme pour n'importe quelle autre panne — pas faire planter le
// consommateur aval (T8) sur un `.map()` d'`undefined`.
function isSnapshot(value: unknown): value is Snapshot {
  return (
    typeof value === 'object' && value !== null && Array.isArray((value as { conversions?: unknown }).conversions)
  );
}

/**
 * Ne laisse sortir que ce que le contrat déclare, au lieu de relayer le corps
 * verbatim.
 *
 * L'enjeu est concret pour `credits`/`creditsAt` : le consommateur front s'en
 * sert pour départager un snapshot et un événement live par comparaison
 * d'horodatages. Un `creditsAt` non numérique (`"abc"`, `null`) rendrait toute
 * comparaison fausse et DÉSACTIVERAIT silencieusement, définitivement, la
 * resynchronisation du solde pour cet onglet — un mode de panne muet, tout
 * comme celui que ce fichier prend déjà soin d'éviter côté forme.
 *
 * Les deux champs sont donc solidaires : si l'un manque ou n'est pas un nombre
 * fini, aucun des deux ne sort. Un solde sans date ne vaut pas mieux que pas
 * de solde du tout — il ne peut pas être ordonné.
 */
function normalizeSnapshot(body: Snapshot): Snapshot {
  const { conversions, credits, offerCredits, purchasedCredits, creditsAt, spendableByApp } = body;
  const hasUsableCredits = Number.isFinite(credits) && Number.isFinite(creditsAt);
  if (!hasUsableCredits) return { conversions };
  // Les deux pots additionnels sont relayés CHACUN selon sa propre validité,
  // et non solidairement avec `credits`/`creditsAt` : leur absence n'empêche
  // pas d'ordonner le solde d'abonnement, alors qu'un `creditsAt` manquant le
  // ferait. Un pot non numérique est omis plutôt que relayé — côté front la
  // valeur alimente une somme, où elle produirait NaN.
  return {
    conversions,
    credits,
    creditsAt,
    ...(Number.isFinite(offerCredits) ? { offerCredits } : {}),
    ...(Number.isFinite(purchasedCredits) ? { purchasedCredits } : {}),
    // Validé en bloc : une seule valeur non numérique le rend entièrement
    // omis, plutôt que relayé à moitié. Retirer la seule clé fautive
    // ferait passer pour « inconnue » une app que hub/api a bien décidée.
    ...(isCountByApp(spendableByApp) ? { spendableByApp } : {}),
    ...normalizeDecisions(body),
  };
}

/**
 * Ventilation, pot PianoGo et décisions.
 * Même règle pour chacun : validé en bloc, omise si sa forme dérive.
 * Appelée seulement après la garde `creditsAt` : hub/api ne les envoie qu'avec
 * le solde, et sans date elles ne s'ordonnent pas face au live.
 */
function normalizeDecisions(body: Snapshot): Partial<Snapshot> {
  const { creditsByApp, pianogoCredits, refusalByApp, walletCredits, plans, upgradeOffered, resumeOffered, purchaseDecisions } =
    body;
  return {
    ...(isCountByApp(creditsByApp) ? { creditsByApp } : {}),
    ...(isPianogoCredits(pianogoCredits) ? { pianogoCredits } : {}),
    ...(isRefusalByApp(refusalByApp) ? { refusalByApp } : {}),
    ...(Number.isFinite(walletCredits) ? { walletCredits } : {}),
    ...(isPlans(plans) ? { plans } : {}),
    ...(typeof upgradeOffered === 'boolean' ? { upgradeOffered } : {}),
    ...(typeof resumeOffered === 'boolean' ? { resumeOffered } : {}),
    ...(isPurchaseDecisions(purchaseDecisions) ? { purchaseDecisions } : {}),
  };
}
