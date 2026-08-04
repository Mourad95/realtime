import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { take, toArray } from 'rxjs/operators';
import { firstValueFrom } from 'rxjs';
import { sign as signJwt } from 'jsonwebtoken';
import { UnauthorizedException } from '@nestjs/common';
import { EventsController, SSE_RETRY_MS } from './events.controller';
import { EventsService } from './events.service';
import { SnapshotClient, Snapshot } from '../snapshot/snapshot.client';
import { buildApp } from '../main';

// Même convention que src/snapshot/snapshot.client.spec.ts : sauvegarde et
// restauration des variables d'env consommées par le contrôleur, jamais de
// valeur en dur dans le code du test. 'test-secret' est une chaîne locale
// sans lien avec un secret réel (aucun secret hub/api n'est requis pour ces
// tests : cf. contrainte "tes tests ne doivent dépendre ni d'un Redis, ni
// d'un hub/api en fonctionnement").
const ENV_KEYS = ['JWT_SECRET', 'COOKIE_NAME', 'SAILS_INTERNAL_URL'] as const;
const previousEnv: Record<(typeof ENV_KEYS)[number], string | undefined> = {
  JWT_SECRET: undefined,
  COOKIE_NAME: undefined,
  SAILS_INTERNAL_URL: undefined,
};

beforeEach(() => {
  for (const key of ENV_KEYS) previousEnv[key] = process.env[key];
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  vi.restoreAllMocks();
});

function fakeSnapshotClient(fetch: () => Promise<Snapshot>): SnapshotClient {
  return { fetch } as unknown as SnapshotClient;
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
    const controller = new EventsController(events, snapshot);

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
    const snapshot = { fetch: vi.fn(() => Promise.reject(new Error('boom'))) } as unknown as SnapshotClient;
    const controller = new EventsController(events, snapshot);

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
    const snapshot = { fetch: vi.fn(() => Promise.reject(new Error('boom'))) } as unknown as SnapshotClient;
    const controller = new EventsController(events, snapshot);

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
    const controller = new EventsController(events, snapshot);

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
    const controller = new EventsController(events, snapshot);

    const received: string[] = [];
    const sub = controller.buildStream('u1').subscribe((e) => {
      if (e.type !== 'snapshot') received.push(e.type as string);
    });

    events.emit({ userId: 'u2', name: 'convertStep', data: { step: 9 } });
    await new Promise((r) => setTimeout(r, 0));

    expect(received).toEqual([]);
    sub.unsubscribe();
  });
});

describe('EventsController.stream (résolution du userId depuis le cookie)', () => {
  // Protection délibérément redondante (early-return explicite ET
  // jwt.verify() qui rejette lui-même un token vide, catché par le bloc
  // générique) : retirer SEULEMENT le early-return laisse ce test vert, il
  // faut casser les DEUX protections à la fois pour l'observer rouge — avec
  // `AssertionError: expected error to be instance of UnauthorizedException`.
  // Détail complet de la vérification : task-8-report.md.
  it('rejette avec UnauthorizedException si aucun cookie n\'est présent', () => {
    process.env.JWT_SECRET = 'test-secret';
    const controller = new EventsController(new EventsService(), fakeSnapshotClient(() => Promise.resolve({ conversions: [] })));

    expect(() => controller.stream({ headers: {} })).toThrow(UnauthorizedException);
  });

  // Même propriété que le test précédent, avec un header Cookie non vide
  // mais qui ne porte pas le cookie d'auth — vérifie que parseCookie()
  // isole bien le bon nom de cookie (COOKIE_NAME = 'token') au milieu
  // d'autres cookies, pas seulement l'absence totale de header.
  it("rejette avec UnauthorizedException si le cookie d'auth est absent du header (autres cookies présents)", () => {
    process.env.JWT_SECRET = 'test-secret';
    const controller = new EventsController(new EventsService(), fakeSnapshotClient(() => Promise.resolve({ conversions: [] })));

    expect(() => controller.stream({ headers: { cookie: 'other=1; another=2' } })).toThrow(UnauthorizedException);
  });

  // Contrefactuel vérifié manuellement, DEUX mutations distinctes :
  //
  // 1) en remplaçant `verifyJwt(token, secret, {algorithms:['HS256']})` par
  //    `decodeJwt(token)` (qui ne vérifie AUCUNE signature) :
  //      AssertionError: expected function to throw an error, but it didn't
  //    (un token signé avec un secret différent ne lève plus, stream()
  //    retourne un Observable au lieu de jeter).
  //
  // 2) en remplaçant le bloc catch (qui convertit toute erreur en
  //    UnauthorizedException) par un simple `throw err` :
  //      AssertionError: expected error to be instance of UnauthorizedException
  //      Received: JsonWebTokenError { message: 'invalid signature', ... }
  //    (la vérification échoue toujours, mais l'exception qui remonte
  //    jusqu'à Nest n'est plus UnauthorizedException — elle se traduirait
  //    en 500 générique côté HTTP, pas en 401).
  it('rejette avec UnauthorizedException si le JWT est signé avec un secret différent', () => {
    process.env.JWT_SECRET = 'test-secret';
    const forged = signJwt({ userId: 'u1' }, 'un-autre-secret');
    const controller = new EventsController(new EventsService(), fakeSnapshotClient(() => Promise.resolve({ conversions: [] })));

    expect(() => controller.stream({ headers: { cookie: `token=${forged}` } })).toThrow(UnauthorizedException);
  });

  // Contrefactuel vérifié manuellement : en retirant le garde `if
  // (!decoded.userId) throw ...` de resolveUserId, ce test échoue avec :
  //   AssertionError: expected function to throw an error, but it didn't
  // (un token valide sans champ userId ne lève plus).
  it("rejette avec UnauthorizedException si le JWT valide ne porte pas de champ userId", () => {
    process.env.JWT_SECRET = 'test-secret';
    const token = signJwt({ notUserId: 'u1' }, 'test-secret');
    const controller = new EventsController(new EventsService(), fakeSnapshotClient(() => Promise.resolve({ conversions: [] })));

    expect(() => controller.stream({ headers: { cookie: `token=${token}` } })).toThrow(UnauthorizedException);
  });

  // Contrefactuel vérifié manuellement : en changeant le nom du cookie lu
  // (`cookies['session']` au lieu de `cookies[COOKIE_NAME]`), ce test échoue
  // — `controller.stream(...)` jette `UnauthorizedException: Unauthorized`
  // au lieu de retourner un Observable (le cookie 'token' réel n'est plus
  // trouvé).
  it("résout le userId depuis le cookie 'token' (nom aligné sur hub/api config/env.js) et délègue à buildStream", async () => {
    process.env.JWT_SECRET = 'test-secret';
    const token = signJwt({ userId: 'u1' }, 'test-secret');
    const events = new EventsService();
    const controller = new EventsController(events, fakeSnapshotClient(() => new Promise(() => {})));

    const received: unknown[] = [];
    const sub = controller.stream({ headers: { cookie: `token=${token}` } }).subscribe((e) => received.push(e));

    events.emit({ userId: 'u1', name: 'convertStep', data: { step: 2 } });
    await new Promise((r) => setTimeout(r, 0));

    expect(received).toEqual([{ type: 'convertStep', data: { step: 2 }, retry: SSE_RETRY_MS }]);
    sub.unsubscribe();
  });

  // COOKIE_NAME est lu à l'import du module (constante de niveau module),
  // donc non re-testable dynamiquement via process.env dans CE fichier une
  // fois le module chargé — voir la justification du nom "token" dans le
  // commentaire au-dessus de COOKIE_NAME (events.controller.ts), aligné sur
  // hub/api/config/env.js:181-183 (`envConfig.cookie.name`).
});

describe('EventsController — bout en bout, via une vraie connexion TCP', () => {
  // Câble EventsService/T6, SnapshotClient/T7 et EventsController/T8 à
  // travers l'AppModule réel et une vraie socket TCP (`app.listen()` +
  // `fetch()`, PAS `app.inject()` — voir main.spec.ts pour pourquoi
  // `app.inject()` est inutilisable sur une route @Sse() ici).
  // SAILS_INTERNAL_URL pointe vers un port local sans serveur : aucun
  // hub/api réel n'est requis. Ne revérifie pas merge-vs-concat (déjà
  // couvert de façon déterministe par le test dédié de buildStream, avec un
  // snapshot artificiellement retardé — la latence réseau ici est trop
  // rapide et non déterministe pour ça, voir task-8-report.md).
  //
  // Contrefactuel vérifié manuellement : en retirant `EventsController` du
  // tableau `controllers` de AppModule, ce test échoue avec :
  //   AssertionError: expected 404 to be 200
  // (la route n'existe plus — preuve que ce test, contrairement aux tests
  // unitaires de buildStream(), protège le câblage DI réel dans AppModule).
  it('cookie valide → 200, en-têtes SSE, retry sur le premier événement, puis un live réel après connexion', async () => {
    process.env.JWT_SECRET = 'test-secret';
    process.env.SAILS_INTERNAL_URL = 'http://127.0.0.1:1'; // rien n'écoute : échec réseau rapide, pas de hub/api requis

    const app = await buildApp({ connectRedis: false });
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    const port = typeof address === 'object' && address ? address.port : address;

    const token = signJwt({ userId: 'u1' }, 'test-secret');
    const abortController = new AbortController();

    const res = await fetch(`http://127.0.0.1:${port}/api/events`, {
      headers: { cookie: `token=${token}` },
      signal: abortController.signal,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(res.headers.get('x-accel-buffering')).toBe('no');

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (!buffer.includes('\n\n')) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
    // retry est posé sur le premier événement, quel qu'il soit — ici la
    // toute première trame de la connexion.
    expect(buffer).toContain('retry: 15000');

    // Simule un événement Redis (task 6) arrivant APRÈS l'ouverture de la
    // connexion HTTP, exactement le scénario que merge (et non concat) doit
    // couvrir : le live doit atteindre ce client déjà connecté.
    const events = app.get(EventsService);
    events.emit({ userId: 'u1', name: 'convertStep', data: { step: 7 } });

    buffer = '';
    while (!buffer.includes('convertStep')) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
    expect(buffer).toContain('event: convertStep');
    expect(buffer).toContain('"step":7');

    abortController.abort();
    await app.close();
  }, 10_000);
});
