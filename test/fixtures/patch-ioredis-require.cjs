'use strict';

/**
 * Patch bas niveau du chargeur CJS de Node : intercepte tout require('ioredis')
 * — y compris ceux faits en interne par @nestjs/microservices (server-redis.js)
 * — pour renvoyer le double test/fixtures/fake-ioredis.cjs.
 *
 * Nécessaire car l'alias Vite (test.alias / resolve.alias côté Vitest) ne
 * s'applique pas aux require() CJS littéraux exécutés à l'intérieur d'une
 * dépendance tierce (vérifié empiriquement lors du fix round 1 : l'alias
 * fonctionnait pour l'import ESM du fichier de test lui-même, mais pas pour
 * le require('ioredis') interne à @nestjs/microservices). Ce patch agit en
 * dessous de la couche Vite, directement sur Module._load de Node — c'est la
 * même technique que des outils comme proxyquire/mock-require.
 */
const Module = require('node:module');

const FakeIoRedis = require('./fake-ioredis.cjs');

const originalLoad = Module._load;

Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'ioredis') {
    return FakeIoRedis;
  }
  return originalLoad.call(this, request, parent, isMain);
};

module.exports = { FakeIoRedis };
