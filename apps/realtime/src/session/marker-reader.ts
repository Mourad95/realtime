import { Logger } from '@nestjs/common';
import type { RedisOptions } from 'ioredis';
import { MarkerReader } from './web-session-gate';
// `require` CJS, comme @nestjs/microservices : un `import` ESM serait résolu
// par Vitest sans passer par Module._load, donc hors du double de
// test/fixtures/patch-ioredis-require.cjs (relevé du 2026-11-13).
import IORedis = require('ioredis');

// Une ouverture de flux attend ce délai au pire : au-delà, 503 et hub/front
// réessaie avec son backoff (15 s au moins), plutôt qu'une requête pendue.
export const MARKER_TIMEOUT_MS = 1_000;

/**
 * Client de lecture des marqueurs de session, distinct des clients du
 * microservice : un client abonné (`SUBSCRIBE`) n'accepte plus de `GET`.
 * Sans file hors ligne : Redis coupé, la lecture échoue tout de suite.
 */
export function createMarkerReader(connection: RedisOptions, retryDelayMs: number): MarkerReader {
  const logger = new Logger('WebSessionMarkers');
  const client = new IORedis.Redis({
    ...connection,
    commandTimeout: MARKER_TIMEOUT_MS,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    retryStrategy: () => retryDelayMs,
  });
  // Une ligne par coupure, pas une par tentative de reconnexion.
  let reported = false;
  client.on('ready', () => {
    reported = false;
  });
  client.on('error', (err: Error) => {
    if (reported) return;
    reported = true;
    logger.warn(`Lecteur des marqueurs de session : ${err.message}`);
  });
  return {
    get: (key) => client.get(key),
    disconnect: () => client.disconnect(),
  };
}
