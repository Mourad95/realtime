'use strict';

/**
 * Double minimal de `ioredis`, utilisé uniquement en test (aliasé sur
 * `ioredis` dans `vitest.config.mts`, jamais dans le build de prod). Couvre
 * juste ce que `@nestjs/microservices` (ServerRedis) exerce au démarrage :
 * construction avec des options, connect()/quit() en Promise, l'API d'un
 * EventEmitter pour 'ready'/'error'/'end', et subscribe/psubscribe. Plus
 * get/disconnect pour le lecteur des marqueurs de session
 * (src/session/marker-reader.ts) : `values` tient les clés lues.
 *
 * `vi.mock('ioredis', ...)` ne suffit pas ici : @nestjs/microservices charge
 * `ioredis` via un `require('ioredis')` CJS littéral (voir
 * server-redis.js), que vi.mock n'intercepte pas (vérifié empiriquement —
 * vi.mock n'agit que sur les résolutions ESM/import(), pas sur require()
 * direct, même dans le fichier qui déclare le mock). D'où l'alias Vite
 * (`resolve.alias` / `test.alias`), qui réécrit la résolution du module
 * pour toute dépendance inlinée, require() compris.
 */
const { EventEmitter } = require('node:events');

class FakeIoRedis extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.values = new Map();
    FakeIoRedis.instances.push(this);
  }

  connect() {
    queueMicrotask(() => this.emit('ready'));
    return Promise.resolve();
  }

  subscribe(...channels) {
    return Promise.resolve(channels.length);
  }

  psubscribe(...patterns) {
    return Promise.resolve(patterns.length);
  }

  get(key) {
    return Promise.resolve(this.values.has(key) ? this.values.get(key) : null);
  }

  disconnect() {
    this.emit('end');
  }

  quit() {
    this.emit('end');
    return Promise.resolve('OK');
  }
}

FakeIoRedis.instances = [];

module.exports = FakeIoRedis;
module.exports.default = FakeIoRedis;
module.exports.Redis = FakeIoRedis;
