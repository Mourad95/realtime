'use strict';

/**
 * Fixture de test : démarre le vrai `buildApp()` (compilé, `dist/main.js`)
 * dans un process enfant dédié, avec `connectRedis: false` explicite — ce
 * process n'a pas vocation à exercer le chemin Redis (couvert séparément
 * par src/redis-microservice.spec.ts), seulement le cycle de vie HTTP +
 * arrêt (src/shutdown.spec.ts).
 *
 * Vit hors de `src/` : jamais inclus dans le build de prod ni dans l'image
 * Docker. Importe `dist/main.js` (pas `src/main.ts`) : nécessite un
 * `pnpm run build` préalable, garanti par le script `pretest`.
 */
const path = require('node:path');

const { buildApp } = require(path.join(__dirname, '..', '..', 'dist', 'main.js'));

async function main() {
  const app = await buildApp({ connectRedis: false });
  await app.listen(Number(process.env.PORT ?? 1340), '0.0.0.0');
}

void main();
