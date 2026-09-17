import { describe, it, expect, vi, afterEach } from 'vitest';
import { take, toArray } from 'rxjs/operators';
import { firstValueFrom } from 'rxjs';
import { EventsController, SSE_RETRY_MS, HEARTBEAT_MS, SSE_EVENT_ID } from './events.controller';
import { EventsService } from './events.service';
import { SnapshotClient, Snapshot } from '../snapshot/snapshot.client';
import { RedisHealthService } from '../redis/redis-health.service';
import { SseStreamStats } from './sse-stream-stats.service';

// Ces tests construisent EventsController directement et n'exercent que
// buildStream(userId) — jamais stream()/resolveUserId(), donc aucune
// variable d'env (JWT_SECRET, COOKIE_NAME) n'est requise ici. Voir
// events.controller.auth.spec.ts pour l'authentification, et
// events.controller.e2e.spec.ts pour le câblage AppModule + vraie socket TCP.
afterEach(() => {
  vi.restoreAllMocks();
});

function fakeSnapshotClient(fetch: () => Promise<Snapshot>): SnapshotClient {
  return { fetch } as unknown as SnapshotClient;
}

// Instance réelle (pas un mock) : RedisHealthService n'a aucune dépendance
// externe, et les tests de ce fichier ne portent pas sur C2 (voir le
// describe dédié en bas de fichier) — seul son état par défaut ('unknown',
// jamais 'connected') doit ne PAS interférer : `unavailable$` n'émet que sur
// une transition explicite, jamais à l'état initial (voir
// redis-health.service.spec.ts).
function freshRedisHealth(): RedisHealthService {
  return new RedisHealthService();
}

describe('EventsController.buildStream', () => {
  // Test donné par la brief (task-8-brief.md, Step 1), renforcé : le live
  // doit arriver AVANT la résolution du snapshot lent, ET le snapshot doit
  // quand même finir par arriver — un simple `take(1)` laisserait passer en
  // silence un `concat(live$, snapshot$, heartbeat$)` (live$ ne complète
  // jamais, donc premier élément = convertStep même sous concat ; mais le
  // snapshot n'arriverait alors JAMAIS). Détail des deux mutations
  // essayées et du message exact obtenu (timeout 5000ms dans les deux cas,
  // pas l'AssertionError qu'on pourrait attendre naïvement) : voir
  // task-8-report.md.
  it('émet le live même si le snapshot est lent — merge, pas concat — et le snapshot arrive quand même ensuite', async () => {
    const events = new EventsService();
    const snapshot = fakeSnapshotClient(() => new Promise((r) => setTimeout(() => r({ conversions: [] }), 50)));
    const controller = new EventsController(events, snapshot, freshRedisHealth(), new SseStreamStats());

    const collected = firstValueFrom(controller.buildStream('u1').pipe(take(2), toArray()));
    events.emit({ userId: 'u1', name: 'convertStep', data: { step: 4 } });

    const [first, second] = await collected;
    expect(first.type).toBe('convertStep'); // le live arrive avant le snapshot
    expect(second.type).toBe('snapshot'); // ... et le snapshot arrive quand même, ensuite
  });

  // Property 2 : catchError sur snapshot$ même si SnapshotClient promet de
  // ne jamais rejeter. On viole délibérément ce contrat ici pour vérifier
  // la protection PROPRE à la tâche 8, indépendamment de la tâche 7.
  //
  // ⚠️ PIÈGE rencontré et corrigé en écrivant ce test : une première version
  // utilisait `take(N)` + `toArray()` + `firstValueFrom`, avec les N
  // événements live émis SYNCHRONEMENT juste après l'abonnement. `take(N)`
  // complète et désabonne TOUTES les sources dès que ses N valeurs
  // (synchrones) sont reçues — AVANT que le rejet asynchrone de la promesse
  // du snapshot n'ait la moindre chance de se propager (il ne peut se
  // manifester qu'au tick microtâche suivant). Résultat : ce test passait
  // QUE `catchError` soit présent ou non — un test vacant au sens exact de
  // la consigne. Vérifié empiriquement (voir task-8-report.md) : retirer
  // `catchError` avec cette version du test ne le faisait PAS échouer.
  //
  // La version ci-dessous s'abonne SANS take(), attend explicitement un
  // tick (le temps que la promesse rejetée se propage réellement) avant de
  // vérifier que le flux est toujours vivant, PUIS émet le live.
  //
  // Contrefactuel vérifié manuellement : en retirant `catchError(() =>
  // EMPTY)` du pipe de snapshot$, ce test échoue avec :
  //   AssertionError: expected 'Error: boom' to be undefined
  // (dans un merge, une source qui erre termine tout le flux — `errored`
  // capture l'erreur du snapshot au lieu de rester undefined).
  it('un snapshot qui rejette ne coupe pas le flux — le live suivant arrive toujours', async () => {
    const events = new EventsService();
    const snapshot = { fetch: vi.fn<SnapshotClient['fetch']>(() => Promise.reject(new Error('boom'))) } as unknown as SnapshotClient;
    const controller = new EventsController(events, snapshot, freshRedisHealth(), new SseStreamStats());

    const received: string[] = [];
    let errored: unknown;
    const sub = controller.buildStream('u1').subscribe({
      next: (e) => received.push(e.type as string),
      error: (e) => {
        errored = e;
      },
    });

    // Laisse le rejet de la promesse (microtâche) se propager avant de
    // continuer — c'est précisément ce délai que la version précédente du
    // test n'observait jamais.
    await new Promise((r) => setTimeout(r, 0));
    expect(errored).toBeUndefined(); // le flux a survécu au rejet du snapshot

    events.emit({ userId: 'u1', name: 'convertStep', data: { step: 1 } });
    await new Promise((r) => setTimeout(r, 0));

    expect(received).toEqual(['convertStep']);
    expect(errored).toBeUndefined();
    sub.unsubscribe();
  });

  // Complète le test précédent : un snapshot qui rejette ne doit produire
  // NI erreur, NI événement 'snapshot' fantôme — juste rien (EMPTY), le
  // flux doit rester ouvert indéfiniment pour les autres sources. Même
  // piège évité que ci-dessus : abonnement sans `take()`, attente explicite
  // du tick de rejet.
  //
  // Contrefactuel vérifié manuellement : en remplaçant `catchError(() =>
  // EMPTY)` par `catchError(() => of({ type: 'snapshot', data: null } as
  // MessageEvent))`, ce test échoue avec :
  //   AssertionError: expected [ 'snapshot' ] to equal []
  // (un événement 'snapshot' fantôme apparaît malgré l'échec du fetch).
  it("un snapshot qui rejette n'émet aucun événement 'snapshot' fantôme", async () => {
    const events = new EventsService();
    const snapshot = { fetch: vi.fn<SnapshotClient['fetch']>(() => Promise.reject(new Error('boom'))) } as unknown as SnapshotClient;
    const controller = new EventsController(events, snapshot, freshRedisHealth(), new SseStreamStats());

    const received: string[] = [];
    let errored: unknown;
    // Un handler `error` est indispensable ici : sans lui, un flux qui erre
    // réellement (catchError absent/cassé) devient une exception non
    // observée (RxJS la relance de façon asynchrone) au lieu de faire
    // échouer l'assertion — piège identique à celui déjà rencontré et
    // corrigé sur le test précédent, revérifié ici indépendamment.
    const sub = controller.buildStream('u1').subscribe({
      next: (e) => received.push(e.type as string),
      error: (e) => {
        errored = e;
      },
    });

    await new Promise((r) => setTimeout(r, 0));

    expect(errored).toBeUndefined();
    expect(received).toEqual([]);
    sub.unsubscribe();
  });

  // Fix round 1, finding mineur : `this.snapshot.fetch(userId)` doit être
  // appelé à la SOUSCRIPTION, pas à l'appel de buildStream() — sinon le
  // Promise existe déjà, non observé, avant que catchError ne soit en place
  // pour l'attraper (un rejet dans cette fenêtre deviendrait un
  // unhandledRejection Node invisible, la dépendance implicite exacte que
  // catchError vise à éliminer). `defer()` corrige ça ; ce test vérifie le
  // symptôme observable (le mock n'est appelé qu'à la souscription), pas
  // l'implémentation.
  //
  // Contrefactuel vérifié manuellement : en retirant `defer(() => ...)`
  // (retour à `from(this.snapshot.fetch(userId))` direct), ce test échoue
  // avec :
  //   AssertionError: expected "vi.fn()" to not be called at all, but actually been called 1 times
  it("n'appelle SnapshotClient.fetch() qu'à la souscription, pas à l'appel de buildStream()", () => {
    const events = new EventsService();
    const fetchSpy = vi.fn<() => Promise<Snapshot>>(() => Promise.resolve({ conversions: [] }));
    const controller = new EventsController(events, fakeSnapshotClient(fetchSpy), freshRedisHealth(), new SseStreamStats());

    const stream$ = controller.buildStream('u1'); // pas encore souscrit
    expect(fetchSpy).not.toHaveBeenCalled();

    const sub = stream$.subscribe();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    sub.unsubscribe();
  });

  // Property 3 : retry doit être présent explicitement, sur l'événement qui
  // se trouve être le premier — quel qu'il soit, merge ne garantissant
  // aucun ordre entre les trois sources.
  //
  // Contrefactuel vérifié manuellement : en retirant le
  // `.pipe(map((event) => ({ ...event, retry: SSE_RETRY_MS })))` final de
  // buildStream(), ce test échoue avec :
  //   AssertionError: expected undefined to be 15000
  it('pose retry explicitement sur le premier événement émis', async () => {
    const events = new EventsService();
    const snapshot = fakeSnapshotClient(() => new Promise((r) => setTimeout(() => r({ conversions: [] }), 50)));
    const controller = new EventsController(events, snapshot, freshRedisHealth(), new SseStreamStats());

    const collected = firstValueFrom(controller.buildStream('u1').pipe(take(1), toArray()));
    events.emit({ userId: 'u1', name: 'convertStep', data: { step: 4 } });

    const [first] = await collected;
    expect(first.retry).toBe(SSE_RETRY_MS);
  });

  // Valeur retenue : 15s. Documente noir sur blanc la borne qui justifie ce
  // choix (20 req/min/userId côté hub/api ⇔ 3s en moyenne) — un changement
  // de cette constante sans mise à jour du commentaire de justification
  // dans events.controller.ts doit attirer l'attention en review.
  it('SSE_RETRY_MS reste très en dessous du seuil de rate-limit du snapshot (20 req/min ⇔ 3000ms)', () => {
    const rateLimitIntervalMs = 60_000 / 20;
    expect(SSE_RETRY_MS).toBeGreaterThan(rateLimitIntervalMs * 3);
  });

  // Property 5 : aucun flux global. buildStream(userId) ne doit renvoyer que
  // les événements DE cet utilisateur — EventsService.forUser() fait déjà ce
  // filtrage (events.service.spec.ts), mais on vérifie ici que le
  // contrôleur ne contourne pas ce filtre (ex. un accès direct au Subject).
  //
  // Contrefactuel vérifié manuellement : en remplaçant, dans buildStream(),
  // `this.events.forUser(userId)` par un accès non filtré au Subject interne
  // (`(this.events as unknown as {subject: Observable<...>}).subject`), ce
  // test échoue avec :
  //   AssertionError: expected [ 'convertStep' ] to deeply equal []
  // (l'événement d'un autre utilisateur, 'u2', apparaît dans le flux de 'u1').
  it("n'émet jamais les événements d'un autre utilisateur", async () => {
    const events = new EventsService();
    const snapshot = fakeSnapshotClient(() => new Promise((r) => setTimeout(() => r({ conversions: [] }), 50)));
    const controller = new EventsController(events, snapshot, freshRedisHealth(), new SseStreamStats());

    const received: string[] = [];
    const sub = controller.buildStream('u1').subscribe((e) => {
      if (e.type !== 'snapshot') received.push(e.type as string);
    });

    events.emit({ userId: 'u2', name: 'convertStep', data: { step: 9 } });
    await new Promise((r) => setTimeout(r, 0));

    expect(received).toEqual([]);
    sub.unsubscribe();
  });

  // Fix round 1, finding Important : le heartbeat est le seul mécanisme qui
  // empêche un intermédiaire (proxy, load balancer) de fermer un flux SSE
  // resté inactif — sans test, une régression sur sa charge (ex. retour à
  // `data: ''`) serait invisible : les octets traversent toujours la
  // connexion (suffisant pour tenir nginx), mais `addEventListener('ping',
  // ...)` ne se déclenche jamais côté navigateur (la spec HTML n'émet
  // l'événement au script que si le buffer de données est non vide au
  // moment de la ligne blanche — voir SseStream._transform). Faux timers
  // pour éviter une attente réelle de 30s.
  //
  // Contrefactuel vérifié manuellement : en remplaçant `data: 'ping'` par
  // `data: ''` dans buildStream(), ce test échoue avec :
  //   AssertionError: expected [ { type: 'ping', data: '', …(1) } ] to deeply equal [ Array(1) ]
  //   - "data": "ping"
  //   + "data": ""
  it('émet un ping avec une charge non vide toutes les HEARTBEAT_MS (dispatchable côté navigateur)', () => {
    vi.useFakeTimers();
    try {
      const events = new EventsService();
      // Ne se résout jamais : isole le heartbeat des deux autres sources
      // (aucun snapshot, aucun live) pour que seul `ping` soit observable.
      const snapshot = fakeSnapshotClient(() => new Promise(() => {}));
      const controller = new EventsController(events, snapshot, freshRedisHealth(), new SseStreamStats());

      const received: unknown[] = [];
      const sub = controller.buildStream('u1').subscribe((e) => received.push(e));

      vi.advanceTimersByTime(HEARTBEAT_MS);

      expect(received).toEqual([{ type: 'ping', data: 'ping', retry: SSE_RETRY_MS, id: SSE_EVENT_ID }]);
      sub.unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });

  // C2 (revue finale de branche) : « Redis injoignable » doit fermer les
  // flux SSE actifs pour forcer une reconnexion + un resnapshot au retour
  // (spec §5, désignée comme la ligne la plus importante de la table des
  // modes de panne). Rien ne l'implémentait avant ce fix — voir
  // RedisHealthService et le `takeUntil` de buildStream().
  //
  // Contrefactuel vérifié : en retirant `takeUntil(this.redisHealth.unavailable$)`
  // du pipe final de buildStream(), ce test échoue avec :
  //   AssertionError: expected false to be true // Object.is equality
  // (le flux ne complète jamais malgré la transition 'reconnecting' —
  // rapporté en détail dans FINAL-fix-report.md).
  it("se termine (complete) quand Redis devient injoignable, pour forcer une reconnexion côté navigateur", async () => {
    const events = new EventsService();
    const snapshot = fakeSnapshotClient(() => new Promise((r) => setTimeout(() => r({ conversions: [] }), 10)));
    const redisHealth = freshRedisHealth();
    const controller = new EventsController(events, snapshot, redisHealth, new SseStreamStats());

    let completed = false;
    let errored: unknown;
    const sub = controller.buildStream('u1').subscribe({
      complete: () => {
        completed = true;
      },
      error: (e) => {
        errored = e;
      },
    });

    redisHealth.setStatus('connected');
    expect(completed).toBe(false); // 'connected' ne doit RIEN fermer

    redisHealth.setStatus('reconnecting');

    expect(completed).toBe(true);
    expect(errored).toBeUndefined(); // complete, pas error — sinon @Sse() écrirait une trame d'erreur
    sub.unsubscribe();
  });

  // Un incident Redis prolongé fait osciller 'reconnecting' à chaque
  // tentative (toutes les REDIS_RETRY_DELAY_MS) — sans dédoublonnage, CHAQUE
  // tentative fermerait à nouveau un flux DÉJÀ fermé (pas de tempête
  // observable ici puisque `complete()` est idempotent, mais verrouille
  // l'intention : `unavailable$` ne doit produire qu'UNE notification par
  // vraie transition, cf. RedisHealthService).
  it("ne redéclenche pas une fermeture supplémentaire tant que le statut reste dans le même état non-connecté", () => {
    const events = new EventsService();
    const snapshot = fakeSnapshotClient(() => new Promise(() => {}));
    const redisHealth = freshRedisHealth();
    const controller = new EventsController(events, snapshot, redisHealth, new SseStreamStats());

    let completeCount = 0;
    const sub = controller.buildStream('u1').subscribe({ complete: () => completeCount++ });

    redisHealth.setStatus('reconnecting');
    expect(completeCount).toBe(1);
    sub.unsubscribe();
  });
});
