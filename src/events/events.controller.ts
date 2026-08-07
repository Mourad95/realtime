import { Controller, Sse, Req, MessageEvent, UnauthorizedException } from '@nestjs/common';
import { Observable, defer, from, merge, interval, EMPTY } from 'rxjs';
import { map, catchError, takeUntil, finalize } from 'rxjs/operators';
import { verify as verifyJwt } from 'jsonwebtoken';
import { parseCookie } from 'cookie';
import { EventsService } from './events.service';
import { SnapshotClient } from '../snapshot/snapshot.client';
import { RedisHealthService } from '../redis/redis-health.service';
import { SseStreamStats } from './sse-stream-stats.service';

// Exporté pour test (fake timers) : voir events.controller.spec.ts, le seul
// mécanisme qui empêche un intermédiaire (proxy, load balancer) de fermer un
// flux SSE resté inactif — non négligeable dans une migration dont la
// prémisse est précisément des connexions qui meurent en silence.
export const HEARTBEAT_MS = 30_000;

// Rate-limit de l'endpoint snapshot (hub/api, task 4) : 20 req/min/userId.
// Sans `retry:` explicite, EventSource reconnecte au défaut du navigateur
// (~3s), soit 60/3 = 20 reconnexions/min — EXACTEMENT la borne du
// rate-limit, marge nulle. Un seul onglet qui boucle à la vitesse par
// défaut se fait donc 429 sur son propre snapshot en se reconnectant.
// 15s laisse une marge ×5 (4 reconnexions/min max pour un onglet, 20% de la
// borne) : plusieurs onglets du même utilisateur, ou une rafale de
// reconnexions transitoire, restent sous la borne. Choisi en cohérence avec
// HEARTBEAT_MS (30s) — un ordre de grandeur en dessous, pour rester réactif
// à une vraie coupure sans jamais retomber sur le comportement par défaut
// du navigateur.
export const SSE_RETRY_MS = 15_000;

// Identifiant d'événement VOLONTAIREMENT vide, posé sur chaque trame.
//
// Ce service n'honore pas `Last-Event-ID` et n'a pas vocation à le faire : il
// transporte un domaine convergent d'ÉTAT, pas un journal. Mongo fait autorité
// et le snapshot rejoue l'état courant à chaque connexion. Rejouer des deltas
// serait même nuisible pour `conversion.phase`, dont le front horodate la
// réception (`startedAt: Date.now()`) — un jalon vieux de quatre minutes
// remettrait le chronomètre à zéro. Et un simple rechargement de page perd de
// toute façon la *last event ID string*.
//
// Sans cette ligne, NestJS auto-génère pourtant un identifiant : `writeMessage`
// (@nestjs/core/router/sse-stream.js) incrémente un compteur dès que `id` est
// `undefined` ou `null`. Vérifié sur la trame réelle avant correction :
//   "event: snapshot\nid: 1\nretry: 15000\ndata: {...}"
// Ce compteur repart à 1 à CHAQUE connexion. Le serveur promettait donc une
// reprise qu'il n'implémente pas, et le navigateur renvoyait consciencieusement
// un `Last-Event-ID` que personne ne lit — le pire des deux mondes.
//
// La chaîne vide est un cas explicitement prévu par la spec HTML : la valeur
// d'un champ `id` vide REMET À ZÉRO la *last event ID string*, donc plus aucun
// en-tête `Last-Event-ID` n'est envoyé à la reconnexion. Fail-safe : un moteur
// qui n'appliquerait pas cette remise à zéro conserverait au pire une valeur
// que le serveur ignore déjà — soit exactement le statu quo.
//
// À poser sur CHAQUE événement, pas seulement le premier : un seul événement
// sans `id` relancerait l'auto-génération.
export const SSE_EVENT_ID = '';

// Nom du cookie JWT — doit rester aligné avec hub/api, `config/env.js`
// § `config.cookie.name` (valeur actuelle "token").
//
// Cité par SYMBOLE et non par plage de lignes : une plage qui traverse une
// frontière de dépôt est invérifiable par construction — la CI de ce service
// n'a jamais `hub/api` sous la main, et le check `wiki-citations` ne scanne
// que `wiki/`. Celle qui figurait ici (`:181-183`) pointait de fait la
// validation des endpoints Modal, et nommait un symbole (`envConfig`) qui
// n'existe nulle part dans hub/api.
//
// Configurable par env pour ne pas nécessiter un redéploiement si hub/api
// changeait ce nom, mais le défaut reflète la valeur réelle actuellement
// déployée — jamais une chaîne vide qui condamnerait resolveUserId à
// toujours échouer.
const COOKIE_NAME = process.env.COOKIE_NAME ?? 'token';

// Signature volontairement minimale (pas d'import du type `FastifyRequest`,
// qui exigerait d'ajouter `fastify` en dépendance directe rien que pour le
// typage — `fastify` n'est aujourd'hui qu'une dépendance transitive de
// `@nestjs/platform-fastify`, absente de node_modules au niveau racine sous
// l'isolation stricte de pnpm). La structure suffit à ce que consomme
// resolveUserId, et un objet littéral suffit dans les tests.
interface RequestWithCookieHeader {
  headers: { cookie?: string; 'last-event-id'?: string };
}

@Controller('api')
export class EventsController {
  constructor(
    private readonly events: EventsService,
    private readonly snapshot: SnapshotClient,
    private readonly redisHealth: RedisHealthService,
    private readonly streams: SseStreamStats,
  ) {}

  @Sse('events')
  stream(@Req() req: RequestWithCookieHeader): Observable<MessageEvent> {
    // resolveUserId lève UnauthorizedException si le cookie est absent ou
    // invalide — statut ≠ 200, ce qui referme le flux EventSource
    // définitivement côté navigateur (spec HTML). C'est le comportement
    // voulu : inutile de boucler sur un cookie mort.
    // Observé mais JAMAIS honoré : il n'y a pas de reprise (voir
    // SSE_EVENT_ID). Compter ces tentatives est le seul moyen de vérifier,
    // après déploiement, que les navigateurs ont bien cessé d'envoyer
    // l'en-tête — le compteur doit tendre vers ~0.
    if (req.headers['last-event-id']) {
      this.streams.resumeAttempted();
    }
    return this.buildStream(this.resolveUserId(req));
  }

  // Séparé de stream() pour rester testable sans requête HTTP réelle : les
  // tests peuvent exercer buildStream('u1') directement.
  buildStream(userId: string): Observable<MessageEvent> {
    // `defer` : le compteur s'incrémente à la SOUSCRIPTION, pas à l'appel. Un
    // `buildStream()` construit sans être souscrit (tests unitaires) ne compte
    // donc pas, et un 401 non plus — `resolveUserId` lève avant d'arriver ici,
    // ce qui est correct : un refus d'authentification n'est pas un flux
    // ouvert.
    //
    // `finalize` est posé À L'EXTÉRIEUR du `defer` pour couvrir aussi le cas
    // où la factory jetterait après l'incrément. Il s'exécute sur les trois
    // sorties possibles, vérifiées dans le paquet compilé
    // (@nestjs/core/router/router-response-controller.js, méthode `sse()`) :
    //  — déconnexion du client : `onClose` appelle `subscription.unsubscribe()` ;
    //  — complétion via `takeUntil(unavailable$)` : le handler `complete` du
    //    subscribe déclenche le teardown RxJS ;
    //  — socket fermée avant résolution du handler : Nest souscrit puis
    //    désouscrit immédiatement, donc +1/−1, équilibré.
    // Le drapeau `settled` de Nest garantit qu'un seul de ces chemins mène au
    // teardown — pas de double décrément.
    return defer(() => {
      this.streams.opened();
      return this.buildMergedStream(userId);
    }).pipe(finalize(() => this.streams.closed()));
  }

  private buildMergedStream(userId: string): Observable<MessageEvent> {
    // merge et NON concat : live$ est souscrit dès la première milliseconde.
    // Un concat attendrait la résolution du snapshot et perdrait tout
    // événement publié pendant l'appel HTTP — la panne exacte que cette
    // migration doit supprimer. L'ordre snapshot/live devient alors non
    // déterministe, ce qu'absorbe la garde de monotonie côté client (T7).
    const live$ = this.events.forUser(userId).pipe(map((e) => ({ type: e.name, data: e.data }) as MessageEvent));

    // catchError même si SnapshotClient (T7) promet de ne jamais rejeter :
    // dans un merge, UNE source qui erre termine tout le flux de cet
    // utilisateur. La promesse d'un composant voisin ne doit pas être une
    // dépendance silencieuse — si T7 régresse un jour, ce flux SSE ne doit
    // pas tomber avec lui. Deux protections indépendantes valent mieux
    // qu'une.
    //
    // defer() est requis, pas cosmétique : `this.snapshot.fetch(userId)`
    // sans lui s'exécuterait immédiatement à l'APPEL de buildStream(), pas à
    // la souscription — le Promise existerait déjà, non observé, avant que
    // `catchError` ne soit en place pour l'attraper. Un rejet survenu dans
    // cette fenêtre deviendrait un unhandledRejection Node invisible pour ce
    // pipe, exactement la dépendance implicite que catchError vise à
    // éliminer (fix round 1, finding "minor" — dérive de la propriété 2).
    const snapshot$ = defer(() => from(this.snapshot.fetch(userId))).pipe(
      map((s) => ({ type: 'snapshot', data: s }) as MessageEvent),
      catchError(() => EMPTY),
    );

    // Payload non vide ('ping', pas '') : la spec HTML n'envoie l'événement
    // au script client (`addEventListener('ping', ...)`) que si le buffer de
    // données au moment de la ligne vide est non vide — voir
    // `SseStream._transform` (@nestjs/core/router/sse-stream.js) :
    // `data += message.data ? toDataString(message.data) : ''`. Avec `''`
    // (falsy), la trame produite (`event: ping\nretry: ...\n\n`, sans ligne
    // `data:`) ne déclenche JAMAIS aucun listener côté navigateur, alors que
    // les octets traversent bien la connexion (suffisant pour tenir nginx,
    // pas pour un watchdog front qui écoute 'ping'). Fix round 1, finding
    // Important : ce heartbeat est le seul mécanisme qui empêche un
    // intermédiaire de fermer un flux inactif — sa surface observable ne
    // peut pas être silencieusement perdue.
    const heartbeat$ = interval(HEARTBEAT_MS).pipe(map(() => ({ type: 'ping', data: 'ping' }) as MessageEvent));

    // `merge` ne préserve aucun ordre entre les trois sources : impossible
    // de savoir statiquement laquelle émettra en premier (live$ peut
    // devancer snapshot$ ou l'inverse selon le trafic Redis). `retry` doit
    // pourtant être sur LE premier événement du flux — la solution robuste
    // est donc de le poser sur CHAQUE événement plutôt que de tenter de
    // deviner ou d'imposer quel événement sera le premier : quel que soit
    // celui qui gagne la course, il porte déjà `retry`.
    //
    // C2 (revue finale de branche) : `takeUntil(redisHealth.unavailable$)`
    // COMPLÈTE (pas n'erre) ce flux dès que Redis devient injoignable —
    // spec §5, « fermer les flux pour forcer reconnexion + resnapshot »,
    // désignée comme la ligne la plus importante de la table des modes de
    // panne. Une complétion d'Observable `@Sse()` termine la réponse HTTP
    // normalement (router-response-controller.js : `complete` → `endStream()`
    // + `response.end()`), PAS une erreur — donc pas un échec de handshake
    // au sens de la spec HTML : la connexion était déjà établie (200), le
    // navigateur applique sa reconnexion automatique standard avec le
    // `retry:` déjà reçu sur les événements précédents (ou son défaut ~3s si
    // aucun événement n'a encore été émis). Chaque reconnexion relance
    // `buildStream()`, donc un nouveau `snapshot$` — indépendant de Redis
    // (HTTP direct vers hub/api). Pas de tempête de reconnexion à craindre
    // en pratique : `unavailable$` n'émet qu'UNE fois par vraie transition
    // de statut (dédupliquée en amont par `distinctUntilChanged()`, voir
    // RedisHealthService), donc tous les flux actifs se ferment ensemble une
    // seule fois par incident, pas en boucle pendant qu'il dure.
    return merge(live$, snapshot$, heartbeat$).pipe(
      map((event) => ({ ...event, retry: SSE_RETRY_MS, id: SSE_EVENT_ID })),
      takeUntil(this.redisHealth.unavailable$),
    );
  }

  private resolveUserId(req: RequestWithCookieHeader): string {
    const cookies = parseCookie(req.headers.cookie ?? '');
    const token = cookies[COOKIE_NAME];
    if (!token) {
      throw new UnauthorizedException();
    }

    try {
      // hub/api signe avec jwt.sign(payload, JWT_SECRET) sans option
      // `algorithm` explicite (api/services/AuthService.js) → HS256 par
      // défaut. Restreindre `algorithms` ici à ['HS256'] à la vérification
      // ferme la porte à une attaque par confusion d'algorithme, sans rien
      // changer pour un token légitime émis par hub/api.
      //
      // ⚠️ Les trois backends Sails ont des JWT_SECRET différents : celui-ci
      // doit être la valeur de hub/api, jamais celle d'api-legacy ou de
      // webapp-v2.
      const decoded = verifyJwt(token, process.env.JWT_SECRET as string, { algorithms: ['HS256'] }) as {
        userId?: string;
      };
      if (!decoded.userId) {
        throw new UnauthorizedException();
      }
      return decoded.userId;
    } catch (err) {
      if (err instanceof UnauthorizedException) {
        throw err;
      }
      // Statut ≠ 200 ⇒ le navigateur ferme le flux définitivement (spec
      // HTML). C'est le comportement voulu : inutile de boucler sur un
      // cookie mort (signature invalide, token expiré, secret absent...).
      throw new UnauthorizedException();
    }
  }
}
