import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import { buildApp } from '../main';
import { EventsService } from './events.service';

// Même double ioredis que redis-microservice.spec.ts (voir ce fichier pour
// l'explication complète du require() patché au niveau Module._load).
const require = createRequire(import.meta.url);
const FakeIoRedis: {
  instances: Array<{ options: Record<string, unknown>; emit: (event: string, ...args: unknown[]) => boolean }>;
} = require('../../test/fixtures/fake-ioredis.cjs');

async function flushAsyncChain(): Promise<void> {
  // handleMessage -> deserializer.deserialize -> handleEvent -> handler(...)
  // s'enchaînent sur plusieurs microtâches (chaque `await`, même sur une
  // valeur déjà résolue, en consomme une). Deux tours de macrotâche
  // (setTimeout 0) suffisent à les vider toutes avant d'assert.
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * ⚠️ Piège de forme de payload, vérifié contre le code réel de
 * @nestjs/microservices (IncomingRequestDeserializer.isExternal,
 * ServerRedis.handleMessage — node_modules/@nestjs/microservices/{deserializers,server}).
 *
 * Un message JSON qui porte une clé `pattern` OU `data` au premier niveau
 * est traité par le désérialiseur par défaut comme un paquet DÉJÀ interne à
 * Nest (`isExternal` renvoie `false`) : il n'est donc PAS enveloppé dans
 * `{ pattern, data: <payload original> }` avant d'atteindre le handler.
 * `Server.handleEvent` extrait alors `packet.data` — c'est-à-dire la valeur
 * de la clé `data` du payload d'origine, pas le payload lui-même — donc tous
 * ses champs frères (dont `userId`) sont perdus AVANT même que
 * `RedisListenerController` ne s'exécute. Notre validation défensive
 * (`assertValidPayload`) rejette alors le message comme « userId manquant »
 * (ce qui est correct une fois qu'on en est là), mais ne peut pas savoir que
 * la vraie cause est en amont, dans le désérialiseur.
 *
 * Aujourd'hui, aucun des payloads publiés par hub/api (conversion.step,
 * credits.updated, conversion.phase) ne porte de clé `data` ni `pattern` au
 * premier niveau — vérifié manuellement lors de la revue de cette tâche.
 * Pas de décompte des sites d'émission ici : le nombre périme au premier
 * appelant ajouté, alors que l'invariant tient — toute publication passe par
 * `hub/api/services/realtimeEvents.js`, seul point d'émission autorisé. Pour
 * réinventorier les appelants : `grep -rn 'publishConvertStep\|publishCreditsUpdate\|publishConversionPhase'`
 * sur `hub/api/{api,services,config}`. Mais si un jour un payload Sails ajoute un champ `data` (ou
 * `pattern`) au premier niveau, l'événement correspondant disparaîtra
 * SILENCIEUSEMENT : plus de userId → rejet → un simple `logger.warn`, jamais
 * une erreur bruyante, jamais un événement sur le bus.
 *
 * ➜ Ne jamais ajouter de champ `data` ou `pattern` au premier niveau d'un
 *   payload conversion.step / credits.updated côté hub/api.
 */
describe('forme du payload Redis : piège du désérialiseur Nest sur `data`/`pattern`', () => {
  const previousRedisHost = process.env.REDIS_HOST;
  const previousRedisPort = process.env.REDIS_PORT;
  const previousJwtSecret = process.env.JWT_SECRET;

  beforeEach(() => {
    FakeIoRedis.instances = [];
    process.env.REDIS_HOST = '127.0.0.1';
    process.env.REDIS_PORT = '6379';
    // buildApp() exige JWT_SECRET depuis le fix round 1 — chaîne locale de
    // test, sans lien avec un secret réel.
    process.env.JWT_SECRET = 'test-secret';
  });

  afterEach(() => {
    if (previousRedisHost === undefined) delete process.env.REDIS_HOST;
    else process.env.REDIS_HOST = previousRedisHost;

    if (previousRedisPort === undefined) delete process.env.REDIS_PORT;
    else process.env.REDIS_PORT = previousRedisPort;

    if (previousJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousJwtSecret;
  });

  it('témoin positif : un payload normal (sans data ni pattern) traverse le vrai transport et atteint le bus', async () => {
    const app = await buildApp({ connectRedis: true });
    const events = app.get(EventsService);
    const emitSpy = vi.spyOn(events, 'emit');

    // instances[0] = subClient (créé en premier par ServerRedis.listen(),
    // voir server-redis.js) : c'est lui qui reçoit les messages pub/sub.
    const subClient = FakeIoRedis.instances[0];
    expect(subClient).toBeDefined();

    subClient.emit('message', 'conversion.step', JSON.stringify({ userId: 'u1', step: 4 }));
    await flushAsyncChain();

    expect(emitSpy).toHaveBeenCalledWith({ userId: 'u1', name: 'convertStep', data: { step: 4 } });

    await app.close();
  });

  it('un payload conversion.step avec une clé `data` au premier niveau perd son userId, disparaît sans jamais atteindre le bus, et reste détectable via /health', async () => {
    const app = await buildApp({ connectRedis: true });
    const events = app.get(EventsService);
    const emitSpy = vi.spyOn(events, 'emit');

    const subClient = FakeIoRedis.instances[0];
    expect(subClient).toBeDefined();

    subClient.emit('message', 'conversion.step', JSON.stringify({ userId: 'u1', data: { step: 4 } }));
    await flushAsyncChain();

    expect(emitSpy).not.toHaveBeenCalled();

    // Finding 4 (fix round 1) : même si l'événement disparaît sans bruit
    // applicatif, /health (qui répondrait 200 quoi qu'il arrive) doit rendre
    // l'anomalie détectable — c'est tout l'intérêt de RejectionStats.
    // `redis: {status:'connected', healthy:true}` (C2, revue finale) : le
    // transport Redis lui-même va bien ici — c'est un problème de FORME de
    // payload, pas de connectivité, donc les deux sondes de /health restent
    // indépendantes l'une de l'autre.
    // Égalité STRICTE conservée volontairement : ce test est le seul qui
    // verrouille la forme complète du corps de /health, donc l'ajout d'une
    // sonde doit passer par ici plutôt que de se glisser sans revue.
    // `snapshot` et `sseStreams` sont à zéro parce qu'aucun flux n'est ouvert
    // dans ce test — ce qui est en soi une assertion utile : un compteur qui
    // s'incrémenterait ici signalerait une fuite.
    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({
      status: 'ok',
      redis: { status: 'connected', healthy: true, refusedChannels: [] },
      rejectedEvents: { 'conversion.step': 1 },
      snapshot: { ok: 0, failed: {} },
      sseStreams: { opened: 0, active: 0, resumeAttempts: 0 },
    });

    await app.close();
  });
});
