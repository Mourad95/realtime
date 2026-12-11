import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { sign as signJwt } from 'jsonwebtoken';
import { UnauthorizedException } from '@nestjs/common';
import { EventsController, SSE_RETRY_MS, SSE_EVENT_ID } from './events.controller';
import { EventsService } from './events.service';
import { SnapshotClient, Snapshot } from '../snapshot/snapshot.client';
import { RedisHealthService } from '../redis/redis-health.service';
import { SseStreamStats } from './sse-stream-stats.service';

// Tests de resolveUserId()/stream() — la résolution du userId depuis le
// cookie JWT. Voir events.controller.spec.ts pour buildStream() (merge,
// catchError, retry, heartbeat) et events.controller.e2e.spec.ts pour le
// câblage AppModule + vraie socket TCP.
//
// 'test-secret' est une chaîne locale sans lien avec un secret réel (même
// convention que src/snapshot/snapshot.client.spec.ts) — aucun secret
// hub/api n'est requis pour ces tests.
const previousJwtSecret = { value: undefined as string | undefined };

beforeEach(() => {
  previousJwtSecret.value = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'test-secret';
});

afterEach(() => {
  if (previousJwtSecret.value === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousJwtSecret.value;
});

function fakeSnapshotClient(fetch: () => Promise<Snapshot>): SnapshotClient {
  return { fetch } as unknown as SnapshotClient;
}

function freshRedisHealth(): RedisHealthService {
  return new RedisHealthService();
}

describe('EventsController.stream (résolution du userId depuis le cookie)', () => {
  // Protection délibérément redondante (early-return explicite ET
  // jwt.verify() qui rejette lui-même un token vide, catché par le bloc
  // générique) : retirer SEULEMENT le early-return laisse ce test vert, il
  // faut casser les DEUX protections à la fois pour l'observer rouge — avec
  // `AssertionError: expected error to be instance of UnauthorizedException`.
  // Détail complet de la vérification : task-8-report.md.
  it('rejette avec UnauthorizedException si aucun cookie n\'est présent', () => {
    const controller = new EventsController(new EventsService(), fakeSnapshotClient(() => Promise.resolve({ conversions: [] })), freshRedisHealth(), new SseStreamStats());

    expect(() => controller.stream({ headers: {} })).toThrow(UnauthorizedException);
  });

  // Même propriété que le test précédent, avec un header Cookie non vide
  // mais qui ne porte pas le cookie d'auth — vérifie que parseCookie()
  // isole bien le bon nom de cookie (COOKIE_NAME = 'token') au milieu
  // d'autres cookies, pas seulement l'absence totale de header.
  it("rejette avec UnauthorizedException si le cookie d'auth est absent du header (autres cookies présents)", () => {
    const controller = new EventsController(new EventsService(), fakeSnapshotClient(() => Promise.resolve({ conversions: [] })), freshRedisHealth(), new SseStreamStats());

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
    const forged = signJwt({ userId: 'u1' }, 'un-autre-secret');
    const controller = new EventsController(new EventsService(), fakeSnapshotClient(() => Promise.resolve({ conversions: [] })), freshRedisHealth(), new SseStreamStats());

    expect(() => controller.stream({ headers: { cookie: `token=${forged}` } })).toThrow(UnauthorizedException);
  });

  // Contrefactuel vérifié manuellement : en retirant le garde `if
  // (!decoded.userId) throw ...` de verifySessionCookie
  // (src/session/session-cookie.ts), ce test échoue avec :
  //   AssertionError: expected function to throw an error, but it didn't
  // (un token valide sans champ userId ne lève plus).
  it('rejette avec UnauthorizedException si le JWT valide ne porte pas de champ userId', () => {
    const token = signJwt({ notUserId: 'u1' }, 'test-secret');
    const controller = new EventsController(new EventsService(), fakeSnapshotClient(() => Promise.resolve({ conversions: [] })), freshRedisHealth(), new SseStreamStats());

    expect(() => controller.stream({ headers: { cookie: `token=${token}` } })).toThrow(UnauthorizedException);
  });

  // Contrefactuel vérifié manuellement : en changeant le nom du cookie lu
  // (`cookies['session']` au lieu de `cookies[COOKIE_NAME]`), ce test échoue
  // — `controller.stream(...)` jette `UnauthorizedException: Unauthorized`
  // au lieu de retourner un Observable (le cookie 'token' réel n'est plus
  // trouvé).
  it("résout le userId depuis le cookie 'token' (nom aligné sur hub/api config/env.js) et délègue à buildStream", async () => {
    const token = signJwt({ userId: 'u1' }, 'test-secret');
    const events = new EventsService();
    const controller = new EventsController(events, fakeSnapshotClient(() => new Promise(() => {})), freshRedisHealth(), new SseStreamStats());

    const received: unknown[] = [];
    const sub = controller.stream({ headers: { cookie: `token=${token}` } }).subscribe((e) => received.push(e));

    events.emit({ userId: 'u1', name: 'convertStep', data: { step: 2 } });
    await new Promise((r) => setTimeout(r, 0));

    expect(received).toEqual([{ type: 'convertStep', data: { step: 2 }, retry: SSE_RETRY_MS, id: SSE_EVENT_ID }]);
    sub.unsubscribe();
  });

  // COOKIE_NAME est lu à l'import du module (constante de niveau module),
  // donc non re-testable dynamiquement via process.env dans CE fichier une
  // fois le module chargé — voir la justification du nom "token" dans le
  // commentaire au-dessus de COOKIE_NAME (src/session/session-cookie.ts), aligné sur
  // hub/api, `config/env.js` § `config.cookie.name`.
});
